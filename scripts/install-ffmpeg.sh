#!/usr/bin/env bash
# Install the image's pinned, checksummed FFmpeg build (docker_assets/ffmpeg_download.py, as Dockerfile.server uses it)
# into a directory for linux-x64 CI jobs: <directory>/ffmpeg/ffmpeg and <directory>/ffprobe/ffprobe, so the new
# server runs outside the image with the tools the image has.
# Usage: scripts/install-ffmpeg.sh <directory>
#
# Environment:
#   PYTHON    interpreter that runs the download (default python)
set -euo pipefail

REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly REPO_DIR

main() {
	local dest=${1:?usage: install-ffmpeg.sh <directory>}
	mkdir -p "$dest"
	(cd "$dest" && "${PYTHON:-python}" -I "$REPO_DIR/docker_assets/ffmpeg_download.py" linux/amd64)
	"$dest/ffmpeg/ffmpeg" -version >/dev/null
	"$dest/ffprobe/ffprobe" -version >/dev/null
}

main "$@"
