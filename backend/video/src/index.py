"""
functionality:
- get metadata from youtube for a video
- index and update in PostgreSQL
"""

import os
import re
from datetime import datetime

from channel.src import index as channel_index
from common.src.env_settings import EnvironmentSettings
from common.src.helper import get_duration_sec, get_duration_str
from common.src.index_generic import YouTubeItem
from download.src.thumbnails import ThumbManager
from playlist.src import index as playlist_index
from video.src.archive_metadata import (
    ArchiveMetadataError,
    stage_archive_metadata,
)
from video.src.constants import VideoTypeEnum
from video.src.media_streams import MediaStreamExtractor
from video.src.subtitle import YoutubeSubtitle
from yt_dlp.version import __version__ as ytdlp_version


class YoutubeVideo(YouTubeItem, YoutubeSubtitle):
    """represents a single youtube video"""

    index_name = "video"
    yt_base = "https://www.youtube.com/watch?v="

    def __init__(self, youtube_id, video_type=VideoTypeEnum.VIDEOS):
        super().__init__(youtube_id)
        self.channel_id = False
        self.video_type = video_type
        self.offline_import = False

    def build_json(
        self,
        youtube_meta_overwrite=False,
        media_path=False,
        *,
        download_metadata=None,
        archived_mp4=False,
    ):
        """build json dict of video"""
        if download_metadata is not None:
            self.youtube_meta = download_metadata
        else:
            try:
                self.get_from_youtube()
            except Exception:  # pylint: disable=broad-except
                if not youtube_meta_overwrite:
                    raise

        if not self.youtube_meta and not youtube_meta_overwrite:
            return

        if not self.youtube_meta:
            self.youtube_meta = youtube_meta_overwrite
            self.offline_import = True

        self.process_youtube_meta()
        if archived_mp4:
            self._add_channel(download_art=False)
        else:
            self._add_channel()
        self.add_file_path()
        if archived_mp4:
            self.add_archive_media(media_path)
        else:
            self.add_player(media_path)
            self.add_streams(media_path)

        return

    def is_confirmed_unavailable(self) -> bool:
        """Accept only explicit playability reasons for this YouTube video."""
        prefix = f"[youtube] {self.youtube_id}: "
        error = (self.error or "").removeprefix("ERROR: ")
        reason = error.removeprefix(prefix)
        if reason == error:
            return False

        reason = " ".join(reason.lower().split())
        reason = reason.removeprefix("video unavailable. ")
        return bool(
            re.match(
                r"(?:private video|this video is private|"
                r"this video has been (?:removed|deleted)|"
                r"this video is no longer available due to a copyright claim|"
                r"this video is no longer available because the youtube "
                r"account associated with this video has been terminated)"
                r"(?:[.!]|$| (?:by |for |due to ))",
                reason,
            )
        )

    def process_youtube_meta(self):
        """extract relevant fields from youtube"""
        self._validate_id()
        self.channel_id = self.youtube_meta["channel_id"]
        last_refresh = int(datetime.now().timestamp())
        self.json_data = {
            "active": True,
            "category": self.youtube_meta.get("categories", []),
            "date_downloaded": last_refresh,
            "published": self._build_published(),
            "tags": self.youtube_meta.get("tags", []),
            "title": self.youtube_meta["title"],
            "vid_last_refresh": last_refresh,
            "vid_thumb_url": self.youtube_meta.get("thumbnail") or "",
            "vid_type": self.video_type.value,
            "youtube_id": self.youtube_id,
        }

        if description := self.youtube_meta.get("description"):
            self.json_data["description"] = description

    def _build_published(self) -> int | str:
        """build published date or timestamp"""
        timestamp = self.youtube_meta.get("timestamp")
        if timestamp and isinstance(timestamp, int):
            return timestamp

        if timestamp and isinstance(timestamp, float):
            return int(timestamp)

        if timestamp and isinstance(timestamp, str):
            try:
                # scientific string
                return int(float(timestamp))
            except (TypeError, ValueError):
                pass

        upload_date = self.youtube_meta["upload_date"]
        if not upload_date:
            raise ValueError(
                f"Could not extract published date for {self.youtube_id}"
            )
        upload_date_time = datetime.strptime(upload_date, "%Y%m%d")
        published = upload_date_time.strftime("%Y-%m-%d")

        return published

    def _validate_id(self):
        """validate expected video ID, raise value error on mismatch"""
        remote_id = self.youtube_meta["id"]

        if not self.youtube_id == remote_id:
            # unexpected redirect
            message = (
                f"[reindex][{self.youtube_id}] got an unexpected redirect "
                + f"to {remote_id}, you are probably getting blocked by YT. "
                "See FAQ for more details."
            )
            raise ValueError(message)

    def _add_channel(self, *, download_art=True):
        """add channel dict to video json_data"""
        channel = channel_index.YoutubeChannel(self.channel_id)
        channel.build_json(
            upload=True, fallback=self.youtube_meta, download_art=download_art
        )
        self.json_data.update({"channel": channel.json_data})

    def build_dl_cache_path(self):
        """find video path in dl cache"""
        cache_dir = EnvironmentSettings.CACHE_DIR
        video_id = self.json_data["youtube_id"]
        cache_path = f"{cache_dir}/download/{video_id}.mp4"
        if os.path.exists(cache_path):
            return cache_path

        channel_path = os.path.join(
            EnvironmentSettings.MEDIA_DIR,
            self.json_data["channel"]["channel_id"],
            f"{video_id}.mp4",
        )
        if os.path.exists(channel_path):
            return channel_path

        raise FileNotFoundError

    def add_player(self, media_path=False):
        """add player information for new videos"""
        vid_path = media_path or self.build_dl_cache_path()
        self._set_player(get_duration_sec(vid_path))

    def _set_player(self, duration):
        self.json_data["player"] = {
            "duration": duration,
            "duration_str": get_duration_str(duration),
            "watched": False,
        }

    def add_streams(self, media_path=False):
        """add stream metadata"""
        vid_path = media_path or self.build_dl_cache_path()
        self._set_streams(MediaStreamExtractor(vid_path))

    def _set_streams(self, media):
        self.json_data["streams"] = media.extract_metadata()
        self.json_data["media_size"] = media.get_file_size()

    def add_archive_media(self, media_path):
        """Derive streams and duration from one local MP4 probe."""
        media = MediaStreamExtractor(media_path, archived_mp4=True)
        self._set_streams(media)
        self._set_player(media.duration)

    def add_file_path(self):
        """build media_url for where file will be located"""
        self.json_data["media_url"] = os.path.join(
            self.json_data["channel"]["channel_id"],
            self.json_data["youtube_id"] + ".mp4",
        )

    def delete_media_file(self):
        """delete video file, meta data"""
        print(f"{self.youtube_id}: delete video")
        self.get_from_db()
        if not self.json_data:
            raise FileNotFoundError

        video_base = EnvironmentSettings.MEDIA_DIR
        media_url = self.json_data.get("media_url")
        file_path = os.path.join(video_base, media_url)
        try:
            os.remove(file_path)
        except FileNotFoundError:
            print(f"{self.youtube_id}: failed {media_url}, continue.")

        self.del_in_playlists()
        self.delete_from_db()
        self.delete_subtitles()

    def del_in_playlists(self):
        """remove downloaded in playlist"""
        all_playlists = self.json_data.get("playlist")
        if not all_playlists:
            return

        for playlist_id in all_playlists:
            print(f"{playlist_id}: delete video {self.youtube_id}")
            playlist = playlist_index.YoutubePlaylist(playlist_id)
            playlist.get_from_db()
            entries = playlist.json_data["playlist_entries"]
            for idx, entry in enumerate(entries):
                if entry["youtube_id"] == self.youtube_id:
                    playlist.json_data["playlist_entries"][idx].update(
                        {"downloaded": False}
                    )
                    if playlist.json_data["playlist_type"] == "custom":
                        playlist.del_video(self.youtube_id)
            playlist.save_to_db()

    def delete_subtitles(self, subtitles=False):
        """delete indexed subtitles"""
        print(f"{self.youtube_id}: delete subtitles")
        YoutubeSubtitle(self).delete(subtitles=subtitles)

    def check_subtitles(self, subtitle_files=False):
        """optionally add subtitles"""
        if self.offline_import and subtitle_files:
            indexed = self._offline_subtitles(subtitle_files)
            self.json_data["subtitles"] = indexed
            return

        if not self.youtube_meta:
            print(f"{self.youtube_id}: skip subtitle check without metadata")
            return

        handler = YoutubeSubtitle(self)
        subtitles = handler.get_subtitles()
        if subtitles:
            indexed, failures = handler.download_subtitles(subtitles)
            tracks = {
                item["lang"]: item
                for item in self.json_data.get("subtitles", [])
                if item["lang"] not in failures
            }
            tracks.update({item["lang"]: item for item in indexed})
            self.json_data["subtitles"] = list(tracks.values())
            if failures:
                self.json_data["subtitle_failures"] = failures

    def _offline_subtitles(self, subtitle_files):
        """import offline subtitles"""
        base_name, _ = os.path.splitext(self.json_data["media_url"])
        subtitles = []
        for subtitle in subtitle_files:
            lang = subtitle.split(".")[-2]
            subtitle_media_url = f"{base_name}.{lang}.vtt"
            to_add = {
                "ext": "vtt",
                "url": None,
                "name": lang,
                "lang": lang,
                "source": "file",
                "media_url": subtitle_media_url,
            }
            subtitles.append(to_add)

        return subtitles

    def stage_archive(
        self, path, *, source=None, version=None, require_real_cover=False
    ):
        """Stage the tagged MP4 beside the source."""
        cover = ThumbManager(self.youtube_id).vid_thumb_path(absolute=True)
        return stage_archive_metadata(
            path,
            self.json_data,
            source or {},
            cover,
            ytdlp_version=version,
            require_real_cover=require_real_cover,
        )

    def prepare_archive(
        self, path, *, source, version, require_real_cover=False
    ):
        """Finalize the cache file and account for the new size."""
        with self.stage_archive(
            path,
            source=source,
            version=version,
            require_real_cover=require_real_cover,
        ) as (
            staged,
            size,
        ):
            try:
                os.replace(staged, path)
            except OSError as err:
                raise ArchiveMetadataError(
                    "Could not finalize cached MP4 archive metadata"
                ) from err
        self.json_data["media_size"] = size


