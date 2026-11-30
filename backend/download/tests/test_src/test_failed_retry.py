"""Failed downloads: retries, ordering and what a failure may hold up."""

from unittest.mock import Mock

import pytest
from common.src.domain import save_download
from common.src.runtime import RuntimeQueue
from download.models import Download
from download.src.queue_interact import PendingInteract
from download.src.yt_dlp_handler import VideoDownloader

pytestmark = pytest.mark.django_db(transaction=True)

MODULE = "download.src.yt_dlp_handler"
NOW = 1_800_000_000
HOUR = 60 * 60
DAY = 24 * HOUR


class TaskStub:
    def __init__(self, task_id="task-1", retries=0):
        self.request = type(
            "Request", (), {"id": task_id, "retries": retries}
        )()
        self.stopped = False
        self.send_progress = Mock()

    def is_stopped(self):
        return self.stopped


def queued(identifier, **metadata):
    save_download(
        {
            "youtube_id": identifier,
            "channel_id": "channel",
            "title": identifier,
            "status": "pending",
            "vid_type": "videos",
            **metadata,
        }
    )
    RuntimeQueue("download:pending").add(identifier)


def failed(identifier, first, last, **metadata):
    queued(
        identifier,
        message="broken",
        first_failed_at=first,
        last_failed_at=last,
        **metadata,
    )


@pytest.fixture
def run(monkeypatch):
    RuntimeQueue("download:pending").clear()
    broken = set()
    tried = []
    monkeypatch.setattr(f"{MODULE}.time.time", lambda: NOW)
    monkeypatch.setattr(f"{MODULE}.rand_sleep", Mock())
    monkeypatch.setattr(f"{MODULE}.index_new_video", Mock())
    monkeypatch.setattr(VideoDownloader, "move_to_archive", Mock())
    monkeypatch.setattr(f"{MODULE}.YoutubeVideo", Mock())
    monkeypatch.setattr(
        "download.src.rolling_window.reconcile_windows", Mock()
    )
    postprocess = Mock()
    monkeypatch.setattr(f"{MODULE}.DownloadPostProcess", postprocess)

    def download(_self, identifier):
        tried.append(identifier)
        if run_queue.on_download:
            run_queue.on_download(identifier)
        if identifier in broken:
            return False, "broken"
        return True, True

    monkeypatch.setattr(f"{MODULE}.YtWrap.download", download)

    def run_queue(task=None, **kwargs):
        tried.clear()
        postprocess.reset_mock()
        return VideoDownloader(task=task).run_queue(**kwargs)

    run_queue.on_download = None
    run_queue.broken = broken
    run_queue.tried = tried
    run_queue.postprocess = postprocess
    return run_queue


def test_a_failing_video_does_not_hold_up_the_rest(run):
    for name in ("a", "bad", "b"):
        queued(name)
    run.broken.add("bad")
    assert run() == (2, 1)
    assert run.tried == ["a", "bad", "b"]
    row = Download.objects.get()
    assert row.metadata["message"] == "broken"
    assert row.metadata["first_failed_at"] == NOW
    assert row.metadata["last_failed_at"] == NOW
    # the run was not clean
    run.postprocess.return_value.run.assert_not_called()


def test_three_failures_in_a_row_stop_the_run(run):
    for name in ("a", "b", "c", "d"):
        queued(name)
    run.broken.update("abcd")
    assert run() == (0, 3)
    assert run.tried == ["a", "b", "c"]
    assert "message" not in Download.objects.get(pk="d").metadata


def test_a_success_between_failures_keeps_the_run_going(run):
    for name in ("a", "b", "fine", "c", "d", "last"):
        queued(name)
    run.broken.update("abcd")
    assert run() == (2, 4)


def test_job_retry_takes_untried_videos_first_and_only_its_own_failures(run):
    failed("own", NOW, NOW, retry_task_id="task-1")
    failed("other", NOW, NOW, retry_task_id="task-2")
    queued("new")
    assert run(TaskStub(retries=1)) == (2, 0)
    assert run.tried == ["new", "own"]
    assert Download.objects.get().pk == "other"


def test_first_attempt_does_not_repeat_a_fresh_failure(run):
    failed("own", NOW, NOW, retry_task_id="task-1")
    assert run(TaskStub(retries=0)) == (0, 0)
    assert run.tried == []


@pytest.mark.parametrize(
    "first,last,due",
    [
        (NOW - DAY, NOW - 19 * HOUR, False),
        (NOW - DAY, NOW - 20 * HOUR, True),
        (NOW - 7 * DAY + HOUR, NOW - DAY, True),
        (NOW - 7 * DAY, NOW - DAY, False),
    ],
)
def test_catch_up_retries_once_a_day_for_a_week(run, first, last, due):
    failed("v", first, last)
    run.broken.add("v")
    assert run(TaskStub("later-task")) == (0, 0)
    assert run.tried == (["v"] if due else [])
    metadata = Download.objects.get().metadata
    assert metadata["message"] == "broken"
    assert metadata["first_failed_at"] == first
    assert metadata["last_failed_at"] == (NOW if due else last)
    # a repeat of the same job leaves it alone
    assert run(TaskStub("later-task", retries=1)) == (0, 0)
    assert run.tried == []


def test_failure_from_before_dating_is_retried_and_starts_its_week(run):
    queued("old", message="broken")
    run.broken.add("old")
    assert run() == (0, 0)
    assert run.tried == ["old"]
    assert Download.objects.get().metadata["first_failed_at"] == NOW


def test_failed_daily_retry_does_not_withhold_cleanup(run):
    failed("bad", NOW - DAY, NOW - DAY)
    queued("new")
    run.broken.add("bad")
    assert run() == (1, 0)
    assert run.tried == ["new", "bad"]
    run.postprocess.return_value.run.assert_called_once_with()


def test_daily_retry_success_archives_the_video(run):
    failed("v", NOW - DAY, NOW - DAY)
    assert run() == (1, 0)
    assert not Download.objects.exists()


def test_immediate_run_leaves_older_failures_alone(run):
    failed("old", NOW - DAY, NOW - DAY, auto_start=True)
    queued("new", auto_start=True)
    assert run(auto_only=True) == (1, 0)
    assert run.tried == ["new"]


def test_stop_noticed_inside_a_failing_download_ends_the_run(run):
    queued("a")
    queued("b")
    run.broken.add("a")
    task = TaskStub()

    def stop(_identifier):
        task.stopped = True

    run.on_download = stop
    run(task)
    assert run.tried == ["a"]


@pytest.mark.parametrize("status", ["priority", "clear_error"])
def test_retry_by_hand_starts_over(status):
    failed("v", NOW - 8 * DAY, NOW - DAY, retry_task_id="task-1")
    PendingInteract(status="pending").update_bulk(None, None, status)
    assert not {
        "message",
        "retry_task_id",
        "first_failed_at",
        "last_failed_at",
    } & set(Download.objects.get().metadata)


def test_stop_stays_noticed():
    from task.jobs import TaskContext
    from task.models import JobState

    JobState.objects.create(
        task_id="7", name="download_pending", status="STARTED", command="STOP"
    )
    context = type("Context", (), {"should_abort": lambda self: False})()
    task = TaskContext("download_pending", "7", context)
    assert task.is_stopped() is True
    assert JobState.objects.get(task_id="7").status == "REVOKED"
    assert task.is_stopped() is True
