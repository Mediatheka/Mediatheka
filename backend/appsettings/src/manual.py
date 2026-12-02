"""
Functionality:
- Handle manual import task
- Scan and identify media files in import folder
- Process import media files
"""

import json
import os
import re
import shutil
import subprocess
from contextlib import contextmanager
from tempfile import TemporaryDirectory

from appsettings.src.config import AppConfig
from common.src.env_settings import EnvironmentSettings
from common.src.helper import ignore_filelist
from django.db import DataError, transaction
from download.src.queue_interact import (
    PendingInteract,
    record_download_failure,
)
from download.src.thumbnails import ThumbManager
from mutagen import MutagenError
from PIL import Image
from video.src.archive_metadata import (
    ArchiveMetadataError,
    ArchivePublishError,
    publish_archive,
    validate_import_destination,
)
from video.src.constants import VideoTypeEnum
from video.src.index import YoutubeVideo
from video.src.meta_embed import IndexFromEmbed, InvalidArchivePath
from video.src.subtitle import YoutubeSubtitle
from yt_dlp.utils import ISO639Utils


class ImportFolderScanner:
    """import and indexing existing video files
    - identify all media files belonging to a video
    - identify youtube id
    - convert if needed
    """

    CACHE_DIR = EnvironmentSettings.CACHE_DIR
    IMPORT_DIR = os.path.join(CACHE_DIR, "import")

    """All extensions should be in lowercase until better handling is in place.
    Described in Issue #502.
    """
    EXT_MAP = {
        "media": [".mp4", ".mkv", ".webm"],
        "metadata": [".json"],
        "thumb": [".jpg", ".png", ".webp"],
        "subtitle": [".vtt"],
    }

    def __init__(
        self,
        task=False,
        ignore_error: bool = False,
    ):
        self.task = task
        self.to_import = False
        self.ignore_error = ignore_error

    def scan(self):
        """scan and match media files"""
        if self.task:
            self.task.send_progress(["Scanning your import folder."])

        all_files = self.get_all_files()
        self.match_files(all_files)
        self.process_videos()

        return self.to_import

    def get_all_files(self):
        """get all files in /import"""
        rel_paths = ignore_filelist(os.listdir(self.IMPORT_DIR))
        all_files = [os.path.join(self.IMPORT_DIR, i) for i in rel_paths]
        all_files.sort()

        return all_files

    @staticmethod
    def _get_template():
        """base dict for video"""
        return {
            "media": False,
            "video_id": False,
            "metadata": False,
            "thumb": False,
            "subtitle": [],
        }

    def match_files(self, all_files):
        """loop through all files, join what matches"""
        self.to_import = []

        current_video = self._get_template()
        last_base = False

        for file_path in all_files:
            base_name, ext = self._detect_base_name(file_path)
            key, file_path = self._detect_type(file_path, ext)
            if not key or not file_path:
                continue

            if base_name != last_base:
                if last_base:
                    print(f"manual import: {current_video}")
                    self.to_import.append(current_video)

                current_video = self._get_template()
                last_base = base_name

            if key == "subtitle":
                current_video["subtitle"].append(file_path)
            else:
                current_video[key] = file_path

        if current_video.get("media"):
            print(f"manual import: {current_video}")
            self.to_import.append(current_video)

    def _detect_base_name(self, file_path):
        """extract base_name and ext for matching"""
        base_name_raw, ext = os.path.splitext(file_path)
        base_name, ext2 = os.path.splitext(base_name_raw)

        if YoutubeSubtitle.sidecar_language(file_path):
            return base_name, ext

        if ext2:
            if ISO639Utils.short2long(ext2.strip(".")) or ext2 == ".info":
                # valid secondary extension
                return base_name, ext

        return base_name_raw, ext

    def _detect_type(self, file_path, ext):
        """detect metadata type for file"""

        for key, value in self.EXT_MAP.items():
            if ext.lower() in value:
                return key, file_path

        return False, False

    def process_videos(self):
        """loop through all videos"""
        config = AppConfig().config
        for idx, current_video in enumerate(self.to_import):
            if not current_video["media"]:
                print(f"{current_video}: no matching media file found.")
                raise ValueError

            if self.task:
                self._notify(idx, current_video)

            self._detect_youtube_id(current_video)
            importer = ManualImport(
                current_video,
                config,
                ignore_error=self.ignore_error,
            )

            print(f"manual import: {current_video}")
            importer.run(prepare_files=self._prepare_import_files)

    def _prepare_import_files(self, current_video):
        self._dump_thumb(current_video)
        self._convert_thumb(current_video)
        self._get_subtitles(current_video)
        self._convert_video(current_video)

    def _notify(self, idx, current_video):
        """send notification back to task"""
        filename = os.path.split(current_video["media"])[-1]
        if len(filename) > 50:
            filename = filename[:50] + "..."

        message = [
            f"Import queue processing video {idx + 1}/{len(self.to_import)}",
            filename,
        ]
        progress = (idx + 1) / len(self.to_import)
        self.task.send_progress(message, progress=progress)

    def _detect_youtube_id(self, current_video):
        """Find the expected ID in the filename, archive, or fallback JSON."""
        path = current_video["media"]
        youtube_id = self._extract_id_from_filename(path)
        if not youtube_id and path.lower().endswith(".mp4"):
            try:
                embedded_id = IndexFromEmbed(path).embedded_video_id()
            except (ValueError, MutagenError, OSError):
                embedded_id = None
            if isinstance(embedded_id, str) and re.fullmatch(
                r"[A-Za-z0-9_-]{11}", embedded_id
            ):
                youtube_id = embedded_id

        if not youtube_id:
            youtube_id = self._extract_id_from_json(current_video["metadata"])
        if youtube_id:
            current_video["video_id"] = youtube_id
            return

        raise ValueError("failed to find video id")

    @staticmethod
    def _extract_id_from_filename(file_name):
        """
        look at the file name for the youtube id
        expects filename ending in [<youtube_id>].<ext>
        """
        base_name, _ = os.path.splitext(file_name)

        # yt-dlp default like [youtubeid]
        id_search = re.search(r"\[([a-zA-Z0-9_-]{11})\]$", base_name)
        if id_search:
            youtube_id = id_search.group(1)
            return youtube_id

        file_name_search = re.search(r"([a-zA-Z0-9_-]{11})$", base_name)
        if file_name_search:
            youtube_id = file_name_search.group(1)
            return youtube_id

        print(f"id extraction failed from filename: {file_name}")

        return False

    def _extract_id_from_json(self, json_file: str | bool) -> str | None:
        """open json file and extract id"""
        if not json_file or not isinstance(json_file, str):
            return None

        json_path = os.path.join(self.CACHE_DIR, "import", json_file)
        with open(json_path, "r", encoding="utf-8") as f:
            json_content = f.read()

        youtube_id = json.loads(json_content)["id"]

        return youtube_id

    def _dump_thumb(self, current_video):
        """extract embedded thumb before converting"""
        if current_video["thumb"]:
            return

        media_path = current_video["media"]
        _, ext = os.path.splitext(media_path)

        new_path = False
        if ext == ".mkv":
            idx, thumb_type = self._get_mkv_thumb_stream(media_path)
            if idx is not None:
                new_path = self.dump_mpv_thumb(media_path, idx, thumb_type)

        elif ext == ".mp4":
            thumb_type = self.get_mp4_thumb_type(media_path)
            if thumb_type:
                new_path = self.dump_mp4_thumb(media_path, thumb_type)

        if new_path:
            current_video["thumb"] = new_path

    def _get_mkv_thumb_stream(self, media_path):
        """get stream idx of thumbnail for mkv files"""
        streams = self._get_streams(media_path)
        attachments = [
            i for i in streams["streams"] if i["codec_type"] == "attachment"
        ]

        for idx, stream in enumerate(attachments):
            tags = stream["tags"]
            if "mimetype" in tags and tags["filename"].startswith("cover"):
                _, ext = os.path.splitext(tags["filename"])
                return idx, ext

        return None, None

    @staticmethod
    def dump_mpv_thumb(media_path, idx, thumb_type):
        """write cover to disk for mkv"""
        _, media_ext = os.path.splitext(media_path)
        new_path = f"{media_path.rstrip(media_ext)}{thumb_type}"
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "quiet",
                f"-dump_attachment:t:{idx}",
                new_path,
                "-i",
                media_path,
            ],
            check=False,
        )

        return new_path

    def get_mp4_thumb_type(self, media_path):
        """detect filetype of embedded thumbnail"""
        streams = self._get_streams(media_path)

        for stream in streams["streams"]:
            if stream["codec_name"] in ["png", "jpg", "mjpeg"]:
                return stream["codec_name"]

        return False

    def _convert_thumb(self, current_video):
        """convert all thumbnails to jpg"""
        if not current_video["thumb"]:
            return

        thumb_path = current_video["thumb"]

        base_path, ext = os.path.splitext(thumb_path)
        if ext == ".jpg":
            return

        new_path = f"{base_path}.jpg"
        with Image.open(thumb_path) as img:
            img.convert("RGB").save(new_path)

        os.remove(thumb_path)
        current_video["thumb"] = new_path

    def _get_subtitles(self, current_video):
        """find all subtitles in media file"""
        if current_video["subtitle"]:
            return

        media_path = current_video["media"]
        streams = self._get_streams(media_path)
        base_path, ext = os.path.splitext(media_path)

        if ext == ".webm":
            print(f"{media_path}: subtitle extract from webm not supported")
            return

        for idx, stream in enumerate(streams["streams"]):
            if stream["codec_type"] == "subtitle":
                lang = ISO639Utils.long2short(stream["tags"]["language"])
                sub_path = f"{base_path}.{lang}.vtt"
                self._dump_subtitle(idx, media_path, sub_path)
                current_video["subtitle"].append(sub_path)

    @staticmethod
    def _dump_subtitle(idx, media_path, sub_path):
        """extract subtitle from media file"""
        subprocess.run(
            ["ffmpeg", "-i", media_path, "-map", f"0:{idx}", sub_path],
            check=True,
        )

    @staticmethod
    def _get_streams(media_path):
        """return all streams from media_path"""
        streams_raw = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_streams",
                "-print_format",
                "json",
                media_path,
            ],
            capture_output=True,
            check=True,
        )
        streams = json.loads(streams_raw.stdout.decode())

        return streams

    @staticmethod
    def dump_mp4_thumb(media_path, thumb_type):
        """save cover to disk"""
        _, ext = os.path.splitext(media_path)
        new_path = f"{media_path.rstrip(ext)}.{thumb_type}"

        subprocess.run(
            [
                "ffmpeg",
                "-i",
                media_path,
                "-map",
                "0:v",
                "-map",
                "-0:V",
                "-c",
                "copy",
                new_path,
            ],
            check=True,
        )

        return new_path

    def _convert_video(self, current_video):
        """convert if needed"""
        current_path = current_video["media"]
        base_path, ext = os.path.splitext(current_path)
        if ext == ".mp4":
            return

        new_path = base_path + ".mp4"
        subprocess.run(
            [
                "ffmpeg",
                "-i",
                current_path,
                new_path,
                "-loglevel",
                "warning",
                "-stats",
            ],
            check=True,
        )
        current_video["media"] = new_path
        os.remove(current_path)


