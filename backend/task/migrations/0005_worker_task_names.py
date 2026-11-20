"""Keep queued maintenance jobs and their periodic deduplication records."""

from django.db import migrations


class Migration(migrations.Migration):
    dependencies = [
        ("task", "0004_jobstate_interruptions"),
        ("procrastinate", "0041_post_retry_failed_job"),
    ]
    # The old worker persisted module-qualified names in both tables.
    operations = [
        migrations.RunSQL(
            [
                (
                    f"UPDATE {table} SET task_name = %s WHERE task_name = %s",
                    [name, f"config.management.commands.ta_worker.{name}"],
                )
                for table in (
                    "procrastinate_jobs",
                    "procrastinate_periodic_defers",
                )
                for name in ("dispatch_dynamic_schedules", "cleanup_task_history")
            ]
        )
    ]
