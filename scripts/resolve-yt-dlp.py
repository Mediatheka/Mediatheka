#!/usr/bin/env python3
"""Resolve the official stable release once, outside Docker's layer cache."""

import json
import re
import sys
import urllib.request


def release_version(release):
    """Reject unexpected API responses rather than silently building an old pin."""
    version = release["tag_name"]
    if (
        release.get("draft") is not False
        or release.get("prerelease") is not False
        or not isinstance(version, str)
        or not re.fullmatch(r"20\d{2}\.\d{2}\.\d{2}", version)
    ):
        raise ValueError("Expected an official stable yt-dlp release")
    return version


if __name__ == "__main__":
    if sys.argv[1:] == ["--stdin"]:
        print(release_version(json.load(sys.stdin)))
        sys.exit(0)
    request = urllib.request.Request(
        "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest",
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "mediatheka-build",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        print(release_version(json.load(response)))
