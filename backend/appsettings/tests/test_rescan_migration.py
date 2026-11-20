"""Filesystem rescan as migration path: only `<channel>/<video>.mp4` is read.

Real PostgreSQL, real MP4 tags. Mocked: the YouTube boundary (yt-dlp wrapper),
thumbnail download and ffprobe.
"""

import hashlib
import json
import struct
from unittest.mock import patch

import pytest
from appsettings.src.filesystem import Scanner
from channel.models import Channel, ChannelFollow
from common.src.domain import video_data
from common.src.env_settings import EnvironmentSettings
from download.models import Download
from mutagen.mp4 import MP4
from playlist.models import Playlist
from video.models import Video
from video.src.meta_embed import IndexFromEmbed

pytestmark = pytest.mark.django_db(transaction=True)

CHANNEL = "UC" + "a" * 22
EMBED_ID, REMOTE_ID, GONE_ID, BROKEN_ID = (
    "e" * 11,
    "r" * 11,
    "g" * 11,
    "b" * 11,
)


def _box(kind, body=b""):
    return struct.pack(">I4s", 8 + len(body), kind) + body


def _embedded(video_id):
    """wire shape as written by `embed_metadata`, with user config set"""
    return {
        "video": {
            "active": True,
            "category": [],
            "channel": {
                "channel_id": CHANNEL,
                "channel_active": True,
                "channel_last_refresh": "1",
                "channel_name": "Embedded channel",
                "channel_subs": 1,
                "channel_subscribed": True,
                "channel_overwrites": {"rolling_window_size": 3},
                "channel_tabs": ["videos"],
            },
            "date_downloaded": 1,
            "media_size": 1,
            "media_url": f"{CHANNEL}/{video_id}.mp4",
            "player": {"duration": 5, "duration_str": "5s", "watched": True},
            "published": "2026-01-01",
            "stats": {
                "view_count": 1,
                "like_count": 1,
                "dislike_count": 0,
                "average_rating": 0,
            },
            "streams": [],
            "tags": [],
            "title": f"Embedded {video_id}",
            "vid_last_refresh": "1",
            "vid_thumb_url": "https://example.com/t.jpg",
            "vid_type": "videos",
            "youtube_id": video_id,
        },
        "subtitles": None,
        "playlists": None,
        "version": "test",
    }


