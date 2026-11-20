"""
Functionality:
- handle channel subscriptions
- handle playlist subscriptions
"""

from appsettings.src.config import AppConfig
from channel.models import Channel, ChannelFollow
from channel.src.index import YoutubeChannel
from channel.src.presets import apply_default, apply_preset
from channel.src.remote_query import VideoQueryBuilder
from channel.src.request import fulfil_requests
from common.src.helper import get_channels, get_playlists
from common.src.urlparser import ParsedURLType, Parser
from download.src.queue import PendingList
from playlist.src.index import YoutubePlaylist
from video.src.constants import VideoTypeEnum
from video.src.index import YoutubeVideo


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
            flat=self.config["subscriptions"].get("extract_flat", False),
        )
        added = pending_handler.parse_url_list()
        from download.src.rolling_window import reconcile_windows

        if not self.task or not self.task.is_stopped():
            reconcile_windows(self.config, self.task)
        return added

    def _process_channel_urls(self, all_channels: list[dict]):
        """process channels, build queries"""

        all_channel_urls: list[ParsedURLType] = []

        for channel in all_channels:
            channel_tabs = channel["channel_tabs"]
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
            flat=self.config["subscriptions"].get("extract_flat", False),
            restore_window_ignores=True,
        )
        return pending_handler.parse_url_list()


class SubscriptionScanner:
    """add missing videos to queue"""

    def __init__(self, task=False):
        self.task = task
        self.missing_videos = False
        self.auto_start = AppConfig().config["subscriptions"].get("auto_start")

    def scan(self):
        """scan channels and playlists"""
        if self.task:
            self.task.send_progress(["Rescanning channels and playlists."])

        added = 0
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
