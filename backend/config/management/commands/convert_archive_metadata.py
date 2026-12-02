"""Convert one channel's archived MP4s while its writers are paused."""

import errno
import fcntl
import os
import re
import shutil
import signal
import stat
import subprocess
from collections import Counter, defaultdict
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile

from common.src.env_settings import EnvironmentSettings
from django.core.management.base import BaseCommand, CommandError
from django.db import DatabaseError
from download.src.thumbnails import ThumbManager
from mutagen import MutagenError
from mutagen.mp4 import MP4
from video.models import Video
from video.src.archive_metadata import (
    ARCHIVE_TAG,
    LEGACY_ARCHIVE_TAG,
    ArchiveCoverError,
    read_archive_cover,
    validate_import_destination,
    write_archive_tags,
)
from video.src.constants import VideoTypeEnum
from video.src.meta_embed import IndexFromEmbed


@contextmanager
def stop_at_checkpoint():
    """Let a file finish, including the size update, before stopping."""
    stopped = False

    def request_stop(_signum, _frame):
        nonlocal stopped
        stopped = True

    previous = {
        signum: signal.signal(signum, request_stop)
        for signum in (signal.SIGINT, signal.SIGTERM)
    }
    try:
        yield lambda: stopped
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


@contextmanager
def channel_directory(directory):
    """Hold the actual channel directory and exclude another conversion."""
    try:
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError as err:
        raise CommandError(
            f"Cannot open archive channel directory: {err}"
        ) from err
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as err:
            raise CommandError(
                f"Cannot lock archive channel directory: {err}"
            ) from err
        yield fd
    finally:
        os.close(fd)


def stream_signature(path, *, added_cover=False):
    """Compare every probed track and chapter, excluding physical offsets."""
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-f",
        "mov",
        "-enable_drefs",
        "0",
        "-show_packets",
        "-show_streams",
        "-show_chapters",
        "-show_data_hash",
        "SHA256",
        "-show_entries",
        "packet=stream_index,pts,dts,duration,size,flags,data_hash"
        ":stream:chapter",
        "-of",
        "compact",
        str(path),
    ]
    packets = defaultdict(sha256)
    streams = []
    chapters = []
    # Stream packet fingerprints to avoid keeping a whole video's packet list.
    with TemporaryFile() as errors, subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=errors,
        start_new_session=True,
    ) as probe:
        for line in probe.stdout:
            if line.startswith(b"packet|"):
                index = int(
                    line.split(b"|", 2)[1].removeprefix(b"stream_index=")
                )
                packets[index].update(line)
            elif line.startswith(b"stream|"):
                streams.append(line)
            elif line.startswith(b"chapter|"):
                chapters.append(line)
        if (
            probe.wait()
            or os.fstat(errors.fileno()).st_size
            or not streams
            or not packets
        ):
            raise ValueError("Could not verify MP4 streams and chapters")
    if added_cover:
        cover = streams.pop()
        if b"disposition:attached_pic=1" not in cover.rstrip().split(b"|"):
            raise ValueError("Expected an appended cover image stream")
        index = int(cover.split(b"|", 2)[1].removeprefix(b"index="))
        packets.pop(index, None)
    return (
        streams,
        chapters,
        {index: digest.digest() for index, digest in packets.items()},
    )


def archive_data(row):
    """Use only values retained by the index and leave missing fields unset."""
    return {
        "youtube_id": row.pk,
        "channel": {
            "channel_id": row.channel_id,
            "channel_name": row.channel.name,
        },
        "title": row.title,
        "description": row.description,
        "published": row.published.isoformat() if row.published else None,
        "date_downloaded": (
            row.downloaded_at.isoformat() if row.downloaded_at else None
        ),
        "tags": row.tags,
        "category": row.metadata.get("category"),
        "vid_type": row.video_type,
    }


def known_text(data, key):
    value = data.get(key)
    if isinstance(value, str):
        return value.strip() or None
    return None


def converted_tags(staged, row, cover):
    metadata = row.metadata
    if not isinstance(metadata, dict):
        raise ValueError("Invalid indexed video metadata")
    provenance = {
        "language": known_text(metadata, "language"),
        "format_id": known_text(metadata, "format_id"),
        "uploader_id": known_text(metadata, "channel_handle")
        or known_text(metadata, "uploader_id"),
    }
    return write_archive_tags(
        staged,
        archive_data(row),
        provenance,
        ytdlp_version=known_text(metadata, "yt_dlp_version"),
        cover=cover,
    )


