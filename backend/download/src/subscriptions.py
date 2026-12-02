"""
Functionality:
- handle channel subscriptions
- handle playlist subscriptions
"""

from datetime import date, datetime
from datetime import timezone as utc_timezone
from uuid import uuid4

from appsettings.src.config import AppConfig
from channel.models import Channel, ChannelFollow
from channel.src.check_schedule import effective_policy_expression, next_check
from channel.src.index import YoutubeChannel
from channel.src.podcasts import refresh_podcasts
from channel.src.presets import apply_default, apply_preset
from channel.src.remote_query import VideoQueryBuilder
from channel.src.request import fulfil_requests
from common.src.domain import channel_data
from common.src.helper import get_channels, get_playlists
from common.src.runtime import RuntimeStore
from common.src.urlparser import ParsedURLType, Parser
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from download.src.channel_schedule import schedule
from download.src.queue import PendingList
from playlist.src.index import YoutubePlaylist
from video.models import Video
from video.src.constants import VideoTypeEnum
from video.src.index import YoutubeVideo


def due_channels(at):
    # Null is immediately due only in Auto. Fixed plans are seeded on
    # changes and on subscription; Off never enters the candidate set.
    return (
        Channel.objects.filter(subscribed=True)
        .annotate(
            effective_check_policy=effective_policy_expression(),
        )
        .exclude(effective_check_policy="off")
        .filter(
            Q(next_subscription_check__lte=at)
            | Q(
                next_subscription_check__isnull=True,
                effective_check_policy="auto",
            )
        )
    )


def _archived_publication(published):
    utc = published.astimezone(utc_timezone.utc)
    # save_video maps YYYY-MM-DD to UTC midnight. At midnight the archived
    # value no longer distinguishes a real timestamp from a date-only input.
    return (
        utc.isoformat()
        if utc.time() != datetime.min.time()
        else utc.date().isoformat()
    )


def _publication(entry):
    timestamp = entry.get("release_timestamp") or entry.get("timestamp")
    if type(timestamp) in (int, float):
        try:
            return datetime.fromtimestamp(
                timestamp, utc_timezone.utc
            ).isoformat()
        except (ValueError, OSError, OverflowError):
            pass
    upload_date = entry.get("upload_date")
    if (
        isinstance(upload_date, str)
        and len(upload_date) == 8
        and upload_date.isascii()
        and upload_date.isdecimal()
    ):
        try:
            return date.fromisoformat(upload_date).isoformat()
        except ValueError:
            pass
    return None


def _observe_auto_check(checked_at, last_check, discovered):
    # ponytail: expiring rows; aggregate in SQL if volume grows.
    delays = []
    unknown = date_only = unusable = 0
    for published in discovered.values():
        if not published:
            unknown += 1
        elif len(published) == 10:
            date_only += 1
        else:
            delay = checked_at - datetime.fromisoformat(published).timestamp()
            if delay < 0:
                unusable += 1
            else:
                delays.append(delay)
    RuntimeStore().set_message(
        f"channel-check-observation:{uuid4().hex}",
        {
            "checked_at": checked_at,
            **last_check,
            "delay_seconds": delays,
            "date_only": date_only,
            "unknown": unknown,
            "unusable_exact": unusable,
        },
        expire=8 * 24 * 3600,
    )


