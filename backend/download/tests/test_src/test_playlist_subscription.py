"""Subscribed playlists queue every entry, with no page-size cap (#35)."""

from unittest.mock import patch

import pytest
from channel.models import Channel
from download.models import Download
from download.src.subscriptions import (
    PlaylistSubscription,
    SubscriptionHandler,
)
from playlist.models import Playlist
from rest_framework.test import APIClient
from task.models import JobState
from user.models import Account
from video.models import Video

pytestmark = pytest.mark.django_db

PL = "PL" + "x" * 32
CH = "UC" + "p" * 22
# More entries than the removed playlist_size default of 50.
ENTRIES = [f"vid{index:08d}" for index in range(63)]


class FakeVideo:
    """Full YouTube video lookup without network access."""

    error = None

    def __init__(self, youtube_id):
        self.youtube_meta = {
            "id": youtube_id,
            "title": f"Part {youtube_id}",
            "channel": "Guide Channel",
            "channel_id": CH,
            "duration": 60,
            "upload_date": "20260101",
        }

    def get_from_youtube(self):
        """metadata is already complete"""


class FakePlaylist:
    """Flat YouTube playlist fetch without network access."""

    def __init__(self, youtube_id):
        self.youtube_id = youtube_id
        self.json_data = {"playlist_name": "Beginner's Guide"}
        self.youtube_meta = {
            "channel": "Guide Channel",
            "channel_id": CH,
            "entries": [
                {
                    "id": video_id,
                    "title": f"Part {video_id}",
                    "duration": 60,
                    "upload_date": "20260101",
                    "url": f"https://www.youtube.com/watch?v={video_id}",
                }
                for video_id in ENTRIES
            ],
        }

    def update_playlist(self, skip_on_empty=False):
        return self.json_data

    def change_subscribe(self, new_subscribe_state):
        Playlist.objects.update_or_create(
            pk=self.youtube_id, defaults={"subscribed": new_subscribe_state}
        )
        return self.json_data


@pytest.fixture
def fake_youtube():
    with patch("download.src.queue.YoutubePlaylist", FakePlaylist), patch(
        "download.src.subscriptions.YoutubePlaylist", FakePlaylist
    ), patch("download.src.queue.rand_sleep"), patch(
        "download.src.queue.YoutubeVideo", FakeVideo
    ), patch(
        "download.src.queue.ThumbManager"
    ), patch(
        "download.src.queue.is_shorts", return_value=False
    ):
        yield


def known_entries():
    channel = Channel.objects.create(id=CH, name="Guide Channel")
    Video.objects.create(id=ENTRIES[0], channel=channel, title="archived")
    Download.objects.create(id=ENTRIES[1], channel_id=CH, status="pending")
    Download.objects.create(id=ENTRIES[2], channel_id=CH, status="ignore")


def test_scan_queues_every_entry_beyond_old_cap(fake_youtube):
    Playlist.objects.create(id=PL, subscribed=True)
    known_entries()
    added = PlaylistSubscription().find_missing()
    assert added == 60
    assert set(
        Download.objects.filter(status="pending").values_list("pk", flat=True)
    ) == set(ENTRIES[1:2] + ENTRIES[3:])
    # archived and ignored entries are not re-queued
    assert not Download.objects.filter(pk=ENTRIES[0]).exists()
    assert Download.objects.get(pk=ENTRIES[2]).status == "ignore"


def test_unsubscribed_playlist_is_not_scanned(fake_youtube):
    Playlist.objects.create(id=PL, subscribed=False)
    assert PlaylistSubscription().find_missing() == 0
    assert not Download.objects.exists()


def test_subscribing_queues_the_whole_playlist_at_once(fake_youtube):
    known_entries()
    message = SubscriptionHandler(PL).subscribe(expected_type="playlist")
    assert Playlist.objects.get(pk=PL).subscribed
    assert Download.objects.filter(status="pending").count() == 61
    assert message == "Subscribed to 1 playlist, queued 60 videos."


def test_subscribing_a_channel_reports_nothing_queued():
    with patch("download.src.subscriptions.SubscriptionHandler._subscribe"):
        assert SubscriptionHandler(CH).subscribe("channel") is None


