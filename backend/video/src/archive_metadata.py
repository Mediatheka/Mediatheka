"""Write the static, versioned metadata for an archive file."""

import errno
import json
import logging
import os
import re
import shutil
import subprocess
from contextlib import ExitStack, contextmanager
from datetime import UTC, datetime
from io import BytesIO
from tempfile import TemporaryDirectory

from download.src.thumbnails import ThumbManager
from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm, MP4MetadataError
from PIL import Image

logger = logging.getLogger(__name__)

ARCHIVE_TAG = "----:media.archive:metadata"
LEGACY_ARCHIVE_TAG = "----:com.tubearchivist:ta"


def _iso_datetime(value):
    if value is None:
        return None
    try:
        instant = datetime.fromtimestamp(float(value), UTC)
    except ValueError:
        if not isinstance(value, str):
            raise
        if len(value) == 10:
            return datetime.fromisoformat(value).date().isoformat()
        instant = datetime.fromisoformat(value)
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=UTC)
    return instant.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _chapter_metadata(chapters):
    # ffmetadata requires escaping separators and embedded newlines.
    lines = [";FFMETADATA1"]
    for chapter in chapters:
        title = (
            (chapter.get("title") or "").replace("\r", "").replace("\0", "")
        )
        for char in "\\=;#\n":
            title = title.replace(char, "\\" + char)
        lines.extend(
            [
                "[CHAPTER]",
                "TIMEBASE=1/1000",
                f"START={round(chapter['start_time'] * 1000)}",
                f"END={round(chapter['end_time'] * 1000)}",
                f"title={title}",
            ]
        )
    return "\n".join(lines) + "\n"


def _copy_with_chapters(source, output, chapters):
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            source,
            "-f",
            "ffmetadata",
            "-i",
            "pipe:0",
            "-map",
            "0",
            "-map",
            "-0:d?",  # Replace the old QuickTime chapter data track.
            "-map_chapters",
            "1",
            "-c",
            "copy",
            # Keep playback starting quickly, as yt-dlp's own output does.
            "-movflags",
            "+faststart",
            output,
        ],
        input=_chapter_metadata(chapters),
        capture_output=True,
        text=True,
        check=True,
    )


class ArchiveMetadataError(ValueError):
    """The staged MP4 could not be prepared for archiving."""


class ArchiveCoverError(ArchiveMetadataError):
    """The archive thumbnail is missing or unusable."""


def read_archive_cover(path, *, require_real_cover):
    try:
        with open(path, "rb") as cover:
            artwork = cover.read()
        with Image.open(BytesIO(artwork)) as image:
            if image.format == "JPEG" and b"\xff\xd9" not in artwork:
                raise ArchiveCoverError("No usable video thumbnail to archive")
            image.verify()
        with Image.open(BytesIO(artwork)) as image:
            image.load()
            if require_real_cover and ThumbManager.is_video_placeholder(
                artwork
            ):
                raise ArchiveCoverError("No usable video thumbnail to archive")
            if image.format == "PNG":
                return MP4Cover(artwork, imageformat=MP4Cover.FORMAT_PNG)
            if image.format != "JPEG":
                encoded = BytesIO()
                image.convert("RGB").save(encoded, format="JPEG")
                artwork = encoded.getvalue()
            return MP4Cover(artwork, imageformat=MP4Cover.FORMAT_JPEG)
    except ArchiveCoverError:
        raise
    except (
        OSError,
        ValueError,
        SyntaxError,
        Image.DecompressionBombError,
    ) as err:
        raise ArchiveCoverError(
            "No usable video thumbnail to archive"
        ) from err


def _archive_block(video, source, ytdlp_version):
    channel = video["channel"]
    published = _iso_datetime(source.get("timestamp") or video["published"])
    channel_name = (
        source.get("channel")
        or source.get("uploader")
        or channel["channel_name"]
    )
    handle = source.get("uploader_id")
    language = source.get("language") or next(
        (
            item["language"]
            for item in source.get("requested_formats") or []
            if item.get("acodec") != "none" and item.get("language")
        ),
        None,
    )
    return {
        "schema_version": 1,
        "video_id": video["youtube_id"],
        "video_url": f"https://www.youtube.com/watch?v={video['youtube_id']}",
        "channel_id": channel["channel_id"],
        "channel_name": channel_name,
        "channel_handle": (
            handle
            if isinstance(handle, str) and handle.startswith("@")
            else None
        ),
        "published": published,
        "tags": video.get("tags") or [],
        "category": video.get("category") or [],
        "language": language,
        "video_type": video["vid_type"],
        "downloaded_at": _iso_datetime(video["date_downloaded"]),
        "format_id": source.get("format_id"),
        "yt_dlp_version": ytdlp_version,
    }


