from datetime import datetime, timezone
from hashlib import sha256

from django.db import migrations


def stagger_fallback(apps, schema_editor):
    db = schema_editor.connection.alias
    channels = apps.get_model("channel", "Channel").objects.using(db)
    schedules = apps.get_model("task", "CustomPeriodicTask").objects.using(db)
    default = (
        schedules.filter(name="channel_checks")
        .values_list("schedule", flat=True)
        .first()
        or "auto"
    )
    now = int(datetime.now(timezone.utc).timestamp())
    policies = ["auto", "inherit"] if default == "auto" else ["auto"]
    eligible = channels.filter(
        subscribed=True,
        check_policy__in=policies,
        subscription_schedule__reason="fallback",
        next_subscription_check__isnull=False,
    )
    for pk, state in eligible.values_list("pk", "subscription_schedule").iterator():
        phase = int.from_bytes(sha256(pk.encode()).digest()[:4]) % 360 * 60
        due = now + ((phase - now) % 21600 or 21600)
        eligible.filter(pk=pk).update(
            next_subscription_check=datetime.fromtimestamp(due, timezone.utc),
            subscription_schedule=state | {"next_at": due},
        )


class Migration(migrations.Migration):
    dependencies = [
        ("channel", "0013_check_policy"),
        ("task", "0005_worker_task_names"),
    ]
    operations = [
        migrations.RunPython(stagger_fallback, migrations.RunPython.noop)
    ]
