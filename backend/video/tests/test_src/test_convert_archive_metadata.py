"""Exercise the offline command against synthetic MP4s and the local index."""

import errno
import fcntl
import json
import os
import shutil
import signal
import stat
import subprocess
from datetime import UTC, datetime
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from channel.models import Channel
from common.src.env_settings import EnvironmentSettings
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import DatabaseError
from download.src.thumbnails import ThumbManager
from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm
from PIL import Image
from video.models import Video
from video.src.meta_embed import IndexFromEmbed

CHANNEL = "UC" + "a" * 22
FIRST = "aaaaaaaaaaa"
SECOND = "bbbbbbbbbbb"
CURRENT = "----:media.archive:metadata"
LEGACY = "----:com.tubearchivist:ta"
COMMAND = "convert_archive_metadata"
TOOL = "config.management.commands.convert_archive_metadata"
pytestmark = [
    pytest.mark.django_db,
    pytest.mark.skipif(
        not (shutil.which("ffmpeg") and shutil.which("ffprobe")),
        reason="Generated MP4s require ffmpeg and ffprobe",
    ),
]


@pytest.fixture
def library(tmp_path, monkeypatch):
    media = tmp_path / "media"
    media.mkdir()
    cache = tmp_path / "cache"
    monkeypatch.setattr(EnvironmentSettings, "MEDIA_DIR", str(media))
    monkeypatch.setattr(ThumbManager, "CACHE_DIR", str(cache))
    monkeypatch.setattr(ThumbManager, "VIDEO_DIR", str(cache / "videos"))
    monkeypatch.setattr(
        "common.src.index_generic.YtWrap.extract",
        lambda *_args, **_kwargs: pytest.fail("Unexpected YouTube lookup"),
    )
    subtitles = tmp_path / "captions.srt"
    subtitles.write_text("1\n00:00:00,000 --> 00:00:00,400\nCaption\n")
    chapters = tmp_path / "chapters.txt"
    chapters.write_text(
        ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\n"
        "START=0\nEND=500\ntitle=Start\n"
    )
    sample = tmp_path / "sample.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=size=32x32:rate=4:duration=0.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=0.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=660:duration=0.5",
            "-i",
            str(subtitles),
            "-f",
            "ffmetadata",
            "-i",
            str(chapters),
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-map",
            "3:s",
            "-map_chapters",
            "4",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-c:s",
            "mov_text",
            "-metadata:s:a:1",
            "language=deu",
            "-movflags",
            "+faststart",
            str(sample),
        ],
        check=True,
    )

    def add(video_id=FIRST, *, channel_id=CHANNEL, kind="videos"):
        channel, _ = Channel.objects.get_or_create(
            pk=channel_id, defaults={"name": "Indexed name"}
        )
        relative = f"{channel_id}/{video_id}.mp4"
        row = Video.objects.create(
            pk=video_id,
            channel=channel,
            media_url=relative,
            media_size=1,
            title="Indexed title",
            description="Indexed description",
            video_type=kind,
            tags=["tag"],
            metadata={"category": ["Education"]},
            published=datetime(2025, 10, 5, tzinfo=UTC),
        )
        path = media / relative
        path.parent.mkdir(exist_ok=True)
        shutil.copyfile(sample, path)
        return row, path

    return media, add


def run(channel=CHANNEL, **options):
    stdout = StringIO()
    call_command(
        COMMAND, "--offline", "--channel", channel, stdout=stdout, **options
    )
    return stdout.getvalue()


def packet_hashes(path):
    output = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_packets",
            "-show_streams",
            "-show_chapters",
            "-show_data_hash",
            "SHA256",
            "-show_entries",
            "packet=stream_index,data_hash:stream:chapter",
            "-of",
            "json",
            str(path),
        ],
        text=True,
    )
    data = json.loads(output)
    cover_indexes = {
        item["index"]
        for item in data["streams"]
        if item["disposition"]["attached_pic"]
    }
    return (
        [
            item
            for item in data["streams"]
            if item["index"] not in cover_indexes
        ],
        [
            packet
            for packet in data["packets"]
            if packet["stream_index"] not in cover_indexes
        ],
        data["chapters"],
    )


