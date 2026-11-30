"""Members-only ignores are retried by subscription scans and manual adds."""

from functools import partial
from unittest.mock import patch

import pytest
from appsettings.src.config import AppConfig
from channel.models import Channel
from common.src.runtime import RuntimeQueue, RuntimeStore
from common.src.urlparser import Parser
from download.models import Download
from download.src.queue import PendingList
from download.src.queue_interact import PendingInteract
from download.src.subscriptions import (
    ChannelSubscription,
    PlaylistSubscription,
)
from download.src.yt_dlp_base import CookieHandler
from rest_framework.test import APIClient
from user.models import Account

pytestmark = pytest.mark.django_db

VIDEO = "members0001"
CHANNEL = "UC" + "a" * 22
URL = f"https://www.youtube.com/watch?v={VIDEO}"
MEMBERS = (None, "This video is available to members only.")
AVAILABLE = (
    {
        "id": VIDEO,
        "title": "Now available",
        "channel": "Channel",
        "channel_id": CHANNEL,
        "width": 1920,
        "height": 1080,
    },
    None,
)
DAY = 24 * 60 * 60


@pytest.fixture
def flat_scans(monkeypatch):
    """Flat adding, as the Downloads page offers it, for a scan's entries."""

    def enable():
        monkeypatch.setattr(
            "download.src.subscriptions.PendingList",
            partial(PendingList, flat=True),
        )

    return enable


@pytest.fixture
def lookup():
    Channel.objects.create(
        id=CHANNEL,
        name="Channel",
        subscribed=True,
        metadata={"channel_tabs": ["videos"]},
    )
    with (
        patch(
            "download.src.queue.get_last_channel_videos",
            return_value=[
                {"id": VIDEO, "title": "Members video", "vid_type": "videos"}
            ],
        ),
        patch("download.src.queue.rand_sleep"),
        patch("download.src.queue.is_shorts", return_value=False),
        patch("download.src.queue.ThumbManager"),
        patch(
            "common.src.index_generic.YtWrap.extract", return_value=MEMBERS
        ) as extract,
    ):
        yield extract


def test_consecutive_scans_lookup_members_only_video_once(lookup):
    for _ in range(2):
        assert ChannelSubscription().find_missing() == 0
    lookup.assert_called_once_with(URL)
    row = Download.objects.get(pk=VIDEO)
    assert row.status == "ignore"
    assert row.metadata["ignore_reason"] == "members_only"
    assert row.channel_id == CHANNEL
    assert row.title == "Members video"
    assert not RuntimeQueue("download:pending").get_all()

    client = APIClient()
    client.force_login(Account.objects.create_superuser("boss", "pw"))
    response = client.get("/api/download/?filter=ignore")
    assert response.status_code == 200
    (item,) = response.data["data"]
    assert item["youtube_id"] == VIDEO
    assert item["ignore_reason"] == "members_only"


@pytest.mark.parametrize("trigger", ["age", "cookie"])
def test_scan_rechecks_members_only_video_and_refreshes_check_time(
    lookup, monkeypatch, trigger
):
    now = 2_000_000_000
    monkeypatch.setattr("download.src.queue.time", lambda: now)
    monkeypatch.setattr("download.src.yt_dlp_base.time", lambda: now)
    assert ChannelSubscription().find_missing() == 0
    checked_at = now
    now += 7 * DAY if trigger == "age" else 1
    assert ChannelSubscription().find_missing() == 0
    lookup.assert_called_once_with(URL)

    if trigger == "cookie":
        CookieHandler(AppConfig().config).set_cookie(
            "# Netscape HTTP Cookie File\n"
        )
    else:
        now += 1
    assert ChannelSubscription().find_missing() == 0
    assert lookup.call_count == 2
    row = Download.objects.get(pk=VIDEO)
    assert row.status == "ignore"
    assert row.metadata["members_checked_at"] > checked_at
    assert ChannelSubscription().find_missing() == 0
    assert lookup.call_count == 2


