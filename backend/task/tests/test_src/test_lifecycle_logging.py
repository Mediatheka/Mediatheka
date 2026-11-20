"""Task lifecycle logs never include arguments, results or error payloads."""

import logging
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from task.jobs import execute

SECRET = "https://user:password@example.com/?token=synthetic-secret"


@pytest.mark.parametrize(
    "error,level",
    [(None, "INFO"), (ConnectionError, "WARNING"), (ValueError, "ERROR")],
)
def test_task_lifecycle_levels_and_privacy(monkeypatch, caplog, error, level):
    monkeypatch.setattr(logging.getLogger("task"), "propagate", True)
    state = Mock(command="", status="STARTED", task_id="123")
    state.set_status.side_effect = lambda status, **kw: setattr(
        state, "status", status
    )
    handler = Mock(return_value=SECRET)
    if error:
        handler.side_effect = error(SECRET)
    context = SimpleNamespace(job=SimpleNamespace(id=123))
    with patch("task.jobs.JobState") as model, patch.dict(
        "task.tasks.TASKS", {"update_subscribed": handler}
    ), patch("task.src.notify.Notifications"):
        model.objects.get_or_create.return_value = (state, False)
        model.objects.filter.return_value.exists.return_value = False
        with caplog.at_level(logging.INFO):
            if error:
                with pytest.raises(error):
                    execute.func(context, "update_subscribed", [SECRET], {})
            else:
                execute.func(context, "update_subscribed", [SECRET], {})
    records = [r for r in caplog.records if r.name == "task.jobs"]
    assert records[0].message == "Task update_subscribed id=123 started"
    assert records[-1].levelname == level
    assert SECRET not in caplog.text
