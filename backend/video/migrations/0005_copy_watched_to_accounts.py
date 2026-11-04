import time

from django.conf import settings
from django.db import migrations

def copy_watched(apps, schema_editor):
    """The old flag was shared, so every existing account inherits it.

    Accounts created later start with an empty watched state. A missing
    `watched_at` becomes now, which keeps age-based cleanup conservative.
    """
    Account = apps.get_model(*settings.AUTH_USER_MODEL.split("."))
    Video = apps.get_model("video", "Video")
    VideoWatch = apps.get_model("video", "VideoWatch")
    now = int(time.time())
    account_ids = list(Account.objects.values_list("pk", flat=True))
    if not account_ids:
        return
    rows = Video.objects.filter(watched=True).values_list("pk", "watched_at")
    batch = []
    for video_id, watched_at in rows.iterator(chunk_size=1000):
        for account_id in account_ids:
            batch.append(
                VideoWatch(
                    account_id=account_id,
                    video_id=video_id,
                    watched_at=watched_at if watched_at is not None else now,
                )
            )
        if len(batch) >= 1000:
            VideoWatch.objects.bulk_create(batch, ignore_conflicts=True)
            batch = []
    VideoWatch.objects.bulk_create(batch, ignore_conflicts=True)

class Migration(migrations.Migration):

    dependencies = [
        ("video", "0004_videowatch"),
    ]

    operations = [
        # No reverse data: dropping the table (0004) removes the rows.
        migrations.RunPython(copy_watched, migrations.RunPython.noop),
    ]