class ChannelSubscription:
    """scan subscribed channels to find missing videos to add to pending"""

    def __init__(self, task=None):
        self.config = AppConfig().config
        self.task = task

    def find_missing(self) -> int:
        """find missing videos from channel subscriptions"""
        if self.task:
            self.task.send_progress(["Looking up channels."])

        all_channels = get_channels(
            subscribed_only=True,
            source=["channel_id", "channel_overwrites", "channel_tabs"],
        )
        if not all_channels:
            return 0

        all_channel_urls = self._process_channel_urls(all_channels)

        if self.task:
            self.task.send_progress([f"Scanning {len(all_channels)} channels"])

        pending_handler = PendingList(
            youtube_ids=all_channel_urls,
            task=self.task,
            auto_start=self.config["subscriptions"].get("auto_start", False),
        )
        added = pending_handler.parse_url_list()
        from download.src.rolling_window import reconcile_windows

        if not self.task or not self.task.is_stopped():
            reconcile_windows(self.config, self.task)
        if self.config["subscriptions"].get("podcast_detection", False):
            for channel in all_channels:
                if self.task and self.task.is_stopped():
                    break
                refresh_podcasts(channel["channel_id"], self.config, self.task)
        return added

    def find_due(self):
        """Check subscribed channels whose persisted plan is due."""
        added = 0
        due = due_channels(timezone.now()).order_by(
            "next_subscription_check", "pk"
        )
        for channel_id in due.values_list("pk", flat=True).iterator():
            if self.task and self.task.is_stopped():
                break
            checked_at = timezone.now()
            channel = due_channels(checked_at).filter(pk=channel_id).first()
            if channel is None:
                continue
            pending = PendingList(
                youtube_ids=self._process_channel_urls(
                    [channel_data(channel)]
                ),
                task=self.task,
                auto_start=self.config["subscriptions"].get(
                    "auto_start", False
                ),
                observe_channel=True,
            )
            if pending.youtube_ids:
                pending.parse_url_list()
                added += pending.added
            if self.task and self.task.is_stopped():
                break
            if not pending.youtube_ids:
                last_check = {
                    "outcome": "skipped",
                    "reason": "no_enabled_video_types",
                }
            elif pending.channel_failure:
                last_check = {"outcome": "failed", **pending.channel_failure}
            else:
                last_check = {
                    "outcome": (
                        "success"
                        if any(pending.channel_entries.values())
                        else "empty"
                    )
                }
            if channel.effective_check_policy == "auto":
                self._record_check(channel, pending, checked_at, last_check)
            else:
                self._current_plan(channel).update(
                    next_subscription_check=next_check(
                        channel.effective_check_policy, timezone.now()
                    ),
                    subscription_schedule={
                        "checked_at": int(checked_at.timestamp()),
                        "last_check": last_check,
                    },
                )
            if not pending.channel_failure:
                self._after_check(channel, pending)
        return added

    def _after_check(self, channel, pending):
        """Follow-up work that needs a successful channel listing."""
        from download.src.rolling_window import RollingWindow

        entries = pending.channel_entries.get(VideoTypeEnum.VIDEOS)
        if entries is not None:
            limit = next(
                url["limit"]
                for url in pending.youtube_ids
                if url["vid_type"] == VideoTypeEnum.VIDEOS
            )
            RollingWindow(channel.pk, self.config, self.task).reconcile(
                entries, fetched_limit=limit
            )
        refresh_podcasts(channel.pk, self.config, self.task)

    @staticmethod
    def _record_check(channel, pending, checked_at, last_check):
        state = channel.subscription_schedule
        history = state.get("history", {})
        if not history:
            history = {
                pk: _archived_publication(published)
                for pk, published in Video.objects.filter(
                    channel=channel, published__isnull=False
                )
                .order_by("-published")
                .values_list("pk", "published")[:32]
            }
        observed = {
            entry["id"]: _publication(entry)
            for entries in pending.channel_entries.values()
            for entry in entries
            if entry.get("live_status") not in {"is_upcoming", "is_live"}
        }
        discovered = {
            pk: published
            for pk, published in observed.items()
            if pk in pending.channel_discovered and pk not in history
        }
        for pk, published in observed.items():
            previous = history.get(pk)
            if not previous or (published and len(published) >= len(previous)):
                history[pk] = published
        # ponytail: last check only; add audit history if operators need it.
        history = dict(
            sorted(history.items(), key=lambda item: item[1] or "")[-128:]
        )
        record = schedule(
            int(checked_at.timestamp()),
            history,
            discovered,
            state.get("next_prediction"),
            bool(pending.channel_failure),
            skipped=not pending.youtube_ids,
            channel_id=channel.pk,
        )
        with transaction.atomic():
            if ChannelSubscription._current_plan(channel).update(
                next_subscription_check=datetime.fromtimestamp(
                    record["next_at"], utc_timezone.utc
                ),
                subscription_schedule=record
                | {"history": history, "last_check": last_check},
            ):
                _observe_auto_check(
                    record["checked_at"], last_check, discovered
                )

    @staticmethod
    def _current_plan(channel):
        return Channel.objects.filter(
            pk=channel.pk,
            subscribed=True,
            check_generation=channel.check_generation,
            next_subscription_check=channel.next_subscription_check,
        )

    def _process_channel_urls(self, all_channels: list[dict]):
        """process channels, build queries"""

        all_channel_urls: list[ParsedURLType] = []

        for channel in all_channels:
            channel_tabs = (
                channel["channel_tabs"]
                or YoutubeChannel(channel["channel_id"]).restore_tabs()
            )
            if not channel_tabs:
                continue

            enums = [getattr(VideoTypeEnum, i.upper()) for i in channel_tabs]
            queries = VideoQueryBuilder(
                config=self.config,
                channel_overwrites=channel.get("channel_overwrites", {}),
            ).build_queries(vid_types=enums)

            from download.src.rolling_window import window_size

            size = window_size(channel.get("channel_overwrites", {}))
            if size and any(q[0] == VideoTypeEnum.VIDEOS for q in queries):
                queries = [q for q in queries if q[0] != VideoTypeEnum.VIDEOS]
                queries.append((VideoTypeEnum.VIDEOS, size))
            for vid_type, limit in queries:
                all_channel_urls.append(
                    ParsedURLType(
                        type="channel",
                        url=channel["channel_id"],
                        vid_type=vid_type,
                        limit=limit,
                    )
                )

        return all_channel_urls