def write_archive_tags(path, video, source, *, ytdlp_version, cover):
    """Write tags to a staged file and return the expected readback."""
    block = _archive_block(video, source, ytdlp_version)
    description = video.get("description") or ""
    tags = {
        "\xa9nam": [video["title"]],
        "\xa9ART": [block["channel_name"]],
        "desc": [description],
        "ldes": [description],
        ARCHIVE_TAG: [
            MP4FreeForm(json.dumps(block, ensure_ascii=False).encode())
        ],
    }
    if published := block["published"]:
        tags["\xa9day"] = [published]
    if cover is not None:
        tags["covr"] = [cover]

    mp4 = MP4(path)
    if mp4.tags is not None:
        mp4.tags.pop(LEGACY_ARCHIVE_TAG, None)
    for key, value in tags.items():
        mp4[key] = value
    mp4.save(path)
    return tags


@contextmanager
def stage_archive_metadata(
    path, video, source, cover_path, *, ytdlp_version, require_real_cover=False
):
    """Stage tags and chapters beside the input so failures leave it intact."""
    cover = read_archive_cover(
        cover_path, require_real_cover=require_real_cover
    )
    with ExitStack() as cleanup:
        try:
            staging = cleanup.enter_context(
                TemporaryDirectory(
                    dir=os.path.dirname(path), ignore_cleanup_errors=True
                )
            )
            output = os.path.join(staging, "archive.mp4")
            if chapters := source.get("chapters"):
                _copy_with_chapters(path, output, chapters)
            else:
                shutil.copyfile(path, output)

            write_archive_tags(
                output, video, source, ytdlp_version=ytdlp_version, cover=cover
            )
            with open(output, "rb") as media:
                os.fsync(media.fileno())
                size = os.fstat(media.fileno()).st_size
        except (
            MP4MetadataError,
            OSError,
            ValueError,
            TypeError,
            KeyError,
            OverflowError,
            subprocess.CalledProcessError,
        ) as err:
            raise ArchiveMetadataError(
                "Could not write MP4 archive metadata"
            ) from err

        yield output, size


class ArchivePublishError(ValueError):
    """The prepared MP4 could not be published."""


def validate_import_destination(media_dir, channel_id, video_id):
    """Validate YouTube IDs and keep imports inside the resolved media root."""
    if not isinstance(video_id, str) or not re.fullmatch(
        r"[A-Za-z0-9_-]{11}", video_id
    ):
        raise ValueError("Invalid manual import video ID")
    if not isinstance(channel_id, str) or not re.fullmatch(
        r"UC[A-Za-z0-9_-]{22}", channel_id
    ):
        raise ValueError("Invalid manual import channel ID")

    base = os.path.realpath(media_dir)
    target = os.path.realpath(
        os.path.join(base, channel_id, f"{video_id}.mp4")
    )
    if os.path.commonpath((base, target)) != base:
        raise ValueError(
            "Invalid manual import destination outside the archive"
        )


def publish_archive(source, destination):
    """Stage cross-device copies before one atomic destination rename."""
    folder = os.path.dirname(destination)
    try:
        os.makedirs(folder, exist_ok=True)
        try:
            os.replace(source, destination)
        except OSError as err:
            if err.errno != errno.EXDEV:
                raise
        else:
            return

        with TemporaryDirectory(
            dir=folder, prefix=".archive-", ignore_cleanup_errors=True
        ) as staging:
            copy = os.path.join(staging, "video.mp4")
            shutil.copyfile(source, copy)
            with open(copy, "rb") as media:
                os.fsync(media.fileno())
            os.replace(copy, destination)
    except OSError as err:
        raise ArchivePublishError(
            "Could not publish MP4 to the archive"
        ) from err

    # Cache cleanup happens after publication and must not roll back the
    # replacement index after the destination has already been replaced.
    try:
        os.unlink(source)
    except OSError:
        logger.warning("Could not remove cached MP4 after publishing archive")
