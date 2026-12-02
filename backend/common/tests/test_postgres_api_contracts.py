"""PostgreSQL read API and aggregate contracts."""

from datetime import date, datetime, time, timedelta
from datetime import timezone as dt_timezone

import pytest
from channel.models import Channel, ChannelFollow
from common.src.domain import download_data
from django.utils import timezone
from download.models import Download
from playlist.models import Playlist, PlaylistEntry
from rest_framework.test import APIClient
from stats.src.aggs import DownloadHist
from stats.src.aggs import Video as VideoStats
from user.models import Account, UserSettings
from video.models import Video
from video.src.query_building import QueryBuilder

pytestmark = pytest.mark.django_db


def _video(channel, key, title, published, streams=None, video_type="videos"):
    return Video.objects.create(
        id=key,
        channel=channel,
        title=title,
        published=datetime.combine(
            date.fromisoformat(published), datetime.min.time(), dt_timezone.utc
        ),
        video_type=video_type,
        metadata={"streams": streams or []},
        downloaded_at=datetime(2026, 10, 26, tzinfo=dt_timezone.utc),
        media_size=100,
        duration=60,
    )


def test_video_queryset_filters_and_stream_height_matches_any_stream():
    channel = Channel.objects.create(id="api-channel", name="API Channel")
    a = _video(
        channel,
        "api-a",
        "A",
        "2024-01-01",
        [{"height": 720}, {"height": 1080}],
    )
    _video(channel, "api-b", "B", "2025-01-01", [{"height": 480}], "shorts")
    assert list(
        QueryBuilder(
            user_id=1, channel="api-channel", height=1080
        ).build_query()
    ) == [a]
    assert list(
        QueryBuilder(user_id=1, type="shorts", sort="published", order="desc")
        .build_query()
        .values_list("pk", flat=True)
    ) == ["api-b"]


def test_custom_playlist_keeps_entry_order_and_unavailable_entries():
    channel = Channel.objects.create(id="order-channel", name="Order Channel")
    first = _video(channel, "order-first", "First", "2024-01-01")
    last = _video(channel, "order-last", "Last", "2024-01-01")
    playlist = Playlist.objects.create(
        id="order-playlist", name="Ordered", playlist_type="custom"
    )
    PlaylistEntry.objects.create(
        playlist=playlist,
        video_id="not-downloaded",
        position=0,
        title="Unavailable",
    )
    PlaylistEntry.objects.create(
        playlist=playlist, video_id=last.pk, position=1, title="Last"
    )
    PlaylistEntry.objects.create(
        playlist=playlist, video_id=first.pk, position=2, title="First"
    )
    ids = list(
        QueryBuilder(user_id=1, playlist=playlist.pk)
        .build_query()
        .values_list("pk", flat=True)
    )
    assert ids == [last.pk, first.pk]
    assert [
        entry.video_id for entry in playlist.entries.order_by("position")
    ] == [
        "not-downloaded",
        last.pk,
        first.pk,
    ]


def _admin():
    from user.models import Account

    return Account.objects.create_superuser("stats-admin", "password")


def test_native_stats_group_and_timezone_day_buckets():
    channel = Channel.objects.create(id="stats-channel", name="Stats Channel")
    day = timezone.localdate() - timedelta(days=1)
    video = _video(channel, "stats-video", "Stats", day.isoformat())
    # Noon in the active timezone keeps the bucket stable across DST.
    video.downloaded_at = timezone.make_aware(
        datetime.combine(day, time(12)), timezone.get_current_timezone()
    )
    video.save(update_fields=["downloaded_at"])
    admin = _admin()
    # admins browse only followed channels (#26)
    ChannelFollow.objects.create(account=admin, channel=channel)
    stats = VideoStats(admin).process()
    assert stats["doc_count"] == 1
    assert stats["type_videos"]["doc_count"] == 1
    history = DownloadHist(admin).process()
    assert {row["date"] for row in history} == {day.isoformat()}
    assert history[0]["count"] == 1


