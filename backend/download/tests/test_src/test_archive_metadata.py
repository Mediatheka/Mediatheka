"""Exercise the archive boundary with generated, stream-copyable MP4s."""

import errno
import json
import os
import shutil
import subprocess
from io import BytesIO
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
import requests
from appsettings.src.config import AppConfig
from appsettings.src.manual import ImportFolderScanner, ManualImport
from channel.models import Channel
from common.src.env_settings import EnvironmentSettings
from common.src.runtime import RuntimeQueue
from download.models import Download
from download.src.queue_interact import PendingInteract
from download.src.thumbnails import ThumbManager
from download.src.yt_dlp_handler import VideoDownloader
from mutagen.mp4 import MP4, MP4Cover
from PIL import Image
from playlist.models import Playlist, PlaylistEntry
from rest_framework.test import APIClient
from user.models import Account
from video.models import SubtitleFragment, Video, VideoWatch
from yt_dlp.version import __version__

pytestmark = [
    pytest.mark.django_db,
    pytest.mark.skipif(
        not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
        reason="ffmpeg and ffprobe are required for generated MP4s",
    ),
]
VIDEO_ID = "abcdefghijk"
CHANNEL_ID = "UC" + "a" * 22
TAG = "----:media.archive:metadata"


def stream_hashes(path):
    return subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-map",
            "0:V",
            "-map",
            "0:a",
            "-c",
            "copy",
            "-f",
            "streamhash",
            "-",
        ],
        text=True,
    )


@pytest.fixture
def archive(tmp_path, monkeypatch, request):
    cache = tmp_path / "cache"
    media = tmp_path / "media"
    (cache / "download").mkdir(parents=True)
    media.mkdir()
    for target in (EnvironmentSettings, VideoDownloader):
        monkeypatch.setattr(target, "CACHE_DIR", str(cache))
        monkeypatch.setattr(target, "MEDIA_DIR", str(media))
    monkeypatch.setattr(ThumbManager, "CACHE_DIR", str(cache))
    monkeypatch.setattr(ThumbManager, "VIDEO_DIR", str(cache / "videos"))
    monkeypatch.setattr(
        "video.src.meta_embed.IndexFromEmbed.CACHE_DIR", str(cache)
    )
    AppConfig().update_config(
        {
            "downloads": {
                "add_metadata": False,
                "subtitle": False,
                "integrate_sponsorblock": False,
            }
        }
    )
    Channel.objects.create(id=CHANNEL_ID, name="Indexed name")
    source = cache / "download" / f"{VIDEO_ID}.mp4"
    audio = []
    if getattr(request, "param", None) != "video-only":
        audio = ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"]
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=size=32x32:rate=10:duration=1",
            *audio,
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            str(source),
        ],
        check=True,
    )
    cover = Path(
        ThumbManager(VIDEO_ID).vid_thumb_path(
            absolute=True,
            create_folder=True,
        )
    )
    Image.new("RGB", (16, 9), "red").save(cover)
    if getattr(request, "param", None) != "real-thumbnail":
        monkeypatch.setattr(ThumbManager, "download_video_thumb", Mock())
    metadata = {
        "id": VIDEO_ID,
        "title": "Archived title",
        "channel_id": CHANNEL_ID,
        "channel": "Original channel",
        "uploader_id": "@original",
        "description": "Archived description",
        "timestamp": 1767225601,
        "format_id": "137+140",
        "language": "en",
        "thumbnail": "https://example.com/thumb.jpg",
        "tags": ["tag"],
        "categories": ["Education"],
        "view_count": 100,
        "like_count": 4,
        "channel_follower_count": 19,
        "chapters": [
            {"start_time": 0, "end_time": 0.5, "title": "Start = #1"},
            {"start_time": 0.5, "end_time": 1, "title": "End; part 2"},
        ],
    }
    monkeypatch.setattr(
        "download.src.yt_dlp_handler.YtWrap.download",
        lambda self, identifier: (True, metadata),
    )
    remote_extract = Mock(side_effect=AssertionError("Second extraction"))
    monkeypatch.setattr(
        "common.src.index_generic.YtWrap.extract", remote_extract
    )
    monkeypatch.setattr(VideoDownloader, "_finish_run", Mock())
    return source, media / CHANNEL_ID / source.name, cover, metadata


