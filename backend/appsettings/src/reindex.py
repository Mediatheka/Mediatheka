"""Scheduled availability checks and channel and playlist refreshes."""

from datetime import datetime, timedelta
from typing import Literal, TypedDict

from appsettings.src.config import AppConfig
from channel.models import Channel
from channel.src.index import YoutubeChannel
from channel.src.remote_query import get_last_channel_videos
from common.src.helper import rand_sleep
from common.src.runtime import RuntimeQueue, RuntimeStore
from django.db.models import F, Q
from django.utils import timezone
from download.src.yt_dlp_base import CookieHandler
from playlist.models import Playlist
from playlist.src.index import YoutubePlaylist
from task.models import CustomPeriodicTask
from video.models import Video
from video.src.index import YoutubeVideo


class ReindexConfigType(TypedDict):
    """represents config type"""

    index_name: str
    queue_name: str


class ReindexBase:
    """base config class for reindex task"""

    REINDEX_CONFIG: dict[str, ReindexConfigType] = {
        "channel": {
            "index_name": "channel",
            "queue_name": "reindex:channel",
        },
        "playlist": {
            "index_name": "playlist",
            "queue_name": "reindex:playlist",
        },
    }

    MULTIPLY = 1.2

    def __init__(self):
        self.config = AppConfig().config
        self.now = int(datetime.now().timestamp())

    def populate(self, all_ids, reindex_config: ReindexConfigType):
        """add all to reindex ids to leased PostgreSQL queue"""
        if not all_ids:
            return

        RuntimeQueue(queue_name=reindex_config["queue_name"]).add_list(all_ids)


