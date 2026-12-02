"""Refresh archive labels using YouTube's channel Podcasts tab."""

import logging
import re
from time import time
from urllib.parse import quote

from channel.models import Channel
from channel.src.remote_query import ChannelListingError, listing_entries
from django.db import transaction
from download.src.yt_dlp_base import NO_PODCASTS_TAB, YtWrap, diagnostic_reason
from video.models import Video
from yt_dlp.networking.exceptions import RequestError
from yt_dlp.utils import YoutubeDLError

logger = logging.getLogger(__name__)


def refresh_podcasts(channel_id, config, task=None):
    """Apply a complete lookup, preserving the previous result on failure."""
    if not config["subscriptions"].get("podcast_detection", False):
        return False
    try:
        playlists = _lookup(channel_id, config, task)
    except ChannelListingError as error:
        logger.warning("Podcast lookup failed: reason=%s", error)
        return False
    except (
        OSError,
        RequestError,
        YoutubeDLError,
        ValueError,
        KeyError,
    ) as error:
        logger.warning(
            "Podcast lookup failed: reason=%s", diagnostic_reason(error)
        )
        return False
    if playlists is None or (task and task.is_stopped()):
        return False
    return _apply(channel_id, playlists)


def _lookup(channel_id, config, task):
    if task and task.is_stopped():
        return None
    remote = YtWrap({"skip_download": True, "extract_flat": True}, config)
    channel_segment = quote(channel_id, safe="")
    url = f"https://www.youtube.com/channel/{channel_segment}/podcasts"
    result, error = remote.extract(url)
    if error and error.strip().endswith(NO_PODCASTS_TAB):
        return []

    playlists = []
    for entry in listing_entries(result, error, strict=True):
        if task and task.is_stopped():
            return None
        playlist_id = entry["id"]
        title = entry.get("title", "")
        if not (
            isinstance(playlist_id, str)
            and re.fullmatch(r"[A-Za-z0-9_-]+", playlist_id)
            and isinstance(title, str)
        ):
            raise ChannelListingError("incomplete")
        videos, error = remote.extract(
            f"https://www.youtube.com/playlist?list={playlist_id}"
        )
        video_ids = [
            video["id"]
            for video in listing_entries(videos, error, strict=True)
        ]
        if any(not isinstance(video_id, str) for video_id in video_ids):
            raise ChannelListingError("incomplete")
        playlists.append(
            {"id": playlist_id, "title": title, "video_ids": video_ids}
        )
    return playlists


@transaction.atomic
def _apply(channel_id, playlists):
    channel = (
        Channel.objects.select_for_update(no_key=True)
        .filter(pk=channel_id, subscribed=True)
        .first()
    )
    if channel is None:
        return False
    video_ids = {video_id for p in playlists for video_id in p["video_ids"]}
    videos = Video.objects.filter(channel=channel)
    videos.filter(podcast=False, pk__in=video_ids).update(podcast=True)
    videos.filter(podcast=True).exclude(pk__in=video_ids).update(podcast=False)
    channel.metadata["podcasts"] = {
        "checked_at": int(time()),
        "playlists": playlists,
    }
    channel.save(update_fields=["metadata"])
    return True
