"""Container startup stops all services when any long-running service exits."""

import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest


@pytest.mark.parametrize("service", ["worker", "web"])
@pytest.mark.parametrize("exit_code", [0, 7])
def test_service_exit_stops_peers_and_fails_container(
    tmp_path, service, exit_code
):
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("run.sh supervision requires Bash >= 5.1")
    version = subprocess.run(
        [bash, "-c", 'printf "%s" "${BASH_VERSINFO[0]}.${BASH_VERSINFO[1]}"'],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    if tuple(map(int, version.split("."))) < (5, 1):
        pytest.skip("run.sh supervision requires Bash >= 5.1")

    root = Path(__file__).resolve().parents[3]
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    fake_service = (
        f"#!{sys.executable}\n"
        "import os, sys, time\n"
        "from pathlib import Path\n"
        f"state = Path({str(tmp_path)!r})\n"
        "args = ' '.join(sys.argv[1:])\n"
        "if 'ta_worker' in args:\n"
        "    service = 'worker'\n"
        "elif 'backend_start.py' in args:\n"
        "    service = 'web'\n"
        "else:\n"
        "    sys.exit(0)\n"
        "(state / (service + '.pid')).write_text(str(os.getpid()))\n"
        "while True:\n"
        f"    if service == {service!r} and (state / 'release').exists():\n"
        f"        sys.exit({exit_code})\n"
        "    time.sleep(0.01)\n"
    )
    for name in ("python", "node"):
        executable = fake_bin / name
        executable.write_text(fake_service)
        executable.chmod(0o755)
    env = os.environ.copy()
    env.update(
        PATH=f"{fake_bin}:{env['PATH']}",
        TA_AUTO_UPDATE_YTDLP="",
        DJANGO_DEBUG="",
    )
    pid_files = [
        tmp_path / f"{name}.pid" for name in ("worker", "web")
    ]
    process = subprocess.Popen(
        [bash, str(root / "docker_assets/run.sh")],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 5
        while not all(
            path.exists() and path.stat().st_size for path in pid_files
        ):
            assert process.poll() is None, process.communicate(timeout=1)
            assert time.monotonic() < deadline, "services did not start"
            time.sleep(0.01)
        (tmp_path / "release").touch()
        stdout, stderr = process.communicate(timeout=5)
        assert process.returncode == (exit_code or 1), (stdout, stderr)
        for pid_file in pid_files:
            pid = int(pid_file.read_text())
            with pytest.raises(ProcessLookupError):
                os.kill(pid, 0)
    finally:
        # Also reap descendants when startup or an assertion fails.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.communicate(timeout=5)