def canonicalize_current_tags(staged, original, key):
    """Remove a duplicate without replacing the already archived snapshot."""
    mp4 = MP4(staged)
    mp4[ARCHIVE_TAG] = original[key]
    del mp4[LEGACY_ARCHIVE_TAG]
    mp4.save()
    return {
        tag: original.get(tag)
        for tag in ("\xa9nam", "\xa9ART", "\xa9day", "desc", "ldes", "covr")
    } | {ARCHIVE_TAG: original[key]}


def validate_current_tags(mp4, block):
    """Check the reader fields and standard tags for a v1 archive."""
    if (
        not isinstance(block.get("channel_name"), str)
        or block.get("video_type") not in VideoTypeEnum.values_known()
    ):
        raise ValueError("Incomplete v1 archive block")
    if (
        block.get("video_url")
        != f"https://www.youtube.com/watch?v={block['video_id']}"
    ):
        raise ValueError("Conflicting video URL in v1 archive block")
    for key in ("tags", "category"):
        if not isinstance(block.get(key), list) or any(
            not isinstance(value, str) for value in block[key]
        ):
            raise ValueError(f"Invalid v1 archive {key}")
    for key in ("published", "downloaded_at"):
        if block.get(key) is not None:
            datetime.fromisoformat(block[key])
    required = {
        "\xa9ART": [block["channel_name"]],
        "desc": mp4.get("ldes"),
    }
    if block.get("published") is not None:
        required["\xa9day"] = [block["published"]]
    if (
        not mp4.get("\xa9nam")
        or not mp4.get("ldes")
        or any(mp4.get(key) != value for key, value in required.items())
    ):
        raise ValueError("Incomplete or inconsistent v1 archive tags")


def cached_cover(video_id):
    path = ThumbManager(video_id).vid_thumb_path(absolute=True)
    try:
        return read_archive_cover(path, require_real_cover=True)
    except ArchiveCoverError:
        return None


def same_source(before, after):
    # Reading the source can advance atime.
    return (
        os.path.samestat(before, after)
        and before.st_size == after.st_size
        and before.st_mtime_ns == after.st_mtime_ns
        and before.st_ctime_ns == after.st_ctime_ns
    )


def unchanged(path, directory_fd, source):
    """Detect a replaced channel or source before installing the copy."""
    if not os.path.samestat(path.parent.lstat(), os.fstat(directory_fd)):
        raise ValueError("Archive channel directory changed")
    if not same_source(path.lstat(), source):
        raise ValueError("Source MP4 changed during conversion")


def stage_and_install(path, directory_fd, row, reader, source, current):
    existing_cover = reader.mp4.get("covr")
    cover = None if current or existing_cover else cached_cover(row.pk)
    needed = source.st_size + (len(cover) if cover is not None else 0)
    if shutil.disk_usage(path.parent).free < needed:
        raise OSError(
            errno.ENOSPC, "Insufficient free space for a staged copy"
        )
    original_streams = stream_signature(path)

    with TemporaryDirectory(
        dir=path.parent, prefix=".archive-convert-", ignore_cleanup_errors=True
    ) as stage:
        staged = Path(stage) / path.name
        source_fd = os.open(
            path.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
            dir_fd=directory_fd,
        )
        with os.fdopen(source_fd, "rb") as media, staged.open("wb") as copy:
            if not same_source(os.fstat(media.fileno()), source):
                raise ValueError("Source MP4 changed before the copy")
            shutil.copyfileobj(media, copy, length=1024 * 1024)
        tags = (
            canonicalize_current_tags(staged, reader.mp4, current[0])
            if current
            else converted_tags(staged, row, cover)
        )
        if existing_cover is not None:
            tags["covr"] = existing_cover
        readback = IndexFromEmbed(staged, media_dir=reader.media_dir)
        verified = readback.read_conversion_block(
            row.pk, media_url=row.media_url
        )
        if (
            verified is None
            or LEGACY_ARCHIVE_TAG in readback.mp4
            or any(
                readback.mp4.get(key) != value for key, value in tags.items()
            )
        ):
            raise ValueError("Staged archive tags or block failed readback")
        validate_current_tags(readback.mp4, verified[1])
        if (
            stream_signature(staged, added_cover=cover is not None)
            != original_streams
        ):
            raise ValueError(
                "Staged MP4 streams or chapters differ from source"
            )

        with staged.open("rb") as media:
            staged_stat = os.fstat(media.fileno())
            if (staged_stat.st_uid, staged_stat.st_gid) != (
                source.st_uid,
                source.st_gid,
            ):
                os.fchown(media.fileno(), source.st_uid, source.st_gid)
            os.fchmod(media.fileno(), stat.S_IMODE(source.st_mode))
            os.fsync(media.fileno())
        unchanged(path, directory_fd, source)
        os.replace(staged, path.name, dst_dir_fd=directory_fd)
        return staged_stat.st_size


