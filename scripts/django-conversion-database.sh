#!/usr/bin/env bash
# Restores the recorded Django database (contract/seed/django.sql) into a fresh database owned by the application
# role: the schema Django 6.0.9 migrated at v2026.12.07.1, its startup rows and the contract seed. The server's
# conversion tests and the contract replay convert it. It drops and recreates the database, so it accepts only a name
# starting with disposable_, drops an existing one only if it carries the comment the server tests require
# (server/src/shared/db/testing.ts), and marks the new one with it.
# Usage: scripts/django-conversion-database.sh disposable_<name>
#
# Environment:
#   POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD
#                          the restricted application role
#   PG_ADMIN_USER, PG_ADMIN_PASSWORD, PG_ADMIN_DB
#                          the bootstrap administrator that creates the database
set -euo pipefail

REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
readonly REPO_DIR

main() {
	local database=${1:-}
	local name
	if [[ ! "$database" =~ ^disposable_[a-z0-9_]{1,52}$ ]]; then
		echo "usage: $0 disposable_<name> (a lower-case identifier)" >&2
		exit 2
	fi
	for name in POSTGRES_HOST POSTGRES_PORT POSTGRES_USER POSTGRES_PASSWORD PG_ADMIN_USER PG_ADMIN_PASSWORD PG_ADMIN_DB; do
		if [[ -z "${!name:-}" ]]; then
			echo "$0: $name must be set" >&2
			exit 2
		fi
	done
	local -a admin=(psql -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$PG_ADMIN_USER" -v ON_ERROR_STOP=1 -q)
	local marker='youtube-archivar disposable test database' found
	# The name alone proves nothing: an existing database is dropped only if it already carries the marker.
	found=$(PGPASSWORD="$PG_ADMIN_PASSWORD" "${admin[@]}" -d "$PG_ADMIN_DB" -At \
		-c "SELECT 'exists:' || coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = '$database';")
	if [[ -n "$found" && "$found" != "exists:$marker" ]]; then
		echo "$0: refusing to drop $database: it exists without the comment '$marker'" >&2
		exit 1
	fi
	PGPASSWORD="$PG_ADMIN_PASSWORD" "${admin[@]}" -d "$PG_ADMIN_DB" -c "DROP DATABASE IF EXISTS \"$database\" WITH (FORCE);"
	PGPASSWORD="$PG_ADMIN_PASSWORD" "${admin[@]}" -d "$PG_ADMIN_DB" -c "CREATE DATABASE \"$database\" OWNER \"$POSTGRES_USER\";"
	PGPASSWORD="$PG_ADMIN_PASSWORD" "${admin[@]}" -d "$PG_ADMIN_DB" \
		-c "COMMENT ON DATABASE \"$database\" IS '$marker';"
	PGPASSWORD="$PG_ADMIN_PASSWORD" "${admin[@]}" -d "$database" -c "CREATE EXTENSION pg_trgm;"
	PGPASSWORD="$POSTGRES_PASSWORD" psql -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" -d "$database" \
		-v ON_ERROR_STOP=1 -q -o /dev/null -f "$REPO_DIR/contract/seed/django.sql"
}

main "$@"
