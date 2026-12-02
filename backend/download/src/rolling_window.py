"""Bounded regular-video retention; failed fetches never grant deletion.
Videos in subscribed or custom playlists are exempt."""

from channel.models import Channel
from channel.src.remote_query import get_last_channel_videos
from common.src.domain import video_data
from django.db import transaction
from django.db.models import Q
from download.models import Download
from download.src.queue import delete_and_ignore
from playlist.models import PlaylistEntry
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
    """Manual scans and downloads may fetch rolling windows on demand."""
    from common.src.helper import get_channels

    for channel in get_channels(subscribed_only=True):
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
        """Read channel settings once per cleanup boundary. The stored window
        only applies while subscribed."""
        channel = Channel.objects.filter(
            pk=self.channel_id, subscribed=True
        ).first()
        return channel.overrides if channel else {}

    def enabled(self, settings):
        """Explicitly disabled regular subscriptions stay disabled."""
        if window_size(settings) is None:
            return False
        depth = settings.get("subscriptions_channel_size")
        if depth is None:
            depth = self.config["subscriptions"]["channel_size"]
        return depth != 0

    def reconcile(self, entries=None, *, fetched_limit=None):
        """Require bounded fetch success and finished downloads to prune."""
        settings = self.settings()
        if not self.enabled(settings):
            self._log("skipped, disabled")
            return
        if self.task and self.task.is_stopped():
            self._log("skipped, stopped")
            return
        size = window_size(settings)
        entries_reused = entries is not None
        if entries_reused and fetched_limit != size:
            self._log("skipped, stale fetch limit")
            return
        if entries is None:
            entries = self._fetch(size)
            if entries is None:
                return
        if not self._valid_entries(entries):
            self._log("skipped, empty or invalid fetch")
            return
        targets = {entry["id"] for entry in entries}
        pending, errored = self.pending_downloads()
        archived = [
            video
            for video in Video.objects.filter(
                channel_id=self.channel_id, video_type="videos"
            )
            if video.video_type == "videos"
        ]
        pinned = self.pinned({v.pk for v in archived} | pending)
        if self.task and self.task.is_stopped():
            self._log("skipped, stopped")
            return
        # A queued playlist video outside the window fills no window slot.
        if pending - (pinned - targets):
            self._log("skipped, pending downloads")
            return
        kept = [v for v in archived if v.pk not in targets and v.pk in pinned]
        stale = [
            video_data(v)
            for v in archived
            if v.pk not in targets and v.pk not in pinned
        ]
        deleted = self._prune(stale, size, entries_reused)
        self._log(
            f"size={size} fetched={len(entries)} archived={len(archived)} "
            f"pinned={len(kept)} deleted={deleted}"
            + (f" errored={errored}" if errored else "")
        )

    @staticmethod
    def _valid_entries(entries):
        return entries and all(entry and entry.get("id") for entry in entries)

    def _fetch(self, size):
        try:
            return get_last_channel_videos(
                self.channel_id,
                self.config,
                limit=size,
                query_filter=VideoTypeEnum.VIDEOS,
            )
        except (ValueError, KeyError, TypeError, OSError) as err:
            self._log(f"skipped, fetch failed: {err}")
            return None

    def _prune(self, stale, size, reused):
        if reused:
            return self._prune_reused(stale, size)
        # The remote lookup takes long enough to unsubscribe meanwhile.
        if not Channel.objects.filter(
            pk=self.channel_id, subscribed=True
        ).exists():
            self._log("skipped, no longer subscribed")
            return 0
        delete_and_ignore(stale)
        return len(stale)

    @transaction.atomic
    def _prune_reused(self, stale, size):
        # Policy writes must not race the final check and destructive pruning.
        channel = (
            Channel.objects.select_for_update()
            .filter(pk=self.channel_id)
            .first()
        )
        if (
            not channel
            or not channel.subscribed
            or not self.enabled(channel.overrides)
            or window_size(channel.overrides) != size
        ):
            self._log("skipped, retention policy changed")
            return 0
        delete_and_ignore(stale)
        return len(stale)

    def pending_downloads(self):
        """Regular downloads the queue will still process, and the count of
        failed ones. A failed row (metadata.message) can stay pending for
        good, so it must not postpone pruning."""
        downloadable, errored = set(), 0
        for pk, metadata in Download.objects.filter(
            channel_id=self.channel_id,
            status="pending",
            video_type="videos",
        ).values_list("pk", "metadata"):
            if "message" in (metadata or {}):
                errored += 1
            else:
                downloadable.add(pk)
        return downloadable, errored

    @staticmethod
    def pinned(video_ids):
        """Subscribed and custom playlists keep their videos; playlists that
        are only indexed pin nothing."""
        if not video_ids:
            return set()
        return set(
            PlaylistEntry.objects.filter(
                Q(playlist__subscribed=True)
                | Q(playlist__playlist_type="custom"),
                video_id__in=video_ids,
            ).values_list("video_id", flat=True)
        )

    def _log(self, message):
        """One outcome line per channel and reconcile."""
        print(f"{self.channel_id}: rolling window {message}")
