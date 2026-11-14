"""
Functionality:
- scan the filesystem to delete or index
"""

import os
from subprocess import CalledProcessError

from appsettings.src.config import AppConfig
from common.src.env_settings import EnvironmentSettings
from common.src.helper import ignore_filelist, rand_sleep
from download.src.queue_interact import PendingInteract
from mutagen import MutagenError
from video.models import Video
from video.src.index import YoutubeVideo, index_new_video
from video.src.meta_embed import IndexFromEmbed


class Scanner:
    """scan index and filesystem"""

    VIDEOS: str = EnvironmentSettings.MEDIA_DIR

    def __init__(
        self,
        task=False,
        ignore_error: bool = False,
        prefer_local: bool = False,
    ) -> None:
        self.task = task
        self.ignore_error = ignore_error
        self.prefer_local = prefer_local
        self.config = None
        self.to_delete: set[tuple[str, str]] = set()
        self.to_index: set[tuple[str, str]] = set()
        self.failed: list[tuple[str, str]] = []

    def scan(self) -> None:
        """scan the filesystem"""
        downloaded = self._get_downloaded()
        indexed = self._get_indexed()
        self.to_index = downloaded - indexed
        self.to_delete = indexed - downloaded

    def _get_downloaded(self) -> set[tuple[str, str]]:
        """get downloaded ids"""
        if self.task:
            self.task.send_progress(["Scan your filesystem for videos."])

        downloaded: set = set()
        channels = ignore_filelist(os.listdir(self.VIDEOS))
        for channel in channels:
            folder = os.path.join(self.VIDEOS, channel)
            if not os.path.isdir(folder):
                continue

            files = ignore_filelist(os.listdir(folder))
            downloaded.update(
                {
                    (i.split(".")[0], f"{channel}/{i}")
                    for i in files
                    if i.endswith(".mp4")
                }
            )

        return downloaded

    def _get_indexed(self) -> set[tuple[str, str]]:
        """get all indexed ids"""
        if self.task:
            self.task.send_progress(["Get all videos indexed."])

        return set(Video.objects.values_list("id", "media_url"))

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
                [f"Remove {len(self.to_delete)} videos from index."]
            )

        for youtube_id, _ in self.to_delete:
            YoutubeVideo(youtube_id).delete_media_file()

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
        """index one file, embedded and remote order by prefer_local.

        Returns failure reasons, empty on success. Files are never touched
        on failure.
        """
        file_path = os.path.join(self.VIDEOS, media_url)
        reasons: list[str] = []
        if self.prefer_local:
            reason = self._index_from_embed(file_path, youtube_id)
            if reason is None:
                return reasons
            reasons.append(reason)

        try:
            index_new_video(youtube_id)
            self._cleanup(youtube_id)
            YoutubeVideo(youtube_id).embed_metadata()
            rand_sleep(self.config)
            return []
        except (
            ValueError,
            KeyError,
            FileNotFoundError,
            CalledProcessError,
        ) as err:
            reasons.append(f"not available on YouTube ({err})")

        if not self.prefer_local:
            reason = self._index_from_embed(file_path, youtube_id)
            if reason is None:
                return []
            reasons.insert(0, reason)

        return reasons

    def _index_from_embed(self, file_path: str, youtube_id: str) -> str | None:
        """index from embedded metadata, return failure reason or None.

        Embedded user config (subscription, overwrites, watched) is ignored
        so imported channels stay unsubscribed and never get a rolling window.
        """
        try:
            json_data = IndexFromEmbed(
                file_path, use_user_conf=False, config=self.config
            ).run_index()
        except (ValueError, MutagenError, OSError) as err:
            return f"unreadable embedded metadata ({err})"

        if not json_data:
            return "no embedded metadata"

        self._cleanup(youtube_id)
        return None

    @staticmethod
    def _cleanup(youtube_id: str) -> None:
        """clean up from queue"""
        PendingInteract(youtube_id=youtube_id).delete_item(print_error=False)

    def _notify(self, total, youtube_id, idx):
        """send notification"""
        if not self.task:
            return

        self.task.send_progress(
            message_lines=[
                f"Index missing video {youtube_id}, {idx + 1}/{total}"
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