def queue_video():
    Download.objects.create(id=VIDEO_ID, channel_id=CHANNEL_ID)
    RuntimeQueue("download:pending").add(VIDEO_ID)


@pytest.mark.parametrize("force", [False, True])
def test_download_archives_static_metadata(archive, force, monkeypatch):
    source, destination, cover, metadata = archive
    AppConfig().update_config({"downloads": {"integrate_sponsorblock": True}})
    sponsor_lookup = Mock(side_effect=AssertionError("Unexpected HTTP lookup"))
    monkeypatch.setattr(requests, "get", sponsor_lookup)
    hashes = stream_hashes(source)
    if force:
        destination.parent.mkdir()
        destination.write_bytes(b"old archive")
        archived = Video.objects.create(
            id=VIDEO_ID,
            channel_id=CHANNEL_ID,
            title="Old title",
            media_url=f"{CHANNEL_ID}/{source.name}",
        )
        PlaylistEntry.objects.create(
            playlist=Playlist.objects.create(id="PL123"),
            video_id=archived.pk,
            position=1,
        )
        VideoWatch.objects.create(
            account=Account.objects.create_user("viewer", "test"),
            video=archived,
            watched_at=1,
        )
    queue_video()

    assert VideoDownloader().run_queue() == (1, 0)
    sponsor_lookup.assert_not_called()

    tags = MP4(destination)
    assert tags["\xa9nam"] == [metadata["title"]]
    assert tags["\xa9ART"] == [metadata["channel"]]
    assert tags["\xa9day"] == ["2026-01-01T00:00:01Z"]
    assert tags["desc"] == tags["ldes"] == [metadata["description"]]
    assert bytes(tags["covr"][0]) == cover.read_bytes()
    block = json.loads(tags[TAG][0])
    assert block == {
        "schema_version": 1,
        "video_id": VIDEO_ID,
        "video_url": f"https://www.youtube.com/watch?v={VIDEO_ID}",
        "channel_id": CHANNEL_ID,
        "channel_name": "Original channel",
        "channel_handle": "@original",
        "published": "2026-01-01T00:00:01Z",
        "tags": ["tag"],
        "category": ["Education"],
        "language": "en",
        "video_type": "videos",
        "downloaded_at": block["downloaded_at"],
        "format_id": "137+140",
        "yt_dlp_version": __version__,
    }
    assert block["downloaded_at"].endswith("Z")
    assert stream_hashes(destination) == hashes
    content = destination.read_bytes()
    assert content.index(b"moov") < content.index(b"mdat")
    chapters = json.loads(
        subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_chapters",
                "-of",
                "json",
                str(destination),
            ]
        )
    )["chapters"]
    assert [
        (c["start_time"], c["end_time"], c["tags"]["title"]) for c in chapters
    ] == [
        ("0.000000", "0.500000", "Start = #1"),
        ("0.500000", "1.000000", "End; part 2"),
    ]
    video = Video.objects.get(pk=VIDEO_ID)
    assert video.media_size == destination.stat().st_size
    assert "sponsorblock" not in video.metadata
    assert "stats" not in video.metadata
    assert "channel_subs" not in video.channel.metadata
    if force:
        assert PlaylistEntry.objects.filter(
            playlist_id="PL123", video_id=video.pk
        ).exists()
        assert video.watches.filter(watched_at=1).exists()
    assert not source.exists()
    assert not Download.objects.filter(pk=VIDEO_ID).exists()


