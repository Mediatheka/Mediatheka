"""
functionality:
- handle yt_dlp
- build options and post processor
- download video files
- move to archive
"""

import logging
import os
import re
import shutil
import time

from appsettings.src.config import AppConfig
from channel.src.index import YoutubeChannel
from common.src.domain import download_data
from common.src.env_settings import EnvironmentSettings
from common.src.helper import (
    get_channel_overwrites,
    get_playlists,
    ignore_filelist,
    rand_sleep,
)
from common.src.runtime import RuntimeQueue
from django.db.models import F, Q
from download.models import IGNORE_TITLE_FILTER, Download, JSONMerge
from download.src.yt_dlp_base import YtWrap, safe_video_id
from playlist.models import PlaylistEntry
from playlist.src.index import YoutubePlaylist
from video.src.constants import VideoTypeEnum
from video.src.index import YoutubeVideo, index_new_video

logger = logging.getLogger(__name__)

# A catch-up run retries a failed video once a day. The gap is below 24 h so
# a failure some minutes into one run is due again when the next one starts.
RETRY_GAP_SECONDS = 20 * 60 * 60
RETRY_PERIOD_SECONDS = 7 * 24 * 60 * 60
# This many new failures in a row look like an outage, not broken videos.
MAX_CONSECUTIVE_FAILURES = 3


class DownloaderBase:
    """base class for shared config"""

    CACHE_DIR = EnvironmentSettings.CACHE_DIR
    MEDIA_DIR = EnvironmentSettings.MEDIA_DIR
    CHANNEL_QUEUE = "download:channel"
    PLAYLIST_QUEUE = "download:playlist:full"
    PLAYLIST_QUICK = "download:playlist:quick"
    VIDEO_QUEUE = "download:video"

    def __init__(self, task=None):
        self.task = task
        self.config = AppConfig().config
        self.channel_overwrites = get_channel_overwrites()


