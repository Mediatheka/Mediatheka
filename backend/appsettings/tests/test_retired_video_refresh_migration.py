"""Verify retirement of settings and runtime state from an older archive."""

from importlib import import_module
from types import SimpleNamespace

import pytest
from appsettings.models import ApplicationSettings
from common.models import QueueEntry, RuntimeQueueState, RuntimeValue
from django.apps import apps
from django.db import connection
from task.models import CustomPeriodicTask, NotificationURL

migration = import_module(
    "appsettings.migrations.0007_retire_video_refresh_and_embedding"
)


@pytest.mark.django_db
@pytest.mark.parametrize("schedule", ["off", "17 3 1-5"])
def test_retire_video_refresh_and_embedding(schedule):
    ApplicationSettings.objects.create(
        pk=1,
        sections={"downloads": {"add_metadata": "simple", "subtitle": "en"}},
    )
    for queue in ("reindex:video", "reindex:channel", "reindex:playlist"):
        QueueEntry.objects.create(queue=queue, value="queued", position=1)
        RuntimeQueueState.objects.create(queue=queue, next_position=2)
        RuntimeValue.objects.create(key=f"{queue}:active", value="queued")
    refresh = CustomPeriodicTask.objects.create(
        name="check_reindex", schedule=schedule, task_config={"days": 27}
    )
    CustomPeriodicTask.objects.create(name="resync_metadata", schedule="0 2 *")
    for name in ("check_reindex", "resync_metadata"):
        NotificationURL.objects.create(
            task_name=name, url="https://example.com"
        )

    schema_editor = SimpleNamespace(connection=connection)
    migration.retire_video_refresh_and_embedding(apps, schema_editor)

    assert ApplicationSettings.objects.get(pk=1).sections == {
        "downloads": {"subtitle": "en"}
    }
    retained = {"reindex:channel", "reindex:playlist"}
    assert set(QueueEntry.objects.values_list("queue", flat=True)) == retained
    assert (
        set(RuntimeQueueState.objects.values_list("queue", flat=True))
        == retained
    )
    assert set(RuntimeValue.objects.values_list("key", flat=True)) == {
        f"{queue}:active" for queue in retained
    }
    assert list(
        NotificationURL.objects.values_list("task_name", flat=True)
    ) == ["check_reindex"]
    assert not CustomPeriodicTask.objects.filter(
        name="resync_metadata"
    ).exists()
    refresh.refresh_from_db()
    assert (refresh.schedule, refresh.task_config) == (schedule, {"days": 27})
    availability = CustomPeriodicTask.objects.get(
        name="check_video_availability"
    )
    assert availability.schedule == schedule
    assert availability.last_run_at is not None

    migration.remove_availability_schedule(apps, schema_editor)
    assert list(CustomPeriodicTask.objects.all()) == [refresh]
