"""Rename persisted reindex queues without losing their positions or leases."""

from django.db import migrations


def rename_reindex_queues(apps, schema_editor):
    database = schema_editor.connection.alias
    # Read queue names and active markers stored by pre-rename installations.
    for kind in ("video", "channel", "playlist"):
        old = f"reindex:ta_{kind}"
        new = f"reindex:{kind}"
        for model in ("QueueEntry", "RuntimeQueueState"):
            apps.get_model("common", model).objects.using(database).filter(
                queue=old
            ).update(queue=new)
        apps.get_model("common", "RuntimeValue").objects.using(database).filter(
            key=f"{old}:active"
        ).update(key=f"{new}:active")


class Migration(migrations.Migration):
    dependencies = [("common", "0001_runtime")]
    operations = [migrations.RunPython(rename_reindex_queues)]
