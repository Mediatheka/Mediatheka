#!/usr/bin/env bash
# Restores the recorded Django database (contract/seed/django.sql) into a fresh database, lets the new server convert
# it with its own startup step as production did, installs the seeded media, starts the server (from source with the
# pinned Bun, or from its image) and replays the HTTP contract with contract/run.mjs.
# Usage: contract/replay.sh [run.mjs arguments, e.g. --only <case-id-prefix>]
#
# Environment:
#   REPLAY_SERVER_IMAGE    server image (Dockerfile.server) to replay instead of the source; it serves on port 8000
#   REPLAY_DOCKER_NETWORK  Docker network shared with this shell and PostgreSQL, required with REPLAY_SERVER_IMAGE
#   REPLAY_LOOPBACK       set to 1 when the client runs on the Docker host outside the network
#   REPLAY_SERVER_PORT     port of the server from source (default 8001)
#   REPLAY_DB_PREFIX       database name prefix (default disposable_replay); <prefix>_server is dropped and recreated
#   POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD
#                          the restricted application role
#   PG_ADMIN_USER, PG_ADMIN_PASSWORD, PG_ADMIN_DB
#                          the bootstrap administrator that creates the database
set -euo pipefail

REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly REPO_DIR
# The administrator the recorded database holds (APP_USERNAME and APP_PASSWORD when Django created it).
readonly ADMIN_USER=ci
readonly ADMIN_PASSWORD=ci-test-only
readonly APP_HOST_URL=http://localhost:8000

require() {
	local name
	for name in "$@"; do
		if [[ -z "${!name:-}" ]]; then
			echo "replay: $name must be set" >&2
			exit 2
		fi
	done
}

admin_psql() {
	PGPASSWORD="$PG_ADMIN_PASSWORD" psql -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$PG_ADMIN_USER" -v ON_ERROR_STOP=1 -q "$@"
}

app_psql() {
	PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" -v ON_ERROR_STOP=1 -q "$@"
}

# A fresh database owned by the application role, with the extension only the administrator may install, holding the
# recorded Django database.
seed_database() {
	local database=$1
	admin_psql -d "$PG_ADMIN_DB" -c "DROP DATABASE IF EXISTS \"$database\" WITH (FORCE);"
	admin_psql -d "$PG_ADMIN_DB" -c "CREATE DATABASE \"$database\" OWNER \"$POSTGRES_USER\";"
	admin_psql -d "$PG_ADMIN_DB" -c "COMMENT ON DATABASE \"$database\" IS 'mediatheka disposable test database';"
	admin_psql -d "$database" -c "CREATE EXTENSION pg_trgm;"
	app_psql -d "$database" -o /dev/null -f "$REPO_DIR/contract/seed/django.sql"
}

wait_for_health() {
	local url=$1 pid_check=$2
	local attempt
	for attempt in $(seq 1 90); do
		if node -e 'fetch(process.argv[1]).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$url/api/health/"; then
			echo "replay: server is healthy after $attempt attempts"
			return 0
		fi
		if ! "$pid_check"; then
			echo "replay: server exited before it became healthy" >&2
			return 1
		fi
		sleep 2
	done
	echo "replay: server did not become healthy" >&2
	return 1
}

server_running() {
	kill -0 "$SERVER_PID" 2>/dev/null
}

server_container_running() {
	[[ "$(docker inspect --format '{{.State.Running}}' "$SERVER_CONTAINER" 2>/dev/null)" == true ]]
}

prepare_source() {
	local pinned actual tool
	pinned=$(sed -n 's/^bun = "\(.*\)"$/\1/p' "$REPO_DIR/.mise.toml")
	actual=$(bun --version)
	if [[ "$actual" != "$pinned" ]]; then
		echo "replay: bun $actual is not the pinned $pinned" >&2
		return 1
	fi
	# The image gives the server these tools; without them it answers differently from the image (playlist art).
	for tool in ffmpeg ffprobe; do
		if ! "$tool" -version >/dev/null 2>&1; then
			echo "replay: $tool is missing; the server needs the image's tools (scripts/install-ffmpeg.sh)" >&2
			return 1
		fi
	done
	if ! python -c 'import mutagen, yt_dlp' 2>/dev/null; then
		echo "replay: python lacks yt-dlp or mutagen; install docker_assets/server-requirements.txt" >&2
		return 1
	fi
	# The image serves this build from APP_APP_DIR/static.
	if [[ ! -f "$REPO_DIR/frontend/dist/index.html" ]]; then
		echo "replay: frontend/dist is missing; run npm run --prefix frontend build" >&2
		return 1
	fi
	(cd "$REPO_DIR/server" && bun install --frozen-lockfile)
}