def _mp4(path, embed=None, *, previous_format=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(_box(b"ftyp", b"isom\0\0\0\0isom") + _box(b"moov"))
    if embed:
        tags = MP4(path)
        # Fixture from a file embedded before the rename.
        namespace, key = (
            ("com.tubearchivist", "ta")
            if previous_format
            else ("media.archive", "metadata")
        )
        tags[f"----:{namespace}:{key}"] = [json.dumps(embed).encode()]
        tags[f"----:{namespace}:channel_banner"] = [b"embedded artwork"]
        tags.save()


def _digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class FakeYtWrap:
    """the YouTube boundary: only `available` ids exist remotely"""

    available: set[str] = set()
    calls: list[str] = []

    def __init__(self, obs, config=False):
        pass

    def extract(self, url):
        FakeYtWrap.calls.append(url)
        if "/channel/" in url and url.count("/") > 4:
            return {"entries": []}, None
        if "/channel/" in url:
            return {
                "id": CHANNEL,
                "uploader": "Remote channel",
                "thumbnails": [],
                "channel_follower_count": 2,
            }, None
        video_id = url.split("v=")[-1]
        if video_id not in FakeYtWrap.available:
            return None, "Video unavailable"
        return {
            "id": video_id,
            "channel_id": CHANNEL,
            "title": f"Remote {video_id}",
            "thumbnail": "https://example.com/t.jpg",
            "upload_date": "20260101",
            "channel": "Remote channel",
        }, None


class FakeTask:
    def __init__(self):
        self.progress = []

    def send_progress(self, message_lines, progress=False, level="info", **_):
        self.progress.append((level, message_lines))


@pytest.fixture
def media(tmp_path, monkeypatch):
    FakeYtWrap.available, FakeYtWrap.calls = set(), []
    root = tmp_path / "media"
    root.mkdir()
    (tmp_path / "cache").mkdir()
    for target in (Scanner, IndexFromEmbed, EnvironmentSettings):
        for name in ("VIDEOS", "VIDEOS_BASE", "MEDIA_DIR"):
            if hasattr(target, name):
                monkeypatch.setattr(target, name, str(root))
    monkeypatch.setattr(IndexFromEmbed, "CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr("appsettings.src.filesystem.rand_sleep", lambda c: 0)
    with (
        patch("common.src.index_generic.YtWrap", FakeYtWrap),
        patch("channel.src.remote_query.YtWrap", FakeYtWrap),
        patch("download.src.thumbnails.ThumbManager.download"),
        patch("download.src.thumbnails.ThumbManager.download_video_thumb"),
        patch("video.src.index.get_duration_sec", return_value=5),
        patch(
            "video.src.index.MediaStreamExtractor.extract_metadata",
            return_value=[],
        ),
        patch(
            "video.src.index.MediaStreamExtractor.get_file_size",
            return_value=1,
        ),
        # rescan must never download, queue or prune
        patch("download.src.rolling_window.reconcile_windows") as rolling,
        patch("download.src.queue.PendingList.parse_url_list") as queue,
        patch("download.src.yt_dlp_handler.VideoDownloader.run_queue") as dl,
    ):
        yield root, (rolling, queue, dl)


def _rescan(**kwargs):
    scanner = Scanner(**kwargs)
    scanner.scan()
    scanner.apply()
    return scanner


def _assert_no_side_effects(guards):
    for guard in guards:
        guard.assert_not_called()
    assert not Download.objects.exists()
    assert not ChannelFollow.objects.exists()
    assert not Channel.objects.filter(subscribed=True).exists()
    assert not Channel.objects.exclude(overrides={}).exists()


def test_embed_only_needs_no_youtube(media):
    root, guards = media
    path = root / CHANNEL / f"{EMBED_ID}.mp4"
    _mp4(path, _embedded(EMBED_ID))

    scanner = _rescan(prefer_local=True, ignore_error=True)

    assert FakeYtWrap.calls == []
    assert scanner.failed == []
    video = Video.objects.get(pk=EMBED_ID)
    assert video.title == f"Embedded {EMBED_ID}"
    assert video.media_url == f"{CHANNEL}/{EMBED_ID}.mp4"
    assert path.exists()
    _assert_no_side_effects(guards)


def test_saved_index_names_and_playlist_artwork_on_rescan(media):
    root, _ = media
    path = root / CHANNEL / f"{EMBED_ID}.mp4"
    embedded = _embedded(EMBED_ID)
    # Previous files could include search index names in serialized metadata.
    embedded["video"]["_index"] = "ta_video"
    embedded["video"]["channel"]["_index"] = "ta_channel"
    ids = ["PL" + "a" * 32, "folder/nested"]
    embedded["video"]["playlist"] = ids
    embedded["playlists"] = [
        {
            "playlist_id": pk,
            "playlist_active": True,
            "playlist_channel": "Channel",
            "playlist_channel_id": CHANNEL,
            "playlist_entries": [],
            "playlist_last_refresh": "1",
            "playlist_name": "Saved list",
            "playlist_sort_order": "top",
            "playlist_subscribed": False,
            "playlist_thumbnail": "https://example.com/cover.jpg",
            "playlist_type": "regular",
            "_index": "ta_playlist",
        }
        for pk in ids
    ]
    _mp4(path, embedded)
    tags = MP4(path)
    for pk in ids:
        tags[f"----:com.tubearchivist:playlist_{pk}"] = [b"cover"]
    tags.save()

    assert _rescan(prefer_local=True, ignore_error=True).failed == []
    cache = root.parent / "cache" / "playlists"
    assert list(cache.iterdir()) == [cache / f"{ids[0]}.jpg"]
    assert (cache / f"{ids[0]}.jpg").read_bytes() == b"cover"
    assert Playlist.objects.get(pk=ids[0]).metadata["_index"] == "playlist"
    assert not Playlist.objects.filter(pk=ids[1]).exists()
    video = Video.objects.get(pk=EMBED_ID)
    assert video.metadata["_index"] == "video"
    assert video.channel.metadata["_index"] == "channel"
    # A database upgraded in place can still hold the previous wire value.
    video.metadata["_index"] = "ta_video"
    video.save(update_fields=["metadata"])
    assert video_data(Video.objects.get(pk=video.pk))["_index"] == "video"


def test_remote_fallback_when_no_embed(media):
    root, guards = media
    path = root / CHANNEL / f"{REMOTE_ID}.mp4"
    _mp4(path)
    FakeYtWrap.available = {REMOTE_ID}
    before = _digest(path)

    scanner = _rescan(prefer_local=True, ignore_error=True)

    assert scanner.failed == []
    assert Video.objects.get(pk=REMOTE_ID).title == f"Remote {REMOTE_ID}"
    assert _digest(path) == before
    _assert_no_side_effects(guards)


def test_embed_fallback_when_gone_on_youtube(media):
    root, guards = media
    _mp4(root / CHANNEL / f"{EMBED_ID}.mp4", _embedded(EMBED_ID))

    scanner = _rescan(prefer_local=False, ignore_error=True)

    assert scanner.failed == []
    assert Video.objects.filter(pk=EMBED_ID).exists()
    _assert_no_side_effects(guards)


def test_unindexable_files_reported_and_untouched(media):
    root, guards = media
    _mp4(root / CHANNEL / f"{EMBED_ID}.mp4", _embedded(EMBED_ID))
    gone = root / CHANNEL / f"{GONE_ID}.mp4"
    _mp4(gone)
    broken = root / CHANNEL / f"{BROKEN_ID}.mp4"
    broken.write_bytes(b"not an mp4")
    before = {p: _digest(p) for p in (gone, broken)}
    task = FakeTask()

    scanner = _rescan(task=task, prefer_local=True, ignore_error=True)

    assert sorted(Video.objects.values_list("pk", flat=True)) == [EMBED_ID]
    failed = dict(scanner.failed)
    assert set(failed) == {
        f"{CHANNEL}/{GONE_ID}.mp4",
        f"{CHANNEL}/{BROKEN_ID}.mp4",
    }
    assert "no embedded metadata" in failed[f"{CHANNEL}/{GONE_ID}.mp4"]
    assert "not available on YouTube" in failed[f"{CHANNEL}/{GONE_ID}.mp4"]
    assert (
        "unreadable embedded metadata" in failed[f"{CHANNEL}/{BROKEN_ID}.mp4"]
    )
    report = scanner.build_message()
    assert report.startswith("2 files could not be indexed, untouched.")
    assert f"{CHANNEL}/{GONE_ID}.mp4" in report
    last_level, last_lines = task.progress[-1]
    assert last_level == "error"
    assert last_lines == report.split("\n")
    assert {p: _digest(p) for p in before} == before
    _assert_no_side_effects(guards)


def test_unindexable_file_stops_run_without_ignore_error(media):
    root, _ = media
    _mp4(root / CHANNEL / f"{GONE_ID}.mp4")

    with pytest.raises(ValueError, match=GONE_ID):
        _rescan(prefer_local=True, ignore_error=False)

    assert (root / CHANNEL / f"{GONE_ID}.mp4").exists()
    assert not Video.objects.exists()


def test_clean_run_reports_nothing_failed(media):
    root, _ = media
    _mp4(root / CHANNEL / f"{EMBED_ID}.mp4", _embedded(EMBED_ID))

    scanner = _rescan(prefer_local=True, ignore_error=True)

    assert scanner.build_message() == "All files indexed."


@pytest.mark.parametrize("previous_format", [True, False])
def test_reads_embedded_metadata_and_artwork(tmp_path, previous_format):
    path = tmp_path / "video.mp4"
    embedded = _embedded(EMBED_ID)
    _mp4(path, embedded, previous_format=previous_format)
    reader = IndexFromEmbed(str(path))
    assert reader._get_embedded() == embedded
    artwork = tmp_path / "banner.jpg"
    reader._restore_art_item(MP4(path), "channel_banner", str(artwork))
    assert artwork.read_bytes() == b"embedded artwork"
