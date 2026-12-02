"""Procrastinate task registry and database-backed lifecycle reporting."""

import logging
import traceback as traceback_module
from types import SimpleNamespace

from django.db import transaction
from procrastinate.contrib.django import app
from procrastinate.contrib.django.django_connector import DjangoConnector
from procrastinate.exceptions import JobRetry
from procrastinate.manager import JobManager
from procrastinate.retry import RetryStrategy
from task.models import JobState
from task.src.task_config import TASK_CONFIG

logger = logging.getLogger(__name__)

SINGLETON_TASKS = {
    "update_subscribed",
    "refresh_podcasts",
    "download_pending",
    "check_reindex",
    "check_video_availability",
    "manual_import",
    "run_backup",
    "restore_backup",
    "rescan_filesystem",
    "thumbnail_check",
    "subscribe_to",
    "index_playlists",
}


@app.task(
    name="task.execute",
    pass_context=True,
    retry=RetryStrategy(max_attempts=3, wait=60, retry_exceptions=(JobRetry,)),
)
def execute(context, task_name: str, args: list, kwargs: dict) -> None:
    """Run one allowlisted task and update YouTube Archivar task state."""
    from task.tasks import TASKS

    if (
        (task_name not in TASKS and task_name != "resync_metadata")
        or not isinstance(args, list)
        or not isinstance(kwargs, dict)
    ):
        raise ValueError("Invalid task payload")
    state, _ = JobState.objects.get_or_create(
        task_id=str(context.job.id),
        defaults={"name": task_name, "status": "STARTED"},
    )
    if state.command == "STOP" or task_name == "resync_metadata":
        _revoke_before_start(state, task_name)
        return
    state.status = "STARTED"
    state.save(update_fields=["status"])
    task = TaskContext(task_name, str(context.job.id), context)
    logger.info("Task %s id=%s started", task_name, state.task_id)
    try:
        result = TASKS[task_name](task, *args, **kwargs)
    except Exception as error:
        from procrastinate.exceptions import JobAborted, JobRetry

        if isinstance(error, JobRetry):
            logger.warning(
                "Task %s id=%s retry requested", task_name, state.task_id
            )
            if context.job.attempts < 3:
                state.status = "RETRY"
                state.save(update_fields=["status"])
            else:
                state.set_status("FAILURE", result="Retry limit reached")
            raise
        if isinstance(error, JobAborted):
            logger.info("Task %s id=%s cancelled", task_name, state.task_id)
            state.set_status("REVOKED", result="Task cancelled")
            return
        if JobState.objects.filter(
            task_id=state.task_id, command="STOP"
        ).exists():
            state.set_status("REVOKED", result="Task stopped")
            return
        # Exceptions can contain cookies, credentials and signed URLs.
        logger.log(
            (
                logging.WARNING
                if isinstance(error, ConnectionError)
                else logging.ERROR
            ),
            "Task %s id=%s failed (%s)",
            task_name,
            state.task_id,
            type(error).__name__,
        )
        state.set_status(
            "FAILURE",
            result=str(error),
            traceback=traceback_module.format_exc(),
        )
        from task.src.notify import Notifications

        Notifications(task_name).send(
            state.task_id, TASK_CONFIG[task_name]["title"]
        )
        raise
    state.refresh_from_db()
    if state.command == "STOP" or state.status == "REVOKED":
        state.set_status("REVOKED", result="Task stopped")
    else:
        state.set_status("SUCCESS", result=result)
    logger.info(
        "Task %s id=%s finished: %s", task_name, state.task_id, state.status
    )
    from task.src.notify import Notifications

    Notifications(task_name).send(
        state.task_id, TASK_CONFIG[task_name]["title"]
    )


def _revoke_before_start(state, task_name):
    if task_name == "resync_metadata":
        state.set_status(
            "REVOKED", result="Bulk metadata embedding was retired"
        )
        return

    from task.src.notify import Notifications

    logger.info(
        "Task %s id=%s stopped before execution", task_name, state.task_id
    )
    state.set_status("REVOKED", result="Task stopped before execution")
    Notifications(task_name).send(
        state.task_id, TASK_CONFIG[task_name]["title"]
    )


