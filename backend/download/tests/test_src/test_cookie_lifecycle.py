"""Real yt-dlp cookie load/save lifecycle, without network or real cookies."""

from unittest.mock import Mock, patch

import pytest
from download.src.yt_dlp_base import CookieHandler, YtWrap
from yt_dlp.extractor.youtube import YoutubeIE, YoutubeTabIE

BASE = "download.src.yt_dlp_base"
CHANNEL = "UCQHX6ViZmPsWiYSFAyS0a3Q"
IDS = ["00000000000", "00000000001", "00000000002"]
COOKIE = (
    "# Netscape HTTP Cookie File\n"
    ".example.invalid\tTRUE\t/\tFALSE\t0\tsynthetic\tvalue\n"
)
CONFIG = {"downloads": {"cookie_import": True}}


@pytest.fixture
def store():
    with patch(f"{BASE}.RuntimeStore") as store, patch(
        f"{BASE}.settings", Mock(DEBUG=False)
    ):
        store.return_value.get_message_str.return_value = COOKIE
        yield store.return_value


def detail(ie, url):
    # Force real cookie load before extraction, as network requests do.
    assert ie._downloader.cookiejar.get_cookie_header(
        "https://example.invalid"
    )
    video_id = ie._match_id(url)
    return {
        "id": video_id,
        "title": video_id,
        "channel_id": CHANNEL,
        "timestamp": 100 - IDS.index(video_id),
        "live_status": "not_live",
        "url": "https://example.invalid/a.mp4",
        "ext": "mp4",
    }


def test_repeated_extract_loads_saves_and_refreshes_cookies(store):
    wrapper = YtWrap({"skip_download": True}, CONFIG)
    with patch.object(YoutubeIE, "_real_extract", detail):
        for video_id in IDS + IDS[:1]:
            response, error = wrapper.extract(
                f"https://www.youtube.com/watch?v={video_id}",
            )
            assert error is None
            assert response["id"] == video_id
    saved = wrapper.obs["cookiefile"].getvalue()
    assert saved.startswith("# Netscape")
    assert "\x00" not in saved
    assert "synthetic\tvalue" in saved
    store.set_message.assert_called()


@pytest.mark.parametrize(
    "entries",
    [
        [],
        [
            {
                "_type": "url",
                "url": "https://www.youtube.com/watch?v=00000000000",
                "id": IDS[0],
            }
        ],
    ],
)
def test_validation_fetches_actual_playlist_even_when_empty(store, entries):
    store.get_message_dict.return_value = None
    with patch.object(YoutubeTabIE, "_real_initialize"), patch.object(
        YoutubeTabIE,
        "_real_extract",
        return_value={
            "_type": "playlist",
            "id": "LL",
            "title": "Liked videos",
            "entries": entries,
        },
    ) as extract:
        assert CookieHandler(CONFIG).validate() is True
    extract.assert_called_once_with("https://www.youtube.com/playlist?list=LL")


@pytest.mark.parametrize(
    "response",
    [
        {"_type": "url", "url": "https://www.youtube.com/playlist?list=LL"},
        {
            "_type": "url_transparent",
            "url": "https://www.youtube.com/playlist?list=LL",
        },
        {"id": "LL"},
        None,
    ],
)
def test_validation_rejects_unresolved_or_missing_playlist(store, response):
    store.get_message_dict.return_value = None
    with patch(f"{BASE}.YtWrap") as wrapper:
        wrapper.return_value.extract.return_value = response, None
        wrapper.return_value.obs = {"cookiefile": Mock(getvalue=lambda: "")}
        assert CookieHandler(CONFIG).validate() is False
    saved = [
        call.args[1]
        for call in store.set_message.call_args_list
        if call.args[0] == "cookie:valid"
    ]
    assert saved[0]["status"] is False


@pytest.mark.django_db
def test_cookie_replacement_invalidates_cached_validation(store):
    with patch(f"{BASE}.AppConfig"):
        CookieHandler({"downloads": {"cookie_import": False}}).set_cookie(
            COOKIE
        )
    store.del_message.assert_called_once_with("cookie:valid")


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("reason", "result", "expected"),
    [
        ("auth", (None, "Login required"), "YouTube session expired"),
        (
            "bot",
            (None, "LL: YouTube said: The playlist does not exist."),
            "YouTube session expired",
        ),
        ("bot", ({"_type": "playlist"}, None), "YouTube blocked this request"),
        (
            "auth",
            (None, "Sign in to confirm you're not a bot"),
            "YouTube blocked this request",
        ),
        ("auth", (None, "Connection timed out"), None),
    ],
)
def test_failure_rechecks_account_even_with_cached_success(
    reason, result, expected
):
    from common.src.runtime import RuntimeStore

    store = RuntimeStore()
    store.set_message("cookie", COOKIE)
    CookieHandler.store_validation(True)
    with patch.object(YtWrap, "extract", return_value=result) as probe:
        CookieHandler(CONFIG).check_failure(reason)
    probe.assert_called_once_with("https://www.youtube.com/playlist?list=LL")
    assert (
        store.get_message_dict(CookieHandler.WARNING).get("title") == expected
    )
    if expected == CookieHandler.EXPIRED_TITLE:
        assert store.get_message_dict(CookieHandler.WARNING)["messages"] == [
            "Send fresh cookies from the extension, then retry."
        ]