def test_video_and_channel_detail_apis_present_media_urls():
    account = Account.objects.create_superuser("api-reader", "password")
    channel = Channel.objects.create(
        id="U" + "a" * 22,
        name="API Channel",
        metadata={"channel_thumb_url": "remote", "channel_subs": 400},
    )
    video = Video.objects.create(
        id="abcdefghijk",
        channel=channel,
        title="API Video",
        published="2026-10-25T00:00:00+00:00",
        media_url="API Video.mp4",
        metadata={
            "streams": [],
            "category": [],
            "player": {"duration": 60, "average_rating": 4.5},
            "stats": {"view_count": 12, "like_count": 3},
        },
    )
    ChannelFollow.objects.create(account=account, channel=channel)
    client = APIClient()
    client.force_authenticate(account)
    video_response = client.get(f"/api/video/{video.pk}/")
    assert video_response.status_code == 200
    assert "stats" not in video_response.data
    assert "channel_subs" not in video_response.data["channel"]
    assert "average_rating" not in video_response.data["player"]
    videos_response = client.get("/api/video/")
    assert videos_response.status_code == 200
    assert "stats" not in videos_response.data["data"][0]
    assert video_response.data["media_url"] == "/media/stream/API%20Video.mp4"
    assert (
        video_response.data["vid_thumb_url"]
        == f"/media/thumb/video/{video.pk}.jpg"
    )
    channel_response = client.get(f"/api/channel/{channel.pk}/")
    assert channel_response.status_code == 200
    assert "channel_subs" not in channel_response.data
    assert (
        channel_response.data["channel_thumb_url"]
        == f"/media/thumb/channel/{channel.pk}/thumb.jpg"
    )
    search_response = client.get("/api/search/", {"query": channel.pk})
    assert search_response.status_code == 200
    channel_result = search_response.data["results"]["channel_results"][0]
    assert channel_result["channel_id"] == channel.pk
    assert "channel_subs" not in channel_result
    video_search = client.get("/api/search/", {"query": video.pk})
    assert video_search.status_code == 200
    video_result = video_search.data["results"]["video_results"][0]
    assert video_result["youtube_id"] == video.pk
    assert "stats" not in video_result
    assert "channel_subs" not in video_result["channel"]


@pytest.mark.parametrize("obsolete_sort", ["views", "likes"])
def test_saved_statistics_sort_falls_back_to_publication_defaults(
    obsolete_sort,
):
    account = Account.objects.create_user("reader", "password")
    UserSettings.objects.create(
        account=account,
        values={
            "sort_by": obsolete_sort,
            "sort_order": "asc",
            "page_size": 15,
        },
    )
    client = APIClient()
    client.force_authenticate(account)

    response = client.get("/api/user/me/")
    assert response.status_code == 200
    assert response.data["sort_by"] == "published"
    assert response.data["sort_order"] == "desc"
    assert response.data["page_size"] == 15
    assert (
        client.post(
            "/api/user/me/", {"sort_by": obsolete_sort}, format="json"
        ).status_code
        == 400
    )
    assert (
        client.get("/api/video/", {"sort": obsolete_sort}).status_code == 400
    )


def test_download_status_queryset_and_wire_representation():
    Download.objects.create(
        id="queued-id",
        channel_id="channel",
        title="Queue entry",
        status="pending",
        video_type="videos",
    )
    Download.objects.create(
        id="ignored-id",
        channel_id="channel",
        title="Ignored entry",
        status="ignore",
        video_type="shorts",
    )
    assert list(
        Download.objects.filter(status="pending").values_list("pk", flat=True)
    ) == ["queued-id"]
    assert (
        download_data(Download.objects.get(pk="ignored-id"))["status"]
        == "ignore"
    )


def test_download_channel_aggregation_omits_unknown_channels():
    Download.objects.create(pk="unknown-id", status="ignore")
    Download.objects.create(
        pk="known-id",
        channel_id="known-channel",
        status="ignore",
        metadata={"channel_name": "Known channel"},
    )
    client = APIClient()
    client.force_authenticate(Account.objects.create_superuser("boss", "pw"))
    response = client.get("/api/download/aggs/?filter=ignore")
    assert response.status_code == 200
    assert [bucket["key"] for bucket in response.data["buckets"]] == [
        ["Known channel", "known-channel"]
    ]
