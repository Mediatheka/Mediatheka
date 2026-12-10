#!/usr/bin/env bash
# Start the new server (Dockerfile.server): run the web setup if the install has none yet, wait for PostgreSQL and
# migrate, then keep web and worker in one container failure domain, as Django's image did.
set -euo pipefail

APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
readonly APP_DIR

main() {
	cd "$APP_DIR/server"

	# The web setup of a fresh install: with neither POSTGRES_* variables nor a finished setup in /cache it serves only
	# the setup screens and health until the user has set up the database and the first administrator, then ends, so
	# the start continues below in the same container run. Otherwise it ends at once.
	bun src/index.ts setup

	# The one-shot startup step: waits up to 120 s for PostgreSQL 18, applies the migrations as the restricted
	# application role, creates the cache folders, the startup settings and the initial administrator.
	bun src/index.ts migrate

	worker_pid="" web_pid=""
	trap cleanup TERM INT
	# The worker installs APP_AUTO_UPDATE_YTDLP updates itself (shared/ytdlp/update.ts).
	bun src/index.ts worker &
	worker_pid=$!
	bun src/index.ts web &
	web_pid=$!

	local status
	if wait -n "$worker_pid" "$web_pid"; then
		status=0
	else
		status=$?
	fi
	cleanup
	trap - TERM INT

	# Any long-running process exiting, even cleanly, means the container is unhealthy.
	if [[ "$status" -eq 0 ]]; then
		exit 1
	fi
	exit "$status"
}

cleanup() {
	trap - TERM INT
	local pid
	for pid in "$worker_pid" "$web_pid"; do
		if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
	done
	wait "$worker_pid" 2>/dev/null || true
	wait "$web_pid" 2>/dev/null || true
}

main "$@"