@pytest.mark.parametrize("source", ["user", "auto"])
def test_download_saves_selected_subtitles_and_reports_failures(
    archive, monkeypatch, source
):
    _, destination, _, metadata = archive
    AppConfig().update_config(
        {
            "downloads": {
                "subtitle": "en,de,fr,es,ja,nl",
                "subtitle_source": source,
                "subtitle_index": True,
            }
        }
    )
    existing = destination.with_suffix(".es.vtt")
    existing.parent.mkdir()
    existing.write_text("WEBVTT\n\nExisting subtitle\n", encoding="utf-8")

    def track(lang, ext="json3"):
        return [
            {
                "ext": ext,
                "name": lang,
                "url": f"https://example.com/{lang}",
            }
        ]

    metadata["subtitles"] = {
        lang: track(lang) for lang in ("en", "de", "fr", "es", "it")
    }
    metadata["subtitles"]["en"] = track("en", "vtt")
    metadata["subtitles"]["fr"] = track("fr", "vtt")
    metadata["automatic_captions"] = {
        "en": track("auto-en"),
        "ja": track("ja"),
    }
    requests = []
    english_vtt = (
        "WEBVTT\n\nNOTE Comment\n\nintro\n"
        "00:00.000 --> 00:00.500 align:start\n<c>Subtitle &amp; timing</c>\n"
    )

    def fetch_text(self, url):
        lang = url.rsplit("/", 1)[-1]
        requests.append(lang)
        if lang == "en":
            return english_vtt, None
        if lang == "de" and requests.count("de") == 1:
            raise ConnectionError("interrupted")
        if lang == "fr":
            if requests.count("fr") == 1:
                return None, "timed out"
            return "WEBVTT\n\n00:00.000 --> 00:00.500\n   \n", None

        return (
            json.dumps(
                {
                    "events": [
                        {
                            "tStartMs": 0,
                            "dDurationMs": 500,
                            "segs": [{"utf8": f"Subtitle {lang}"}],
                        }
                    ]
                }
            ),
            None,
        )

    monkeypatch.setattr("video.src.subtitle.YtWrap.fetch_text", fetch_text)
    monkeypatch.setattr("video.src.subtitle.rand_sleep", lambda config: None)
    queue_video()

    assert VideoDownloader().run_queue() == (1, 0)
    assert destination.is_file()
    assert not Download.objects.filter(pk=VIDEO_ID).exists()
    expected = {"en": "user", "de": "user"}
    if source == "auto":
        expected["ja"] = "auto"
    assert requests == ["en", "de", "de", "fr", "fr"] + (
        ["ja"] if source == "auto" else []
    )
    for lang in expected:
        vtt = destination.with_suffix(f".{lang}.vtt").read_text(
            encoding="utf-8"
        )
        assert vtt.startswith("WEBVTT\n")
        if lang == "en":
            assert vtt == english_vtt
        else:
            assert f"00:00:00.000 --> 00:00:00.500\nSubtitle {lang}" in vtt
    assert existing.read_text(encoding="utf-8") == (
        "WEBVTT\n\nExisting subtitle\n"
    )
    assert not destination.with_suffix(".fr.vtt").exists()
    assert (
        dict(
            SubtitleFragment.objects.filter(video_id=VIDEO_ID).values_list(
                "language", "source"
            )
        )
        == expected
    )
    english = SubtitleFragment.objects.get(video_id=VIDEO_ID, language="en")
    assert (english.start, english.end, english.text) == (
        0,
        0.5,
        "Subtitle & timing",
    )

    client = APIClient()
    client.force_authenticate(
        Account.objects.create_superuser("reader", "test")
    )
    response = client.get(f"/api/video/{VIDEO_ID}/")
    assert response.status_code == 200
    assert response.data["subtitle_failures"] == ["fr"]
    assert {
        track["lang"]: track["source"] for track in response.data["subtitles"]
    } == {**expected, "es": "user"}


