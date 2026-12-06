"""Register a neutral, non-singleton task for worker contract tests."""

import pytest


@pytest.fixture(autouse=True)
def sample_task(monkeypatch):
    from task import tasks
    from task.src import task_config

    monkeypatch.setitem(tasks.TASKS, "sample_task", lambda task: None)
    monkeypatch.setitem(
        task_config.TASK_CONFIG,
        "sample_task",
        {
            "title": "Sample task",
            "group": "",
            "api_start": False,
            "api_stop": False,
        },
    )