class TaskContext:
    """Domain task context with Procrastinate cancellation and progress."""

    def __init__(self, name: str, task_id: str, context):
        self.name = name
        self.request = SimpleNamespace(
            id=task_id,
            retries=getattr(getattr(context, "job", None), "attempts", 0),
        )
        self._context = context
        self._stopped = False

    def is_stopped(self) -> bool:
        from django.utils import timezone
        from procrastinate.exceptions import JobAborted

        if self._context.should_abort():
            raise JobAborted
        # A stop noticed once stays: setting REVOKED below must not make the
        # next check answer that the task may go on.
        if self._stopped:
            return True
        stopped = JobState.objects.filter(
            task_id=self.request.id,
            command="STOP",
            status__in=["PENDING", "STARTED"],
        ).exists()
        if stopped:
            self._stopped = True
            JobState.objects.filter(task_id=self.request.id).update(
                status="REVOKED", date_done=timezone.now()
            )
        return stopped

    def send_progress(
        self,
        message_lines,
        progress=False,
        title=False,
        level="info",
        youtube_id=None,
    ):
        from common.src.runtime import RuntimeStore

        message, key = self._build_message(level)
        message.update({"messages": message_lines, "progress": progress})
        if title:
            message["title"] = title
        if youtube_id:
            message["youtube_id"] = youtube_id
        RuntimeStore().set_message(key, message, expire=60)
        JobState.objects.filter(task_id=self.request.id).update(
            progress=message
        )

    def _build_message(self, level):
        config = TASK_CONFIG[self.name].copy()
        config.update({"level": level, "id": self.request.id})
        state = JobState.objects.filter(task_id=self.request.id).first()
        if state:
            config["command"] = state.command
        return (
            config,
            f"message:{config.get('group')}:{self.request.id.split('-')[0]}",
        )


# A worker counts as gone only after this long without a heartbeat. The
# heartbeat shares the worker's event loop, which can lag for tens of
# seconds under download load; Procrastinate's 30 s default then reports
# a live worker as stalled.
STALE_WORKER_SECONDS = 120
# Interruptions do not use up download attempts; this cap only ends a
# crash loop.
MAX_DOWNLOAD_INTERRUPTIONS = 5


async def recover_stalled_jobs(own_worker_id: int | None = None):
    """Resume downloads of gone workers; fail their other jobs.

    own_worker_id is the worker running this pass. It is alive by
    definition, so its heartbeat is refreshed and its jobs are skipped.
    """
    from datetime import timedelta

    from asgiref.sync import sync_to_async
    from common.src.runtime import RuntimeQueue
    from django.db.models import F
    from django.utils import timezone
    from procrastinate.jobs import Status

    if own_worker_id is not None:
        await app.job_manager.update_heartbeat(own_worker_id)
    # Deleting a gone worker clears worker_id on its jobs (ON DELETE SET
    # NULL), so the stalled query below picks them up.
    await app.job_manager.prune_stalled_workers(STALE_WORKER_SECONDS)
    stalled = await app.job_manager.get_stalled_jobs(
        task_name="task.execute", seconds_since_heartbeat=STALE_WORKER_SECONDS
    )
    for job in stalled:
        if own_worker_id is not None and job.worker_id == own_worker_id:
            continue
        task_name = job.task_kwargs.get("task_name")
        states = JobState.objects.filter(task_id=str(job.id))
        result = "Worker interrupted; explicit retry required"
        if task_name == "download_pending":
            await sync_to_async(states.update)(
                interruptions=F("interruptions") + 1
            )
            interruptions = await sync_to_async(
                lambda: states.values_list("interruptions", flat=True).first()
            )()
            if (interruptions or 0) <= MAX_DOWNLOAD_INTERRUPTIONS:
                # Domain leases may outlive dead worker's heartbeat.
                await app.job_manager.retry_job_by_id_async(
                    job.id,
                    timezone.now()
                    + timedelta(seconds=RuntimeQueue.CLAIM_SECONDS),
                )
                # retry_job counts an attempt; an interruption is not one.
                await app.connector.execute_query_async(
                    "UPDATE procrastinate_jobs SET attempts = attempts - 1 "
                    "WHERE id = %(job_id)s AND attempts > 0",
                    job_id=job.id,
                )
                await sync_to_async(states.update)(status="RETRY")
                continue
            result = (
                f"Worker interrupted {interruptions} times; "
                "explicit retry required"
            )
        await app.job_manager.finish_job_by_id_async(
            job.id, Status.FAILED, delete_job=False
        )
        state = await sync_to_async(states.get)()
        await sync_to_async(state.set_status)("FAILURE", result=result)


@transaction.atomic
def enqueue_task(task_name: str, *args, **kwargs) -> int:
    """Atomically enqueue allowlisted work and persist its UI task ID."""
    from task.tasks import TASKS

    if task_name not in TASKS:
        raise ValueError(f"Unknown task: {task_name}")
    app.perform_import_paths()
    deferrer = execute.configure(
        lock=f"task:{task_name}" if task_name in SINGLETON_TASKS else None,
    )
    # Worker uses a pool; nested enqueues must join Django's transaction.
    deferrer.job_manager = JobManager(connector=DjangoConnector())
    job_id = deferrer.defer(
        task_name=task_name, args=list(args), kwargs=kwargs
    )
    JobState.objects.create(
        task_id=str(job_id), name=task_name, status="PENDING"
    )
    logger.info("Task %s id=%s enqueued", task_name, job_id)
    return job_id
