"""Download queue independent from archived videos."""

from django.db import models

# Download.metadata["ignore_reason"] records why a row is ignored. A row
# without it is a user ignore (and every row from before reasons existed).
IGNORE_ROLLING_WINDOW = "rolling_window"
IGNORE_MEMBERS_ONLY = "members_only"
IGNORE_TITLE_FILTER = "title_filter"


class JSONMerge(models.Func):
    """jsonb `field || values`: set keys in one UPDATE, no read-and-write."""

    arg_joiner = " || "
    template = "%(expressions)s"
    output_field = models.JSONField()

    def __init__(self, field, values: dict):
        super().__init__(
            field, models.Value(values, output_field=models.JSONField())
        )


class Download(models.Model):
    id = models.CharField(primary_key=True, max_length=64)
    channel_id = models.CharField(max_length=64, default="", db_index=True)
    title = models.TextField(default="")
    status = models.CharField(max_length=32, default="pending", db_index=True)
    video_type = models.CharField(
        max_length=16, default="videos", db_index=True
    )
    timestamp = models.BigIntegerField(default=0, db_index=True)
    metadata = models.JSONField(default=dict)

    class Meta:
        ordering = ["timestamp", "id"]
