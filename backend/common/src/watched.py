"""
functionality:
- handle watched state for videos, channels and playlists
"""

from datetime import datetime

from common.src.runtime import RuntimeStore
from common.src.urlparser import Parser
from django.db.models import Exists, OuterRef
from playlist.models import PlaylistEntry
from video.models import Video, VideoWatch


def watched_by(user_id):
    """Exists() expression: `user_id` watched the outer video."""
    return Exists(
        VideoWatch.objects.filter(account_id=user_id, video_id=OuterRef("pk"))
    )


def apply_watched(user_id, items):
    """Set player.watched/watched_date of video wires for one account."""
    items = [i for i in items if i.get("youtube_id") and "player" in i]
    stamps = dict(
        VideoWatch.objects.filter(
            account_id=user_id, video_id__in=[i["youtube_id"] for i in items]
        ).values_list("video_id", "watched_at")
    )
    for item in items:
        stamp = stamps.get(item["youtube_id"])
        item["player"]["watched"] = stamp is not None
        if stamp is None:
            item["player"].pop("watched_date", None)
        else:
            item["player"]["watched_date"] = stamp


class WatchState:
    """handle watched checkbox for videos and channels"""

    def __init__(self, youtube_id: str, is_watched: bool, user_id: int):
        self.videos = Video.objects.all()
        self.youtube_id = youtube_id
        self.is_watched = is_watched
        self.user_id = user_id
        self.stamp = int(datetime.now().timestamp())

    def change(self):
        """change watched state of item(s)"""
        print(f"{self.youtube_id}: change watched state to {self.is_watched}")
        url_type = self._dedect_type()
        if url_type == "video":
            self.change_vid_state()
            return

        if url_type == "channel":
            self.reset_channel_progress()
        if url_type == "playlist":
            self.reset_playlist_progress()

        query = self.videos
        if url_type == "channel":
            query = query.filter(channel_id=self.youtube_id)
        else:
            query = query.filter(
                id__in=PlaylistEntry.objects.filter(
                    playlist_id=self.youtube_id
                ).values("video_id")
            )
        self._store(query.values_list("pk", flat=True))

    def _dedect_type(self):
        """find youtube id type"""
        url_process = Parser(self.youtube_id).parse()
        url_type = url_process[0]["type"]
        return url_type

    def change_vid_state(self):
        """change watched state of video"""
        found = self.videos.filter(pk=self.youtube_id).exists()
        if found:
            self._store([self.youtube_id], refresh=True)
        key = f"{self.user_id}:progress:{self.youtube_id}"
        RuntimeStore().del_message(key)
        if not found:
            raise ValueError("failed to mark video as watched")

    def _store(self, video_ids, refresh=False):
        """write or delete this account's watch rows for `video_ids`"""
        rows = VideoWatch.objects.filter(
            account_id=self.user_id, video_id__in=video_ids
        )
        if not self.is_watched:
            rows.delete()
            return
        if refresh:
            rows.delete()
        VideoWatch.objects.bulk_create(
            [
                VideoWatch(
                    account_id=self.user_id,
                    video_id=video_id,
                    watched_at=self.stamp,
                )
                for video_id in list(video_ids)
            ],
            ignore_conflicts=True,
        )

    def reset_channel_progress(self):
        """reset channel progress positions"""
        from channel.src.index import YoutubeChannel

        videos = YoutubeChannel(self.youtube_id).get_channel_videos()
        video_ids = [i["youtube_id"] for i in videos]
        self._reset_list(video_ids)

    def reset_playlist_progress(self):
        """reset playlist progress positions"""
        from playlist.src.index import YoutubePlaylist

        videos = YoutubePlaylist(self.youtube_id).get_playlist_videos()
        video_ids = [i["youtube_id"] for i in videos]
        self._reset_list(video_ids)

    def _reset_list(self, video_ids: list[str]):
        """reset list of video ids"""
        store = RuntimeStore()
        all_ids = store.list_keys(f"{self.user_id}:progress")
        for progress_id in all_ids:
            video_id = progress_id.split(":")[-1]
            if video_id in video_ids:
                store.del_message(progress_id)