class VideoDownloader(DownloaderBase):
    """handle the video download functionality"""

    def __init__(self, task=False):
        super().__init__(task)
        self.obs = False
        self.pending_queue = RuntimeQueue("download:pending")
        self.active_lease = None
        self._build_obs()

    def run_queue(
        self, auto_only=False, *, reconcile_retention=True
    ) -> tuple[int, int]:
        """Process leased downloads until no queue items remain.

        A failed daily retry is not counted as failed: it must not repeat the
        whole job nor withhold cleanup."""
        logger.info("Download queue started: auto_only=%s", auto_only)
        downloaded = 0
        failed = 0
        consecutive = 0
        self.attempted = set()
        while True:
            video_data = self._get_next(auto_only)
            if not video_data:
                break
            youtube_id = video_data["youtube_id"]
            stopped = bool(self.task and self.task.is_stopped())
            with self.pending_queue.keepalive(youtube_id):
                if stopped:
                    success, ignored = False, False
                elif self._auto_ignore(video_data):
                    success, ignored = False, True
                else:
                    if self.attempted:
                        rand_sleep(self.config)
                    self.attempted.add(youtube_id)
                    success = self._process_queued_video(video_data)
                    ignored = False
            self.active_lease = None
            if success or ignored:
                self.pending_queue.ack(youtube_id)
                downloaded += success
                consecutive = 0
                continue
            self.pending_queue.release(youtube_id)
            new_failure = not stopped and not video_data.get("daily_retry")
            failed += new_failure
            consecutive += new_failure
            if stopped or consecutive >= MAX_CONSECUTIVE_FAILURES:
                break

        if not failed and not (self.task and self.task.is_stopped()):
            self._finish_run(auto_only, reconcile_retention, downloaded)
        logger.info(
            "Download queue finished: downloaded=%s failed=%s",
            downloaded,
            failed,
        )
        return downloaded, failed

    def _finish_run(self, auto_only, reconcile_retention, downloaded):
        """Clean up after a clean queue pass."""
        # ponytail: automatic checks reconcile from their own fetched entries.
        # Persist bounded scan evidence if cleanup must run after auto-download
        # rather than at the next due check; never fetch a channel here for it.
        # Failed or stopped batches cannot grant destructive reconciliation.
        if reconcile_retention and not auto_only and downloaded:
            from download.src.rolling_window import reconcile_windows

            reconcile_windows(self.config, self.task)
        # Reconciliation is stoppable; postprocessing can prune media.
        if not (self.task and self.task.is_stopped()):
            DownloadPostProcess(self.task).run()

    def _process_queued_video(self, video_data) -> bool:
        """Download, index, and archive one leased queue item."""
        youtube_id = video_data["youtube_id"]
        channel_id = video_data["channel_id"]
        logger.info(
            "Video download started: video_id=%s", safe_video_id(youtube_id)
        )
        self._notify(video_data, "Validate download format")
        if not self._dl_single_vid(
            youtube_id, channel_id, video_data.get("daily_retry", False)
        ):
            logger.warning(
                "Video download failed; queue item retained: video_id=%s",
                safe_video_id(youtube_id),
            )
            return False

        self._notify(video_data, "Add video metadata to index", progress=1)
        video_type = VideoTypeEnum(video_data["vid_type"])
        vid_dict = index_new_video(youtube_id, video_type=video_type)
        RuntimeQueue(self.CHANNEL_QUEUE).add(channel_id)
        RuntimeQueue(self.VIDEO_QUEUE).add(youtube_id)
        self._notify(video_data, "Move downloaded file to archive")
        self.move_to_archive(vid_dict)
        if self.config["downloads"].get("add_metadata") == "simple":
            video = YoutubeVideo(youtube_id)
            video.json_data = vid_dict
            video.embed_metadata(from_download=True)
        self._delete_from_pending(youtube_id)
        logger.info(
            "Video download archived and indexed: video_id=%s",
            safe_video_id(youtube_id),
        )
        return True

    def _auto_ignore(self, video_data) -> bool:
        """check current channel settings before downloading a queued video"""
        channel = YoutubeChannel(video_data["channel_id"])
        channel.get_from_db()
        if not channel.json_data:
            return False

        pattern = channel.get_overwrites().get("auto_ignore_filter")
        title = video_data.get("title")
        if not pattern or not title:
            return False

        try:
            if re.search(pattern, title) is None:
                return False
        except re.error as err:
            print(f"{channel.youtube_id}: invalid auto-ignore filter: {err}")
            return False

        youtube_id = video_data["youtube_id"]
        Download.objects.filter(pk=youtube_id).update(
            status="ignore",
            metadata=JSONMerge(
                F("metadata"), {"ignore_reason": IGNORE_TITLE_FILTER}
            ),
        )
        self._notify(video_data, "Auto-ignored by channel title filter")
        print(f"{youtube_id}: auto-ignored by channel title filter")
        return True

    def _notify(self, video_data, message, progress=False):
        """send progress notification to task"""
        if not self.task:
            return

        typ = VideoTypeEnum(video_data["vid_type"]).value.rstrip("s").title()
        title = video_data.get("title")
        self.task.send_progress(
            [f"Processing {typ}: {title}", message],
            progress=progress,
            youtube_id=video_data.get("youtube_id"),
        )

    def _get_next(self, auto_only):
        """Lease the next item: untried ones, retries of this job, then, in
        catch-up runs, failures of earlier days."""
        pending = Download.objects.filter(status="pending").exclude(
            pk__in=self.attempted
        )
        if auto_only:
            pending = pending.filter(metadata__auto_start=True)
        failed = pending.filter(metadata__has_key="message")
        passes = [(pending.exclude(metadata__has_key="message"), False)]
        request = getattr(self.task, "request", None)
        if getattr(request, "retries", 0):
            passes.append(
                (failed.filter(metadata__retry_task_id=request.id), False)
            )
        if not auto_only:
            passes.append((self._due_daily(failed), True))
        for eligible, daily_retry in passes:
            item_id, _ = self.pending_queue.get_next(
                eligible=eligible.values("pk")
            )
            if not item_id:
                continue
            item = eligible.filter(pk=item_id).first()
            if not item:
                self.pending_queue.release(item_id)
                return False
            self.active_lease = item_id
            return {**download_data(item), "daily_retry": daily_retry}
        return False

    @staticmethod
    def _due_daily(failed):
        """Failures not tried today, up to a week after the first one. Rows
        from before failures were dated start their week now."""
        now = int(time.time())
        undated = ~Q(metadata__has_key="first_failed_at")
        due = Q(
            metadata__first_failed_at__gt=now - RETRY_PERIOD_SECONDS,
            metadata__last_failed_at__lte=now - RETRY_GAP_SECONDS,
        )
        return failed.filter(undated | due)

    def _progress_hook(self, response):
        """Process progress and honor task cancellation."""
        if self.task and self.task.is_stopped():
            raise InterruptedError("Download task stopped")
        if getattr(
            self, "active_lease", None
        ) and not self.pending_queue.renew(self.active_lease):
            raise InterruptedError("Download queue lease expired")
        progress = False
        try:
            size = response.get("_total_bytes_str")
            if size.strip() == "N/A":
                size = response.get("_total_bytes_estimate_str", "N/A")

            percent = response["_percent_str"]
            progress = float(percent.strip("%")) / 100
            speed = response["_speed_str"]
            eta = response["_eta_str"]
            message = f"{percent} of {size} at {speed} - time left: {eta}"
        except KeyError:
            message = "processing"

        if self.task:
            info = response["info_dict"]
            self.task.send_progress(
                [info["title"], message],
                progress=progress,
                youtube_id=info.get("id"),
            )

    def _build_obs(self):
        """collection to build all obs passed to yt-dlp"""
        self._build_obs_basic()
        self._build_obs_user()
        self._build_obs_postprocessors()

    def _build_obs_basic(self):
        """initial obs"""
        self.obs = {
            "merge_output_format": "mp4",
            "outtmpl": (self.CACHE_DIR + "/download/%(id)s.mp4"),
            "progress_hooks": [self._progress_hook],
            "noprogress": True,
            "continuedl": True,
            "writethumbnail": False,
            "noplaylist": True,
            "color": "no_color",
        }

    def _build_obs_user(self):
        """build user customized options"""
        if self.config["downloads"]["format"]:
            self.obs["format"] = self.config["downloads"]["format"]
        if self.config["downloads"]["format_sort"]:
            format_sort = self.config["downloads"]["format_sort"]
            format_sort_list = [i.strip() for i in format_sort.split(",")]
            self.obs["format_sort"] = format_sort_list
        # rates are stored in kB/s
        if self.config["downloads"]["limit_speed"]:
            self.obs["ratelimit"] = (
                self.config["downloads"]["limit_speed"] * 1000
            )

        throttle = self.config["downloads"]["throttledratelimit"]
        if throttle:
            self.obs["throttledratelimit"] = throttle * 1000

    def _build_obs_postprocessors(self):
        """add postprocessor to obs"""
        postprocessors = []

        if self.config["downloads"]["add_metadata"] is True:
            # full metadata is added in DownloadPostProcess
            postprocessors.append(
                {
                    "key": "FFmpegMetadata",
                    "add_chapters": True,
                }
            )

        self.obs["postprocessors"] = postprocessors

    def _set_overwrites(self, obs: dict, channel_id: str) -> None:
        """add overwrites to obs"""
        overwrites = self.channel_overwrites.get(channel_id)
        if overwrites and overwrites.get("download_format"):
            obs["format"] = overwrites.get("download_format")

    def _dl_single_vid(
        self, youtube_id: str, channel_id: str, daily_retry: bool = False
    ) -> bool:
        """download single video"""
        obs = self.obs.copy()
        self._set_overwrites(obs, channel_id)
        dl_cache = os.path.join(self.CACHE_DIR, "download")

        success, message = YtWrap(obs, self.config).download(youtube_id)
        if not success:
            self._handle_error(
                youtube_id,
                message,
                (
                    None
                    if daily_retry
                    else getattr(
                        getattr(self.task, "request", None), "id", None
                    )
                ),
            )

        if self.obs["writethumbnail"]:
            # webp files don't get cleaned up automatically
            all_cached = ignore_filelist(os.listdir(dl_cache))
            to_clean = [i for i in all_cached if not i.endswith(".mp4")]
            for file_name in to_clean:
                file_path = os.path.join(dl_cache, file_name)
                os.remove(file_path)

        return success

    @staticmethod
    def _handle_error(youtube_id, message, task_id=None):
        """Store the error, its dates and the task that may retry it."""
        item = Download.objects.filter(pk=youtube_id).first()
        if item:
            now = int(time.time())
            item.metadata["message"] = message
            item.metadata.setdefault("first_failed_at", now)
            item.metadata["last_failed_at"] = now
            item.metadata.pop("retry_task_id", None)
            if task_id:
                item.metadata["retry_task_id"] = task_id
            item.save(update_fields=["metadata"])

    def move_to_archive(self, vid_dict):
        """move downloaded video from cache to archive"""
        # make folder
        folder = os.path.join(
            self.MEDIA_DIR, vid_dict["channel"]["channel_id"]
        )
        if not os.path.exists(folder):
            os.makedirs(folder)

        # move media file
        media_file = vid_dict["youtube_id"] + ".mp4"
        old_path = os.path.join(self.CACHE_DIR, "download", media_file)
        new_path = os.path.join(self.MEDIA_DIR, vid_dict["media_url"])
        shutil.move(old_path, new_path, copy_function=shutil.copyfile)

    @staticmethod
    def _delete_from_pending(youtube_id):
        """delete downloaded video from pending index if its there"""
        Download.objects.filter(pk=youtube_id).delete()

    def _reset_auto(self):
        """reset autostart to defaults after queue stop"""
        updated = 0
        for item in Download.objects.filter(metadata__auto_start=True):
            item.metadata["auto_start"] = False
            item.save(update_fields=["metadata"])
            updated += 1
        if updated:
            print(f"[download] reset auto start on {updated} videos.")


