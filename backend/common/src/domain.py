"""Domain persistence and existing public representations."""

from datetime import datetime, timezone

from channel.models import Channel
from django.db import transaction
from download.models import (
    IGNORE_MEMBERS_ONLY,
    IGNORE_ROLLING_WINDOW,
    Download,
)
from playlist.models import Playlist, PlaylistEntry
from video.models import Video


def _date(value):
    if value is None or value is False:
        return None
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, (int, float)):
        parsed = datetime.fromtimestamp(value, tz=timezone.utc)
    elif value.strip().isdigit():
        # legacy embedded archive metadata stores epoch seconds as strings
        parsed = datetime.fromtimestamp(int(value), tz=timezone.utc)
    else:
        parsed = datetime.fromisoformat(value)
    return (
        parsed.replace(tzinfo=timezone.utc)
        if parsed.tzinfo is None
        else parsed
    )


def _extra(data, fields):
    return {key: value for key, value in data.items() if key not in fields}


def _index_metadata(metadata, index):
    # Imported MP4s and stored PostgreSQL rows can carry an old index name.
    return metadata | {"_index": index} if "_index" in metadata else metadata


CHANNEL_FIELDS = {
    "channel_id",
    "channel_name",
    "channel_description",
    "channel_active",
    "channel_subscribed",
    "channel_last_refresh",
    "channel_overwrites",
}


RETIRED_CHANNEL_METADATA = {"channel_subs"}


def channel_data(channel):
    return {
        **_index_metadata(
            _extra(channel.metadata, RETIRED_CHANNEL_METADATA | {"podcasts"}),
            "channel",
        ),
        "channel_id": channel.pk,
        "channel_name": channel.name,
        "channel_description": channel.description,
        "channel_active": channel.active,
        "channel_subscribed": channel.subscribed,
        "channel_last_refresh": channel.last_refresh,
        "channel_overwrites": channel.overrides,
    }


@transaction.atomic
def save_channel(data):
    fields = {
        "name": data.get("channel_name", ""),
        "description": data.get("channel_description", ""),
        "active": data.get("channel_active", True),
        "subscribed": data.get("channel_subscribed", False),
        "last_refresh": data.get("channel_last_refresh", 0),
        "overrides": data.get("channel_overwrites") or {},
        "metadata": _index_metadata(
            _extra(
                data, CHANNEL_FIELDS | RETIRED_CHANNEL_METADATA | {"podcasts"}
            ),
            "channel",
        ),
    }
    obj, created = Channel.objects.select_for_update(
        no_key=True
    ).get_or_create(id=data["channel_id"], defaults=fields)
    if not created:
        # A channel refresh can finish after a podcast lookup has committed.
        if "podcasts" in obj.metadata:
            fields["metadata"]["podcasts"] = obj.metadata["podcasts"]
        for field, value in fields.items():
            setattr(obj, field, value)
        obj.save(update_fields=fields)
    return obj


VIDEO_FIELDS = {
    "youtube_id",
    "channel",
    "title",
    "description",
    "published",
    "date_downloaded",
    "vid_last_refresh",
    "vid_type",
    "active",
    "player",
    "media_url",
    "media_size",
    "tags",
    "playlist",
}

RETIRED_VIDEO_STATS = {
    "view_count",
    "like_count",
    "dislike_count",
    "average_rating",
}
RETIRED_VIDEO_METADATA = RETIRED_VIDEO_STATS | {"sponsorblock", "stats"}


def video_data(video):
    player = {
        **_extra(video.metadata.get("player", {}), RETIRED_VIDEO_STATS),
        "duration": video.duration,
        # per-account state: views overlay it with `apply_watched`
        "watched": False,
    }
    result = {
        **_index_metadata(
            _extra(video.metadata, RETIRED_VIDEO_METADATA), "video"
        ),
        "youtube_id": video.pk,
        "channel": channel_data(video.channel),
        "title": video.title,
        "description": video.description,
        "published": video.published.isoformat() if video.published else None,
        "date_downloaded": (
            int(video.downloaded_at.timestamp())
            if video.downloaded_at
            else None
        ),
        "vid_last_refresh": video.last_refresh,
        "vid_type": video.video_type,
        "active": video.active,
        "player": player,
        "media_url": video.media_url,
        "media_size": video.media_size,
        "tags": video.tags,
    }
    memberships = list(
        PlaylistEntry.objects.filter(video_id=video.pk)
        .values_list("playlist_id", flat=True)
        .distinct()
    )
    if memberships:
        result["playlist"] = memberships
    return result


@transaction.atomic
def save_video(data):
    # Use the same channel lock as the bulk update so indexing cannot apply
    # old podcast membership after a newer lookup commits.
    channel = Channel.objects.select_for_update(no_key=True).get(
        pk=data["channel"]["channel_id"]
    )
    player = data.get("player", {})
    metadata = _index_metadata(
        _extra(data, VIDEO_FIELDS | RETIRED_VIDEO_METADATA), "video"
    )
    metadata["player"] = _extra(
        player, RETIRED_VIDEO_STATS | {"duration", "watched", "watched_date"}
    )
    obj, _ = Video.objects.update_or_create(
        id=data["youtube_id"],
        defaults={
            "channel": channel,
            "title": data.get("title", ""),
            "description": data.get("description", ""),
            "published": _date(data.get("published")),
            "downloaded_at": _date(data.get("date_downloaded")),
            "last_refresh": data.get("vid_last_refresh", 0),
            "video_type": data.get("vid_type", "videos"),
            "podcast": any(
                data["youtube_id"] in playlist["video_ids"]
                for playlist in channel.metadata.get("podcasts", {}).get(
                    "playlists", []
                )
            ),
            "active": data.get("active", True),
            "duration": player.get("duration", 0),
            "media_url": data.get("media_url", ""),
            "media_size": data.get("media_size", 0),
            "tags": data.get("tags", []),
            "metadata": metadata,
        },
    )
    return obj


