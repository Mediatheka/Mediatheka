"""Real PostgreSQL persistence and relationship contracts."""

from datetime import datetime, timezone

import pytest
from common.src.domain import (
    _date,
    channel_data,
    download_data,
    playlist_data,
    save_channel,
    save_download,
    save_playlist,
    save_video,
    video_data,
)
from django.db import connection
from django.db.models.deletion import ProtectedError
from download.models import Download
from playlist.models import PlaylistEntry
from user.models import Account
from video.models import Video

pytestmark = pytest.mark.django_db


def test_date_accepts_legacy_epoch_strings_and_iso():
    epoch = datetime(2025, 2, 24, 7, 31, 10, tzinfo=timezone.utc)
    assert _date("1740382270") == epoch
    assert _date(" 1740382270 ") == epoch
    assert _date(1740382270) == epoch
    assert _date("2025-02-24T07:31:10+00:00") == epoch
    assert _date("2025-02-24T07:31:10") == epoch
    assert _date(None) is None


def test_native_relationships_and_representations():
    assert connection.vendor == "postgresql"
    channel = save_channel(
        {
            "channel_id": "channel",
            "channel_name": "Name",
            "channel_overwrites": {"rolling_window_size": 5},
        }
    )
    video = save_video(
        {
            "youtube_id": "video",
            "channel": channel_data(channel),
            "title": "Example",
            "published": "2026-01-02",
            "player": {"watched": True, "duration": 60},
            "tags": ["example"],
        }
    )
    playlist = save_playlist(
        {
            "playlist_id": "playlist",
            "playlist_entries": [
                {"youtube_id": "unavailable", "title": "Unavailable"},
                {"youtube_id": "video", "title": "Example"},
            ],
        }
    )
    assert "channel" not in video.metadata
    assert "playlist" not in video.metadata
    assert video_data(video)["playlist"] == ["playlist"]
    # per-account state is overlaid by views; the stored wire starts unwatched
    assert video_data(video)["player"]["watched"] is False
    assert [
        entry["downloaded"]
        for entry in playlist_data(playlist)["playlist_entries"]
    ] == [False, True]
    with pytest.raises(ProtectedError):
        channel.delete()
    Video.objects.filter(pk=video.pk).delete()
    assert PlaylistEntry.objects.filter(video_id="video").exists()
    assert [
        entry["downloaded"]
        for entry in playlist_data(playlist)["playlist_entries"]
    ] == [False, False]


def test_custom_playlist_null_channel_fields_round_trip_as_api_strings():
    playlist = save_playlist(
        {
            "playlist_id": "custom-null-channel",
            "playlist_name": "Custom",
            "playlist_channel": None,
            "playlist_channel_id": None,
            "playlist_type": "custom",
            "playlist_entries": [],
        }
    )
    data = playlist_data(playlist)
    assert data["playlist_channel"] == ""
    assert data["playlist_channel_id"] == ""


def test_optional_upstream_descriptions_preserve_null():
    channel = save_channel({"channel_id": "null", "channel_description": None})
    assert channel_data(channel)["channel_description"] is None
    video = save_video(
        {
            "youtube_id": "null-video",
            "channel": channel_data(channel),
            "description": None,
        }
    )
    assert video_data(video)["description"] is None
    playlist = save_playlist(
        {"playlist_id": "null-playlist", "playlist_description": None}
    )
    assert playlist_data(playlist)["playlist_description"] is None


def test_downloads_do_not_require_archive():
    queued = save_download(
        {
            "youtube_id": "not-archived",
            "channel_id": "not-archived",
            "status": "ignore",
            "title": "Ignored",
        }
    )
    assert download_data(queued)["status"] == "ignore"
    assert not Video.objects.exists()
    refreshed = save_download(
        {
            "youtube_id": "not-archived",
            "status": "pending",
            "title": "Remote refresh",
        }
    )
    assert refreshed.status == "ignore"
    assert refreshed.title == "Ignored"


def test_refresh_preserves_explicit_watched_state_and_channel_overrides():
    channel = save_channel(
        {
            "channel_id": "refresh",
            "channel_name": "Before",
            "channel_overwrites": {"rolling_window_size": 7},
        }
    )
    original = save_video(
        {
            "youtube_id": "refresh-video",
            "channel": channel_data(channel),
            "title": "Before",
            "player": {"watched": True, "watched_date": 123, "duration": 10},
        }
    )
    data = video_data(original)
    data["title"] = "After"
    refreshed = save_video(data)
    assert not hasattr(refreshed, "watched")
    assert refreshed.channel.overrides == {"rolling_window_size": 7}


def test_save_video_discards_retired_stats_from_legacy_metadata():
    channel = save_channel({"channel_id": "legacy-stats", "channel_subs": 900})
    assert "channel_subs" not in channel.metadata
    video = save_video(
        {
            "youtube_id": "legacy-video",
            "channel": channel_data(channel),
            "player": {"duration": 60, "average_rating": 4.5, "play_count": 5},
            "stats": {
                "view_count": 12,
                "like_count": 3,
                "dislike_count": 2,
                "average_rating": 4.5,
            },
        }
    )
    video.refresh_from_db()
    assert "stats" not in video.metadata
    assert video.metadata["player"] == {"play_count": 5}
    assert "stats" not in video_data(video)


def test_download_queue_discards_upstream_statistics_on_read_and_write():
    old_metadata = {
        "stats": {"view_count": 12, "like_count": 3},
        "channel_subs": 900,
        "view_count": 12,
        "auto_start": True,
    }
    queued = Download.objects.create(id="legacy-queue", metadata=old_metadata)
    data = download_data(queued)
    assert old_metadata.keys() - data.keys() == {
        "stats",
        "channel_subs",
        "view_count",
    }
    queued = save_download(data | old_metadata)
    assert queued.metadata == {"auto_start": True}


def test_authentication_uses_postgresql():
    account = Account.objects.create_user("native", "password")
    assert Account.objects.get(pk=account.pk).check_password("password")