class DownloadPostProcess(DownloaderBase):
    """handle task to run after download queue finishes"""

    def run(self):
        """run all functions"""
        self.refresh_playlist()
        self.match_videos()
        self.embed_metadata()

        RuntimeQueue(self.VIDEO_QUEUE).clear()

    def refresh_playlist(self) -> None:
        """match videos with playlists"""
        self.add_playlists_to_refresh()

        queue = RuntimeQueue(self.PLAYLIST_QUEUE)
        while queue.length():
            total = queue.length()
            playlist_id, idx = queue.get_next()
            if not playlist_id:
                break

            try:
                with queue.keepalive(playlist_id):
                    playlist = YoutubePlaylist(playlist_id)
                    playlist.update_playlist(skip_on_empty=True)
                    if not playlist.json_data:
                        raise ValueError("no json data extracted for playlist")
            except ValueError as err:
                message = [
                    f"{playlist_id}: skip failed playlist import",
                    str(err),
                ]
                print(message)
                if self.task:
                    self.task.send_progress(message)
                continue

            queue.ack(playlist_id)
            if not self.task:
                continue

            channel_name = playlist.json_data["playlist_channel"]
            playlist_title = playlist.json_data["playlist_name"]
            message = [
                f"Post Processing Playlists for: {channel_name}",
                f"{playlist_title} [{idx}/{total}]",
            ]
            progress = idx / total
            self.task.send_progress(message, progress=progress)
            rand_sleep(self.config)

    def add_playlists_to_refresh(self) -> None:
        """add playlists to refresh"""
        if self.task:
            message = ["Post Processing Playlists", "Scanning for Playlists"]
            self.task.send_progress(message)

        self._add_playlist_sub()
        self._add_channel_playlists()
        self._add_video_playlists()

    def _add_playlist_sub(self):
        """add subscribed playlists to refresh"""
        playlists = get_playlists(subscribed_only=True, source=["playlist_id"])
        to_add = [i["playlist_id"] for i in playlists]
        RuntimeQueue(self.PLAYLIST_QUEUE).add_list(to_add)

    def _add_channel_playlists(self):
        """add playlists from channels to refresh"""
        queue = RuntimeQueue(self.CHANNEL_QUEUE)
        while True:
            channel_id, _ = queue.get_next()
            if not channel_id:
                break

            with queue.keepalive(channel_id):
                channel = YoutubeChannel(channel_id)
                channel.get_from_db()
                if channel.json_data:
                    overwrites = channel.get_overwrites()
                    if overwrites.get("index_playlists"):
                        channel.get_all_playlists()
                        to_add = [i[0] for i in channel.all_playlists]
                        RuntimeQueue(self.PLAYLIST_QUEUE).add_list(to_add)
            queue.ack(channel_id)

    def _add_video_playlists(self):
        """add other playlists for quick sync"""
        queued = RuntimeQueue(self.PLAYLIST_QUEUE).get_all()
        video_ids = RuntimeQueue(self.VIDEO_QUEUE).get_all()
        to_add = list(
            PlaylistEntry.objects.filter(video_id__in=video_ids)
            .exclude(playlist_id__in=queued)
            .values_list("playlist_id", flat=True)
            .distinct()
        )
        RuntimeQueue(self.PLAYLIST_QUICK).add_list(to_add)

    def match_videos(self) -> None:
        """scan rest of indexed playlists to match videos"""
        queue = RuntimeQueue(self.PLAYLIST_QUICK)
        while queue.length():
            total = queue.length()
            playlist_id, idx = queue.get_next()
            if not playlist_id:
                break

            with queue.keepalive(playlist_id):
                playlist = YoutubePlaylist(playlist_id)
                playlist.get_from_db()
                if not playlist.json_data:
                    print(f"{playlist_id}: skip failed playlist import")
                    queue.release(playlist_id)
                    continue

                playlist.add_vids_to_playlist()
                playlist.remove_vids_from_playlist()
                playlist.match_local()
            queue.ack(playlist_id)

            if not self.task:
                continue

            message = [
                "Post Processing Playlists.",
                f"Validate Playlists: - {idx}/{total}",
            ]
            progress = idx / total
            self.task.send_progress(message, progress=progress)

    def embed_metadata(self):
        """embed metadata in media file"""
        if self.config["downloads"].get("add_metadata") is not True:
            return

        queue = RuntimeQueue(self.VIDEO_QUEUE)
        video_ids = queue.get_all()
        total = len(video_ids)

        for idx, youtube_id in enumerate(video_ids, start=1):
            YoutubeVideo(youtube_id).embed_metadata()
            queue.ack(youtube_id)

            if not self.task:
                continue

            message = [
                "Post Processing Videos.",
                f"Embed metadata: - {idx}/{total}",
            ]
            progress = idx / total
            self.task.send_progress(message, progress=progress)
