"""Cover the rebrand migration using persisted queue state."""

from importlib import import_module
from types import SimpleNamespace
from uuid import uuid4

import pytest
from common.models import QueueEntry, RuntimeQueueState, RuntimeValue
from django.apps import apps
from django.db import connection
from django.utils import timezone

migration = import_module("common.migrations.0002_reindex_queue_names")


@pytest.mark.django_db
def test_renames_persisted_reindex_queue_and_active_marker():
    # Fixture from the pre-rename PostgreSQL runtime queue.
    old = "reindex:ta_video"
    new = "reindex:video"
    deadline = timezone.now()
    entry = QueueEntry.objects.create(
        queue=old,
        position=17,
        value="video-id",
        claimed_until=deadline,
        claimed_by=uuid4(),
    )
    RuntimeQueueState.objects.create(queue=old, next_position=18)
    RuntimeValue.objects.create(
        key=f"{old}:active", value=entry.value, expires_at=deadline
    )

    migration.rename_reindex_queues(
        apps, SimpleNamespace(connection=connection)
    )

    assert QueueEntry.objects.get(
        pk=entry.pk,
        queue=new,
        position=17,
        value=entry.value,
        claimed_until=deadline,
        claimed_by=entry.claimed_by,
    )
    assert RuntimeQueueState.objects.get(queue=new).next_position == 18
    active = RuntimeValue.objects.get(key=f"{new}:active")
    assert (active.value, active.expires_at) == (entry.value, deadline)
    assert not RuntimeValue.objects.filter(key=f"{old}:active").exists()
