"""Offline checks for the release API trust boundary."""

import runpy
from pathlib import Path

resolve = runpy.run_path(str(Path(__file__).with_name("resolve-yt-dlp.py")))[
    "release_version"
]
stable = {"tag_name": "2026.10.26", "draft": False, "prerelease": False}
assert resolve(stable) == "2026.10.26"
for invalid in (
    {**stable, "draft": True},
    {**stable, "prerelease": True},
    {**stable, "tag_name": "2026.10.26; echo unsafe"},
    {**stable, "tag_name": None},
    {"tag_name": "2026.10.26"},
    {},
):
    try:
        resolve(invalid)
    except (ValueError, KeyError):
        pass
    else:
        raise AssertionError(invalid)
print("yt-dlp stable release resolver checks passed")
