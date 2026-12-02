"""
functionality:
- base class to make all calls to yt-dlp
- handle yt-dlp errors
"""

import logging
import re
from contextlib import redirect_stderr
from datetime import datetime
from http import cookiejar
from io import StringIO
from os import path
from time import time
from urllib.parse import parse_qs, urlsplit

import yt_dlp
from appsettings.src.config import AppConfig
from common.models import RuntimeValue
from common.src.env_settings import EnvironmentSettings
from common.src.helper import deep_merge, rand_sleep
from common.src.runtime import RuntimeStore
from django.conf import settings
from django.db import transaction
from yt_dlp.networking.exceptions import RequestError

logger = logging.getLogger(__name__)

INVALID_COOKIE_FILE = "Invalid cookie file"
NO_PODCASTS_TAB = "This channel does not have a podcasts tab"


def safe_video_id(value):
    """Only canonical video identifiers may enter diagnostic records."""
    return (
        value
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{11}", value)
        else "unknown"
    )


def watch_video_id(url):
    """Extract an ID only from a credential-free YouTube watch URL."""
    try:
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("https", "http")
            or parsed.netloc not in ("www.youtube.com", "youtube.com")
            or parsed.path != "/watch"
        ):
            return "unknown"
        values = parse_qs(parsed.query).get("v", [])
        return safe_video_id(values[0]) if len(values) == 1 else "unknown"
    except (ValueError, TypeError):
        return "unknown"


def diagnostic_reason(message):
    """Return only fixed categories, never external diagnostic text."""
    text = str(message).lower()
    categories = {
        "bot": ("not a bot", "bot detection"),
        "members": ("members-only", "members only", "join this channel"),
        "private": ("private video", "private playlist"),
        "auth": (
            "sign in",
            "login required",
            "not logged in",
            "must be signed in",
            "cookies",
            "authentication",
        ),
        "format": ("requested format", "no video formats", "formats missing"),
        "unavailable": ("unavailable", "removed", "not available"),
        "rate_limit": (
            "http error 429",
            "http status 429",
            "too many requests",
        ),
        "http": ("http error", "http status", "403 forbidden"),
        "network": ("timed out", "name resolution", "connection", "network"),
        "js-runtime": ("javascript runtime", "js runtime"),
        "signature": ("signature", "nsig", "n challenge"),
    }
    return next(
        (
            name
            for name, markers in categories.items()
            if any(marker in text for marker in markers)
        ),
        "unknown",
    )


class YtDlpLogger:
    """Report actionable categories without yt-dlp's secret-bearing text."""

    def debug(self, message):
        logger.debug(
            "yt-dlp diagnostic: reason=%s", diagnostic_reason(message)
        )

    def warning(self, message):
        logger.warning("yt-dlp warning: reason=%s", diagnostic_reason(message))

    def error(self, message):
        # yt-dlp reports expected extraction failures through this callback.
        logger.warning("yt-dlp failure: reason=%s", diagnostic_reason(message))