PLAYLIST_FIELDS = {
    "playlist_id",
    "playlist_name",
    "playlist_description",
    "playlist_channel_id",
    "playlist_channel",
    "playlist_active",
    "playlist_subscribed",
    "playlist_sort_order",
    "playlist_type",
    "playlist_last_refresh",
    "playlist_entries",
}


def playlist_data(playlist):
    entries = list(playlist.entries.all())
    downloaded = set(
        Video.objects.filter(
            pk__in=[entry.video_id for entry in entries]
        ).values_list("pk", flat=True)
    )
    return {
        **_index_metadata(playlist.metadata, "playlist"),
        "playlist_id": playlist.pk,
        "playlist_name": playlist.name,
        "playlist_description": playlist.description,
        "playlist_channel_id": playlist.channel_id or "",
        "playlist_channel": playlist.channel_name or "",
        "playlist_active": playlist.active,
        "playlist_subscribed": playlist.subscribed,
        "playlist_sort_order": playlist.sort_order,
        "playlist_type": playlist.playlist_type,
        "playlist_last_refresh": playlist.last_refresh,
        "playlist_entries": [
            {
                "youtube_id": entry.video_id,
                "idx": entry.position,
                "title": entry.title,
                "uploader": entry.uploader,
                "downloaded": entry.video_id in downloaded,
            }
            for entry in entries
        ],
    }


@transaction.atomic
def save_playlist(data):
    obj, _ = Playlist.objects.update_or_create(
        id=data["playlist_id"],
        defaults={
            "name": data.get("playlist_name", ""),
            "description": data.get("playlist_description", ""),
            "channel_id": data.get("playlist_channel_id") or "",
            "channel_name": data.get("playlist_channel") or "",
            "active": data.get("playlist_active", True),
            "subscribed": data.get("playlist_subscribed", False),
            "sort_order": data.get("playlist_sort_order", "top"),
            "playlist_type": data.get("playlist_type", "regular"),
            "last_refresh": data.get("playlist_last_refresh", 0),
            "metadata": _index_metadata(
                _extra(data, PLAYLIST_FIELDS), "playlist"
            ),
        },
    )
    if "playlist_entries" in data:
        obj.entries.all().delete()
        PlaylistEntry.objects.bulk_create(
            [
                PlaylistEntry(
                    playlist=obj,
                    video_id=entry["youtube_id"],
                    position=position,
                    title=entry.get("title") or "",
                    uploader=entry.get("uploader"),
                )
                for position, entry in enumerate(data["playlist_entries"])
            ]
        )
    return obj


DOWNLOAD_FIELDS = {
    "youtube_id",
    "channel_id",
    "title",
    "status",
    "vid_type",
    "timestamp",
}

RETIRED_DOWNLOAD_METADATA = (
    RETIRED_CHANNEL_METADATA | RETIRED_VIDEO_STATS | {"stats"}
)


def download_data(download):
    return {
        **_index_metadata(
            _extra(download.metadata, RETIRED_DOWNLOAD_METADATA), "download"
        ),
        "youtube_id": download.pk,
        "channel_id": download.channel_id,
        "title": download.title,
        "status": download.status,
        "vid_type": download.video_type,
        "timestamp": download.timestamp,
    }


def _download_values(data):
    return {
        "channel_id": data.get("channel_id", ""),
        "title": data.get("title", ""),
        "status": data.get("status", "pending"),
        "video_type": data.get("vid_type", "videos"),
        "timestamp": data.get("timestamp", 0),
        "metadata": _index_metadata(
            _extra(data, DOWNLOAD_FIELDS | RETIRED_DOWNLOAD_METADATA),
            "download",
        ),
    }


def restore_members_only_download(data):
    """Replace a members-only ignore only while it still exists."""
    return Download.objects.filter(
        pk=data["youtube_id"],
        status="ignore",
        metadata__ignore_reason=IGNORE_MEMBERS_ONLY,
    ).update(**_download_values(data))


@transaction.atomic
def save_download(data, restore_window_ignore=False):
    values = _download_values(data)
    Download.objects.get_or_create(id=data["youtube_id"], defaults=values)
    obj = Download.objects.select_for_update().get(pk=data["youtube_id"])
    # Lock after insertion too: concurrent discovery must not undo an ignore.
    # Only a subscribed playlist may undo a rolling-window ignore.
    if (
        obj.status == "ignore"
        and values["status"] != "ignore"
        and not (
            restore_window_ignore
            and obj.metadata.get("ignore_reason") == IGNORE_ROLLING_WINDOW
        )
    ):
        return obj
    for field, value in values.items():
        setattr(obj, field, value)
    obj.save(update_fields=list(values))
    return obj