class PlaylistSubscription:
    """scan subscribed playlists for videos to add to pending"""

    def __init__(self, task=None):
        self.config = AppConfig().config
        self.task = task

    def find_missing(self) -> int:
        """Queue missing entries of every subscribed playlist."""
        all_playlists = get_playlists(
            subscribed_only=True, source=["playlist_id"]
        )
        return self.queue([p["playlist_id"] for p in all_playlists])

    def queue(self, playlist_ids: list[str]) -> int:
        """Queue every entry of these playlists that is not archived,
        pending or ignored by the user or a title filter. Subscribing a
        playlist means all of it, including what a rolling window pruned."""
        if not playlist_ids:
            return 0
        playlist_urls = [
            ParsedURLType(
                type="playlist",
                url=playlist_id,
                vid_type=VideoTypeEnum.UNKNOWN,
                limit=None,
            )
            for playlist_id in playlist_ids
        ]
        pending_handler = PendingList(
            youtube_ids=playlist_urls,
            task=self.task,
            auto_start=self.config["subscriptions"].get("auto_start", False),
            restore_window_ignores=True,
        )
        return pending_handler.parse_url_list()


class SubscriptionScanner:
    """add missing videos to queue"""

    def __init__(self, task=False):
        self.task = task
        self.missing_videos = False
        self.auto_start = AppConfig().config["subscriptions"].get("auto_start")

    def scan(self, *, automatic=None):
        """Manual scans do both; automatic scans are independent."""
        if self.task:
            self.task.send_progress(["Rescanning channels and playlists."])

        if automatic == "channels":
            return ChannelSubscription(task=self.task).find_due()

        added = 0
        if automatic is None:
            added += ChannelSubscription(task=self.task).find_missing()
        if self.task and not self.task.is_stopped():
            added += PlaylistSubscription(task=self.task).find_missing()

        return added


