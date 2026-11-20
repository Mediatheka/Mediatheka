#!/usr/bin/env python3
"""
Check for APP_VERSION state.

install with:
pre-commit install --hook-type pre-commit --hook-type pre-push
"""

import os
import re
import subprocess
import sys

SETTINGS_PATH = "backend/config/settings.py"
VERSION_RE = re.compile(r'^APP_VERSION = "([^"]+)"$', re.MULTILINE)
UNSTABLE_VERSION_RE = re.compile(r"^v\d+\.\d+\.\d+-unstable$")


def git(*args):
    """base command"""
    return subprocess.run(
        ["git", *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def fail(message):
    """error message"""
    print(f"App version check failed: {message}", file=sys.stderr)
    raise SystemExit(1)


def version_at(revision):
    """find APP_VERSION"""
    settings = git("show", f"{revision}:{SETTINGS_PATH}")
    match = VERSION_RE.search(settings)
    if not match:
        fail(f"could not find APP_VERSION in {SETTINGS_PATH} at {revision}")

    return match.group(1)


def main():
    """entry point"""
    remote_ref = os.environ.get("PRE_COMMIT_REMOTE_BRANCH", "")
    pushed_revision = os.environ.get("PRE_COMMIT_TO_REF", "")

    if not pushed_revision:
        # Initial whole-history pushes omit TO_REF in pre-commit.
        local_ref = os.environ.get("PRE_COMMIT_LOCAL_BRANCH", "")
        if not local_ref.startswith(("refs/heads/", "refs/tags/")):
            fail("pre-push local ref is missing or invalid")
        try:
            pushed_revision = git(
                "rev-parse", "--verify", f"{local_ref}^{{commit}}"
            )
        except subprocess.CalledProcessError:
            fail("pre-push local ref does not resolve to a commit")

    if not remote_ref:
        fail("pre-push environment variables are missing")

    if set(pushed_revision) == {"0"}:
        return  # Ref deletion.

    commit = git("rev-parse", f"{pushed_revision}^{{commit}}")
    # Edge versions are assigned by CI, never committed to main settings.
    # Formal release publication remains held, including CalVer Git tags.
    if remote_ref.startswith("refs/tags/"):
        fail("Git tag publication is held; edge identities are registry-only")
    if remote_ref != "refs/heads/master":
        return
    version = version_at(commit)

    if remote_ref == "refs/heads/master":
        subject = git("show", "-s", "--format=%s", commit)
        if subject.endswith("#build"):
            if not UNSTABLE_VERSION_RE.fullmatch(version):
                fail(
                    f"master commit ends in #build but APP_VERSION "
                    f"is {version}; expected vX.Y.Z-unstable"
                )


if __name__ == "__main__":
    main()
