"""
Functionality:
- scan the filesystem to delete or index
"""

import os
from collections import Counter, defaultdict
from subprocess import CalledProcessError

from appsettings.src.config import AppConfig
from common.src.env_settings import EnvironmentSettings
from common.src.helper import rand_sleep
from django.db import DataError, transaction
from download.models import Download
from download.src.queue_interact import PendingInteract
from download.src.thumbnails import ThumbManager
from mutagen import MutagenError
from video.models import SubtitleFragment, Video
from video.src.archive_metadata import validate_import_destination
from video.src.index import YoutubeVideo
from video.src.meta_embed import IndexFromEmbed
from video.src.subtitle import YoutubeSubtitle


class Scanner:
    """scan index and filesystem"""

    VIDEOS: str = EnvironmentSettings.MEDIA_DIR

    def __init__(
        self,
        task=False,
        ignore_error: bool = False,
    ) -> None:
        self.task = task
        self.ignore_error = ignore_error
        self.config = None
        self.to_delete: set[tuple[str, str]] = set()
        self.to_index: set[tuple[str, str]] = set()
        self.failed: list[tuple[str, str]] = []
        self.indexed: dict[str, str] = {}
        self.copies: Counter = Counter()
        self.sidecars: dict[str, list[str]] = defaultdict(list)
        self.missing_covers: set[str] = set()
        self.missing_sidecars: dict[str, list[str]] = {}

    def scan(self) -> None:
        """scan the filesystem"""
        self.sidecars.clear()
        downloaded = self._get_downloaded()
        if self.task:
            self.task.send_progress(["Get all videos indexed."])

        rows = list(
            Video.objects.order_by().values_list(
                "id", "media_url", "metadata__subtitles"
            )
        )
        self.indexed = {video_id: url for video_id, url, _ in rows}
        self.copies = Counter(youtube_id for youtube_id, _ in downloaded)
        self.to_delete = {
            (youtube_id, url)
            for youtube_id, url in self.indexed.items()
            if youtube_id not in self.copies
        }
        self.to_index = downloaded - set(self.indexed.items())
        self._find_missing_assets(rows, downloaded)

    def _find_missing_assets(self, rows, downloaded):
        """Schedule only missing covers or WebVTT indexes on unchanged rows."""
        unchanged = [
            (video_id, url, tracks)
            for video_id, url, tracks in rows
            if (video_id, url) in downloaded
        ]
        index_text = AppConfig().config["downloads"]["subtitle_index"]
        fragments = set(
            SubtitleFragment.objects.filter(
                video_id__in=[
                    video_id
                    for video_id, url, _ in unchanged
                    if self.sidecars.get(url)
                ]
            )
            .order_by()
            .values_list("video_id", "language")
            .distinct()
        )
        self.missing_covers.clear()
        self.missing_sidecars.clear()
        for video_id, url, tracks in unchanged:
            thumb = ThumbManager(video_id).vid_thumb_path(absolute=True)
            if not os.path.isfile(thumb):
                self.missing_covers.add(video_id)
                self.to_index.add((video_id, url))
            indexed_langs = {
                track.get("lang")
                for track in tracks or []
                if isinstance(track, dict)
            }
            missing = []
            for path in self.sidecars.get(url, ()):
                lang = YoutubeSubtitle.sidecar_language(path)
                if lang not in indexed_langs or (
                    index_text and (video_id, lang) not in fragments
                ):
                    missing.append(path)
            if missing:
                self.missing_sidecars[video_id] = missing
                self.to_index.add((video_id, url))

    def _get_downloaded(self) -> set[tuple[str, str]]:
        """Read the archive layout without following media or sidecar links."""
        if self.task:
            self.task.send_progress(["Scan your filesystem for videos."])

        downloaded = set()
        with os.scandir(self.VIDEOS) as channels:
            for channel in channels:
                if not channel.is_dir(follow_symlinks=False):
                    continue
                with os.scandir(channel.path) as files:
                    self._match_files(channel.name, files, downloaded)
        return downloaded

    def _match_files(self, channel, files, downloaded):
        for file in files:
            if not file.is_file(follow_symlinks=False):
                continue
            if file.name.endswith(".mp4"):
                downloaded.add((file.name[:-4], f"{channel}/{file.name}"))
            elif YoutubeSubtitle.sidecar_language(file.name):
                base = file.name.rsplit(".", 2)[0]
                self.sidecars[f"{channel}/{base}.mp4"].append(file.path)

    def apply(self) -> None:
        """apply all changes"""
        if not self.config:
            self.config = AppConfig().config

        self.delete()
        self.index()

    def delete(self) -> None:
        """delete videos from index"""
        if not self.to_delete:
            print("[scanner] nothing to delete")
            return

        if self.task:
            self.task.send_progress(
                [f"Check {len(self.to_delete)} missing videos for removal."]
            )

        for youtube_id, media_url in self.to_delete:
            # Watch rows depend on the video row. Keep those records so a
            # temporarily missing archive cannot erase an account's history.
            Video.objects.filter(
                pk=youtube_id, media_url=media_url, watches__isnull=True
            ).delete()

    def index(self) -> None:
        """index new, collect files that cannot be indexed"""
        if not self.to_index:
            print("[scanner] nothing to index")
            return

        total = len(self.to_index)
        for idx, (youtube_id, media_url) in enumerate(sorted(self.to_index)):
            self._notify(total, youtube_id, idx)
            reasons = self._index_single(youtube_id, media_url)
            if not reasons:
                continue

            reason = "; ".join(reasons)
            if not self.ignore_error:
                raise ValueError(f"{youtube_id}: {reason}")

            self.failed.append((media_url, reason))
            self._notify_error(media_url, reason)
            rand_sleep(self.config)

        self._report()

    def _index_single(self, youtube_id: str, media_url: str) -> list[str]:
        """Read local metadata first and use YouTube only when necessary."""
        channel_id = media_url.split("/", 1)[0]
        try:
            validate_import_destination(self.VIDEOS, channel_id, youtube_id)
        except ValueError:
            return ["invalid archive filename"]

        file_path = os.path.join(self.VIDEOS, media_url)
        reader = IndexFromEmbed(file_path, media_dir=self.VIDEOS)
        if self.indexed.get(youtube_id) == media_url:
            self._repair_existing(reader, youtube_id)
            return []

        if self.copies[youtube_id] > 1:
            return ["multiple archive paths for this video ID"]

        sidecars = sorted(self.sidecars.get(media_url, ()))
        reason = self._index_from_embed(
            reader, youtube_id, media_url, sidecars
        )
        if reason is None:
            self._cleanup(youtube_id)
            return []

        try:
            self._index_from_youtube(reader, youtube_id, channel_id, sidecars)
        except (ValueError, KeyError, OSError, CalledProcessError) as err:
            return [reason, f"not available on YouTube ({err})"]

        self._cleanup(youtube_id)
        rand_sleep(self.config)
        return []

    def _repair_existing(self, reader, youtube_id):
        video = YoutubeVideo(youtube_id)
        video.get_from_db()
        if not video.json_data:
            return
        if youtube_id in self.missing_covers:
            reader.restore_artwork(video)
        if sidecars := self.missing_sidecars.get(youtube_id):
            YoutubeSubtitle(video).index_archive_sidecars(
                sorted(sidecars), repair=True
            )

    def _index_from_embed(self, reader, youtube_id, media_url, sidecars):
        """Return a reason when the local block cannot restore this video."""
        try:
            embedded = reader.read_metadata(youtube_id, media_url=media_url)
            if embedded is None:
                return "no embedded metadata"
            reader.run_index(
                embedded,
                subtitle_files=sidecars,
            )
        except (
            ValueError,
            KeyError,
            TypeError,
            OverflowError,
            DataError,
            MutagenError,
            OSError,
            CalledProcessError,
        ):
            return "unreadable embedded metadata"

        return None

    @transaction.atomic
    def _index_from_youtube(self, reader, youtube_id, channel_id, sidecars):
        video = YoutubeVideo(youtube_id)
        video.get_from_youtube()
        metadata = video.youtube_meta
        if (
            not isinstance(metadata, dict)
            or metadata.get("id") != youtube_id
            or metadata.get("channel_id") != channel_id
        ):
            raise ValueError("Missing metadata for this archive path")
        video.build_json(
            media_path=reader.file_path,
            download_metadata=metadata,
            archived_mp4=True,
        )
        video.save_to_db()
        YoutubeSubtitle(video).index_archive_sidecars(sidecars)
        reader.restore_artwork(video)

    @staticmethod
    @transaction.atomic
    def _cleanup(youtube_id: str) -> None:
        """Clear fulfilled downloads while preserving explicit ignores."""
        if (
            Download.objects.select_for_update()
            .filter(pk=youtube_id, status="pending")
            .exists()
        ):
            PendingInteract(youtube_id=youtube_id).delete_item(
                print_error=False
            )

    def _notify(self, total, youtube_id, idx):
        """send notification"""
        if not self.task:
            return

        self.task.send_progress(
            message_lines=[
                f"Index or repair video {youtube_id}, {idx + 1}/{total}"
            ],
            progress=(idx + 1) / total,
        )

    def _notify_error(self, media_url, reason):
        """log single failure"""
        message = f"[scanner] Failed to index {media_url}: {reason}"
        print(message)
        if self.task:
            self.task.send_progress(
                message_lines=[message, "Continue..."], level="error"
            )

    def build_message(self) -> str:
        """summary with all files that could not be indexed"""
        lines = [f"{len(self.failed)} files could not be indexed, untouched."]
        lines.extend(f"{path}: {reason}" for path, reason in self.failed)
        return "\n".join(lines) if self.failed else "All files indexed."

    def _report(self) -> None:
        """end of run report to server log and task progress"""
        message = self.build_message()
        print(f"[scanner] {message}")
        if self.task and self.failed:
            self.task.send_progress(
                message_lines=message.split("\n")[:50], level="error"
            )
