# PostgreSQL backups

The web UI creates, lists, downloads and deletes backups; restoring one is an offline step on the server.

## Creating backups

The worker's `run_backup` task writes native custom-format dumps as the application role with the PostgreSQL 18
`pg_dump`. Start one from Settings → System → Database Backups → Create Backup, or through the API with an administrator's API token:

```sh
curl --fail -X POST -H "Authorization: Token <API token>" https://youtube.example.com/api/appsettings/backup/
```

Backup files live in `/cache/backup/backup-YYYYMMDDTHHMMSSZ-{auto,manual,update}.dump`. Automatic backups honour the
configured `run_backup` rotation count after successful creation; manual and update backups are never rotated. The
password reaches `pg_dump`, `pg_restore` and `psql` only as `PGPASSWORD` in their minimal environment (`PATH`, `HOME`,
locale, `TZ`), never on a command line. Dumps are created with mode 0600; protect them as database data. Dumps exclude
the administrator-owned `pg_trgm` extension, so the restricted application role can restore them; the bootstrap
administrator preinstalls it in every target database. Dumps hold no media files. Back up the entire `/media` tree separately,
including hidden audiobook files. Restore it alongside the matching database dump. For backups from
the split layout, [move the folders](unraid.md#moving-an-existing-library) before starting the server.

## Offline restore

Stop the web process and every worker, verify a rollback backup, then run the server entry's `restore` role with the
same configuration (`POSTGRES_*`, `APP_CACHE_DIR`) as the stopped application, in `/app/server` of the image. `migrate` runs only when the restore
succeeded and reports a dump of this server's own schema restored into the intended database. The restore reports such
a dump as `rewrite database`; a dump taken before the conversion from Django is reported as `django database`:

```sh
dump=backup-YYYYMMDDTHHMMSSZ-manual.dump
database=mediatheka
result=$(bun src/index.ts restore "$dump" --target-database "$database" --quiesced) \
	&& printf '%s\n' "$result" \
	&& test "$result" = "restored $dump (rewrite database) into $database" \
	&& bun src/index.ts migrate
```

With Docker Compose, after `docker compose stop mediatheka`:

```sh
docker compose run --rm --no-deps mediatheka bash -c 'cd /app/server && bun src/index.ts restore backup-YYYYMMDDTHHMMSSZ-manual.dump --target-database mediatheka --quiesced'
```

Then start the container again; its startup runs `migrate`. Do so only when the command reported a `rewrite database`
restored into the intended database.

If the restore refuses, fails, or restored anything else, the chain stops before `migrate`: a refusal leaves the
database unchanged and a failure rolls back, so it still holds what it held before, possibly a Django database
that `migrate` would convert. Investigate instead of migrating.

Its safeguards: `--quiesced`, the exact configured target database, a native file name of
a regular file in `/cache/backup`, the `PGDMP` signature, a valid archive (`pg_restore --list`), PostgreSQL 18
`pg_restore`, `psql` and server, and zero other clients of the database. The archive must hold the rows of every table in
`public` (a schema-only or partial dump is refused), and a target with a pg-boss queue accepts only an archive that
recreates schema `pgboss`. Backup files are used only when `/cache/backup` is a real directory, not a symbolic
link, and every tool reads the one file that was checked.

The restore is one transaction: `psql` runs the script of `pg_restore --single-transaction --clean --if-exists`
after dropping schema `pgboss` (pg-boss's partitions cannot be cleaned object by object); large objects get no
transaction of their own, and the script's final `COMMIT` reaches `psql` only once `pg_restore` exited cleanly. Any
error leaves the database unchanged. The restore temporarily sets the database's connection limit to two, one slot
for the check session and one for `psql`. If a reconnecting client takes the second slot, `psql` cannot connect.
PostgreSQL superusers can bypass the limit, so `psql` checks the target, the server version and that no other client
is connected right before the first change. The previous connection limit is restored afterwards.
This needs the application role to own the database. If the command is killed midway, the database administrator
resets the limit (`ALTER DATABASE mediatheka CONNECTION LIMIT -1`, or the earlier value). Errors are reported as
SQLSTATE codes and tool errors only, never the failing row: the dump holds API tokens, sessions and secrets.

Each dump and database has a generation: `django_migrations` marks the earlier Django server, `__drizzle_migrations` this
server. A dump restores into a database of its own generation that holds no table the dump lacks, or into a clean
target. Anything else is refused unchanged. To prepare a clean target the bootstrap administrator runs:

```sql
DROP DATABASE mediatheka WITH (FORCE);
CREATE DATABASE mediatheka OWNER app;
\connect mediatheka
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

After the restore of a dump of this server's schema, `migrate` applies the migrations newer than the dump.

## pg-boss state in a restored dump

A dump of this server's schema contains schema `pgboss` and the `task_run` rows as they were when `pg_dump` took its snapshot;
the restore replaces both. When workers start again:

- Queued jobs run, so tasks that were pending at backup time run after the restore (at-least-once, as before).
- Jobs that were running at backup time are stalled claims. After 120 seconds without a heartbeat the worker's recovery
  pass resumes a download without using up an attempt and fails every other task, which then needs an explicit new
  start. This includes the `run_backup` run that wrote the dump itself.
- The minute dispatcher reads the restored `task_schedule` rows; schedules whose `last_run_at` lies before a missed
  occurrence fire once.

Review pending and running tasks before starting the worker.

## Django-era dumps

A dump taken by the Django server (`django_migrations`, before v2026.12.07.1) never restores into a converted
database. The `restore` role accepts it only into a clean target, to move old data forward on purpose; the chain above
then stops before `migrate` because it reports a django database. Convert it only deliberately, after checking the
result is the database you meant to convert, with `bun src/index.ts migrate`. Rolling back to Django means deploying an
image from before v2026.12.07.1 and restoring a pre-cutover dump with that image's `restore_backup` command.