def legacy_block(row):
    return {
        "video": {
            "youtube_id": row.pk,
            "channel": {"channel_id": row.channel_id},
            "media_url": row.media_url,
        },
    }


@pytest.mark.parametrize("legacy_key", [LEGACY, CURRENT])
def test_converts_only_explicit_channel_and_preserves_tracks(
    library, legacy_key
):
    media, add = library
    row, path = add(kind="shorts")
    other, other_path = add(SECOND, channel_id="UC" + "b" * 22)
    other_bytes = other_path.read_bytes()
    sidecar = path.with_suffix(".en.vtt")
    sidecar.write_text("WEBVTT\n")
    before = packet_hashes(path)
    assert [track["codec_type"] for track in before[0]] == [
        "video",
        "audio",
        "audio",
        "subtitle",
        "data",
    ]
    path.chmod(0o640)
    tags = MP4(path)
    tags[legacy_key] = [MP4FreeForm(json.dumps(legacy_block(row)).encode())]
    tags.save()
    cover = Path(
        ThumbManager(row.pk).vid_thumb_path(absolute=True, create_folder=True)
    )
    Image.new("RGB", (16, 9), "red").save(cover)

    assert "converted 1" in run()

    tags = MP4(path)
    assert LEGACY not in tags
    assert tags["\xa9nam"] == ["Indexed title"]
    assert tags["\xa9ART"] == ["Indexed name"]
    assert tags["\xa9day"] == ["2025-10-05T00:00:00Z"]
    assert tags["desc"] == tags["ldes"] == ["Indexed description"]
    assert bytes(tags["covr"][0]) == cover.read_bytes()
    block = json.loads(tags[CURRENT][0])
    assert block["video_type"] == "shorts"
    assert block["category"] == ["Education"]
    assert block["tags"] == ["tag"]
    for key in (
        "language",
        "channel_handle",
        "format_id",
        "yt_dlp_version",
        "downloaded_at",
    ):
        assert block[key] is None
    restored = IndexFromEmbed(str(path), media_dir=str(media)).read_metadata(
        row.pk, media_url=row.media_url
    )
    assert restored["static"] and restored["video"]["title"] == row.title
    assert packet_hashes(path) == before
    assert stat.S_IMODE(path.stat().st_mode) == 0o640
    assert sidecar.read_text() == "WEBVTT\n"
    row.refresh_from_db()
    other.refresh_from_db()
    assert row.media_size == path.stat().st_size
    assert other.media_size == 1
    assert other_path.read_bytes() == other_bytes


def test_sigterm_stops_at_file_checkpoint_then_rerun_repairs_size(library):
    _, add = library
    row, first = add()
    _, second = add(SECOND, kind="streams")
    original_replace = os.replace

    def stop_after_install(*args, **kwargs):
        original_replace(*args, **kwargs)
        signal.raise_signal(signal.SIGTERM)

    with patch(f"{TOOL}.os.replace", side_effect=stop_after_install):
        assert "stopped" in run()
    assert CURRENT in MP4(first)
    assert CURRENT not in MP4(second)
    row.refresh_from_db()
    assert row.media_size == first.stat().st_size

    # Simulate a crash after rename but before the size reached PostgreSQL.
    Video.objects.filter(pk=row.pk).update(media_size=1)
    old_inode = first.stat().st_ino
    old_bytes = first.read_bytes()
    assert "skipped 1" in run()
    row.refresh_from_db()
    assert row.media_size == first.stat().st_size
    assert first.stat().st_ino == old_inode
    assert first.read_bytes() == old_bytes
    assert json.loads(MP4(second)[CURRENT][0])["video_type"] == "streams"
    assert "covr" not in MP4(second)


