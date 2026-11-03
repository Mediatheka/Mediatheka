"""Connections must not outlive ASGI requests or queue heartbeat threads."""

import asyncio
import os
from threading import Event, get_ident

import django
import pytest

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
django.setup()

from common.src.runtime import RuntimeQueue  # noqa: E402
from django.core.handlers.asgi import ASGIHandler  # noqa: E402
from django.db import connection, connections  # noqa: E402
from django.http import HttpResponse  # noqa: E402
from django.test import override_settings  # noqa: E402
from django.urls import path  # noqa: E402


def database_view(request):
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        pid = cursor.fetchone()[0]
    return HttpResponse(str(pid))


urlpatterns = [path("database/", database_view)]


@pytest.mark.django_db(transaction=True)
def test_asgi_requests_release_database_connections():
    async def requests():
        handler = ASGIHandler()
        pids = []
        for _ in range(5):
            incoming = asyncio.Queue()
            await incoming.put({"type": "http.request", "body": b""})
            messages = []

            async def send(message):
                messages.append(message)

            await handler(
                {
                    "type": "http",
                    "method": "GET",
                    "path": "/database/",
                    "headers": [(b"host", b"testserver")],
                    "query_string": b"",
                },
                incoming.get,
                send,
            )
            assert messages[0]["status"] == 200
            pids.append(int(messages[1]["body"]))
        return pids

    with override_settings(ROOT_URLCONF=__name__, MIDDLEWARE=[]):
        pids = asyncio.run(requests())
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE pid = ANY(%s)",
            [pids],
        )
        assert cursor.fetchone()[0] == 0


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("fail", [False, True])
def test_heartbeat_closes_own_connection(monkeypatch, fail):
    queue = RuntimeQueue("lifecycle")
    renewed = Event()
    owner = get_ident()
    wrappers = []

    def renew(value):
        if get_ident() == owner:
            return True
        wrapper = connections["default"]
        # Exercise thread exit while a persistent connection is still young.
        wrapper.settings_dict = {**wrapper.settings_dict, "CONN_MAX_AGE": 60}
        wrapper.ensure_connection()
        wrappers.append(wrapper)
        renewed.set()
        if fail:
            raise RuntimeError("Renewal failed")
        return True

    monkeypatch.setattr(queue, "CLAIM_SECONDS", 0.03)
    monkeypatch.setattr(queue, "renew", renew)
    try:
        with queue.keepalive("value"):
            assert renewed.wait(5)
    except RuntimeError:
        assert fail
    assert wrappers
    assert all(wrapper.connection is None for wrapper in wrappers)
