"""Run with python3 scripts/test-pushed-version.py; uses isolated Git refs."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/check-pushed-version.py"

with tempfile.TemporaryDirectory() as directory:
    def git(*args):
        return subprocess.check_output(
            ["git", *args], cwd=directory, text=True
        ).strip()

    git("init", "-q")
    git("config", "commit.gpgsign", "false")
    git("config", "tag.gpgsign", "false")
    git("config", "user.name", "Test")
    git("config", "user.email", "test@example.com")
    settings = Path(directory) / "backend/config/settings.py"
    settings.parent.mkdir(parents=True)
    settings.write_text('APP_VERSION = "v1.2.3"\n')
    git("add", ".")
    git("commit", "-qm", "Version fixture")
    sha = git("rev-parse", "HEAD")
    git("branch", "fixture", sha)
    git("tag", "v1.2.3", sha)
    git("tag", "-am", "Annotated fixture", "v1.2.4", sha)

    def check(local, remote, revision=None, success=True):
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("PRE_COMMIT_")}
        env.update(PRE_COMMIT_REMOTE_BRANCH=remote)
        if local is not None:
            env["PRE_COMMIT_LOCAL_BRANCH"] = local
        if revision is not None:
            env["PRE_COMMIT_TO_REF"] = revision
        result = subprocess.run(
            [sys.executable, str(SCRIPT)], cwd=directory, env=env,
            capture_output=True, text=True,
        )
        assert (result.returncode == 0) == success, result.stderr

    check("refs/heads/fixture", "refs/heads/main")
    check("refs/tags/v1.2.3", "refs/tags/v1.2.3", success=False)
    git("tag", "-am", "Matching annotated fixture", "annotated", sha)
    check("refs/tags/annotated", "refs/tags/v1.2.3", success=False)
    check("refs/tags/v1.2.4", "refs/tags/v1.2.4", success=False)
    check(None, "refs/heads/main", sha)
    check(None, "refs/tags/v1.2.4", sha, success=False)
    check(None, "refs/heads/main", success=False)
    check("refs/heads/missing", "refs/heads/main", success=False)
    check("HEAD", "refs/heads/main", success=False)
    check(None, "refs/heads/main", "0" * 40)
    assert git("rev-parse", "refs/heads/fixture^{commit}") == sha
    settings.write_text('APP_VERSION = _build_identity.get("version", "local")\n')
    git("add", ".")
    git("commit", "-qm", "Embed edge identity at build time")
    edge_sha = git("rev-parse", "HEAD")
    check(None, "refs/heads/main", edge_sha)
    check(None, "refs/tags/v2026.11.17.2027", edge_sha, success=False)

print("Initial branch/tag, ordinary update, deletion, and invalid metadata checks passed")
