"""Fetch the pinned FFmpeg build for the target platform and verify it."""

import hashlib
import os
import sys
import tarfile
import urllib.request

# Month-end autobuilds stay published; daily ones are pruned.
RELEASE = "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/autobuild-2026-11-29-21-54"
BUILDS = {
    "linux/amd64": (
        "ffmpeg-N-129398-gbfce5ca571-linux64-gpl.tar.xz",
        "8240b858d18ef9a725072d457fe9042e1aa7a9d87256759fb5f845c14b9d5acb",
    ),
    "linux/arm64": (
        "ffmpeg-N-129398-gbfce5ca571-linuxarm64-gpl.tar.xz",
        "e0d7d180d3dc3217f8ad353eac6026625ddc9aec1ecc7e85ee7d941c0adcaa64",
    ),
}
BINARIES = {"ffmpeg", "ffprobe"}


def main():
    """download, verify and extract ffmpeg and ffprobe"""
    platform = sys.argv[1] if len(sys.argv) > 1 else "linux/amd64"
    if platform not in BUILDS:
        raise SystemExit(f"no pinned FFmpeg build for {platform}")

    name, expected = BUILDS[platform]
    archive, _ = urllib.request.urlretrieve(f"{RELEASE}/{name}")
    digest = hashlib.sha256()
    with open(archive, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise SystemExit(f"checksum mismatch for {name}: {digest.hexdigest()}")

    found = set()
    with tarfile.open(archive, "r:xz") as tar:
        for member in tar.getmembers():
            base = os.path.basename(member.name)
            if member.isfile() and base in BINARIES:
                member.name = base
                tar.extract(member, base, filter="data")
                found.add(base)
    if found != BINARIES:
        raise SystemExit(f"{name} lacks {sorted(BINARIES - found)}")


if __name__ == "__main__":
    main()
