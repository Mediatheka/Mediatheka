"""Backend launcher contracts."""

import json
import runpy
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest


@pytest.mark.parametrize("debug,level", [("", "error"), ("1", "info")])
def test_backend_start_disables_access_logs(monkeypatch, debug, level):
    run = Mock()
    monkeypatch.setitem(sys.modules, "uvicorn", SimpleNamespace(run=run))
    monkeypatch.setenv("DJANGO_DEBUG", debug)
    monkeypatch.setenv("APP_PORT", "8123")
    startup = (
        Path(__file__).resolve().parents[3] / "docker_assets/backend_start.py"
    )
    runpy.run_path(str(startup), run_name="__main__")
    run.assert_called_once_with(
        "config.asgi:application",
        host="0.0.0.0",
        port=8123,
        workers=4,
        log_level=level,
        access_log=False,
        reload=False,
    )


def test_start_header_belongs_to_launcher(monkeypatch):
    root = Path(__file__).resolve().parents[3]
    monkeypatch.setenv("PYTHONPATH", str(root / "backend"))
    monkeypatch.setenv("DJANGO_SETTINGS_MODULE", "config.settings")
    monkeypatch.setenv("APP_START", "stale-inherited-value")
    monkeypatch.delenv("DISABLE_STATIC_AUTH", raising=False)

    # Replace only the server supervisor: start fresh interpreters just as
    # uvicorn does, without sockets, sleeps, or a database connection.
    launcher = '''
import json
import runpy
import subprocess
import sys
import time

import uvicorn

worker = """
import json
import os
import runpy
import sys
import time

import django
from django.test import Client

time.time = lambda: int(sys.argv[2])
runpy.run_path(sys.argv[1], run_name='__mp_main__')
django.setup()
response = Client().get('/api/ping/', HTTP_HOST='localhost')
print(json.dumps([os.getpid(), response.status_code,
                  response.headers['X-Start-Timestamp']]))
"""

def run(*args, **kwargs):
    results = []
    for clock in sys.argv[3:]:
        output = subprocess.check_output(
            [sys.executable, '-c', worker, sys.argv[1], clock],
            text=True, timeout=15
        )
        results.append(json.loads(output.splitlines()[-1]))
    print(json.dumps(results))

time.time = lambda: int(sys.argv[2])
uvicorn.run = run
runpy.run_path(sys.argv[1], run_name='__main__')
'''

    def launch(clock, *worker_clocks):
        output = subprocess.check_output(
            [
                sys.executable,
                "-c",
                launcher,
                str(root / "docker_assets/backend_start.py"),
                str(clock),
                *map(str, worker_clocks),
            ],
            cwd=root,
            text=True,
            timeout=60,
        )
        return json.loads(output.splitlines()[-1])

    first = launch(100, 101, 111, 121)
    second = launch(102, 103, 113)
    assert len({pid for pid, _, _ in first + second}) == 5
    assert {status for _, status, _ in first + second} == {403}
    first_id = first[0][2]
    second_id = second[0][2]
    assert {header for _, _, header in first} == {first_id}
    assert {header for _, _, header in second} == {second_id}
    assert first_id and second_id and first_id != second_id