def index_new_video(
    youtube_id,
    video_type=VideoTypeEnum.VIDEOS,
    *,
    download_metadata=None,
    media_path=False,
):
    """combined classes to create new video in index"""
    video = YoutubeVideo(youtube_id, video_type=video_type)
    video.get_from_db(print_error=False)
    previous = video.json_data
    if previous and download_metadata is None:
        return previous

    if previous:
        video.video_type = VideoTypeEnum(previous["vid_type"])
    if download_metadata is None:
        video.build_json()
    else:
        video.build_json(
            media_path=media_path, download_metadata=download_metadata
        )

    if not video.json_data:
        raise ValueError("failed to get metadata for " + youtube_id)

    url = video.json_data["vid_thumb_url"]
    thumbs = ThumbManager(item_id=video.youtube_id)
    if download_metadata is None:
        thumbs.download_video_thumb(url=url)
    else:
        thumbs.download_video_thumb(url=url, use_fallback=False)
        video.prepare_archive(
            media_path,
            source=download_metadata,
            version=ytdlp_version,
            require_real_cover=True,
        )

    if previous and "subtitles" in previous:
        video.json_data["subtitles"] = previous["subtitles"]
    video.save_to_db()
    video.check_subtitles()
    video.save_to_db()

    return video.json_data