def test_full_disk_is_reported_before_copy(library):
    _, add = library
    row, path = add()
    before = path.read_bytes()
    errors = StringIO()
    with (
        patch(
            f"{TOOL}.shutil.disk_usage",
            return_value=SimpleNamespace(free=len(before) - 1),
        ),
        patch(f"{TOOL}.shutil.copyfileobj") as copy,
        pytest.raises(CommandError, match="failed 1"),
    ):
        run(stderr=errors)
    copy.assert_not_called()
    assert FIRST in errors.getvalue()
    assert "space" in errors.getvalue()
    assert list(path.parent.iterdir()) == [path]
    assert path.read_bytes() == before
    row.refresh_from_db()
    assert row.media_size == 1


def test_copy_running_out_of_space_keeps_original(library):
    _, add = library
    row, path = add()
    before = path.read_bytes()

    def fill_disk(source, target, **_kwargs):
        target.write(source.read(64))
        raise OSError(errno.ENOSPC, "No space left on device")

    with (
        patch(f"{TOOL}.shutil.copyfileobj", side_effect=fill_disk),
        pytest.raises(CommandError, match="failed 1"),
    ):
        run(stderr=StringIO())

    assert path.read_bytes() == before
    assert list(path.parent.iterdir()) == [path]
    row.refresh_from_db()
    assert row.media_size == 1


def test_database_failure_after_install_is_reconciled_on_rerun(library):
    _, add = library
    row, path = add()
    with (
        patch("django.db.models.QuerySet.update", side_effect=DatabaseError),
        pytest.raises(CommandError, match="Rerun to reconcile"),
    ):
        run()
    assert CURRENT in MP4(path)
    row.refresh_from_db()
    assert row.media_size == 1
    installed = path.stat()

    assert "skipped 1, repaired size 1" in run()

    assert path.stat().st_ino == installed.st_ino
    row.refresh_from_db()
    assert row.media_size == installed.st_size


def test_second_converter_cannot_write_locked_channel(library):
    _, add = library
    row, path = add()
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(CommandError, match="Cannot lock"):
            run()
    finally:
        os.close(fd)
    assert CURRENT not in MP4(path)
    row.refresh_from_db()
    assert row.media_size == 1


def test_source_replaced_during_staging_is_not_overwritten(library):
    _, add = library
    row, path = add()
    original_copy = shutil.copyfileobj
    replacement = b"Concurrent replacement"

    def replace_after_copy(source, target, **kwargs):
        original_copy(source, target, **kwargs)
        alternate = path.with_suffix(".replacement")
        alternate.write_bytes(replacement)
        alternate.replace(path)

    errors = StringIO()
    with (
        patch(f"{TOOL}.shutil.copyfileobj", side_effect=replace_after_copy),
        pytest.raises(CommandError, match="failed 1"),
    ):
        run(stderr=errors)

    assert "Source MP4 changed" in errors.getvalue()
    assert path.read_bytes() == replacement
    row.refresh_from_db()
    assert row.media_size == 1


def test_preserves_known_index_provenance_and_existing_cover(library):
    _, add = library
    row, path = add()
    provenance = {
        "language": "de",
        "format_id": "137+140",
        "yt_dlp_version": "2025.10.05",
        "channel_handle": "@original",
    }
    Video.objects.filter(pk=row.pk).update(
        metadata=row.metadata | provenance,
        downloaded_at=datetime(2025, 10, 6, tzinfo=UTC),
    )
    cover = Path(
        ThumbManager(row.pk).vid_thumb_path(absolute=True, create_folder=True)
    )
    Image.new("RGB", (16, 9), "red").save(cover)
    tags = MP4(path)
    artwork = cover.read_bytes()
    tags["covr"] = [MP4Cover(artwork)]
    tags.save()
    Image.new("RGB", (16, 9), "blue").save(cover)

    assert "converted 1" in run()

    tags = MP4(path)
    assert tags["covr"] == [artwork]
    block = json.loads(tags[CURRENT][0])
    assert {key: block[key] for key in provenance} == provenance
    assert block["downloaded_at"] == "2025-10-06T00:00:00Z"


