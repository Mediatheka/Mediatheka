"""Build channel navigation from domain rows."""

from appsettings.src.config import AppConfig
from common.views_base import check_admin
from download.models import Download
from playlist.models import Playlist
from video.models import Video


class ChannelNav:
    """Get all navigation items; the download queue is admin only."""

    def __init__(self, channel_id, user):
        self.channel_id = channel_id
        self.user = user

    def get_nav(self):
        videos = Video.objects.filter(channel_id=self.channel_id)
        detection = (
            AppConfig().config["subscriptions"].get("podcast_detection", False)
        )
        has_podcasts = detection and videos.filter(podcast=True).exists()
        if detection:
            videos = videos.filter(podcast=False)
        admin = check_admin(self.user)
        queue = Download.objects.filter(channel_id=self.channel_id)
        return {
            "has_pending": admin and queue.filter(status="pending").exists(),
            "has_ignored": admin and queue.filter(status="ignore").exists(),
            "has_playlists": Playlist.objects.filter(
                channel_id=self.channel_id
            ).exists(),
            "has_videos": videos.filter(video_type="videos").exists(),
            "has_streams": videos.filter(video_type="streams").exists(),
            "has_shorts": videos.filter(video_type="shorts").exists(),
            "has_podcasts": has_podcasts,
        }