@pytest.mark.parametrize("force", [False, True])
def test_download_retry_indexes_sidecar_left_by_failed_mp4_publish(
    archive, monkeypatch, force
):
    _, destination, _, metadata = archive
    AppConfig().update_config(
        {"downloads": {"subtitle": "en", "subtitle_index": True}}
    )
    metadata["subtitles"] = {
        "en": [
            {
                "ext": "json3",
                "name": "English",
                "url": "https://example.com/en",
            }
        ]
    }
    fetch = Mock(
        return_value=(
            '{"events":[{"tStartMs":0,"dDurationMs":500,'
            '"segs":[{"utf8":"Archived subtitle"}]}]}',
            None,
        )
    )
    monkeypatch.setattr("video.src.subtitle.YtWrap.fetch_text", fetch)
    monkeypatch.setattr("video.src.subtitle.rand_sleep", lambda config: None)
    if force:
        destination.parent.mkdir()
        destination.write_bytes(b"previous MP4")
        video = Video.objects.create(
            id=VIDEO_ID, channel_id=CHANNEL_ID, title="Previous video"
        )
        SubtitleFragment.objects.create(
            video=video,
            language="en",
            source="user",
            position=1,
            start=0,
            end=1,
            text="Previous subtitle",
        )
    replace = os.replace

    def fail_mp4_publish(src, dest):
        if Path(dest) == destination:
            raise OSError(errno.ENOSPC, "No space left on device")
        return replace(src, dest)

    queue_video()
    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", fail_mp4_publish)
        assert VideoDownloader().run_queue() == (0, 1)

    fragments = SubtitleFragment.objects.filter(video_id=VIDEO_ID)
    if force:
        assert destination.read_bytes() == b"previous MP4"
        assert fragments.get().text == "Previous subtitle"
    else:
        assert not destination.exists()
        assert not Video.objects.filter(pk=VIDEO_ID).exists()
        assert not fragments.exists()
    sidecar = destination.with_suffix(".en.vtt")
    saved = sidecar.read_bytes()
    stat = sidecar.stat()

    PendingInteract(status="pending").update_bulk(None, None, "clear_error")
    assert VideoDownloader().run_queue() == (1, 0)
    assert destination.is_file()
    assert sidecar.read_bytes() == saved
    assert sidecar.stat().st_ino == stat.st_ino
    assert sidecar.stat().st_mtime_ns == stat.st_mtime_ns
    fetch.assert_called_once()
    fragment = fragments.get(language="en")
    assert (fragment.source, fragment.start, fragment.end, fragment.text) == (
        "user",
        0,
        0.5,
        "Archived subtitle",
    )


@pytest.mark.parametrize("force", [False, True])
def test_invalid_mp4_remains_pending_with_an_error(archive, force):
    source, destination, _, metadata = archive
    metadata.pop("chapters")
    source.write_bytes(b"invalid MP4")
    if force:
        destination.parent.mkdir()
        destination.write_bytes(b"old archive")
        Video.objects.create(
            id=VIDEO_ID,
            channel_id=CHANNEL_ID,
            title="Old title",
            media_url=f"{CHANNEL_ID}/{source.name}",
        )
    queue_video()

    assert VideoDownloader().run_queue() == (0, 1)

    assert source.read_bytes() == b"invalid MP4"
    row = Download.objects.get(pk=VIDEO_ID)
    assert row.status == "pending"
    assert "metadata" in row.metadata["message"].lower()
    if force:
        assert destination.read_bytes() == b"old archive"
        assert Video.objects.get(pk=VIDEO_ID).title == "Old title"
    else:
        assert not destination.exists()
        assert not Video.objects.filter(pk=VIDEO_ID).exists()


def test_manual_import_writes_the_archive_block(archive, monkeypatch):
    source, destination, cover, metadata = archive
    sidecar = source.with_suffix(".info.json")
    sidecar.write_text(
        json.dumps(
            {
                **metadata,
                "live_status": "was_live",
                "_version": {"version": "2026.8.19"},
            }
        )
    )
    monkeypatch.setattr(
        "common.src.index_generic.YtWrap.extract",
        Mock(return_value=(False, "")),
    )
    ManualImport(
        {
            "video_id": VIDEO_ID,
            "media": str(source),
            "thumb": str(cover),
            "metadata": str(sidecar),
            "subtitle": [],
        },
        AppConfig().config,
        ignore_error=False,
    ).run()

    tags = MP4(destination)
    block = json.loads(tags[TAG][0])
    assert block["video_id"] == VIDEO_ID
    assert block["video_type"] == "streams"
    assert block["format_id"] == "137+140"
    assert block["yt_dlp_version"] == "2026.8.19"
    assert "covr" in tags
    assert (
        Video.objects.get(pk=VIDEO_ID).media_size == destination.stat().st_size
    )