class YtWrap:
    """wrap calls to yt"""

    BOT_MESSAGES = [
        "not a bot",
    ]
    BOT_ERROR_LOG = "YouTube bot detection, abort!"

    OBS_BASE = {
        "default_search": "ytsearch",
        "quiet": True,
        "socket_timeout": 10,
        "extractor_retries": 3,
        "retries": 10,
        "cachedir": path.abspath(
            path.join(EnvironmentSettings.CACHE_DIR, "ytdlp")
        ),
        "plugin_dirs": [],
    }

    def __init__(self, obs_request, config=False, *, checking_session=False):
        self.checking_session = checking_session
        self.obs_request = obs_request
        self.config = config
        self.build_obs()

    def build_obs(self):
        """build yt-dlp obs"""
        self.obs = self.OBS_BASE.copy()
        deep_merge(self.obs, self.obs_request)
        self.obs["logger"] = YtDlpLogger()
        if self.config:
            self._add_cookie()
            self._add_potoken_url()

        if getattr(settings, "DEBUG", False):
            logger.debug("yt-dlp debug mode enabled; options omitted")

    def _add_cookie(self):
        """add cookie if enabled"""
        if self.config["downloads"]["cookie_import"]:
            cookie_io = CookieHandler(self.config).get()
        else:
            cookie_io = CookieHandler(self.config).get("cookie_temp")

        self.obs["cookiefile"] = cookie_io
        self.cookie_loaded = cookie_io.getvalue()

    def _add_potoken_url(self):
        """add bgutils token url"""
        if pot_provider_url := self.config["downloads"].get(
            "pot_provider_url"
        ):
            deep_merge(
                self.obs,
                {
                    "extractor_args": {
                        "youtubepot-bgutilhttp": {
                            "base_url": [pot_provider_url]
                        }
                    }
                },
            )
            return

        # from fork: https://github.com/bbilly1/bgutil-ytdlp-pot-provider
        deep_merge(
            self.obs,
            {
                "extractor_args": {
                    "youtubepot-bgutilhttp": {"disable": ["True"]}
                }
            },
        )

    def _check_session_failure(self, error):
        if (
            self.checking_session
            or not self.config
            or not self.config["downloads"]["cookie_import"]
        ):
            return
        reason = diagnostic_reason(error)
        if reason not in {"auth", "bot"}:
            return
        try:
            CookieHandler(self.config).check_failure(reason)
        except Exception:  # Diagnostics must preserve the original job error.
            logger.warning("YouTube account check unavailable")

    def download(self, url):
        """make download request"""
        self.obs.update({"check_formats": "selected"})
        with yt_dlp.YoutubeDL(self.obs) as ydl:
            try:
                info = ydl.extract_info(url, download=True)
            except yt_dlp.utils.DownloadError as err:
                logger.warning(
                    "yt-dlp download failed: reason=%s", diagnostic_reason(err)
                )
                self._check_session_failure(err)
                if "Temporary failure in name resolution" in str(err):
                    raise ConnectionError("lost the internet, abort!") from err
                if any(m in str(err) for m in self.BOT_MESSAGES):
                    logger.warning(
                        "%s video_id=%s",
                        self.BOT_ERROR_LOG,
                        watch_video_id(url),
                    )
                    if not self.checking_session:
                        rand_sleep(self.config)
                    raise ConnectionError(self.BOT_ERROR_LOG) from err

                return False, str(err)

        self._validate_cookie()
        self._clear_block()

        return True, info

    def fetch_text(self, url: str) -> tuple[str | None, str | None]:
        """fetch a URL as UTF-8 text in memory, returning text and error"""
        try:
            with yt_dlp.YoutubeDL(self.obs) as ydl:
                with ydl.urlopen(url) as response:
                    text = response.read().decode("utf-8")
        except (
            RequestError,
            cookiejar.LoadError,
            yt_dlp.utils.DownloadError,
            UnicodeDecodeError,
        ) as err:
            logger.warning(
                "yt-dlp text fetch failed: reason=%s", diagnostic_reason(err)
            )
            return None, str(err)

        self._validate_cookie()

        return text, None

    def _rewind_cookie(self):
        """Only wrapper-owned in-memory cookies have a shared cursor."""
        cookie = self.obs.get("cookiefile")
        if isinstance(cookie, StringIO):
            cookie.seek(0)

    def _extractor(self):
        """Validate before context exit can retry loading an invalid cookie."""
        self._rewind_cookie()
        # Cookie loaders can print malformed lines containing secrets.
        with redirect_stderr(StringIO()):
            ydl = yt_dlp.YoutubeDL(self.obs)
            if self.obs.get("cookiefile") is not None:
                try:
                    _ = ydl.cookiejar
                except (cookiejar.LoadError, yt_dlp.utils.DownloadError):
                    logger.warning("yt-dlp cookie file is invalid")
                    return None
        return ydl

    def extract(self, url) -> tuple[dict | None, str | None]:
        """
        make extract request
        returns response, error
        """
        ydl = self._extractor()
        if ydl is None:
            return None, INVALID_COOKIE_FILE
        with ydl:
            try:
                response = ydl.extract_info(url)
            except yt_dlp.utils.ExtractorError as err:
                self._check_session_failure(err)
                logger.warning(
                    "yt-dlp extraction failed: reason=%s",
                    diagnostic_reason(err),
                )
                return None, str(err)
            except yt_dlp.utils.DownloadError as err:
                message = str(err)
                if "This channel does not have a" in message:
                    missing_podcasts = message.strip().endswith(
                        NO_PODCASTS_TAB
                    )
                    return None, NO_PODCASTS_TAB if missing_podcasts else None

                logger.warning(
                    "yt-dlp metadata fetch failed: reason=%s",
                    diagnostic_reason(err),
                )
                self._check_session_failure(err)
                if "Temporary failure in name resolution" in str(err):
                    raise ConnectionError("lost the internet, abort!") from err
                if any(m in str(err) for m in self.BOT_MESSAGES):
                    logger.warning(
                        "%s video_id=%s",
                        self.BOT_ERROR_LOG,
                        watch_video_id(url),
                    )
                    if not self.checking_session:
                        rand_sleep(self.config)
                    raise ConnectionError(self.BOT_ERROR_LOG) from err

                return None, str(err)
            finally:
                # yt-dlp truncates streams on save, but does not rewind them.
                self._rewind_cookie()

        self._validate_cookie()
        # A listing can succeed while video requests are still challenged.
        if isinstance(response, dict) and response.get("_type") in (
            None,
            "video",
        ):
            self._clear_block()

        return response, None

    def _clear_block(self):
        """A working video request ends the bot-check warning early."""
        if self.checking_session:
            return
        store = RuntimeStore()
        warning = store.get_message_dict(CookieHandler.WARNING)
        # Only a validated session clears the expired-session warning.
        if warning and warning.get("title") != CookieHandler.EXPIRED_TITLE:
            store.del_message(CookieHandler.WARNING)

    def _validate_cookie(self):
        """check cookie and write it back for next use"""
        if self.checking_session or not self.obs.get("cookiefile"):
            # empty in tests
            return

        self.obs["cookiefile"].seek(0)
        new_cookie = self.obs["cookiefile"].read().strip("\x00")

        if self.config["downloads"]["cookie_import"]:
            cookie_key = "cookie"
            expire = False
        else:
            cookie_key = "cookie_temp"
            expire = 60 * 30  # 30 min

        old_cookie = RuntimeStore().get_message_str(cookie_key)
        # A cookie stored since this jar was loaded is newer than the jar.
        loaded = getattr(self, "cookie_loaded", None)
        if loaded is not None and loaded != (
            old_cookie or CookieHandler.COOKIE_EMPTY
        ):
            return
        if new_cookie and old_cookie != new_cookie:
            logger.debug("Refreshed stored cookie")
            RuntimeStore().set_message(
                cookie_key, new_cookie, expire=expire, save=True
            )
            self.cookie_loaded = new_cookie


