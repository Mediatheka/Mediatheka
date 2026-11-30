"""Video availability changes only on affirmative YouTube evidence."""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest
from appsettings.src.config import AppConfig
from appsettings.src.reindex import Reindex
from channel.models import Channel
from task.tasks import check_reindex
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
def test_refresh_requires_an_explicit_unavailability_reason(
    archived_video, extract_info, message, active
):
    if message is None:
        extract_info.return_value = None
    else:
        extract_info.side_effect = DownloadError(
            f"ERROR: [youtube] {archived_video.pk}: {message}"
        )

    assert Reindex().reindex_single_video(archived_video.pk) is None
    archived_video.refresh_from_db()
    assert archived_video.active is active
    assert (archived_video.title, archived_video.description) == (
        "Archived title",
        "Archived description",
    )
    assert archived_video.last_refresh == 1
    assert (archived_video.availability_checked_at is None) is active


def test_refresh_does_not_apply_another_videos_unavailability(
    archived_video, extract_info
):
    extract_info.side_effect = DownloadError(
        "ERROR: [youtube] differentID: Private video"
    )

    assert Reindex().reindex_single_video(archived_video.pk) is None
    archived_video.refresh_from_db()
    assert archived_video.active is True


def test_refresh_preserves_availability_when_the_lookup_aborts(
    archived_video, extract_info
):
    extract_info.side_effect = DownloadError(
        "ERROR: [youtube] abcdefghijk: Temporary failure in name resolution"
    )

    with pytest.raises(ConnectionError, match="lost the internet"):
        Reindex().reindex_single_video(archived_video.pk)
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
    monkeypatch.setattr(Reindex, "INACTIVE_BATCH_SIZE", 2)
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

    check_reindex(task, scheduled=True)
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
    check_reindex(task, scheduled=True)
    assert extract_info.call_count == 3
    newest.refresh_from_db()
    assert newest.active is False and newest.availability_checked_at == now

    check_reindex(task, scheduled=True)
    assert extract_info.call_count == 3

    now += timedelta(days=89)
    extract_info.side_effect = lambda url: {"id": url.split("=")[-1]}
    check_reindex(task, scheduled=True)
    assert extract_info.call_count == 4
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
    Reindex().reindex_all(recheck_inactive=True)

    assert events[:3] == [archived_video.pk, delay, second.pk]