class ManualImport:
    """import single identified video"""

    def __init__(self, current_video, config, ignore_error: bool):
        self.current_video = current_video
        self.config = config
        self.ignore_error: bool = ignore_error

    def run(self, *, prepare_files=None):
        """Prepare the cache file before moving it into the archive."""
        self._validate_source()
        try:
            with transaction.atomic():
                imported = self._run_import(prepare_files)
        except (ArchiveMetadataError, ArchivePublishError) as err:
            record_download_failure(self.current_video["video_id"], str(err))
            raise
        if imported:
            self._cleanup()

    def _run_import(self, prepare_files):
        if self._import_embedded():
            return True

        sidecar = self.validate_input()
        if prepare_files:
            prepare_files(self.current_video)

        try:
            video = self._build_video(sidecar)
        except ValueError:
            if not self.ignore_error:
                raise
            return False

        self._cache_thumbnail(video)
        info = video.youtube_meta
        provenance = sidecar.get("_version") if sidecar else None
        video.prepare_archive(
            self.current_video["media"],
            source=info if sidecar else {**info, "format_id": None},
            version=(
                provenance.get("version")
                if isinstance(provenance, dict)
                else None
            ),
        )
        video.save_to_db()
        YoutubeSubtitle(video).index_archive_sidecars(
            self.current_video["subtitle"]
        )
        self._move_to_archive(video.json_data)
        return True

    def _import_embedded(self):
        """Publish current archives intact and upgrade legacy imports."""
        reader = IndexFromEmbed(
            self.current_video["media"],
            media_dir=EnvironmentSettings.MEDIA_DIR,
        )
        try:
            embedded = reader.read_metadata(self.current_video["video_id"])
            if embedded is None:
                return False
            video = reader.run_index(
                embedded,
                subtitle_files=self.current_video["subtitle"],
            )
        except InvalidArchivePath:
            raise
        except (
            ValueError,
            KeyError,
            TypeError,
            OverflowError,
            DataError,
            MutagenError,
            OSError,
            subprocess.CalledProcessError,
        ):
            return False

        if embedded["static"]:
            self._move_to_archive(video.json_data)
        else:
            with self._prepare_legacy_archive(video) as source:
                self._move_to_archive(video.json_data, source=source)
        return True

    @contextmanager
    def _prepare_legacy_archive(self, video):
        cover = ThumbManager(video.youtube_id)
        if not os.path.isfile(cover.vid_thumb_path(absolute=True)):
            self._cache_thumbnail(video)
        with video.stage_archive(self.current_video["media"]) as (path, size):
            video.json_data["media_size"] = size
            video.model.objects.filter(pk=video.youtube_id).update(
                media_size=size
            )
            yield path

    def _build_video(self, sidecar):
        """Use local extraction metadata when the import includes it."""
        video_id = self.current_video["video_id"]
        video = YoutubeVideo(video_id)
        try:
            if not sidecar:
                video.get_from_youtube()
                if not video.youtube_meta:
                    raise ValueError("No video metadata extracted")
                self._validate_identity(video.youtube_meta)
            video.build_json(
                media_path=self.current_video["media"],
                download_metadata=(
                    sidecar | {"thumbnail": None}
                    if sidecar
                    else video.youtube_meta
                ),
            )
            video.offline_import = bool(sidecar)
        except Exception as exc:  # pylint: disable=broad-except
            raise ValueError(f"[{video_id}] metadata build failed") from exc

        info = video.youtube_meta
        if info.get("live_status") in {"was_live", "post_live", "is_live"}:
            video.json_data["vid_type"] = VideoTypeEnum.STREAMS.value
        elif f"/shorts/{video_id}" in (info.get("webpage_url") or ""):
            video.json_data["vid_type"] = VideoTypeEnum.SHORTS.value
        return video

    def _cache_thumbnail(self, video):
        thumbs = ThumbManager(video.youtube_id)
        if old_path := self.current_video["thumb"]:
            new_path = thumbs.vid_thumb_path(absolute=True, create_folder=True)
            if os.path.abspath(old_path) != os.path.abspath(new_path):
                shutil.copyfile(old_path, new_path)
        else:
            thumbs.download_video_thumb(video.json_data["vid_thumb_url"])

    def _validate_source(self):
        media_dir = os.path.realpath(EnvironmentSettings.MEDIA_DIR)
        source = os.path.realpath(self.current_video["media"])
        if os.path.commonpath((media_dir, source)) == media_dir:
            raise ValueError("Invalid manual import source inside the archive")

    def validate_input(self):
        """Validate the fallback JSON before using it."""
        if not (path := self.current_video["metadata"]):
            return None

        try:
            with open(path, encoding="utf-8") as file:
                metadata = json.load(file)
        except (OSError, ValueError) as err:
            raise ValueError("Invalid manual import sidecar") from err

        self._validate_identity(metadata)
        return metadata

    def _validate_identity(self, metadata):
        expected_id = self.current_video["video_id"]
        if not isinstance(metadata, dict) or metadata.get("id") != expected_id:
            raise ValueError(
                "Invalid manual import metadata for this video ID"
            )
        validate_import_destination(
            EnvironmentSettings.MEDIA_DIR,
            metadata.get("channel_id"),
            expected_id,
        )

    def _move_to_archive(self, json_data, *, source=None):
        """move identified media file to archive"""
        videos = EnvironmentSettings.MEDIA_DIR
        new_path = os.path.join(videos, json_data["media_url"])
        base_name, _ = os.path.splitext(new_path)
        source = source or self.current_video["media"]
        sidecars = {}
        for subtitle in self.current_video["subtitle"]:
            lang = YoutubeSubtitle.sidecar_language(subtitle)
            if lang and not os.path.islink(subtitle):
                sidecars[f"{base_name}.{lang}.vtt"] = subtitle
        if not sidecars:
            publish_archive(source, new_path)
            return

        folder = os.path.dirname(new_path)
        os.makedirs(folder, exist_ok=True)
        with TemporaryDirectory(dir=folder) as staging:
            staged = {}
            for target, subtitle in sidecars.items():
                if os.path.lexists(target) and (
                    os.path.islink(target) or not os.path.isfile(target)
                ):
                    raise ArchivePublishError("Invalid archive subtitle path")
                copy = os.path.join(staging, os.path.basename(target))
                shutil.copyfile(subtitle, copy)
                staged[target] = copy
            publish_archive(source, new_path)
            for target, copy in staged.items():
                os.replace(copy, target)

    def _cleanup(self):
        """cleanup leftover files, clean up from queue"""
        source = self.current_video["media"]
        if os.path.exists(source):
            os.remove(source)

        meta_data = self.current_video["metadata"]
        if meta_data and os.path.exists(meta_data):
            os.remove(meta_data)

        thumb = self.current_video["thumb"]
        if thumb and os.path.exists(thumb):
            os.remove(thumb)

        for subtitle_file in self.current_video["subtitle"]:
            if os.path.exists(subtitle_file):
                os.remove(subtitle_file)

        video_id = self.current_video["video_id"]
        PendingInteract(youtube_id=video_id).delete_item(print_error=False)