@pytest.mark.parametrize(
    "archive,stream_types",
    [("audio-video", {"video", "audio"}), ("video-only", {"video"})],
    indirect=["archive"],
)
def test_manual_reimport_prefers_mp4_and_indexes_local_subtitle(
    archive, monkeypatch, stream_types
):
    AppConfig().update_config({"downloads": {"subtitle_index": True}})
    source, destination, cover, metadata = archive
    initial = {
        "video_id": VIDEO_ID,
        "media": str(source),
        "thumb": str(cover),
        "metadata": str(source.with_suffix(".info.json")),
        "subtitle": [],
    }
    source.with_suffix(".info.json").write_text(json.dumps(metadata))
    ManualImport(initial, AppConfig().config, ignore_error=False).run()
    before = destination.read_bytes()
    source = source.parent / "clip.mp4"
    source.write_bytes(before)
    sidecar = source.with_suffix(".pt-BR.vtt")
    subtitle = b"WEBVTT\n\n00:00.000 --> 00:00.800\nLocal line\n"
    sidecar.write_bytes(subtitle)
    source.with_suffix(".info.json").write_text(
        json.dumps({**metadata, "id": "x" * 11, "title": "Sidecar title"})
    )
    youtube = Mock(side_effect=AssertionError("Unexpected YouTube lookup"))
    monkeypatch.setattr("common.src.index_generic.YtWrap.extract", youtube)
    monkeypatch.setattr(ImportFolderScanner, "IMPORT_DIR", str(source.parent))

    def read_tags(path):
        mp4 = MP4(path)
        mp4.info.length = 0
        return mp4

    monkeypatch.setattr("video.src.meta_embed.MP4", read_tags)
    with patch(
        "video.src.media_streams.subprocess.run", wraps=subprocess.run
    ) as probe:
        ImportFolderScanner().scan()
    probe.assert_called_once()
    assert probe.call_args.args[0][0] == "ffprobe"
    youtube.assert_not_called()
    video = Video.objects.get(pk=VIDEO_ID)
    assert video.duration == 1
    assert {
        stream["type"] for stream in video.metadata["streams"]
    } == stream_types
    assert video.title == metadata["title"]
    assert video.subtitle_fragments.get().text == "Local line"
    assert cover.is_file()
    assert destination.read_bytes() == before
    assert destination.with_suffix(".pt-BR.vtt").read_bytes() == subtitle


def test_cover_write_failure_preserves_the_complete_cached_input(archive):
    source, destination, cover, _ = archive
    original = source.read_bytes()
    cover.unlink()
    queue_video()

    assert VideoDownloader().run_queue() == (0, 1)

    assert source.read_bytes() == original
    assert not destination.exists()
    assert not Video.objects.filter(pk=VIDEO_ID).exists()
    assert "thumbnail" in Download.objects.get(pk=VIDEO_ID).metadata["message"]


def make_legacy_import(source, destination, monkeypatch):
    legacy = {
        "youtube_id": VIDEO_ID,
        "channel": {
            "channel_id": CHANNEL_ID,
            "channel_name": "Legacy channel",
            "channel_active": True,
            "channel_subs": 1,
            "channel_subscribed": False,
            "channel_last_refresh": "1",
            "channel_tabs": ["videos"],
        },
        "title": "Legacy title",
        "media_url": f"{CHANNEL_ID}/{source.name}",
        "active": True,
        "category": [],
        "date_downloaded": 1,
        "media_size": 1,
        "published": "2026-01-01",
        "tags": [],
        "player": {"duration": 1, "duration_str": "1s", "watched": False},
        "stats": {"like_count": 0, "view_count": 0},
        "streams": [],
        "vid_last_refresh": "1",
        "vid_thumb_url": "https://example.com/old",
        "vid_type": "videos",
    }
    tagged = MP4(source)
    tagged[TAG] = [json.dumps({"video": legacy}).encode()]
    tagged.save()
    monkeypatch.setattr(
        "video.src.meta_embed.IndexFromEmbed.VIDEOS_BASE",
        str(destination.parent.parent),
    )