@pytest.mark.django_db
def test_expired_warning_survives_bot_check_until_cookie_validates():
    from common.models import RuntimeValue
    from common.src.runtime import RuntimeStore

    store = RuntimeStore()
    store.set_message("cookie", COOKIE)
    handler = CookieHandler(CONFIG)
    with patch.object(
        YtWrap, "extract", return_value=(None, "Login required")
    ):
        handler.check_failure("auth")
    playlist = ({"_type": "playlist"}, None)
    with patch.object(YtWrap, "extract", return_value=playlist):
        handler.check_failure("bot")
        assert (
            store.get_message_dict(handler.WARNING)["title"]
            == handler.EXPIRED_TITLE
        )
        assert RuntimeValue.objects.get(pk=handler.WARNING).expires_at is None
        with patch(f"{BASE}.AppConfig"):
            handler.set_cookie(COOKIE.replace("value", "replacement"))
        assert handler.validate()
    assert not store.get_message_dict(handler.WARNING)


def test_cached_invalid_cookie_validation_fails_closed(store):
    store.get_message_dict.return_value = {"status": False}
    with patch(f"{BASE}.YtWrap") as wrapper:
        assert CookieHandler(CONFIG).validate() is False
        wrapper.assert_not_called()


def test_invalid_cookie_fails_closed_without_leaking_contents(store, capsys):
    store.get_message_str.return_value = "synthetic-secret-invalid-header\n"
    wrapper = YtWrap({"skip_download": True}, CONFIG)
    with patch.object(YoutubeIE, "_real_extract") as extract:
        response, error = wrapper.extract(
            f"https://www.youtube.com/watch?v={IDS[0]}"
        )
        assert response is None
        assert error == "Invalid cookie file"
        extract.assert_not_called()
    captured = capsys.readouterr()
    assert "synthetic-secret" not in captured.out + captured.err
    store.set_message.assert_not_called()


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("reason", "cleared"), [("bot", True), ("stale", False)]
)
def test_working_video_request_clears_only_the_bot_warning(reason, cleared):
    from common.src.runtime import RuntimeStore

    store = RuntimeStore()
    store.set_message("cookie", COOKIE)
    CookieHandler.warn(reason)
    wrapper = YtWrap({"skip_download": True}, CONFIG)
    with patch.object(YoutubeIE, "_real_extract", detail):
        response, error = wrapper.extract(
            f"https://www.youtube.com/watch?v={IDS[0]}"
        )
    assert error is None and response["id"] == IDS[0]
    assert (not store.get_message_dict(CookieHandler.WARNING)) is cleared


@pytest.mark.django_db
def test_successful_download_clears_the_bot_warning():
    from common.src.runtime import RuntimeStore

    store = RuntimeStore()
    store.set_message("cookie", COOKIE)
    CookieHandler.warn("bot")
    wrapper = YtWrap({}, CONFIG)
    with patch(f"{BASE}.yt_dlp.YoutubeDL") as ydl:
        extraction = ydl.return_value.__enter__.return_value.extract_info
        metadata = {"id": IDS[0], "format_id": "137+140"}
        extraction.return_value = metadata
        assert wrapper.download(IDS[0]) == (True, metadata)
    extraction.assert_called_once_with(IDS[0], download=True)
    assert not store.get_message_dict(CookieHandler.WARNING)


@pytest.mark.django_db
def test_listing_does_not_clear_the_bot_warning():
    from common.src.runtime import RuntimeStore

    store = RuntimeStore()
    store.set_message("cookie", COOKIE)
    CookieHandler.warn("bot")
    wrapper = YtWrap({"skip_download": True, "extract_flat": True}, CONFIG)
    listing = {"_type": "playlist", "id": CHANNEL, "entries": []}
    with patch.object(YoutubeTabIE, "_real_extract", return_value=listing):
        response, error = wrapper.extract(
            f"https://www.youtube.com/channel/{CHANNEL}"
        )
    assert error is None and response["_type"] == "playlist"
    assert store.get_message_dict(CookieHandler.WARNING)
