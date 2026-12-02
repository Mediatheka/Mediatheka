"""Retire video refresh state and split the availability schedule."""

from django.db import migrations
from django.utils import timezone


def retire_video_refresh_and_embedding(apps, schema_editor):
    database = schema_editor.connection.alias

    def rows(app, model):
        return apps.get_model(app, model).objects.using(database)

    for row in rows("appsettings", "ApplicationSettings").all():
        downloads = row.sections.get("downloads")
        if isinstance(downloads, dict) and "add_metadata" in downloads:
            del downloads["add_metadata"]
            row.save(update_fields=["sections"])

    rows("common", "QueueEntry").filter(queue="reindex:video").delete()
    rows("common", "RuntimeQueueState").filter(queue="reindex:video").delete()
    rows("common", "RuntimeValue").filter(key="reindex:video:active").delete()
    rows("task", "NotificationURL").filter(
        task_name="resync_metadata"
    ).delete()

    schedules = rows("task", "CustomPeriodicTask")
    schedules.filter(name="resync_metadata").delete()
    refresh = schedules.filter(name="check_reindex").first()
    if refresh:
        schedules.get_or_create(
            name="check_video_availability",
            defaults={
                "schedule": refresh.schedule,
                # Resume at the next normal cron occurrence.
                "last_run_at": timezone.now(),
            },
        )


def remove_availability_schedule(apps, schema_editor):
    database = schema_editor.connection.alias
    apps.get_model("task", "CustomPeriodicTask").objects.using(
        database
    ).filter(name="check_video_availability").delete()
    apps.get_model("task", "NotificationURL").objects.using(database).filter(
        task_name="check_video_availability"
    ).delete()


class Migration(migrations.Migration):
    dependencies = [
        ("appsettings", "0006_drop_metadata_language_and_ryd_settings"),
        ("common", "0003_remove_membership_key"),
        ("task", "0005_worker_task_names"),
    ]
    operations = [
        migrations.RunPython(
            retire_video_refresh_and_embedding, remove_availability_schedule
        )
    ]
