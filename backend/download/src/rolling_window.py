"""Bounded regular-video retention; failed fetches never grant deletion."""

from channel.models import Channel
from channel.src.remote_query import get_last_channel_videos
from common.src.domain import video_data
from download.models import Download
from download.src.queue import delete_and_ignore
from video.models import Video
from video.src.constants import VideoTypeEnum


def window_size(overwrites):
    """Validate persisted settings without coercing bools or floats."""
    value = overwrites.get("rolling_window_size")
    if value is not None and (
        type(value) is not int or not 1 <= value <= 2147483647
    ):
        raise ValueError(
            "rolling_window_size must be 1–2147483647 (integer) or null"
        )
    return value


def reconcile_windows(config, task=None):
    """Existing scans and downloads share one cleanup boundary."""
    from common.src.helper import get_channels

    for channel in get_channels(subscribed_only=False):
        if (
            channel.get("channel_overwrites", {}).get("rolling_window_size")
            is None
        ):
            continue
        try:
            RollingWindow(channel["channel_id"], config, task).reconcile()
        except (ValueError, KeyError, TypeError, OSError) as err:
            print(f"{channel['channel_id']}: rolling cleanup refused: {err}")


class RollingWindow:
    """Trust newest-first tab order, wait for pending regular downloads."""

    def __init__(self, channel_id, config, task=None):
        self.channel_id = channel_id
        self.config = config
        self.task = task

    def settings(self):
        """Read channel settings once per cleanup boundary."""
        channel = Channel.objects.filter(pk=self.channel_id).first()
        return channel.overrides if channel else {}

    def enabled(self, settings):
        """Explicitly disabled regular subscriptions stay disabled."""
        if window_size(settings) is None:
            return False
        depth = settings.get("subscriptions_channel_size")
        if depth is None:
            depth = self.config["subscriptions"]["channel_size"]
        return depth != 0

    def reconcile(self):
        """Require bounded fetch success and finished downloads to prune."""
        settings = self.settings()
        if not self.enabled(settings):
            self._log("skipped, disabled")
            return
        if self.task and self.task.is_stopped():
            self._log("skipped, stopped")
            return
        size = window_size(settings)
        try:
            entries = get_last_channel_videos(
                self.channel_id,
                self.config,
                limit=size,
                query_filter=VideoTypeEnum.VIDEOS,
            )
        except (ValueError, KeyError, TypeError, OSError) as err:
            self._log(f"skipped, fetch failed: {err}")
            return
        if not entries or any(
            not entry or not entry.get("id") for entry in entries
        ):
            self._log("skipped, empty or invalid fetch")
            return
        targets = {entry["id"] for entry in entries}
        pending = Download.objects.filter(
            channel_id=self.channel_id, status="pending", video_type="videos"
        ).exists()
        if self.task and self.task.is_stopped():
            self._log("skipped, stopped")
            return
        if pending:
            self._log("skipped, pending downloads")
            return
        archived = [
            video
            for video in Video.objects.filter(
                channel_id=self.channel_id, video_type="videos"
            )
            if video.video_type == "videos"
        ]
        stale = [video_data(v) for v in archived if v.pk not in targets]
        delete_and_ignore(stale)
        self._log(
            f"size={size} fetched={len(entries)} "
            f"archived={len(archived)} deleted={len(stale)}"
        )

    def _log(self, message):
        """One outcome line per channel and reconcile."""
        print(f"{self.channel_id}: rolling window {message}")
