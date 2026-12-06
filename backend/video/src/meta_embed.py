"""Restore the index and cache from untrusted MP4 archive metadata."""

import json
import os
import re
from datetime import UTC, datetime
from functools import cached_property
from io import BytesIO
from tempfile import TemporaryDirectory

from channel.serializers import ChannelSerializer
from channel.src.index import YoutubeChannel
from common.src.env_settings import EnvironmentSettings
from django.db import transaction
from download.src.thumbnails import ThumbManager
from mutagen import MutagenError
from mutagen.mp4 import MP4, MP4FreeForm
from PIL import Image
from video.serializers import VideoSerializer
from video.src.archive_metadata import ARCHIVE_TAG, validate_import_destination
from video.src.index import YoutubeVideo
from video.src.subtitle import YoutubeSubtitle


class InvalidArchivePath(ValueError):
    """The embedded identity conflicts with the expected archive path."""


class IndexFromEmbed:
    """Read the archive block without modifying source files."""

    VIDEOS_BASE = EnvironmentSettings.MEDIA_DIR
    CACHE_DIR = EnvironmentSettings.CACHE_DIR

    def __init__(self, file_path: str, *, media_dir=None):
        self.file_path = file_path
        self.media_dir = media_dir or self.VIDEOS_BASE

    @cached_property
    def mp4(self):
        """Share one read of the tags across metadata and artwork."""
        return MP4(self.file_path)

    def embedded_video_id(self):
        """Read the candidate identity when a manual filename has none."""
        embedded = self._get_embedded() or {}
        return embedded.get("video_id")

    def read_metadata(self, youtube_id, *, media_url=None):
        """Validate identity and build the video from the archive block."""
        embedded = self._get_embedded()
        if embedded is None:
            return None

        path = self._current_path(embedded, youtube_id, media_url)
        return {"video": self._static_video(embedded, path)}

    def _current_path(self, block, youtube_id, media_url):
        version = block.get("schema_version")
        if type(version) is not int or version != 1:
            raise ValueError("Unsupported archive metadata version")
        return self._validate_path(
            block.get("video_id"),
            block.get("channel_id"),
            youtube_id,
            media_url,
        )

    def _validate_path(
        self,
        video_id,
        channel_id,
        youtube_id,
        media_url,
    ):
        path = f"{channel_id}/{youtube_id}.mp4"
        try:
            validate_import_destination(self.media_dir, channel_id, youtube_id)
            if video_id != youtube_id or (
                media_url is not None and media_url != path
            ):
                raise ValueError("Archive identity mismatch")
        except ValueError as err:
            raise InvalidArchivePath("Invalid archive path metadata") from err

        return path

    def _static_video(self, block, path):
        channel_id = block["channel_id"]
        stamp = None
        if block.get("downloaded_at") is not None:
            downloaded = datetime.fromisoformat(block["downloaded_at"])
            if downloaded.tzinfo is None:
                downloaded = downloaded.replace(tzinfo=UTC)
            stamp = int(downloaded.timestamp())
        published = block.get("published")
        if published is not None:
            published = datetime.fromisoformat(published).isoformat()
        video = YoutubeVideo(block["video_id"])
        video.json_data = {
            "youtube_id": block["video_id"],
            "channel": {
                "channel_id": channel_id,
                "channel_name": block.get("channel_name"),
                "channel_active": True,
                "channel_last_refresh": stamp or 0,
                "channel_subscribed": False,
                "channel_tabs": [],
            },
            "active": True,
            "category": block.get("category") or [],
            "date_downloaded": stamp,
            "description": self._text_tag("ldes") or self._text_tag("desc"),
            "media_url": path,
            "published": published,
            "tags": block.get("tags") or [],
            "title": self._text_tag("\xa9nam"),
            "vid_last_refresh": stamp or 0,
            "vid_thumb_url": "",
            "vid_type": block.get("video_type"),
        }
        video.add_archive_media(self.file_path)
        return video.json_data

    def _text_tag(self, key):
        values = self.mp4.get(key)
        return values[0] if values else None

    def _get_embedded(self):
        metadata = self.mp4.get(ARCHIVE_TAG)
        if metadata is None:
            return None
        return self._decode_metadata(metadata)

    @staticmethod
    def _decode_metadata(metadata):
        if (
            not isinstance(metadata, list)
            or len(metadata) != 1
            or not isinstance(metadata[0], MP4FreeForm)
            or len(metadata[0]) > 16 * 1024 * 1024
        ):
            raise ValueError("Invalid embedded metadata tag")
        try:
            embedded = json.loads(metadata[0].decode())
        except (ValueError, RecursionError) as err:
            raise ValueError("Could not decode embedded metadata") from err

        if not isinstance(embedded, dict):
            raise ValueError("Invalid embedded metadata object")
        return embedded

    @transaction.atomic
    def run_index(self, embedded, *, subtitle_files):
        """Index validated metadata, retaining existing user-owned rows."""
        channel = self.index_channel(embedded)
        video = self.index_video(embedded, channel)
        YoutubeSubtitle(video).index_archive_sidecars(subtitle_files)
        self.restore_artwork(video)
        return video

    def index_channel(self, embedded):
        """Restore missing channel metadata without restoring its settings."""
        data = embedded["video"]["channel"]
        serializer = ChannelSerializer(
            data={
                key: value
                for key, value in data.items()
                if key
                not in {
                    "channel_overwrites",
                    "channel_followed",
                    "channel_banner_url",
                    "channel_thumb_url",
                    "channel_tvart_url",
                }
            }
            | {"channel_subscribed": False}
        )
        if not serializer.is_valid():
            raise ValueError("Invalid embedded channel metadata")

        channel = YoutubeChannel(youtube_id=data["channel_id"])
        channel.get_from_db()
        if not channel.json_data:
            channel.json_data = dict(serializer.data)
            channel.save_to_db()
        return channel.json_data

    def index_video(self, embedded, channel):
        """Validate fields and keep embedded URLs out of the index."""
        data = embedded["video"]
        player = data.get("player")
        if not isinstance(player, dict):
            raise ValueError("Invalid embedded player metadata")
        serializer = VideoSerializer(
            data={
                key: value
                for key, value in data.items()
                if key
                not in {
                    "channel",
                    "sponsorblock",
                    "subtitles",
                    "subtitle_failures",
                }
            }
            | {
                "vid_thumb_url": "",
                "player": {
                    "duration": player.get("duration"),
                    "duration_str": player.get("duration_str"),
                    "watched": False,
                },
            }
        )
        if not serializer.is_valid():
            raise ValueError("Invalid embedded video metadata")

        video = YoutubeVideo(youtube_id=data["youtube_id"])
        video.json_data = dict(serializer.data) | {"channel": channel}
        video.json_data["media_size"] = os.path.getsize(self.file_path)
        video.save_to_db()
        return video

    def restore_artwork(self, video):
        """Restore missing cache artwork from validated image data."""
        try:
            mp4 = self.mp4
        except (MutagenError, OSError):
            return

        thumb = ThumbManager(video.youtube_id).vid_thumb_path(absolute=True)
        self._restore_art_item(mp4, "covr", thumb)
        channel_id = video.json_data["channel"]["channel_id"]
        if not re.fullmatch(r"UC[A-Za-z0-9_-]{22}", channel_id):
            return
        for tag, suffix in (
            ("channel_banner", "banner"),
            ("channel_icon", "thumb"),
            ("channel_tv", "tvart"),
        ):
            self._restore_art_item(
                mp4,
                tag,
                os.path.join(
                    self.CACHE_DIR, "channels", f"{channel_id}_{suffix}.jpg"
                ),
            )

    def _restore_art_item(self, tags, key, target):
        resolved = os.path.realpath(target)
        cache = os.path.realpath(self.CACHE_DIR)
        media = os.path.realpath(self.media_dir)
        if (
            os.path.lexists(target)
            or os.path.commonpath((cache, resolved)) != cache
            or os.path.commonpath((media, resolved)) == media
        ):
            return
        items = tags.get(key if key == "covr" else f"----:media.archive:{key}")
        if not items or not isinstance(items, list):
            return
        art = items[0]
        if not isinstance(art, bytes) or len(art) > 16 * 1024 * 1024:
            return
        try:
            with Image.open(BytesIO(art), formats=["JPEG", "PNG"]) as image:
                if image.width * image.height > 16_000_000:
                    return
                image.load()
                rgb = image.convert("RGB")
        except (
            OSError,
            ValueError,
            SyntaxError,
            Image.DecompressionBombError,
        ):
            return

        folder = os.path.dirname(target)
        os.makedirs(folder, exist_ok=True)
        with TemporaryDirectory(dir=folder) as staging:
            path = os.path.join(staging, "art.jpg")
            rgb.save(path, format="JPEG")
            try:
                os.link(path, target)
            except FileExistsError:
                pass