start_source() {
	local database=$1
	SERVER_URL="http://localhost:$SERVER_PORT"
	mkdir -p "$WORK_DIR/videos" "$WORK_DIR/cache" "$WORK_DIR/app"
	cp -R "$REPO_DIR/frontend/dist" "$WORK_DIR/app/static"
	bash "$REPO_DIR/contract/seed/install-media.sh" "$WORK_DIR/videos" "$WORK_DIR/cache"
	(
		cd "$REPO_DIR/server"
		env POSTGRES_DB="$database" APP_HOST="$APP_HOST_URL" APP_USERNAME="$ADMIN_USER" APP_PASSWORD="$ADMIN_PASSWORD" \
			TZ=UTC APP_MEDIA_DIR="$WORK_DIR/videos" APP_CACHE_DIR="$WORK_DIR/cache" bun src/index.ts migrate
		exec env POSTGRES_DB="$database" APP_PORT="$SERVER_PORT" APP_HOST="$APP_HOST_URL" \
			APP_USERNAME="$ADMIN_USER" APP_PASSWORD="$ADMIN_PASSWORD" TZ=UTC \
			APP_MEDIA_DIR="$WORK_DIR/videos" APP_CACHE_DIR="$WORK_DIR/cache" APP_APP_DIR="$WORK_DIR/app" \
			bun src/index.ts web
	) >>"$WORK_DIR/server.log" 2>&1 &
	SERVER_PID=$!
	wait_for_health "$SERVER_URL" server_running
}

# The image as production runs it (docker_assets/server-run.sh with web and worker). It converts the
# database with its own startup step. Its network alias is one of the server's allowed hosts, and tmpfs volumes avoid
# bind mounts the shared builder daemon's host does not have.
start_image() {
	local database=$1
	local -a ports=()
	SERVER_URL="http://mediatheka:8000"
	if [[ "${REPLAY_LOOPBACK:-}" == 1 ]]; then
		ports=(-p 127.0.0.1::8000)
	fi
	docker rm -f "$SERVER_CONTAINER" >/dev/null 2>&1 || true
	docker run -d "${ports[@]}" --name "$SERVER_CONTAINER" --network "$REPLAY_DOCKER_NETWORK" --network-alias mediatheka \
		--user 99:100 --tmpfs /cache:mode=1777 --tmpfs /videos:mode=1777 \
		-e POSTGRES_HOST -e POSTGRES_PORT -e POSTGRES_USER -e POSTGRES_PASSWORD -e POSTGRES_DB="$database" \
		-e APP_HOST="$APP_HOST_URL" -e APP_USERNAME="$ADMIN_USER" -e APP_PASSWORD="$ADMIN_PASSWORD" -e TZ=UTC \
		"$REPLAY_SERVER_IMAGE" >/dev/null
	if [[ "${REPLAY_LOOPBACK:-}" == 1 ]]; then
		local endpoint
		endpoint=$(docker port "$SERVER_CONTAINER" 8000/tcp)
		[[ $endpoint =~ ^127[.]0[.]0[.]1:[0-9]+$ ]] || return 1
		SERVER_URL="http://localhost:${endpoint##*:}"
	fi
	wait_for_health "$SERVER_URL" server_container_running
	docker exec -i "$SERVER_CONTAINER" bash -s -- /videos /cache <"$REPO_DIR/contract/seed/install-media.sh"
}

cleanup() {
	local status=$?
	if [[ -n "${SERVER_PID:-}" ]]; then
		kill "$SERVER_PID" 2>/dev/null || true
		wait "$SERVER_PID" 2>/dev/null || true
	fi
	if [[ "$status" -ne 0 ]]; then
		echo "replay: server log:" >&2
		cat "$WORK_DIR/server.log" >&2 2>/dev/null || true
		if [[ -n "${REPLAY_SERVER_IMAGE:-}" ]]; then docker logs "$SERVER_CONTAINER" >&2 2>/dev/null || true; fi
	fi
	if [[ -n "${REPLAY_SERVER_IMAGE:-}" ]]; then docker rm -f "$SERVER_CONTAINER" >/dev/null 2>&1 || true; fi
	admin_psql -d "$PG_ADMIN_DB" -c "DROP DATABASE IF EXISTS \"$SERVER_DB\" WITH (FORCE);" || true
	rm -rf "$WORK_DIR"
	exit "$status"
}

main() {
	require POSTGRES_HOST POSTGRES_PORT POSTGRES_USER POSTGRES_PASSWORD PG_ADMIN_USER PG_ADMIN_PASSWORD PG_ADMIN_DB
	local prefix=${REPLAY_DB_PREFIX:-disposable_replay}
	if [[ ! "$prefix" =~ ^[a-z][a-z0-9_]{0,40}$ ]]; then
		echo "replay: REPLAY_DB_PREFIX must be a lower-case identifier" >&2
		exit 2
	fi
	if [[ -n "${REPLAY_SERVER_IMAGE:-}" ]]; then require REPLAY_DOCKER_NETWORK; fi
	SERVER_DB="${prefix}_server"
	SERVER_CONTAINER="${prefix//_/-}-server"
	SERVER_PORT=${REPLAY_SERVER_PORT:-8001}
	WORK_DIR=$(mktemp -d)
	trap cleanup EXIT

	if [[ -z "${REPLAY_SERVER_IMAGE:-}" ]]; then prepare_source; fi
	seed_database "$SERVER_DB"
	if [[ -n "${REPLAY_SERVER_IMAGE:-}" ]]; then start_image "$SERVER_DB"; else start_source "$SERVER_DB"; fi
	CONTRACT_ADMIN_USER="$ADMIN_USER" CONTRACT_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
		node "$REPO_DIR/contract/run.mjs" --base-url "$SERVER_URL" "$@"
}

main "$@"