def test_recovered_video_becomes_pending_once_even_on_flat_scan(
    lookup, flat_scans
):
    assert ChannelSubscription().find_missing() == 0
    config = AppConfig()
    flat_scans()
    assert ChannelSubscription().find_missing() == 0
    CookieHandler(config.config).set_cookie("# Netscape HTTP Cookie File\n")
    lookup.return_value = AVAILABLE

    assert ChannelSubscription().find_missing() == 1
    assert ChannelSubscription().find_missing() == 0
    assert lookup.call_count == 2
    row = Download.objects.get(pk=VIDEO)
    assert row.status == "pending"
    assert row.title == "Now available"
    assert "ignore_reason" not in row.metadata
    assert "members_checked_at" not in row.metadata
    assert RuntimeQueue("download:pending").get_all() == [VIDEO]


def test_revoked_cookie_does_not_trigger_retry(lookup):
    assert ChannelSubscription().find_missing() == 0
    CookieHandler(AppConfig().config).set_cookie(
        "# Netscape HTTP Cookie File\n"
    )
    assert RuntimeStore().get_message_dict("cookie:imported_at")
    CookieHandler.revoke()
    assert not RuntimeStore().get_message_dict("cookie:imported_at")
    assert ChannelSubscription().find_missing() == 0
    lookup.assert_called_once_with(URL)


def test_flat_playlist_distinguishes_rolling_window_and_members_ignores(
    lookup, flat_scans
):
    assert ChannelSubscription().find_missing() == 0
    config = AppConfig()
    flat_scans()
    rolling_id = "rolling0001"
    Download.objects.create(
        id=rolling_id,
        status="ignore",
        metadata={"ignore_reason": "rolling_window"},
    )
    with patch("download.src.queue.YoutubePlaylist") as playlist:
        playlist.return_value.youtube_meta = {
            "channel_id": CHANNEL,
            "channel": "Channel",
            "entries": [
                {"id": video_id, "title": video_id}
                for video_id in (VIDEO, rolling_id, VIDEO)
            ],
        }
        playlist.return_value.json_data = {"playlist_name": "Playlist"}
        playlist_id = "PL" + "a" * 32
        assert PlaylistSubscription().queue([playlist_id]) == 1
        lookup.assert_called_once_with(URL)
        assert Download.objects.get(pk=rolling_id).status == "pending"
        assert Download.objects.get(pk=VIDEO).status == "ignore"

        CookieHandler(config.config).set_cookie(
            "# Netscape HTTP Cookie File\n"
        )
        lookup.return_value = AVAILABLE
        assert PlaylistSubscription().queue([playlist_id]) == 1

    assert lookup.call_count == 2
    assert RuntimeQueue("download:pending").get_all() == [rolling_id, VIDEO]


@pytest.mark.parametrize("reason", ["rolling_window", "title_filter", None])
def test_failed_lookup_preserves_an_existing_ignore(lookup, reason):
    def ignore_during_lookup(url):
        assert url == URL
        Download.objects.create(
            id=VIDEO, status="ignore", metadata={"ignore_reason": reason}
        )
        return MEMBERS

    lookup.side_effect = ignore_during_lookup
    assert ChannelSubscription().find_missing() == 0
    row = Download.objects.get(pk=VIDEO)
    assert row.status == "ignore"
    assert row.metadata == {"ignore_reason": reason}


@pytest.mark.parametrize("force", [False, True])
def test_explicit_video_add_rechecks_recent_members_only_ignore(lookup, force):
    assert ChannelSubscription().find_missing() == 0
    entries = Parser(URL).parse()
    assert PendingList(youtube_ids=entries, force=force).parse_url_list() == 0
    assert lookup.call_count == 2
    assert Download.objects.get(pk=VIDEO).title == "Members video"

    lookup.return_value = AVAILABLE
    assert PendingList(youtube_ids=entries, force=force).parse_url_list() == 1
    assert lookup.call_count == 3
    assert Download.objects.get(pk=VIDEO).status == "pending"