def simulate_full_archive(monkeypatch, source, destination, force):
    real_replace = os.replace
    real_rename = os.rename
    real_copy = shutil.copyfile

    def cross_device(move):
        def wrapped(src, dst, *args, **kwargs):
            if source.parent in Path(src).parents and Path(dst) == destination:
                raise OSError(errno.EXDEV, "Cross-device link")
            return move(src, dst, *args, **kwargs)

        return wrapped

    def partial_copy(src, dst, *args, **kwargs):
        if destination.parent in Path(dst).parents:
            assert Path(dst) != destination
            if force:
                assert destination.read_bytes() == b"old archive"
            else:
                assert not destination.exists()
            Path(dst).write_bytes(b"partial file")
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_copy(src, dst, *args, **kwargs)

    monkeypatch.setattr(os, "replace", cross_device(real_replace))
    monkeypatch.setattr(os, "rename", cross_device(real_rename))
    monkeypatch.setattr(shutil, "copyfile", partial_copy)
    return real_copy


@pytest.mark.parametrize("import_kind", ["download", "sidecar", "legacy"])
@pytest.mark.parametrize("force", [False, True])
def test_cross_device_copy_failure_keeps_archive_and_index(
    archive, monkeypatch, import_kind, force
):
    source, destination, cover, metadata = archive
    sidecar = source.with_suffix(".info.json")
    sidecar.write_text(json.dumps(metadata))
    if import_kind == "legacy":
        make_legacy_import(source, destination, monkeypatch)
    original = source.read_bytes()
    if force:
        destination.parent.mkdir()
        destination.write_bytes(b"old archive")
        Video.objects.create(
            id=VIDEO_ID,
            channel_id=CHANNEL_ID,
            title="Old title",
            media_url=f"{CHANNEL_ID}/{source.name}",
            media_size=11,
        )

    real_copy = simulate_full_archive(monkeypatch, source, destination, force)
    queue_video()

    if import_kind != "download":
        importer = ManualImport(
            {
                "video_id": VIDEO_ID,
                "media": str(source),
                "thumb": str(cover),
                "metadata": str(sidecar),
                "subtitle": [],
            },
            AppConfig().config,
            ignore_error=False,
        )
        with pytest.raises(ValueError, match="publish MP4"):
            importer.run()
    else:
        assert VideoDownloader().run_queue() == (0, 1)

    row = Download.objects.get(pk=VIDEO_ID)
    assert row.status == "pending"
    assert "publish MP4" in row.metadata["message"]
    assert stream_hashes(source)
    if force:
        assert destination.read_bytes() == b"old archive"
        video = Video.objects.get(pk=VIDEO_ID)
        assert (video.title, video.media_size) == ("Old title", 11)
    else:
        assert not destination.exists()
        assert not Video.objects.filter(pk=VIDEO_ID).exists()
    assert list(destination.parent.iterdir()) == (
        [destination] if force else []
    )
    if import_kind == "legacy":
        assert source.read_bytes() == original
        monkeypatch.setattr(shutil, "copyfile", real_copy)
        importer.run()
        assert json.loads(MP4(destination)[TAG][0])["schema_version"] == 1
        assert not source.exists()