class CookieHandler:
    """handle youtube cookie for yt-dlp"""

    COOKIE_EMPTY = "# Netscape HTTP Cookie File\n"
    IMPORTED_AT = "cookie:imported_at"
    LOGIN_COOKIES = ("__Secure-3PSID", "__Secure-1PSID", "SID")

    def __init__(self, config):
        self.cookie_io = False
        self.config = config

    def get(self, message_str: str = "cookie"):
        """get cookie io stream"""
        cookie = RuntimeStore().get_message_str(message_str)
        self.cookie_io = StringIO(cookie or self.COOKIE_EMPTY)
        return self.cookie_io

    @staticmethod
    def login_session(cookie):
        """Return the login session a cookie file belongs to, if any."""
        values = {}
        for line in (cookie or "").splitlines():
            fields = line.split("\t")
            if len(fields) == 7 and fields[6]:
                values[fields[5]] = fields[6]
        return next(
            (
                values[name]
                for name in CookieHandler.LOGIN_COOKIES
                if name in values
            ),
            None,
        )

    @transaction.atomic
    def set_cookie(self, cookie, sync=False):
        """set cookie str and activate in config"""
        cookie_clean = cookie.strip("\x00")
        store = RuntimeStore()
        # A browser rotation keeps the login session; only a new session
        # can change what the account may access.
        same_session = sync and self.login_session(
            store.get_message_str("cookie")
        ) == self.login_session(cookie_clean)
        expired = (
            store.get_message_dict(self.WARNING).get("title")
            == self.EXPIRED_TITLE
        )
        store.set_message("cookie", cookie_clean, save=True)
        if not same_session or expired:
            store.del_message("cookie:valid")
        if sync:
            # Sync follows an import; it neither enables cookie use nor
            # counts as an import before the session is known to work.
            return
        store.set_message(self.IMPORTED_AT, {"timestamp": time()})
        AppConfig().update_config({"downloads": {"cookie_import": True}})
        self.config["downloads"]["cookie_import"] = True
        logger.info("Cookie import stored and activated")

    def sync_cookie(self, cookie) -> bool:
        """Store a cookie the browser rotated; a failed check never revokes.

        Returns False when another login session was offered and refused.
        """
        store = RuntimeStore()
        previous = store.get_message_str("cookie")
        known = self.login_session(previous)
        changed = known != self.login_session(cookie.strip("\x00"))
        self.set_cookie(cookie, sync=True)
        if store.get_message_dict("cookie:valid").get("status") is not True:
            # A cached failure must not hide a repaired session for an hour.
            store.del_message("cookie:valid")
        valid = self.validate()
        if valid and changed:
            store.set_message(self.IMPORTED_AT, {"timestamp": time()})
        elif changed and known:
            # Another account's broken session must not displace this one.
            store.set_message("cookie", previous, save=True)
            store.del_message("cookie:valid")
            return False
        return True

    @staticmethod
    @transaction.atomic
    def revoke():
        """revoke cookie"""
        store = RuntimeStore()
        store.del_message("cookie")
        store.del_message("cookie:valid")
        store.del_message(CookieHandler.IMPORTED_AT)
        AppConfig().update_config({"downloads": {"cookie_import": False}})
        store.del_message(CookieHandler.WARNING)
        logger.info("Cookie revoked")

    WARNING = "message:youtube-access"
    EXPIRED_TITLE = "YouTube session expired"

    @staticmethod
    def warn(reason):
        stale = reason == "stale"
        RuntimeStore().set_message(
            CookieHandler.WARNING,
            {
                "id": "youtube-access",
                "group": "download",
                "level": "error",
                "api_start": False,
                "api_stop": False,
                "title": (
                    CookieHandler.EXPIRED_TITLE
                    if stale
                    else "YouTube blocked this request"
                ),
                "messages": [
                    (
                        "Send fresh cookies from the extension, then retry."
                        if stale
                        else "YouTube requested a bot check. Retry later."
                    )
                ],
            },
            expire=False if stale else 3600,
        )

    def check_failure(self, reason):
        store = RuntimeStore()
        snapshot = store.get_message_str("cookie")
        if not snapshot:
            return
        probe = YtWrap(
            {"skip_download": True, "extract_flat": True},
            self.config,
            checking_session=True,
        )
        # Probe a private copy so yt-dlp cannot replace the stored cookie.
        probe.obs["cookiefile"] = StringIO(snapshot)
        try:
            data, error = probe.extract(
                "https://www.youtube.com/playlist?list=LL"
            )
        except ConnectionError as exc:
            data, error = None, str(exc)
        signed_in = isinstance(data, dict) and data.get("_type") == "playlist"
        failure = diagnostic_reason(error)
        stale = (
            not signed_in
            and failure not in {"bot", "members", "private"}
            and any(
                marker in str(error).lower()
                for marker in (
                    "login required",
                    "not logged in",
                    "sign in to view your",
                    "sign in to access",
                    "must be signed in",
                    "cookies are no longer valid",
                    "the playlist does not exist",
                )
            )
        )
        if not stale and reason != "bot" and failure != "bot":
            return
        with transaction.atomic():
            current = (
                RuntimeValue.objects.select_for_update()
                .filter(pk="cookie")
                .first()
            )
            if current and current.value == snapshot:
                if (
                    stale
                    or store.get_message_dict(self.WARNING).get("title")
                    != self.EXPIRED_TITLE
                ):
                    self.warn("stale" if stale else "bot")

    def validate(self) -> bool:
        """validate cookie using the liked videos playlist"""
        validation = RuntimeStore().get_message_dict("cookie:valid")
        if validation:
            logger.debug(
                "Cookie validation cache hit: valid=%s",
                validation.get("status") is True,
            )
            return validation.get("status") is True

        logger.info("Cookie validation started: liked-playlist access only")
        obs_request = {
            "skip_download": True,
            "extract_flat": True,
        }
        loaded = RuntimeStore().get_message_str("cookie")
        validator = YtWrap(obs_request, self.config, checking_session=True)
        response, _ = validator.extract(
            "https://www.youtube.com/playlist?list=LL"
        )
        valid = (
            isinstance(response, dict) and response.get("_type") == "playlist"
        )
        self.store_validation(valid)

        # refresh cookie state without extending cached validation
        modified = validator.obs["cookiefile"].getvalue().strip("\x00")
        # A cookie stored during the check is newer than the checked jar.
        if modified and RuntimeStore().get_message_str("cookie") == loaded:
            cookie_clean = modified.strip("\x00")
            RuntimeStore().set_message("cookie", cookie_clean)

        if not valid:
            logger.warning("Cookie validation failed")
        else:
            state = RuntimeStore().get_message_dict(self.WARNING) or {}
            if state.get("title") == self.EXPIRED_TITLE:
                RuntimeStore().del_message(self.WARNING)
            logger.info(
                "Cookie validation succeeded: liked-playlist access only; "
                "video extraction and downloads not verified"
            )
        return valid

    @staticmethod
    def store_validation(response):
        """remember last validation"""
        now = datetime.now()
        message = {
            "status": response,
            "validated": int(now.timestamp()),
            "validated_str": now.strftime("%Y-%m-%d %H:%M"),
        }
        RuntimeStore().set_message("cookie:valid", message, expire=3600)
