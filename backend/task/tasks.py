"""Registered YouTube Archivar background task functions."""

from appsettings.src.backup import PostgreSQLBackup
from appsettings.src.config import AppConfig, ReleaseVersion
from appsettings.src.filesystem import Scanner
from appsettings.src.manual import ImportFolderScanner
from appsettings.src.reindex import (
    Reindex,
    ReindexManual,
    ReindexPopulate,
    VideoAvailability,
)
from channel.models import Channel
from channel.src.index import YoutubeChannel
from channel.src.podcasts import refresh_podcasts as refresh_channel_podcasts
from common.src.urlparser import ParsedURLType, Parser
from download.src.queue import PendingList
from download.src.subscriptions import SubscriptionHandler, SubscriptionScanner
from download.src.thumbnails import ThumbValidator
from download.src.yt_dlp_handler import VideoDownloader
from task.src.task_manager import TaskManager


def update_subscribed(self, *, automatic=None):
    manager = TaskManager()
    manager.init(self)
    handler = SubscriptionScanner(task=self)
    added = handler.scan(automatic=automatic)
    if added and handler.auto_start:
        from task.jobs import enqueue_task

        enqueue_task("download_pending", auto_only=True)
    return f"Found {added} videos to add to the queue." if added else None


def refresh_podcasts(self):
    channel_ids = list(
        Channel.objects.filter(subscribed=True)
        .order_by("pk")
        .values_list("pk", flat=True)
    )
    total = len(channel_ids)
    refreshed = 0
    for index, channel_id in enumerate(channel_ids):
        if self.is_stopped():
            break
        config = AppConfig().config
        if not config["subscriptions"].get("podcast_detection", False):
            break
        self.send_progress(
            [f"Checking channel {index + 1}/{total} for podcasts."],
            progress=index / total,
        )
        refreshed += refresh_channel_podcasts(channel_id, config, self)
    return f"Refreshed podcast labels for {refreshed}/{total} channels."


def download_pending(self, auto_only=False, *, reconcile_retention=True):
    manager = TaskManager()
    manager.init(self)
    downloaded, failed = VideoDownloader(task=self).run_queue(
        auto_only=auto_only, reconcile_retention=reconcile_retention
    )
    if failed and not self.is_stopped():
        from procrastinate import RetryDecision, exceptions

        self.send_progress(["Videos failed; retrying job."])
        raise exceptions.JobRetry(RetryDecision(retry_in={"seconds": 60}))
    return f"downloaded {downloaded} video(s)." if downloaded else None


def extrac_dl(
    self,
    youtube_ids: str | list[ParsedURLType],
    auto_start=False,
    flat=False,
    force=False,
    status="pending",
):
    manager = TaskManager()
    manager.init(self)
    to_add = (
        Parser(youtube_ids).parse()
        if isinstance(youtube_ids, str)
        else youtube_ids
    )
    added = PendingList(
        youtube_ids=to_add,
        task=self,
        auto_start=auto_start,
        flat=flat,
        force=force,
    ).parse_url_list(status=status)
    if auto_start:
        from task.jobs import enqueue_task

        enqueue_task("download_pending", auto_only=True)
    return f"added {added} Videos to Queue" if added else None


def check_reindex(self, data=False, extract_videos=False, *, scheduled=False):
    # Retain the old argument shape for jobs persisted before the split.
    if data is not False:
        data = {kind: ids for kind, ids in data.items() if kind != "video"}
        if not data:
            return None
        self.send_progress(["Queue channels and playlists for refresh."])
        ReindexManual().extract_data(data)
    manager = TaskManager()
    manager.init(self)
    if data is False:
        populate = ReindexPopulate()
        populate.get_interval()
        populate.add_outdated()
    handler = Reindex(task=self)
    handler.reindex_all()
    return handler.build_message()


def check_video_availability(self):
    manager = TaskManager()
    manager.init(self)
    checked = VideoAvailability(task=self).check()
    return f"Checked availability for {checked} videos." if checked else None


# Older queued jobs can still pass prefer_local. Both modes now read MP4 first.
def manual_import(self, ignore_error, prefer_local=None):
    manager = TaskManager()
    manager.init(self)
    return ImportFolderScanner(task=self, ignore_error=ignore_error).scan()


def run_backup(self, reason="auto"):
    manager = TaskManager()
    manager.init(self)
    return PostgreSQLBackup(reason=reason, task=self).create_backup()


def run_restore_backup(self, filename):
    manager = TaskManager()
    manager.init(self)
    self.send_progress(["Restoring backup"])
    PostgreSQLBackup(task=self).restore(filename)
    return f"backup restore completed: {filename}"


def rescan_filesystem(self, ignore_error, prefer_local=None):
    manager = TaskManager()
    manager.init(self)
    handler = Scanner(task=self, ignore_error=ignore_error)
    handler.scan()
    handler.apply()
    return handler.build_message()


def thumbnail_check(self):
    manager = TaskManager()
    manager.init(self)
    thumbnail = ThumbValidator(task=self)
    thumbnail.validate()
    thumbnail.clean_up()


def subscribe_to(
    self,
    url_str: str,
    expected_type: str | bool = False,
    preset: str | None = None,
    keep_latest: int | None = None,
    account_id: int | None = None,
):
    manager = TaskManager()
    manager.init(self)
    return SubscriptionHandler(
        url_str,
        task=self,
        preset=preset,
        keep_latest=keep_latest,
        account_id=account_id,
    ).subscribe(expected_type)


def index_channel_playlists(self, channel_id):
    manager = TaskManager()
    manager.init(self)
    return YoutubeChannel(channel_id, task=self).index_channel_playlists()


def version_check(self):
    return ReleaseVersion().check()


TASKS = {
    "update_subscribed": update_subscribed,
    "refresh_podcasts": refresh_podcasts,
    "download_pending": download_pending,
    "extract_download": extrac_dl,
    "check_reindex": check_reindex,
    "check_video_availability": check_video_availability,
    "manual_import": manual_import,
    "run_backup": run_backup,
    "restore_backup": run_restore_backup,
    "rescan_filesystem": rescan_filesystem,
    "thumbnail_check": thumbnail_check,
    "index_playlists": index_channel_playlists,
    "subscribe_to": subscribe_to,
    "version_check": version_check,
}
