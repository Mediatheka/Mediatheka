"""Poll dynamic cron configuration and enqueue due tasks."""

from datetime import datetime, timezone

from channel.src.check_schedule import CHANNEL_CHECKS, scheduler_zone
from croniter import croniter
from django.db import connection, transaction
from django.db.models import Q
from download.src.subscriptions import due_channels
from procrastinate.contrib.django import app
from procrastinate.contrib.django.django_connector import DjangoConnector
from procrastinate.manager import JobManager
from task.jobs import SINGLETON_TASKS, enqueue_task
from task.models import CustomPeriodicTask, JobState


def dispatch_schedules(timestamp: int) -> None:
    """Enqueue due schedules in same transaction as their run marker."""
    from common.src.runtime import RuntimeStore

    RuntimeStore.cleanup_expired(limit=1000)
    zone = scheduler_zone()
    minute = (
        datetime.fromtimestamp(timestamp, timezone.utc)
        .astimezone(zone)
        .replace(second=0, microsecond=0)
    )
    with transaction.atomic():
        schedules = (
            CustomPeriodicTask.objects.filter(
                Q(last_run_at__lt=minute) | Q(last_run_at__isnull=True)
            )
            .exclude(name=CHANNEL_CHECKS)
            .order_by("pk")
            .select_for_update(skip_locked=True)
        )
        if due_channels(minute).exists():
            # A single outstanding channel pass; the job execution lock also
            # serializes it with manual and playlist scans.
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT pg_advisory_xact_lock(hashtext(%s))",
                    ["youtube-archivar:due-channel-dispatch"],
                )
            if not JobState.objects.filter(
                name="update_subscribed", status__in=["PENDING", "STARTED"]
            ).exists():
                enqueue_task("update_subscribed", automatic="channels")
        for schedule in schedules:
            fields = schedule.schedule.removeprefix("custom:").split()
            if len(fields) != 3:
                continue
            cron = " ".join((fields[0], fields[1], "*", "*", fields[2]))
            due = (
                croniter.match(cron, minute)
                if schedule.last_run_at is None
                else croniter(
                    cron,
                    schedule.last_run_at.astimezone(zone),
                ).get_next(datetime)
                <= minute
            )
            if not due:
                continue
            app.perform_import_paths()
            task = app.tasks["task.execute"]
            deferrer = task.configure(
                schedule_at=minute.astimezone(timezone.utc),
                lock=(
                    f"task:{schedule.name}"
                    if schedule.name in SINGLETON_TASKS
                    else None
                ),
            )
            deferrer.job_manager = JobManager(connector=DjangoConnector())
            job_id = deferrer.defer(
                task_name=schedule.name,
                args=[],
                kwargs={
                    "update_subscribed": {"automatic": "playlists"},
                    "download_pending": {"reconcile_retention": False},
                    "check_reindex": {"scheduled": True},
                }.get(schedule.name, {}),
            )

            JobState.objects.create(
                task_id=str(job_id), name=schedule.name, status="PENDING"
            )
            schedule.last_run_at = minute
            schedule.save(update_fields=["last_run_at"])
