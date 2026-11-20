"""Native PostgreSQL statistics aggregations."""

from datetime import timedelta

from common.src.helper import get_duration_str
from common.src.visibility import (
    library_channels,
    library_playlists,
    library_videos,
    scope_by_channel,
)
from common.src.watched import watched_by
from common.views_base import check_admin
from django.db.models import Count, Sum
from django.db.models.functions import TruncDate
from django.utils import timezone
from download.models import Download as DownloadModel


class _Scoped:
    """Aggregations count only what `user` may see."""

    def __init__(self, user):
        self.user = user

    def videos(self):
        return library_videos(self.user)


class Video(_Scoped):
    def process(self):
        videos = self.videos()
        rows = videos.values("video_type").annotate(
            count=Count("id"), size=Sum("media_size"), duration=Sum("duration")
        )
        all_values = videos.aggregate(
            count=Count("id"), size=Sum("media_size"), duration=Sum("duration")
        )
        result = _video_stats(all_values)
        for video_type in ("videos", "shorts", "streams"):
            result[f"type_{video_type}"] = _video_stats(
                next(
                    (row for row in rows if row["video_type"] == video_type),
                    {},
                )
            )
        for active in (True, False):
            result[f"active_{str(active).lower()}"] = _video_stats(
                videos.filter(active=active).aggregate(
                    count=Count("id"),
                    size=Sum("media_size"),
                    duration=Sum("duration"),
                )
            )
        return result


def _video_stats(data):
    duration = int(data.get("duration") or 0)
    return {
        "doc_count": data.get("count") or 0,
        "media_size": int(data.get("size") or 0),
        "duration": duration,
        "duration_str": get_duration_str(duration),
    }


class Channel(_Scoped):
    def process(self):
        return _boolean_stats(library_channels(self.user))


class Playlist(_Scoped):
    def process(self):
        return _boolean_stats(library_playlists(self.user))


def _boolean_stats(queryset):
    result = {"doc_count": queryset.count()}
    for field in ("active", "subscribed"):
        for value in (True, False):
            result[f"{field}_{str(value).lower()}"] = queryset.filter(
                **{field: value}
            ).count()
    return result


class Download(_Scoped):
    def process(self):
        queue = DownloadModel.objects.all()
        if not check_admin(self.user):
            queue = scope_by_channel(self.user, queue)
        rows = queue.values("status").annotate(count=Count("id"))
        result = {"pending": 0, "ignore": 0}
        result.update({row["status"]: row["count"] for row in rows})
        for video_type in ("videos", "shorts", "streams"):
            result[f"pending_{video_type}"] = queue.filter(
                status="pending", video_type=video_type
            ).count()
        return result


class WatchProgress(_Scoped):
    def process(self):
        videos = self.videos()
        total = videos.aggregate(duration=Sum("duration"), items=Count("id"))
        duration = int(total["duration"] or 0)
        result = {
            "total": {
                "duration": duration,
                "duration_str": get_duration_str(duration),
                "items": total["items"],
            }
        }
        for watched, key in ((False, "unwatched"), (True, "watched")):
            mine = watched_by(self.user.pk)
            data = videos.filter(mine if watched else ~mine).aggregate(
                duration=Sum("duration"), items=Count("id")
            )
            value = int(data["duration"] or 0)
            result[key] = {
                "duration": value,
                "duration_str": get_duration_str(value),
                "progress": value / duration if duration else 0,
                "items": data["items"],
            }
        return result


class DownloadHist(_Scoped):
    def process(self):
        start = timezone.localdate() - timedelta(days=7)
        rows = (
            self.videos()
            .filter(downloaded_at__date__gte=start)
            .annotate(
                day=TruncDate(
                    "downloaded_at", tzinfo=timezone.get_current_timezone()
                )
            )
            .values("day")
            .annotate(count=Count("id"), size=Sum("media_size"))
            .order_by("-day")
        )
        return [
            {
                "date": row["day"].isoformat(),
                "count": row["count"],
                "media_size": row["size"] or 0,
            }
            for row in rows
        ]


class BiggestChannel(_Scoped):
    def __init__(self, user, order, direction="desc", page=None):
        super().__init__(user)
        self.order = order
        self.direction = direction
        self.page = page

    def process(self):
        ordering = {
            "name": "channel__name",
            "doc_count": "count",
            "duration": "duration",
            "media_size": "size",
        }[self.order]
        rows = (
            self.videos()
            .values("channel_id", "channel__name")
            .annotate(
                count=Count("id"),
                duration=Sum("duration"),
                size=Sum("media_size"),
            )
            .order_by(
                ("-" if self.direction == "desc" else "") + ordering,
                "channel_id",
            )
        )
        total = rows.count()
        if self.page is not None:
            start = (self.page - 1) * 30
            end = start + 30
            rows = rows[start:end]
        else:
            rows = rows[:30]
        items = [
            {
                "id": row["channel_id"],
                "name": row["channel__name"],
                "doc_count": row["count"],
                "duration": row["duration"] or 0,
                "duration_str": get_duration_str(row["duration"] or 0),
                "media_size": row["size"] or 0,
            }
            for row in rows
        ]
        return (
            {"data": items, "total": total, "page_size": 30}
            if self.page is not None
            else items
        )
