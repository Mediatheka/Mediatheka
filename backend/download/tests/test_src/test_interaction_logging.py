"""Interaction logs report outcomes without external payloads."""

import logging
from unittest.mock import Mock, patch

import pytest
from download.src.yt_dlp_base import (
    CookieHandler,
    YtDlpLogger,
    YtWrap,
    safe_video_id,
    watch_video_id,
)
from yt_dlp.utils import DownloadError

BASE = "download.src.yt_dlp_base"
CONFIG = {"downloads": {"cookie_import": False}}
SECRET = "https://user:password@example.com/?token=synthetic-secret"


@pytest.fixture(autouse=True)
def capture_application_logs(monkeypatch):
    monkeypatch.setattr(logging.getLogger("download"), "propagate", True)


def test_cached_validation_is_debug_only(caplog):
    with patch(f"{BASE}.RuntimeStore") as store:
        store.return_value.get_message_dict.return_value = {"status": False}
        with caplog.at_level(logging.DEBUG, logger=BASE):
            assert CookieHandler(CONFIG).validate() is False
    assert [(r.levelname, r.message) for r in caplog.records] == [
        ("DEBUG", "Cookie validation cache hit: valid=False")
    ]


@pytest.mark.parametrize("success", [True, False])
def test_cookie_validation_outcome_levels_and_privacy(caplog, success):
    with patch(f"{BASE}.RuntimeStore") as store, patch(
        f"{BASE}.YtWrap"
    ) as wrapper:
        store.return_value.get_message_dict.return_value = None
        wrapper.return_value.extract.return_value = (
            (
                {"_type": "playlist", "id": "LL", "entries": []}
                if success
                else None
            ),
            SECRET,
        )
        wrapper.return_value.obs = {"cookiefile": Mock()}
        wrapper.return_value.obs["cookiefile"].getvalue.return_value = SECRET
        with caplog.at_level(logging.DEBUG, logger=BASE):
            assert CookieHandler(CONFIG).validate() is success
    assert caplog.records[0].levelname == "INFO"
    assert caplog.records[-1].levelname == ("INFO" if success else "WARNING")
    assert SECRET not in caplog.text
    if success:
        assert "liked-playlist access only" in caplog.text
        assert "downloads not verified" in caplog.text


def test_yt_dlp_diagnostics_omit_payload(caplog, capsys):
    with caplog.at_level(logging.DEBUG, logger=BASE):
        diagnostic = YtDlpLogger()
        diagnostic.debug(SECRET)
        diagnostic.warning(SECRET)
        diagnostic.error(SECRET)
    captured = capsys.readouterr()
    assert [r.levelname for r in caplog.records] == [
        "DEBUG",
        "WARNING",
        "WARNING",
    ]
    assert all("reason=unknown" in r.message for r in caplog.records)
    assert SECRET not in caplog.text + captured.out + captured.err


@pytest.mark.parametrize(
    "message,reason",
    [
        ("Sign in to confirm you’re not a bot", "bot"),
        ("Sign in to confirm your age", "auth"),
        ("Join this channel to get access to members-only content", "members"),
        ("Private video", "private"),
        ("Video unavailable", "unavailable"),
        ("HTTP Error 403: Forbidden", "http"),
        ("Temporary failure in name resolution", "network"),
        ("No supported JavaScript runtime could be found", "js-runtime"),
        ("Signature extraction failed", "signature"),
        ("Requested format is not available", "format"),
        ("unexpected diagnostic", "unknown"),
    ],
)
def test_diagnostic_categories_reach_console(message, reason):
    # Use the configured application handler, not pytest's capture handler.
    from django.conf import settings

    console = settings.LOGGING["handlers"]["console"]
    assert console["class"] == "logging.StreamHandler"
    app_logger = logging.getLogger("download")
    assert app_logger.level == logging.INFO
    assert any(
        isinstance(h, logging.StreamHandler) for h in app_logger.handlers
    )
    output = next(
        h for h in app_logger.handlers if isinstance(h, logging.StreamHandler)
    )
    with patch.object(output, "stream") as stream:
        with patch.object(app_logger, "handlers", [output]):
            YtDlpLogger().warning(message + " " + SECRET)
            YtDlpLogger().error(message + " " + SECRET)
        rendered = "".join(
            call.args[0] for call in stream.write.call_args_list
        )
    assert rendered.count("reason=" + reason) == 2
    assert SECRET not in rendered


@pytest.mark.parametrize(
    "url,expected",
    [
        ("https://www.youtube.com/watch?v=lNpDxKfBlf8", "lNpDxKfBlf8"),
        (
            "https://youtube.com/watch?v=lNpDxKfBlf8&token=secret",
            "lNpDxKfBlf8",
        ),
        ("https://user:secret@www.youtube.com/watch?v=lNpDxKfBlf8", "unknown"),
        ("https://www.youtube.com.example.com/watch?v=lNpDxKfBlf8", "unknown"),
        ("https://www.youtube.com/watch?v=secret&v=lNpDxKfBlf8", "unknown"),
        (SECRET, "unknown"),
    ],
)
def test_bot_abort_logs_only_safe_watch_id(url, expected, caplog):
    with patch(f"{BASE}.yt_dlp.YoutubeDL") as downloader, patch(
        f"{BASE}.rand_sleep"
    ):
        downloader.return_value.extract_info.side_effect = DownloadError(
            "not a bot " + SECRET
        )
        with caplog.at_level(logging.WARNING, logger=BASE):
            with pytest.raises(ConnectionError):
                YtWrap({}).extract(url)
    assert watch_video_id(url) == expected
    assert "video_id=" + expected in caplog.text
    assert SECRET not in caplog.text
    assert "token=" not in caplog.text
    assert "user:" not in caplog.text


def test_safe_video_id_rejects_external_payloads():
    assert safe_video_id("lNpDxKfBlf8") == "lNpDxKfBlf8"
    for value in (SECRET, "lNpDxKfBlf8\\n", None, "short"):
        assert safe_video_id(value) == "unknown"


@pytest.mark.parametrize("bot", [False, True])
def test_extraction_failure_does_not_log_url_or_exception(caplog, capsys, bot):
    with patch(f"{BASE}.settings", Mock(DEBUG=True)), patch(
        f"{BASE}.yt_dlp.YoutubeDL"
    ) as downloader, patch(f"{BASE}.rand_sleep"):
        downloader.return_value.extract_info.side_effect = DownloadError(
            SECRET + (" not a bot" if bot else "")
        )
        with caplog.at_level(logging.DEBUG, logger=BASE):
            if bot:
                with pytest.raises(
                    ConnectionError, match="YouTube bot detection"
                ):
                    YtWrap({"password": SECRET}).extract(SECRET)
            else:
                response, error = YtWrap({"password": SECRET}).extract(SECRET)
                assert response is None
                assert error == SECRET
    if bot:
        assert "YouTube bot detection, abort!" in caplog.text
    assert any(r.levelname == "WARNING" for r in caplog.records)
    captured = capsys.readouterr()
    assert SECRET not in caplog.text + captured.out + captured.err
