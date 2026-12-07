#!/usr/bin/env bash
# Seeds one database per backend, starts Django (the candidate image) and the
# new server (from source with the pinned Bun), and runs contract/parity.mjs.
# Usage: contract/parity.sh [parity.mjs arguments, e.g. --verbose]
#
# Environment:
#   PARITY_DJANGO_IMAGE    Django image to compare against (required)
#   PARITY_DOCKER_NETWORK  Docker network shared with this shell and PostgreSQL;
#                          without it Django publishes 127.0.0.1:$PARITY_DJANGO_PORT
#   PARITY_DJANGO_PORT     host port for Django without a network (default 8000)
#   PARITY_SERVER_PORT     port of the new server (default 8001)
#   PARITY_DB_PREFIX       database name prefix (default parity); <prefix>_django
#                          and <prefix>_server are dropped and recreated
#   POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD
#                          the restricted application role both backends use
#   PG_ADMIN_USER, PG_ADMIN_PASSWORD, PG_ADMIN_DB
#                          the bootstrap administrator that creates the databases
set -euo pipefail

readonly REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly ADMIN_USER=ci
readonly ADMIN_PASSWORD=ci-test-only
readonly APP_HOST_URL=http://localhost:8000

require() {
	local name
	for name in "$@"; do
		if [[ -z "${!name:-}" ]]; then
			echo "parity: $name must be set" >&2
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

# A fresh database owned by the application role, with the extension only the administrator may install.
fresh_database() {
	local database=$1
	admin_psql -d "$PG_ADMIN_DB" -c "DROP DATABASE IF EXISTS \"$database\" WITH (FORCE);"
	admin_psql -d "$PG_ADMIN_DB" -c "CREATE DATABASE \"$database\" OWNER \"$POSTGRES_USER\";"
	admin_psql -d "$database" -c "CREATE EXTENSION pg_trgm;"
}

wait_for_health() {
	local name=$1 url=$2 pid_check=$3
	local attempt
	for attempt in $(seq 1 90); do
		if node -e 'fetch(process.argv[1]).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$url/api/health/"; then
			echo "parity: $name is healthy after $attempt attempts"
			return 0
		fi
		if ! "$pid_check"; then
			echo "parity: $name exited before it became healthy" >&2
			return 1
		fi
		sleep 2
	done
	echo "parity: $name did not become healthy" >&2
	return 1
}

django_running() {
	[[ "$(docker inspect --format '{{.State.Running}}' "$DJANGO_CONTAINER" 2>/dev/null)" == true ]]
}

server_running() {
	kill -0 "$SERVER_PID" 2>/dev/null
}

start_django() {
	local database=$1
	local -a network_args
	if [[ -n "${PARITY_DOCKER_NETWORK:-}" ]]; then
		# Django answers only its allowed hosts: the APP_HOST name and its own service name.
		network_args=(--network "$PARITY_DOCKER_NETWORK" --network-alias youtube-archivar)
		DJANGO_URL="http://youtube-archivar:8000"
	else
		network_args=(-p "127.0.0.1:${PARITY_DJANGO_PORT:-8000}:8000")
		# Django's allowed hosts include localhost, never a bare address.
		DJANGO_URL="http://localhost:${PARITY_DJANGO_PORT:-8000}"
	fi
	# A run that was cut off leaves its container behind under this name.
	docker rm -f "$DJANGO_CONTAINER" >/dev/null 2>&1 || true
	docker run -d --name "$DJANGO_CONTAINER" "${network_args[@]}" --user 99:100 \
		--tmpfs /cache:mode=1777 --tmpfs /youtube:mode=1777 \
		-e POSTGRES_HOST -e POSTGRES_PORT -e POSTGRES_USER -e POSTGRES_PASSWORD -e POSTGRES_DB="$database" \
		-e APP_HOST="$APP_HOST_URL" -e APP_USERNAME="$ADMIN_USER" -e APP_PASSWORD="$ADMIN_PASSWORD" -e TZ=UTC \
		"$PARITY_DJANGO_IMAGE" >/dev/null
	wait_for_health django "$DJANGO_URL" django_running
	# Seed after Django migrated and created its APP_USERNAME administrator.
	app_psql -d "$database" -f "$REPO_DIR/contract/seed/seed.sql"
	docker exec -i "$DJANGO_CONTAINER" bash -s -- /youtube /cache <"$REPO_DIR/contract/seed/install-media.sh"
}

prepare_server() {
	local pinned actual
	pinned=$(sed -n 's/^bun = "\(.*\)"$/\1/p' "$REPO_DIR/.mise.toml")
	actual=$(bun --version)
	if [[ "$actual" != "$pinned" ]]; then
		echo "parity: bun $actual is not the pinned $pinned" >&2
		return 1
	fi
	# The image gives the server these tools; without them it answers differently from the image (playlist art).
	local tool
	for tool in ffmpeg ffprobe; do
		if ! "$tool" -version >/dev/null 2>&1; then
			echo "parity: $tool is missing; the server needs the image's tools (scripts/install-ffmpeg.sh)" >&2
			return 1
		fi
	done
	if ! python -c 'import mutagen, yt_dlp' 2>/dev/null; then
		echo "parity: python lacks yt-dlp or mutagen; install backend/requirements.txt" >&2
		return 1
	fi
	(cd "$REPO_DIR/server" && bun install --frozen-lockfile)
}

# The seed is written for the Django schema, so the new server gets a copy of
# Django's seeded database and converts it with its own startup step, as
# production will. pg_trgm stays the administrator's, installed by fresh_database.
seed_server_database() {
	local django_database=$1 database=$2
	PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" \
		-d "$django_database" --format=custom --no-owner --exclude-extension=pg_trgm -f "$WORK_DIR/django.dump"
	PGPASSWORD="$POSTGRES_PASSWORD" pg_restore -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" \
		-d "$database" --no-owner --exit-on-error "$WORK_DIR/django.dump"
	(
		cd "$REPO_DIR/server"
		env POSTGRES_DB="$database" APP_HOST="$APP_HOST_URL" APP_USERNAME="$ADMIN_USER" \
			APP_PASSWORD="$ADMIN_PASSWORD" TZ=UTC APP_MEDIA_DIR="$WORK_DIR/youtube" APP_CACHE_DIR="$WORK_DIR/cache" \
			bun src/index.ts migrate
	)
}

start_server() {
	SERVER_URL="http://127.0.0.1:$SERVER_PORT"
	(
		cd "$REPO_DIR/server"
		exec env POSTGRES_DB="$database" APP_PORT="$SERVER_PORT" APP_HOST="$APP_HOST_URL" \
			APP_USERNAME="$ADMIN_USER" APP_PASSWORD="$ADMIN_PASSWORD" TZ=UTC \
			APP_MEDIA_DIR="$media_dir" APP_CACHE_DIR="$cache_dir" APP_APP_DIR="$WORK_DIR/app" \
			bun src/index.ts web
	) >>"$WORK_DIR/server.log" 2>&1 &
	SERVER_PID=$!
	wait_for_health server "$SERVER_URL" server_running
}

cleanup() {
	local status=$?
	if [[ -n "${SERVER_PID:-}" ]]; then
		kill "$SERVER_PID" 2>/dev/null || true
		wait "$SERVER_PID" 2>/dev/null || true
	fi
	if [[ "$status" -ne 0 ]]; then
		echo "parity: new server log:" >&2
		cat "$WORK_DIR/server.log" >&2 2>/dev/null || true
		echo "parity: django log:" >&2
		docker logs "$DJANGO_CONTAINER" >&2 2>/dev/null || true
	fi
	docker rm -f "$DJANGO_CONTAINER" >/dev/null 2>&1 || true
	admin_psql -d "$PG_ADMIN_DB" -c "DROP DATABASE IF EXISTS \"$DJANGO_DB\" WITH (FORCE);" || true
	admin_psql -d "$PG_ADMIN_DB" -c "DROP DATABASE IF EXISTS \"$SERVER_DB\" WITH (FORCE);" || true
	rm -rf "$WORK_DIR"
	exit "$status"
}

main() {
	require PARITY_DJANGO_IMAGE POSTGRES_HOST POSTGRES_PORT POSTGRES_USER POSTGRES_PASSWORD PG_ADMIN_USER PG_ADMIN_PASSWORD PG_ADMIN_DB
	local prefix=${PARITY_DB_PREFIX:-parity}
	if [[ ! "$prefix" =~ ^[a-z][a-z0-9_]{0,40}$ ]]; then
		echo "parity: PARITY_DB_PREFIX must be a lower-case identifier" >&2
		exit 2
	fi
	DJANGO_DB="${prefix}_django"
	SERVER_DB="${prefix}_server"
	DJANGO_CONTAINER="${prefix//_/-}-django"
	SERVER_PORT=${PARITY_SERVER_PORT:-8001}
	WORK_DIR=$(mktemp -d)
	trap cleanup EXIT

	fresh_database "$DJANGO_DB"
	fresh_database "$SERVER_DB"
	start_django "$DJANGO_DB"
	prepare_server
	seed_server_database "$DJANGO_DB" "$SERVER_DB"
	mkdir -p "$WORK_DIR/youtube" "$WORK_DIR/cache" "$WORK_DIR/app"
	# The web UI and collectstatic output exactly as the Django image serves them (APP_APP_DIR/static, /staticfiles).
	docker cp "$DJANGO_CONTAINER:/app/static" "$WORK_DIR/app/static"
	docker cp "$DJANGO_CONTAINER:/app/staticfiles" "$WORK_DIR/app/staticfiles"
	bash "$REPO_DIR/contract/seed/install-media.sh" "$WORK_DIR/youtube" "$WORK_DIR/cache"
	start_server "$SERVER_DB" "$WORK_DIR/youtube" "$WORK_DIR/cache"
	CONTRACT_ADMIN_USER="$ADMIN_USER" CONTRACT_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
		node "$REPO_DIR/contract/parity.mjs" --django-url "$DJANGO_URL" --server-url "$SERVER_URL" "$@"
}

main "$@"