@pytest.mark.parametrize(
    "field,value",
    [
        ("channel_id", "../outside"),
        ("channel_id", "/tmp/outside"),
        ("youtube_id", "../outside"),
        ("youtube_id", "zyxwvutsrqp"),
        ("media_url", "../../outside.mp4"),
    ],
)
def test_legacy_import_rejects_path_ids_before_restore(
    archive, monkeypatch, field, value
):
    from video.src.meta_embed import IndexFromEmbed

    source, _, cover, _ = archive
    legacy = {
        "youtube_id": VIDEO_ID,
        "channel": {"channel_id": CHANNEL_ID},
        "media_url": f"{CHANNEL_ID}/{source.name}",
    }
    if field == "channel_id":
        legacy["channel"][field] = value
    else:
        legacy[field] = value
    tagged = MP4(source)
    tagged[TAG] = [json.dumps({"video": legacy}).encode()]
    tagged.save()
    before = source.read_bytes()
    restore = Mock(side_effect=AssertionError("Attempted to restore metadata"))
    monkeypatch.setattr(IndexFromEmbed, "index_channel", restore)

    with pytest.raises(ValueError, match="legacy archive path"):
        ManualImport(
            {
                "video_id": VIDEO_ID,
                "media": str(source),
                "thumb": str(cover),
                "metadata": False,
                "subtitle": [],
            },
            AppConfig().config,
            ignore_error=False,
        ).run()

    restore.assert_not_called()
    assert source.read_bytes() == before


@pytest.mark.parametrize(
    "case",
    ["relative-channel", "absolute-channel", "different-video", "symlink"],
)
def test_invalid_manual_sidecar_rejected_before_side_effects(
    archive, monkeypatch, tmp_path, case
):
    from video.src.index import YoutubeVideo

    source, destination, cover, metadata = archive
    outside = tmp_path / "outside"
    outside.mkdir()
    if case == "relative-channel":
        metadata["channel_id"] = "../outside"
    elif case == "absolute-channel":
        metadata["channel_id"] = str(outside)
    elif case == "different-video":
        metadata["id"] = "zyxwvutsrqp"
    else:
        destination.parent.symlink_to(outside, target_is_directory=True)

    sidecar = source.with_suffix(".info.json")
    sidecar.write_text(json.dumps(metadata))
    original = source.read_bytes()
    channel = Mock(side_effect=AssertionError("Attempted to build channel"))
    monkeypatch.setattr(YoutubeVideo, "_add_channel", channel)
    thumbnail = ThumbManager.download_video_thumb

    with pytest.raises(ValueError, match="Invalid manual import"):
        ManualImport(
            {
                "video_id": VIDEO_ID,
                "media": str(source),
                "thumb": str(cover),
                "metadata": str(sidecar),
                "subtitle": [],
            },
            AppConfig().config,
            ignore_error=False,
        ).run()

    channel.assert_not_called()
    thumbnail.assert_not_called()
    assert source.read_bytes() == original
    assert not Video.objects.filter(pk=VIDEO_ID).exists()
    assert list(outside.iterdir()) == []


@pytest.fixture
def thumbnail_timeout(archive, tmp_path, monkeypatch):
    fallback = tmp_path / "static" / "img" / "default-video-thumb.jpg"
    fallback.parent.mkdir(parents=True)
    Image.new("RGB", (32, 24), "gray").save(fallback)
    monkeypatch.setattr(EnvironmentSettings, "APP_DIR", str(tmp_path))
    monkeypatch.setattr("download.src.thumbnails.sleep", Mock())
    fetch = Mock(side_effect=requests.Timeout())
    monkeypatch.setattr("download.src.thumbnails.requests.get", fetch)
    return fetch


@pytest.mark.parametrize("archive", ["real-thumbnail"], indirect=True)
@pytest.mark.parametrize("cached", ["missing", "placeholder", "corrupt"])
def test_thumbnail_timeout_with_no_real_cover_keeps_download_pending(
    archive, thumbnail_timeout, cached
):
    source, destination, cover, _ = archive
    original = source.read_bytes()
    if cached == "missing":
        cover.unlink()
    elif cached == "placeholder":
        ThumbManager(VIDEO_ID).download_video_thumb(None)
    else:
        cover.write_bytes(b"corrupt thumbnail")

    queue_video()
    assert VideoDownloader().run_queue() == (0, 1)

    thumbnail_timeout.assert_called()
    item = Download.objects.get(pk=VIDEO_ID)
    assert item.status == "pending"
    assert "thumbnail" in item.metadata["message"].lower()
    assert source.read_bytes() == original
    assert not destination.exists()
    assert not Video.objects.filter(pk=VIDEO_ID).exists()