class ReindexPopulate(ReindexBase):
    """queue outdated channels and playlists"""

    INTERVAL_DEFAULT: int = 90

    def __init__(self):
        super().__init__()
        self.interval = self.INTERVAL_DEFAULT

    def get_interval(self) -> None:
        """get reindex days interval from task"""
        try:
            task = CustomPeriodicTask.objects.get(name="check_reindex")
        except CustomPeriodicTask.DoesNotExist:
            return

        task_config = task.task_config
        if task_config.get("days"):
            self.interval = task_config.get("days")

    def add_outdated(self) -> None:
        """add outdated documents"""
        for reindex_config in self.REINDEX_CONFIG.values():
            total_hits = self._get_total_hits(reindex_config)
            daily_should = self._get_daily_should(total_hits)
            all_ids = self._get_outdated_ids(reindex_config, daily_should)
            self.populate(all_ids, reindex_config)

    @staticmethod
    def _get_total_hits(reindex_config: ReindexConfigType) -> int:
        """get total hits from index"""
        model = {
            "channel": Channel,
            "playlist": Playlist,
        }[reindex_config["index_name"]]
        return model.objects.filter(active=True).count()

    def _get_daily_should(self, total_hits: int) -> int:
        """calc how many should reindex daily"""
        daily_should = int((total_hits // self.interval + 1) * self.MULTIPLY)
        if daily_should >= 10000:
            daily_should = 9999

        return daily_should

    def _get_outdated_ids(
        self, reindex_config: ReindexConfigType, daily_should: int
    ) -> list[str]:
        """get outdated from index_name"""
        model = {
            "channel": Channel,
            "playlist": Playlist,
        }[reindex_config["index_name"]]
        cutoff = self.now - self.interval * 24 * 60 * 60
        return list(
            model.objects.filter(active=True, last_refresh__lte=cutoff)
            .order_by("last_refresh")
            .values_list("pk", flat=True)[:daily_should]
        )


class ReindexManual(ReindexBase):
    """Queue channels and playlists for manual refresh."""

    def extract_data(self, data) -> None:
        for kind, values in data.items():
            self.populate(values, self.REINDEX_CONFIG[kind])


def youtube_cookie_is_valid(config) -> bool:
    """Only validate the cookie when cookie import is enabled."""
    return (
        not config["downloads"]["cookie_import"]
        or CookieHandler(config).validate()
    )


class VideoAvailability:
    """Check a bounded batch of active and inactive videos independently."""

    ACTIVE_MAX_BATCH_SIZE = 9999
    INACTIVE_BATCH_SIZE = 10
    RECHECK_INTERVAL = timedelta(days=90)

    def __init__(self, task=None):
        self.task = task
        self.config = AppConfig().config

    @classmethod
    def active_batch_size(cls, population: int) -> int:
        """Use the former refresh sweep's daily share and 20% headroom."""
        daily_share = (population // cls.RECHECK_INTERVAL.days + 1) * 6 // 5
        return min(population, daily_share, cls.ACTIVE_MAX_BATCH_SIZE)

    def check(self) -> int:
        if not youtube_cookie_is_valid(self.config):
            print("[availability] cookie invalid, exiting...")
            return 0

        cutoff = timezone.now() - self.RECHECK_INTERVAL
        due = Video.objects.filter(
            Q(availability_checked_at__isnull=True)
            | Q(availability_checked_at__lte=cutoff)
        ).order_by(F("availability_checked_at").asc(nulls_first=True), "pk")
        # Snapshot both cohorts before a lookup can move a row between them.
        active_count = Video.objects.filter(active=True).count()
        limits = (
            (True, self.active_batch_size(active_count)),
            (False, self.INACTIVE_BATCH_SIZE),
        )
        batches = [
            (
                active,
                list(
                    due.filter(active=active).values_list(
                        "pk", "availability_checked_at"
                    )[:limit]
                ),
            )
            for active, limit in limits
        ]
        interval = self.config["downloads"].get("sleep_interval") or 0
        # rand_sleep starts at half the interval.
        pacing = {"downloads": {"sleep_interval": max(2, interval)}}
        checked = 0
        for active, batch in batches:
            for youtube_id, last_check in batch:
                if self.task and self.task.is_stopped():
                    return checked
                self._check_video(youtube_id, active, last_check)
                checked += 1
                rand_sleep(pacing)
        return checked

    @staticmethod
    def _check_video(youtube_id, active, last_check) -> None:
        video = YoutubeVideo(youtube_id)
        video.get_from_youtube()
        metadata = video.youtube_meta
        changes = {"availability_checked_at": timezone.now()}
        if active and not metadata and video.is_confirmed_unavailable():
            changes["active"] = False
        elif (
            not active
            and isinstance(metadata, dict)
            and metadata.get("id") == youtube_id
            and metadata.get("_type", "video") == "video"
        ):
            changes["active"] = True
        Video.objects.filter(
            pk=youtube_id, active=active, availability_checked_at=last_check
        ).update(**changes)


class Reindex(ReindexBase):
    """reindex all documents from leased PostgreSQL queue"""

    def __init__(self, task=False):
        super().__init__()
        self.task = task
        self.processed = {
            "channels": 0,
            "playlists": 0,
        }

    def reindex_all(self) -> None:
        """reindex all in queue"""
        if not youtube_cookie_is_valid(self.config):
            print("[reindex] cookie invalid, exiting...")
            return

        for name, index_config in self.REINDEX_CONFIG.items():
            if not RuntimeQueue(index_config["queue_name"]).length():
                continue

            self.reindex_type(name, index_config)

    def reindex_type(self, name: str, index_config: ReindexConfigType) -> None:
        """reindex all of a single index"""
        queue = RuntimeQueue(index_config["queue_name"])
        while True:
            total = queue.max_score()
            youtube_id, idx = queue.get_next()
            if not youtube_id or not idx or not total:
                break

            if self.task:
                self._notify(name, total, idx)

            with queue.keepalive(youtube_id):
                self._mark_active(youtube_id, queue_name=queue.key)
                index_name = index_config["index_name"]
                if index_name == "channel":
                    self._reindex_single_channel(channel_id=youtube_id)
                elif index_name == "playlist":
                    self._reindex_single_playlist(playlist_id=youtube_id)

            queue.ack(youtube_id)
            self._clear_active(queue_name=queue.key)

            rand_sleep(self.config)

    def _notify(self, name: str, total: int, idx: int) -> None:
        """send notification back to task"""
        message = [f"Refreshing {name}s {idx}/{total}"]
        progress = idx / total
        self.task.send_progress(message, progress=progress)

    def _mark_active(self, youtube_id: str, queue_name: str) -> None:
        """mark current video as active for queue progress"""
        RuntimeStore().set_message(
            key=f"{queue_name}:active", message=youtube_id, expire=300
        )

    def _clear_active(self, queue_name: str) -> None:
        """clear from active key"""
        RuntimeStore().del_message(key=f"{queue_name}:active")

    def _reindex_single_channel(self, channel_id: str) -> None:
        """refresh channel data and sync to videos"""
        # read current state
        channel = YoutubeChannel(channel_id)
        channel.get_from_db()
        if not channel.json_data:
            return

        saved_metadata = channel.json_data.copy()

        # get new
        channel.get_from_youtube()
        if not channel.youtube_meta:
            self._failed_lookup(channel)
            return

        channel.process_youtube_meta()
        channel.get_channel_art()

        # add back
        channel.json_data["channel_subscribed"] = saved_metadata[
            "channel_subscribed"
        ]
        overwrites = saved_metadata.get("channel_overwrites")
        if overwrites:
            channel.json_data["channel_overwrites"] = overwrites

        channel.save_to_db()
        channel.sync_to_videos()
        ChannelFullScan(channel_id, self.config).scan()
        self.processed["channels"] += 1

    def _reindex_single_playlist(self, playlist_id: str) -> None:
        """refresh playlist data"""
        playlist = YoutubePlaylist(playlist_id)
        playlist.get_from_db()
        if (
            not playlist.json_data
            or playlist.json_data["playlist_type"] == "custom"
        ):
            return

        is_active = playlist.update_playlist()
        if not is_active:
            self._failed_lookup(playlist)
            return

        self.processed["playlists"] += 1

    def _failed_lookup(self, item) -> None:
        """Mark gone only on a clear answer, else keep the queue moving."""
        if item.is_confirmed_gone():
            item.deactivate()
            return

        item.model.objects.filter(pk=item.youtube_id).update(
            last_refresh=self.now
        )

    def build_message(self) -> str:
        """build progress message"""
        message = ""
        for key, value in self.processed.items():
            if value:
                message = message + f"{value} {key}, "

        if message:
            message = f"refreshed {message.rstrip(', ')}"

        return message


ReindexStateType = Literal[
    "in_queue", "not_in_queue", "running", "empty", "processing"
]
RequestType = Literal["channel", "playlist"]
QueueType = RequestType | Literal["all"]


class ReindexProgressType(TypedDict):
    """response type"""

    id: str | None
    total_queued: int
    queue_type: QueueType
    queue_position: int | None
    state: ReindexStateType


class ReindexProgress(ReindexBase):
    """
    get progress of reindex task
    request_type: key of self.REINDEX_CONFIG
    request_id: id of request_type
    """

    def __init__(
        self,
        request_type: RequestType | None = None,
        request_id: str | None = None,
    ):
        super().__init__()
        self.request_type = request_type
        self.request_id = request_id

    def get_progress(self) -> ReindexProgressType:
        """get progress from task"""
        queue_name, request_type = self._get_queue_name()
        total = self._get_total_in_queue(queue_name)
        queue_position, state = self._get_state(total, queue_name)

        progress: ReindexProgressType = {
            "id": self.request_id or None,
            "total_queued": total,
            "queue_type": request_type,
            "queue_position": queue_position,
            "state": state,
        }

        return progress

    def _get_queue_name(self) -> tuple[str, QueueType]:
        """return queue_name, queue_type, raise exception on error"""
        if self.request_type is None:
            return "all", "all"

        reindex_config = self.REINDEX_CONFIG.get(self.request_type)
        if not reindex_config:
            print(f"reindex_config not found: {self.request_type}")
            raise ValueError

        return reindex_config["queue_name"], self.request_type

    def _get_total_in_queue(self, queue_name):
        """get all items in queue"""
        total = 0
        if queue_name == "all":
            queues = [i["queue_name"] for i in self.REINDEX_CONFIG.values()]
            for queue in queues:
                total += len(RuntimeQueue(queue).get_all())
        else:
            total += len(RuntimeQueue(queue_name).get_all())

        return total

    def _get_state(
        self, total, queue_name
    ) -> tuple[int | None, ReindexStateType]:
        """get state based on request_id"""
        if not self.request_id:
            return (None, "running") if total else (None, "empty")

        active_id = RuntimeStore().get_message_str(f"{queue_name}:active")
        if active_id == self.request_id:
            return None, "processing"

        rank = RuntimeQueue(queue_name).get_rank(self.request_id)
        if rank is not None:
            return rank, "in_queue"

        return None, "not_in_queue"


class ChannelFullScan:
    """full scan of channel to fix vid_type mismatch"""

    def __init__(self, channel_id, config):
        self.channel_id = channel_id
        self.config = config
        self.to_update = False

    def scan(self) -> None:
        """match local records with remote channel videos"""
        print(f"{self.channel_id}: start full scan")
        all_local_videos = self._get_all_local()
        all_remote_videos = get_last_channel_videos(
            self.channel_id, self.config, limit=None
        )

        self.to_update = []
        for video in all_local_videos:
            video_id = video["youtube_id"]
            remote_match = [
                i for i in all_remote_videos if i["id"] == video_id
            ]
            if not remote_match:
                print(f"{video_id}: no remote match found")
                continue

            expected_type = remote_match[0]["vid_type"]
            if video["vid_type"] != expected_type:
                self.to_update.append(
                    {
                        "video_id": video_id,
                        "vid_type": expected_type,
                    }
                )

        self.update()

    def _get_all_local(self):
        """get all local indexed channel_videos"""
        channel = YoutubeChannel(self.channel_id)
        all_local_videos = channel.get_channel_videos()

        return all_local_videos

    def update(self):
        """build bulk query for updates"""
        if not self.to_update:
            print(f"{self.channel_id}: nothing to update")
            return

        print(f"{self.channel_id}: fixing {len(self.to_update)} videos")
        for video in self.to_update:
            Video.objects.filter(pk=video["video_id"]).update(
                video_type=video["vid_type"]
            )