@pytest.mark.parametrize("existing", [False, True])
def test_user_ignore_survives_a_members_only_failure(lookup, existing):
    if existing:
        assert ChannelSubscription().find_missing() == 0
    pending = PendingList(youtube_ids=Parser(URL).parse())
    pending.parse_url_list(status="ignore")
    row = Download.objects.get(pk=VIDEO)
    assert row.status == "ignore"
    assert "ignore_reason" not in row.metadata
    assert "members_checked_at" not in row.metadata
    assert not RuntimeQueue("download:pending").get_all()

    lookup.reset_mock()
    CookieHandler(pending.config).set_cookie("# Netscape HTTP Cookie File\n")
    lookup.return_value = AVAILABLE
    assert ChannelSubscription().find_missing() == 0
    lookup.assert_not_called()


@pytest.mark.parametrize(
    "intervening", ["leased", "finished", "user", "title"]
)
def test_stale_members_recovery_does_not_touch_a_changed_row(
    lookup, intervening
):
    assert ChannelSubscription().find_missing() == 0
    CookieHandler(AppConfig().config).set_cookie(
        "# Netscape HTTP Cookie File\n"
    )
    queue = RuntimeQueue("download:pending")

    def change_row(url):
        assert url == URL
        if intervening in {"leased", "finished"}:
            PendingInteract(VIDEO, "priority").update_status()
            assert queue.get_next()[0] == VIDEO
            if intervening == "finished":
                assert queue.ack(VIDEO)
                Download.objects.filter(pk=VIDEO).delete()
        else:
            PendingInteract(VIDEO, "ignore").update_status()
            if intervening == "title":
                Download.objects.filter(pk=VIDEO).update(
                    metadata={"ignore_reason": "title_filter"}
                )
        return AVAILABLE

    lookup.side_effect = change_row
    assert ChannelSubscription().find_missing() == 0
    if intervening == "finished":
        assert not Download.objects.filter(pk=VIDEO).exists()
    else:
        row = Download.objects.get(pk=VIDEO)
        if intervening == "leased":
            assert row.status == "pending"
            assert row.metadata["auto_start"] is True
            assert queue.renew(VIDEO)
        else:
            assert row.status == "ignore"
            assert row.metadata.get("ignore_reason") == (
                "title_filter" if intervening == "title" else None
            )
    assert queue.get_all() == ([VIDEO] if intervening == "leased" else [])


@pytest.mark.parametrize("trigger", ["age", "cookie"])
def test_playlist_uses_members_cooldown_for_rolling_window_ignores(
    lookup, monkeypatch, trigger, flat_scans
):
    now = 2_000_000_000
    monkeypatch.setattr("download.src.queue.time", lambda: now)
    monkeypatch.setattr("download.src.yt_dlp_base.time", lambda: now)
    Download.objects.create(
        pk=VIDEO, status="ignore", metadata={"ignore_reason": "rolling_window"}
    )
    playlist_id = "PL" + "a" * 32
    with patch("download.src.queue.YoutubePlaylist") as playlist:
        playlist.return_value.youtube_meta = {
            "entries": [{"id": VIDEO, "title": "Members video"}],
        }
        playlist.return_value.json_data = {"playlist_name": "Playlist"}
        assert PlaylistSubscription().queue([playlist_id]) == 0
        assert Download.objects.get(pk=VIDEO).metadata == {
            "ignore_reason": "rolling_window",
            "members_checked_at": now,
        }
        assert PlaylistSubscription().queue([playlist_id]) == 0
        lookup.assert_called_once_with(URL)

        now += 1
        config = AppConfig()
        flat_scans()
        if trigger == "cookie":
            CookieHandler(config.config).set_cookie(
                "# Netscape HTTP Cookie File\n"
            )
        else:
            now += 7 * DAY
        lookup.return_value = AVAILABLE
        assert PlaylistSubscription().queue([playlist_id]) == 1

    assert lookup.call_count == 2
    row = Download.objects.get(pk=VIDEO)
    assert row.status == "pending"
    assert "ignore_reason" not in row.metadata
    assert "members_checked_at" not in row.metadata


def test_bare_members_only_row_uses_video_id_as_title(lookup):
    assert PendingList(youtube_ids=Parser(VIDEO).parse()).parse_url_list() == 0
    row = Download.objects.get(pk=VIDEO)
    assert row.title == VIDEO
    assert row.channel_id == ""