class SubscriptionHandler:
    """subscribe to channels and playlists from url_str"""

    def __init__(
        self,
        url_str,
        task=False,
        preset=None,
        keep_latest=None,
        account_id=None,
    ):
        self.url_str = url_str
        self.task = task
        self.preset = preset
        self.keep_latest = keep_latest
        # the subscribing admin; follows each channel it newly subscribes
        self.account_id = account_id
        self.to_subscribe = False
        self.playlists: list[str] = []

    def subscribe(self, expected_type=False):
        """subscribe to url_str items"""
        if self.task:
            self.task.send_progress(["Processing form content."])
        self.to_subscribe = Parser(self.url_str).parse()

        total = len(self.to_subscribe)
        for idx, item in enumerate(self.to_subscribe):
            if self.task:
                self._notify(idx, item, total)

            self.subscribe_type(item, expected_type=expected_type)

        return self._queue_playlists()

    def _queue_playlists(self):
        """A new playlist subscription queues all of it right away instead
        of waiting for the next scheduled scan."""
        if not self.playlists:
            return None
        added = PlaylistSubscription(task=self.task).queue(self.playlists)
        if added and AppConfig().config["subscriptions"].get("auto_start"):
            from task.jobs import enqueue_task

            enqueue_task("download_pending", auto_only=True)
        count = len(self.playlists)
        message = (
            f"Subscribed to {count} playlist{'s' if count != 1 else ''}, "
            f"queued {added} video{'s' if added != 1 else ''}."
        )
        if self.task:
            self.task.send_progress([message], progress=1)
        return message

    def subscribe_type(self, item, expected_type):
        """process single item"""
        if item["type"] == "playlist":
            if expected_type and expected_type != "playlist":
                raise TypeError(
                    f"expected {expected_type} url but got {item.get('type')}"
                )

            playlist = YoutubePlaylist(item["url"])
            playlist.change_subscribe(new_subscribe_state=True)
            self.playlists.append(item["url"])
            self._follow_owner(playlist)
            return

        if item["type"] == "video":
            # extract channel id from video
            video = YoutubeVideo(item["url"])
            video.get_from_youtube()
            video.process_youtube_meta()
            channel_id = video.channel_id
        elif item["type"] == "channel":
            channel_id = item["url"]
        else:
            raise ValueError("failed to subscribe to: " + item["url"])

        if expected_type and expected_type != "channel":
            raise TypeError(
                f"expected {expected_type} url but got {item.get('type')}"
            )

        self._subscribe(channel_id)

    def _follow_owner(self, playlist):
        """Admins see playlists of followed channels only: the subscribing
        admin follows the playlist's owner channel when it is indexed."""
        owner = (playlist.json_data or {}).get("playlist_channel_id")
        if (
            self.account_id
            and owner
            and Channel.objects.filter(pk=owner).exists()
        ):
            ChannelFollow.objects.get_or_create(
                account_id=self.account_id, channel_id=owner
            )

    def _subscribe(self, channel_id):
        """subscribe to channel"""
        known = Channel.objects.filter(pk=channel_id).first()
        fresh = not (known and (known.subscribed or known.overrides))
        YoutubeChannel(channel_id).change_subscribe(new_subscribe_state=True)
        if self.account_id and not (known and known.subscribed):
            ChannelFollow.objects.get_or_create(
                account_id=self.account_id, channel_id=channel_id
            )
        # approved user requests: followers and the approval's preset apply
        # once the channel exists
        decided = fulfil_requests(channel_id, source=self.url_str.strip())
        config = AppConfig().config
        if self.preset:
            apply_preset(channel_id, self.preset, self.keep_latest, config)
        elif fresh and not decided:
            # never clobber a configured channel on resubscribe
            apply_default(channel_id, config)

    def _notify(self, idx, item, total):
        """send subscription progress notification"""
        subscribe_type = item["type"].title()
        message_lines = [
            f"Subscribe to {subscribe_type}",
            f"Progress: {idx + 1}/{total}",
        ]
        self.task.send_progress(message_lines, progress=(idx + 1) / total)