@pytest.mark.parametrize("archive", ["real-thumbnail"], indirect=True)
def test_thumbnail_timeout_keeps_valid_forced_download_cover(
    archive, thumbnail_timeout
):
    source, destination, cover, _ = archive
    original_cover = cover.read_bytes()
    destination.parent.mkdir()
    destination.write_bytes(b"old archive")
    Video.objects.create(
        id=VIDEO_ID,
        channel_id=CHANNEL_ID,
        media_url=f"{CHANNEL_ID}/{source.name}",
    )

    queue_video()
    assert VideoDownloader().run_queue() == (1, 0)

    thumbnail_timeout.assert_called()
    assert cover.read_bytes() == original_cover
    assert bytes(MP4(destination)["covr"][0]) == original_cover
    assert not Download.objects.filter(pk=VIDEO_ID).exists()


@pytest.mark.parametrize("archive", ["real-thumbnail"], indirect=True)
def test_download_embeds_a_successfully_decoded_thumbnail(
    archive, thumbnail_timeout
):
    _, destination, cover, _ = archive
    cover.unlink()
    image = BytesIO()
    Image.new("RGB", (32, 18), "blue").save(image, format="PNG")
    thumbnail_timeout.side_effect = None
    thumbnail_timeout.return_value = Mock(
        __enter__=Mock(return_value=Mock(ok=True, content=image.getvalue())),
        __exit__=Mock(return_value=False),
    )

    queue_video()
    assert VideoDownloader().run_queue() == (1, 0)

    embedded = MP4(destination)["covr"][0]
    assert bytes(embedded) == cover.read_bytes()
    assert embedded.imageformat == MP4Cover.FORMAT_JPEG
    with Image.open(BytesIO(embedded)) as decoded:
        assert decoded.size == (32, 18)
        assert decoded.getpixel((0, 0))[2] > 240


@pytest.mark.parametrize("image_format", ["PNG", "WEBP", "corrupt"])
def test_manual_cover_uses_decoded_image_format(
    archive, tmp_path, image_format
):
    source, destination, _, metadata = archive
    original = source.read_bytes()
    sidecar = source.with_suffix(".info.json")
    sidecar.write_text(json.dumps(metadata))
    thumb = tmp_path / "cover.jpg"
    if image_format == "corrupt":
        thumb.write_bytes(b"\x89PNG\r\n\x1a\ninvalid")
    else:
        Image.new("RGB", (16, 9), "green").save(thumb, format=image_format)
    importer = ManualImport(
        {
            "video_id": VIDEO_ID,
            "media": str(source),
            "thumb": str(thumb),
            "metadata": str(sidecar),
            "subtitle": [],
        },
        AppConfig().config,
        ignore_error=False,
    )

    if image_format == "corrupt":
        queue_video()
        with pytest.raises(ValueError, match="thumbnail"):
            importer.run()
        assert (
            "thumbnail"
            in Download.objects.get(pk=VIDEO_ID).metadata["message"]
        )
        assert not destination.exists()
        assert not Video.objects.filter(pk=VIDEO_ID).exists()
        assert source.read_bytes() == original
        assert thumb.exists()
        return

    importer.run()

    embedded = MP4(destination)["covr"][0]
    with Image.open(BytesIO(embedded)) as decoded:
        decoded.load()
        assert decoded.format == ("PNG" if image_format == "PNG" else "JPEG")
    assert embedded.imageformat == (
        MP4Cover.FORMAT_PNG if image_format == "PNG" else MP4Cover.FORMAT_JPEG
    )