def test_playlist_toggle_starts_queueing_only_when_newly_subscribed():
    Playlist.objects.create(
        id=PL,
        name="Guide",
        subscribed=False,
        metadata={"playlist_thumbnail": "/cache/playlists/guide.jpg"},
    )
    client = APIClient()
    client.force_login(Account.objects.create_superuser("boss", "pw"))

    def subscribe_jobs():
        return JobState.objects.filter(name="subscribe_to").count()

    url = f"/api/playlist/{PL}/"
    response = client.post(url, {"playlist_subscribed": True}, format="json")
    assert response.status_code == 200, response.data
    assert Playlist.objects.get(pk=PL).subscribed
    assert subscribe_jobs() == 1
    client.post(url, {"playlist_subscribed": True}, format="json")
    assert subscribe_jobs() == 1
    client.post(url, {"playlist_subscribed": False}, format="json")
    assert subscribe_jobs() == 1


def window_ignored(video_id, reason="rolling_window"):
    metadata = {"ignore_reason": reason} if reason else {}
    return Download.objects.create(
        id=video_id, channel_id=CH, status="ignore", metadata=metadata
    )


def test_playlist_scan_restores_window_ignores_only(fake_youtube):
    """#34: the window pruned it, the subscribed playlist brings it back."""
    Playlist.objects.create(id=PL, subscribed=True)
    window_ignored(ENTRIES[0])
    window_ignored(ENTRIES[1], reason=None)  # user ignore
    window_ignored(ENTRIES[2], reason="title_filter")
    assert PlaylistSubscription().find_missing() == 61
    restored = Download.objects.get(pk=ENTRIES[0])
    assert restored.status == "pending"
    assert "ignore_reason" not in restored.metadata
    assert Download.objects.get(pk=ENTRIES[1]).status == "ignore"
    assert Download.objects.get(pk=ENTRIES[2]).status == "ignore"


def test_restored_entry_survives_the_window(fake_youtube, monkeypatch):
    from download.src.rolling_window import RollingWindow
    from playlist.models import PlaylistEntry

    channel = Channel.objects.create(
        id=CH, name="Guide Channel", overrides={"rolling_window_size": 1}
    )
    playlist = Playlist.objects.create(id=PL, subscribed=True)
    PlaylistEntry.objects.create(
        playlist=playlist, video_id=ENTRIES[0], position=0
    )
    window_ignored(ENTRIES[0])
    PlaylistSubscription().find_missing()
    # the download finishes: archived, queue row gone
    Download.objects.filter(pk=ENTRIES[0]).delete()
    Video.objects.create(
        id=ENTRIES[0], channel=channel, title="restored", video_type="videos"
    )
    Video.objects.create(
        id="newest00001", channel=channel, title="newest", video_type="videos"
    )
    Download.objects.filter(channel_id=CH).delete()
    monkeypatch.setattr(
        "video.src.index.YoutubeVideo.delete_media_file",
        lambda self: pytest.fail("pruned a subscribed playlist entry"),
    )
    with patch(
        "download.src.rolling_window.get_last_channel_videos",
        return_value=[{"id": "newest00001"}],
    ):
        RollingWindow(CH, {"subscriptions": {"channel_size": 50}}).reconcile()
    assert Video.objects.filter(pk=ENTRIES[0]).exists()


def test_other_queueing_keeps_skipping_window_ignores():
    from common.src.domain import save_download
    from download.src.queue import PendingList

    window_ignored(ENTRIES[0])
    channel_scan = PendingList(youtube_ids=[])
    channel_scan.get_download()
    assert ENTRIES[0] in channel_scan.to_skip
    playlist_scan = PendingList(youtube_ids=[], restore_window_ignores=True)
    playlist_scan.get_download()
    assert ENTRIES[0] not in playlist_scan.to_skip
    # concurrent discovery outside a playlist scan never undoes the ignore
    save_download({"youtube_id": ENTRIES[0], "status": "pending"})
    assert Download.objects.get(pk=ENTRIES[0]).status == "ignore"


def test_manual_status_change_makes_the_ignore_the_users():
    from download.src.queue_interact import PendingInteract

    window_ignored(ENTRIES[0])
    PendingInteract(ENTRIES[0], status="pending").update_status()
    PendingInteract(ENTRIES[0], status="ignore").update_status()
    row = Download.objects.get(pk=ENTRIES[0])
    assert row.status == "ignore"
    assert "ignore_reason" not in row.metadata
