"""Derive edge identity from the original forge run timestamp, never publish time."""

import datetime
import re
import sys


def build_version(created_at, run_id):
    if not re.fullmatch(r"[1-9][0-9]*", str(run_id)):
        raise ValueError("Invalid workflow run ID")
    instant = datetime.datetime.fromisoformat(created_at.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("Workflow timestamp needs an offset")
    return f"v{instant.astimezone(datetime.timezone.utc):%Y.%m.%d}.{run_id}"


if __name__ == "__main__":
    print(build_version(*sys.argv[1:]))
