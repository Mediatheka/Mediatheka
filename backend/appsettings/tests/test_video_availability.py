"""Video availability changes only on affirmative YouTube evidence."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest
from appsettings.src.config import AppConfig
from appsettings.src.reindex import Reindex, VideoAvailability
from channel.models import Channel
from common.src.helper import rand_sleep
from task.tasks import check_reindex, check_video_availability
from video.models import Video
from yt_dlp.utils import DownloadError

pytestmark = pytest.mark.django_db


@pytest.fixture
def archived_video():
    channel = Channel.objects.create(id="UC" + "a" * 22)
    return Video.objects.create(
        id="abcdefghijk",
        channel=channel,
        title="Archived title",
        description="Archived description",
        last_refresh=1,
        media_url=f"{channel.pk}/abcdefghijk.mp4",
        metadata={"vid_thumb_url": "https://example.com/thumbnail.jpg"},
    )


@pytest.fixture
def extract_info(monkeypatch):
    extractor = MagicMock()
    monkeypatch.setattr(
        "download.src.yt_dlp_base.YtWrap._extractor", lambda self: extractor
    )
    monkeypatch.setattr("appsettings.src.reindex.rand_sleep", Mock())
    return extractor.extract_info


@pytest.mark.parametrize(
    ("message", "active"),
    [
        ("Private video. Sign in if you've been granted access", False),
        ("This video has been removed by the uploader", False),
        (
            "Video unavailable. This video is no longer available because "
            "the YouTube account associated with this video "
            "has been terminated.",
            False,
        ),
        ("Video unavailable", True),
        ("This video is available to this channel's members only", True),
        ("Sign in to confirm your age", True),
        ("Cookies are no longer valid", True),
        ("This video is not available in your country", True),
        ("HTTP Error 429: Too Many Requests", True),
        ("The read operation timed out", True),
        ("Requested format is not available", True),
        ("Signature extraction failed", True),
        ("HTTP Error 403: https://example.com/Private video", True),
        (None, True),
    ],
)
def test_availability_requires_an_explicit_unavailability_reason(
    archived_video, extract_info, message, active
):
    if message is None:
        extract_info.return_value = None
    else:
        extract_info.side_effect = DownloadError(
            f"ERROR: [youtube] {archived_video.pk}: {message}"
        )

    VideoAvailability().check()
    archived_video.refresh_from_db()
    assert archived_video.active is active
    assert (archived_video.title, archived_video.description) == (
        "Archived title",
        "Archived description",
    )
    assert archived_video.last_refresh == 1
    assert archived_video.availability_checked_at is not None


def test_availability_does_not_apply_another_videos_unavailability(
    archived_video, extract_info
):
    extract_info.side_effect = DownloadError(
        "ERROR: [youtube] differentID: Private video"
    )

    VideoAvailability().check()
    archived_video.refresh_from_db()
    assert archived_video.active is True


def test_availability_preserves_availability_when_the_lookup_aborts(
    archived_video, extract_info
):
    extract_info.side_effect = DownloadError(
        "ERROR: [youtube] abcdefghijk: Temporary failure in name resolution"
    )

    with pytest.raises(ConnectionError, match="lost the internet"):
        VideoAvailability().check()
    archived_video.refresh_from_db()
    assert archived_video.active is True
    assert archived_video.availability_checked_at is None


def test_inactive_checks_are_bounded_and_preserve_archived_metadata(
    archived_video, extract_info, monkeypatch
):
    last_refresh = int(datetime.now(timezone.utc).timestamp())
    Channel.objects.filter(pk=archived_video.channel_id).update(
        last_refresh=last_refresh
    )
    archived_video.active = False
    archived_video.last_refresh = last_refresh
    archived_video.save(update_fields=["active", "last_refresh"])
    older = Video.objects.create(
        id="bcdefghijkl", channel_id=archived_video.channel_id, active=False
    )
    newest = Video.objects.create(
        id="cdefghijklm", channel_id=archived_video.channel_id, active=False
    )
    now = datetime(2026, 11, 30, 12, tzinfo=timezone.utc)
    monkeypatch.setattr("appsettings.src.reindex.timezone.now", lambda: now)
    monkeypatch.setattr(VideoAvailability, "INACTIVE_BATCH_SIZE", 2)
    pause = Mock()
    monkeypatch.setattr("appsettings.src.reindex.rand_sleep", pause)

    def fetch(url):
        youtube_id = url.split("=")[-1]
        if youtube_id == archived_video.pk:
            return {"id": youtube_id, "title": "Changed upstream"}
        if youtube_id == older.pk:
            raise DownloadError(
                f"ERROR: [youtube] {youtube_id}: HTTP Error 429"
            )
        return {"id": "differentID", "title": "Unexpected redirect"}

    extract_info.side_effect = fetch
    task = Mock(name="reindex task")
    task.name = "check_reindex"
    task.request.id = "reindex-availability-test"
    task.is_stopped.return_value = False

    check_reindex(task)
    extract_info.assert_not_called()

    task.name = "check_video_availability"
    check_video_availability(task)
    assert extract_info.call_count == 2
    assert pause.call_count == 2
    archived_video.refresh_from_db()
    older.refresh_from_db()
    newest.refresh_from_db()
    assert archived_video.active is True
    assert archived_video.title == "Archived title"
    assert archived_video.description == "Archived description"
    assert archived_video.last_refresh == last_refresh
    assert archived_video.availability_checked_at == now
    assert older.active is False and older.availability_checked_at == now
    assert newest.availability_checked_at is None

    now += timedelta(days=1)
    check_video_availability(task)
    assert extract_info.call_count == 3
    newest.refresh_from_db()
    assert newest.active is False and newest.availability_checked_at == now

    check_video_availability(task)
    assert extract_info.call_count == 3

    now += timedelta(days=89)
    extract_info.side_effect = lambda url: {"id": url.split("=")[-1]}
    check_video_availability(task)
    assert [
        call.args[0].split("=")[-1] for call in extract_info.call_args_list[3:]
    ] == [archived_video.pk, older.pk]
    archived_video.refresh_from_db()
    assert archived_video.availability_checked_at == now
    assert archived_video.title == "Archived title"
    older.refresh_from_db()
    assert older.active is True and older.availability_checked_at == now


@pytest.mark.parametrize(("interval", "delay"), [(0, 1), (1, 1), (10, 5)])
def test_scheduled_inactive_lookups_are_spaced(
    archived_video, extract_info, monkeypatch, interval, delay
):
    archived_video.active = False
    archived_video.save(update_fields=["active"])
    second = Video.objects.create(
        id="bcdefghijkl", channel_id=archived_video.channel_id, active=False
    )
    monkeypatch.setattr("appsettings.src.reindex.rand_sleep", rand_sleep)
    AppConfig().update_config({"downloads": {"sleep_interval": interval}})
    events = []

    def extract(url):
        events.append(url.split("=")[-1])

    extract_info.side_effect = extract
    monkeypatch.setattr("common.src.helper.sleep", events.append)
    monkeypatch.setattr(
        "common.src.helper.random",
        SimpleNamespace(randrange=lambda start, stop: start),
    )
    VideoAvailability().check()

    assert events[:3] == [archived_video.pk, delay, second.pk]


def test_manual_and_legacy_refresh_jobs_do_not_look_up_videos(
    archived_video, extract_info, monkeypatch
):
    task = Mock()
    task.name = "check_reindex"
    task.request.id = "legacy-refresh"
    task.is_stopped.return_value = False
    refresh_channel = Mock()
    monkeypatch.setattr(Reindex, "_reindex_single_channel", refresh_channel)
    monkeypatch.setattr("appsettings.src.reindex.rand_sleep", Mock())

    check_reindex(
        task,
        {"video": [archived_video.pk], "channel": [archived_video.channel_id]},
        True,
    )
    check_reindex(task, {"video": [archived_video.pk]}, True)
    check_reindex(task, {}, False)

    extract_info.assert_not_called()
    refresh_channel.assert_called_once_with(
        channel_id=archived_video.channel_id
    )


def test_refresh_api_only_queues_channels_and_playlists(archived_video):
    from rest_framework.test import APIClient
    from task.models import JobState
    from user.models import Account

    client = APIClient()
    client.force_authenticate(
        Account.objects.create_superuser("admin", "password")
    )
    url = "/api/refresh/"
    assert client.get(url, {"type": "video"}).status_code == 400
    assert client.post(url, {"video": [archived_video.pk]}).status_code == 400
    assert (
        client.post(
            f"{url}?extract_videos=true",
            {"channel": [archived_video.channel_id]},
        ).status_code
        == 400
    )
    assert not JobState.objects.exists()
    assert (
        client.post(
            url,
            {"channel": [archived_video.channel_id], "playlist": ["PL123"]},
        ).status_code
        == 200
    )
    assert JobState.objects.get().name == "check_reindex"


def test_active_and_inactive_first_checks_get_separate_paced_batches(
    archived_video, extract_info, monkeypatch
):
    second_active = Video.objects.create(
        id="bcdefghijkl", channel_id=archived_video.channel_id
    )
    inactive = Video.objects.create(
        id="cdefghijklm", channel_id=archived_video.channel_id, active=False
    )
    second_inactive = Video.objects.create(
        id="defghijklmn", channel_id=archived_video.channel_id, active=False
    )
    events = []

    def extract(url):
        youtube_id = url.split("=")[-1]
        events.append(youtube_id)
        if youtube_id == archived_video.pk:
            raise DownloadError(
                f"ERROR: [youtube] {youtube_id}: Private video"
            )
        return {"id": youtube_id, "title": "Changed upstream", "duration": 123}

    extract_info.side_effect = extract
    monkeypatch.setattr(VideoAvailability, "ACTIVE_MAX_BATCH_SIZE", 1)
    monkeypatch.setattr(VideoAvailability, "INACTIVE_BATCH_SIZE", 1)
    monkeypatch.setattr(
        "appsettings.src.reindex.rand_sleep",
        lambda _config: events.append("pause"),
    )
    task = Mock()
    task.name = "check_video_availability"
    task.request.id = "availability-worker"
    task.is_stopped.return_value = False
    before = Video.objects.filter(pk=archived_video.pk).values().get()

    assert (
        check_video_availability(task) == "Checked availability for 2 videos."
    )
    assert events == [archived_video.pk, "pause", inactive.pk, "pause"]
    after = Video.objects.filter(pk=archived_video.pk).values().get()
    assert after.pop("availability_checked_at") is not None
    assert after.pop("active") is False
    before.pop("availability_checked_at")
    before.pop("active")
    assert after == before

    check_video_availability(task)
    assert events[4:] == [
        second_active.pk,
        "pause",
        second_inactive.pk,
        "pause",
    ]
    assert check_video_availability(task) is None
    assert len(events) == 8


def test_retired_bulk_embedding_jobs_drain_without_an_api_entry_point():
    from rest_framework.test import APIClient
    from task.jobs import execute
    from task.models import JobState
    from user.models import Account

    client = APIClient()
    client.force_authenticate(
        Account.objects.create_superuser("admin", "password")
    )
    assert client.post("/api/task/by-name/resync_metadata/").status_code == 404

    execute(
        SimpleNamespace(job=SimpleNamespace(id=73)),
        task_name="resync_metadata",
        args=[],
        kwargs={},
    )
    assert JobState.objects.get(task_id="73").status == "REVOKED"
    assert client.get("/api/task/by-name/").data[0]["status"] == "REVOKED"


def test_active_daily_share_at_archive_scale():
    from math import ceil

    active_count = 12069
    batch = VideoAvailability.active_batch_size(active_count)
    assert batch == 162
    assert ceil(active_count / batch) == 75
    assert VideoAvailability.active_batch_size(0) == 0
    assert VideoAvailability.active_batch_size(1_000_000) == 9999
    assert VideoAvailability.INACTIVE_BATCH_SIZE == 10


def test_refresh_updates_channel_playlist_and_video_type_only(
    archived_video, monkeypatch
):
    from playlist.models import Playlist

    channel = archived_video.channel
    playlist = Playlist.objects.create(id="PL" + "a" * 20)
    extract = Mock(
        side_effect=[
            ({"uploader": "Updated channel", "thumbnails": []}, None),
            (
                {
                    "title": "Updated playlist",
                    "channel": "Updated channel",
                    "channel_id": channel.pk,
                    "thumbnails": [],
                    "entries": [
                        {"id": archived_video.pk, "title": "Changed upstream"}
                    ],
                },
                None,
            ),
        ]
    )
    monkeypatch.setattr("common.src.index_generic.YtWrap.extract", extract)
    monkeypatch.setattr(
        "channel.src.index.get_last_channel_videos", Mock(return_value=[])
    )
    monkeypatch.setattr(
        "download.src.thumbnails.ThumbManager.download", Mock()
    )
    full_scan = Mock(
        return_value=[{"id": archived_video.pk, "vid_type": "shorts"}]
    )
    monkeypatch.setattr(
        "appsettings.src.reindex.get_last_channel_videos", full_scan
    )
    monkeypatch.setattr("appsettings.src.reindex.rand_sleep", Mock())

    task = Mock()
    task.name = "check_reindex"
    task.request.id = "refresh-channel-playlist"
    check_reindex(task, {"channel": [channel.pk], "playlist": [playlist.pk]})

    channel.refresh_from_db()
    playlist.refresh_from_db()
    archived_video.refresh_from_db()
    assert channel.name == "Updated channel"
    assert playlist.name == "Updated playlist"
    assert playlist.entries.get().video_id == archived_video.pk
    assert archived_video.video_type == "shorts"
    assert archived_video.title == "Archived title"
    assert archived_video.last_refresh == 1
    assert archived_video.availability_checked_at is None
    assert extract.call_count == 2
    full_scan.assert_called_once()


@pytest.mark.parametrize(
    ("message", "active"),
    [
        ("This channel does not exist.", False),
        ("YouTube said: The playlist does not exist.", False),
        ("This account has been terminated for a violation.", False),
        ("HTTP Error 429: Too Many Requests", True),
        ("Unable to download API page: timed out", True),
        ("This playlist is private", True),
        (None, True),
    ],
)
@pytest.mark.parametrize("kind", ["channel", "playlist"])
def test_failed_channel_and_playlist_lookups_need_a_clear_answer(
    archived_video, extract_info, monkeypatch, kind, message, active
):
    from playlist.models import Playlist

    if kind == "channel":
        item = archived_video.channel
    else:
        item = Playlist.objects.create(id="PL" + "a" * 20, name="Kept")
    if message is None:
        extract_info.return_value = None
    else:
        extract_info.side_effect = DownloadError(
            f"ERROR: [youtube:tab] {item.pk}: {message}"
        )

    handler = Reindex()
    getattr(handler, f"_reindex_single_{kind}")(item.pk)
    before = item.name
    item.refresh_from_db()
    assert item.active is active
    assert item.name == before
    if active:
        # An uncertain item must not block the ones behind it.
        assert item.last_refresh == handler.now


def test_failed_channel_art_keeps_the_existing_images(tmp_path, monkeypatch):
    from download.src.thumbnails import ThumbManager
    from PIL import Image

    monkeypatch.setattr(ThumbManager, "CHANNEL_DIR", str(tmp_path))
    monkeypatch.setattr(ThumbManager, "PLAYLIST_DIR", str(tmp_path))
    monkeypatch.setattr(ThumbManager, "_fetch_image", lambda *_: None)
    manager = ThumbManager("UCart", item_type="channel")
    paths = [
        tmp_path / f"UCart_{kind}.jpg" for kind in ("thumb", "banner", "tvart")
    ]
    playlist = tmp_path / "PLart.jpg"
    for path in (*paths, playlist):
        Image.new("RGB", (16, 9), "red").save(path)
    before = [path.read_bytes() for path in (*paths, playlist)]

    manager.download_channel_art(("", "https://example.com/b", None))
    ThumbManager("PLart", item_type="playlist").download_playlist_thumb(
        "https://example.com/p"
    )
    assert [path.read_bytes() for path in (*paths, playlist)] == before
