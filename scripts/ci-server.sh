#!/usr/bin/env bash
set -euo pipefail

export SERVER_TEST_POSTGRES_URL="postgres://app:test-only-password@$POSTGRES_HOST:5432/disposable_server_test"
export SERVER_TEST_POSTGRES_ADMIN_URL="postgres://ci_admin:ci-admin-only-password@$POSTGRES_HOST:5432/postgres"
export SERVER_TEST_DJANGO_URL="postgres://app:test-only-password@$POSTGRES_HOST:5432/disposable_django_conversion"
bash scripts/django-conversion-database.sh disposable_django_conversion
bash scripts/django-conversion-database.sh disposable_django_startup
bash scripts/install-bun.sh "$RUNNER_TEMP/bun"
bash scripts/install-ffmpeg.sh "$RUNNER_TEMP/ffmpeg"
export PATH="$RUNNER_TEMP/bun:$RUNNER_TEMP/ffmpeg/ffmpeg:$RUNNER_TEMP/ffmpeg/ffprobe:$PATH"
node --test contract/run.test.mjs
cd server
bun install --frozen-lockfile
bun run lint
bun run typecheck
export APP_CACHE_DIR="$RUNNER_TEMP/server-cache"
check_migration() {
	POSTGRES_DB="$1" APP_HOST=http://localhost APP_USERNAME=ci APP_PASSWORD=ci-test-only "$2" src/index.ts migrate | tee "$RUNNER_TEMP/migration.log"
	grep -Fxq "database migrated (found: $3)" "$RUNNER_TEMP/migration.log"
}
check_migration disposable_server_test bun empty
check_migration disposable_server_test node rewrite
check_migration disposable_django_startup bun django
check_migration disposable_django_startup node rewrite
for folder in backup channels download import playlists videos ytdlp; do
	test -d "$APP_CACHE_DIR/$folder"
done
SERVER_TEST_PER_WORKER=1 bun run test