class Command(BaseCommand):
    """Explicit, per-channel conversion outside the normal worker lifecycle."""

    help = (
        "Convert archived MP4 metadata for one channel using only the local "
        "index and files. Pause writers for that channel first. "
        "SIGINT or SIGTERM stops after the current file. Rerun to resume."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--channel", required=True, help="YouTube channel ID"
        )
        parser.add_argument(
            "--offline",
            action="store_true",
            required=True,
            help="Confirm that concurrent writers for this channel are paused",
        )

    def handle(self, *args, **options):
        channel = options["channel"]
        if not re.fullmatch(r"UC[A-Za-z0-9_-]{22}", channel):
            raise CommandError("Invalid YouTube channel ID")
        if not options["offline"]:
            raise CommandError("Confirm offline operation with --offline")
        if not shutil.which("ffprobe"):
            raise CommandError("ffprobe is required to compare MP4 streams")
        try:
            root = Path(EnvironmentSettings.MEDIA_DIR).resolve(strict=True)
        except OSError as err:
            raise CommandError(
                f"Cannot resolve the media root: {err}"
            ) from err
        counts, was_stopped = self.convert_channel(root / channel)
        status = "stopped" if was_stopped else "finished"
        summary = (
            f"{status}: converted {counts['converted']}, "
            f"skipped {counts['skipped']}, "
            f"repaired size {counts['repaired']}, failed {counts['failed']}"
        )
        if counts["failed"]:
            raise CommandError(summary)
        self.stdout.write(summary)

    def convert_channel(self, directory):
        rows = (
            Video.objects.filter(channel_id=directory.name)
            .select_related("channel")
            .order_by("pk")
        )
        counts = Counter()
        with stop_at_checkpoint() as stopped, channel_directory(
            directory
        ) as fd:
            for row in rows.iterator():
                if stopped():
                    break
                try:
                    outcome, size = self.convert_file(row, directory, fd)
                except (
                    MutagenError,
                    OSError,
                    ValueError,
                    TypeError,
                    OverflowError,
                ) as err:
                    self.stderr.write(f"{row.pk!r}: {err}")
                    counts["failed"] += 1
                    continue
                if outcome == "converted" or size != row.media_size:
                    self.sync_install(row.pk, fd)
                if size != row.media_size:
                    self.update_size(row, size)
                    if outcome == "skipped":
                        counts["repaired"] += 1
                counts[outcome] += 1

        return counts, stopped()

    @staticmethod
    def sync_install(video_id, fd):
        try:
            os.fsync(fd)
        except OSError as err:
            raise CommandError(
                f"{video_id}: MP4 installed but directory sync failed. "
                "Rerun to reconcile media_size."
            ) from err

    @staticmethod
    def convert_file(row, directory, fd):
        if row.media_url != f"{row.channel_id}/{row.pk}.mp4":
            raise ValueError("Noncanonical media path in the index")
        validate_import_destination(directory.parent, row.channel_id, row.pk)
        path = directory / f"{row.pk}.mp4"
        source = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
        if not stat.S_ISREG(source.st_mode):
            raise ValueError("Source is not a regular MP4")
        unchanged(path, fd, source)
        reader = IndexFromEmbed(path, media_dir=directory.parent)
        current = reader.read_conversion_block(row.pk, media_url=row.media_url)
        if current is not None:
            validate_current_tags(reader.mp4, current[1])
            if LEGACY_ARCHIVE_TAG not in reader.mp4:
                unchanged(path, fd, source)
                return "skipped", source.st_size
        size = stage_and_install(path, fd, row, reader, source, current)
        return "converted", size

    @staticmethod
    def update_size(row, size):
        try:
            updated = Video.objects.filter(
                pk=row.pk, channel_id=row.channel_id, media_url=row.media_url
            ).update(media_size=size)
        except DatabaseError as err:
            raise CommandError(
                f"{row.pk}: Could not update media_size. "
                "Rerun to reconcile it."
            ) from err
        if not updated:
            raise CommandError(
                f"{row.pk}: Index row changed during conversion"
            )
