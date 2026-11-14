"""Library scoping: lists, feeds and stats of every account, admins
included, only cover the channels it follows. Subscribing a channel makes the
subscribing admin follow it; the admin can unfollow afterwards.

This is not access control. Any authenticated user may open any indexed
video, channel or playlist by ID (details, nested routes, media, search);
only the browse surfaces below are scoped. `ChannelFollow` is the single
source of truth; `Channel.subscribed` stays the admin's download switch.
Rules for every account:
- channel list (`/api/channel/`): not scoped, every indexed channel is listed
  with the account's own follow state; `?followed=true` narrows it to follows
- video list: its channel is followed
- playlist list with an owner channel: that channel is followed
- ownerless (custom) playlist list: holds >= 1 video of a followed channel
- stats: restricted to followed channels
- download queue stats: restricted to followed channels for regular users;
  the queue is management, so admins see all of it (see stats.src.aggs)
"""

from channel.models import Channel, ChannelFollow
from django.db.models import Exists, OuterRef, Q
from playlist.models import Playlist, PlaylistEntry
from video.models import Video


def followed_ids(user):
    """Subquery of channel IDs the user follows."""
    return ChannelFollow.objects.filter(account_id=user.pk).values(
        "channel_id"
    )


def scope_by_channel(user, queryset, lookup="channel_id"):
    """Limit any model that reaches a channel ID via `lookup` to the user's
    followed channels."""
    return queryset.filter(**{f"{lookup}__in": followed_ids(user)})


def library_channels(user, queryset=None):
    queryset = Channel.objects.all() if queryset is None else queryset
    return scope_by_channel(user, queryset, "pk")


def library_videos(user, queryset=None):
    queryset = Video.objects.all() if queryset is None else queryset
    return scope_by_channel(user, queryset)


def library_playlists(user, queryset=None):
    queryset = Playlist.objects.all() if queryset is None else queryset
    mine = PlaylistEntry.objects.filter(
        playlist_id=OuterRef("pk"),
        video_id__in=Video.objects.filter(
            channel_id__in=followed_ids(user)
        ).values("pk"),
    )
    owned = ~Q(channel_id="") & Q(channel_id__in=followed_ids(user))
    ownerless = Q(channel_id="") & Exists(mine)
    return queryset.filter(owned | ownerless)