@pytest.mark.parametrize("conflicts", [False, True])
def test_current_with_old_duplicate_never_skips_it(library, conflicts):
    _, add = library
    row, path = add()
    run()
    tags = MP4(path)
    current = tags[CURRENT]
    old = legacy_block(row)
    old["video"]["title"] = "Stale title"
    if conflicts:
        old["video"]["youtube_id"] = SECOND
    tags[LEGACY] = [MP4FreeForm(json.dumps(old).encode())]
    tags.save()
    before = path.read_bytes()
    Video.objects.filter(pk=row.pk).update(title="Changed index title")

    if conflicts:
        with pytest.raises(CommandError, match="failed 1"):
            run(stderr=StringIO())
        assert path.read_bytes() == before
    else:
        assert "converted 1, skipped 0" in run()
        tags = MP4(path)
        assert LEGACY not in tags
        assert tags[CURRENT] == current
        assert tags["\xa9nam"] == ["Indexed title"]


@pytest.mark.parametrize("key", [LEGACY, CURRENT])
@pytest.mark.parametrize("invalid", ["identity", "future", "incomplete"])
def test_leaves_conflicting_or_unrecognized_blocks_untouched(
    library, key, invalid
):
    _, add = library
    row, path = add()
    block = legacy_block(row)
    if invalid == "identity":
        block["video"]["youtube_id"] = SECOND
    elif invalid == "future":
        block = {"schema_version": 2, "video_id": row.pk}
    else:
        block = {
            "schema_version": 1,
            "video_id": row.pk,
            "channel_id": row.channel_id,
        }
    tags = MP4(path)
    tags[key] = [MP4FreeForm(json.dumps(block).encode())]
    tags.save()
    before = path.read_bytes()
    errors = StringIO()

    with pytest.raises(CommandError, match="failed 1"):
        run(stderr=errors)

    assert FIRST in errors.getvalue()
    assert path.read_bytes() == before
    row.refresh_from_db()
    assert row.media_size == 1


@pytest.mark.parametrize("failure", ["tags", "block", "packets"])
def test_failed_verification_keeps_original(library, failure):
    _, add = library
    row, path = add()
    original_save = MP4.save
    before = path.read_bytes()

    def corrupt(staged, *args, **kwargs):
        if failure == "tags":
            staged["\xa9nam"] = ["Incorrect title"]
        elif failure == "block":
            staged[CURRENT] = [MP4FreeForm(b'{"schema_version": 1}')]
        original_save(staged, *args, **kwargs)
        if failure == "packets":
            offsets = subprocess.check_output(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-select_streams",
                    "a:1",
                    "-show_packets",
                    "-show_entries",
                    "packet=pos",
                    "-of",
                    "csv=p=0",
                    str(args[0]),
                ],
                text=True,
            )
            with open(args[0], "r+b") as target:
                target.seek(int(offsets.splitlines()[0].split(",")[0]))
                first_byte = target.read(1)
                target.seek(-1, os.SEEK_CUR)
                target.write(bytes([first_byte[0] ^ 1]))

    errors = StringIO()
    with (
        patch.object(MP4, "save", corrupt),
        pytest.raises(CommandError, match="failed 1"),
    ):
        run(stderr=errors)
    assert FIRST in errors.getvalue()
    assert path.read_bytes() == before
    assert list(path.parent.iterdir()) == [path]
    row.refresh_from_db()
    assert row.media_size == 1


@pytest.mark.parametrize("escape", ["row", "file", "channel"])
def test_rejects_escaped_sources(library, tmp_path, escape):
    _, add = library
    row, path = add()
    outside = tmp_path / "outside"
    before = path.read_bytes()
    if escape == "row":
        shutil.copyfile(path, outside)
        Video.objects.filter(pk=row.pk).update(media_url=str(outside))
        target = outside
    elif escape == "file":
        path.rename(outside)
        path.symlink_to(outside)
        target = outside
    else:
        path.parent.rename(outside)
        path.parent.symlink_to(outside, target_is_directory=True)
        target = outside / path.name

    with pytest.raises(CommandError):
        run(stderr=StringIO())
    assert target.read_bytes() == before
    row.refresh_from_db()
    assert row.media_size == 1


@pytest.mark.parametrize("args", [[], ["--offline"], ["--channel", CHANNEL]])
def test_requires_channel_and_explicit_offline_flag(args):
    with pytest.raises(CommandError, match="required"):
        call_command(COMMAND, *args)
