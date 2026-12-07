# PostgreSQL backups

**Local development only. Not DockerMan deployment instructions.**

Web restore is disabled.

Create a native custom-format backup through admin backup UI or in container:

```sh
docker compose exec youtube-archivar python manage.py shell -c 'from appsettings.src.backup import PostgreSQLBackup; PostgreSQLBackup(reason="manual").create_backup()'
```

Backup files live in `/cache/backup/backup-YYYYMMDDTHHMMSSZ-{auto,manual,update}.dump`. Previously named native dumps are also listed and can be restored. Automatic backups honor configured `run_backup` rotation count after successful creation; manual and update backups are never rotated. Protect dumps as database data.

Restore requires stopping YouTube Archivar web, all Procrastinate workers, and scheduler, plus a verified database backup/rollback plan. Then:

```sh
docker compose stop youtube-archivar
# Ensure no other application replicas, Procrastinate workers, or scheduler remain.
docker compose run --rm --no-deps youtube-archivar python manage.py restore_backup backup-YYYYMMDDTHHMMSSZ-manual.dump --target-database youtube_archivar --quiesced
```

Bootstrap administrator must preinstall `pg_trgm` in every target database. Dumps exclude this administrator-owned extension so restricted app role can restore without dropping it.

Command requires PostgreSQL 18 server and client, exact configured target database, native dump signature, valid archive, and zero other connected database clients before mutation. Restore runs in one transaction and aborts on first error. The dump includes Procrastinate queue state; stopped workers may resume restored pending jobs after restart, so review expected at-least-once effects before bringing workers up. Never run restore from a live web request or job. Restart application only after successful restore and validation.

## New server (backend rewrite)

The new server (`server/`, epic #92) keeps the backup files, names, rotation and API above. Backups are written by
its worker's `run_backup` task as the application role with the PostgreSQL 18 `pg_dump`; the password reaches
`pg_dump`, `pg_restore` and `psql` only as `PGPASSWORD` in their minimal environment (`PATH`, `HOME`, locale,
`TZ`), never on a command line. Dumps are created with mode 0600.

### Offline restore

Stop the web process and every worker, verify a rollback backup, then run the server entry's `restore` role with the
same configuration (`POSTGRES_*`, `APP_CACHE_DIR`) as the stopped application. `migrate` runs only when the restore
succeeded and reports a new-server (rewrite) dump restored into the intended database:

```sh
dump=backup-YYYYMMDDTHHMMSSZ-manual.dump
database=youtube_archivar
result=$(bun src/index.ts restore "$dump" --target-database "$database" --quiesced) \
	&& printf '%s\n' "$result" \
	&& test "$result" = "restored $dump (rewrite database) into $database" \
	&& bun src/index.ts migrate
```

If the restore refuses, fails, or restored anything else, the chain stops before `migrate`: a refusal leaves the
database unchanged and a failure rolls back, so it still holds what it held before, possibly an intact Django
database that `migrate` would convert. Investigate instead of migrating.

It keeps every safeguard of `restore_backup`: `--quiesced`, the exact configured target database, a native file name of
a regular file in `/cache/backup`, the `PGDMP` signature, a valid archive (`pg_restore --list`), PostgreSQL 18
`pg_restore`, `psql` and server, and zero other clients of the database. The archive must hold the rows of every table in
`public` (a schema-only or partial dump is refused), and a target with a pg-boss queue accepts only an archive that
recreates schema `pgboss`. Backup files are used only when `/cache/backup` is a real directory, not a symbolic
link, and every tool reads the one file that was checked.

The restore is one transaction: `psql` runs the script of `pg_restore --single-transaction --clean --if-exists`
after dropping schema `pgboss` (pg-boss's partitions cannot be cleaned object by object); large objects get no
transaction of their own, and the script's final `COMMIT` reaches `psql` only once `pg_restore` exited cleanly. Any
error leaves the database unchanged. While it runs, the database's connection limit admits only the sessions already
counted (the restore's check session among them) and `psql`, so a process that reconnects cannot get in; `psql` checks the database, the server version
and that no other client is connected right before the first change, and the previous limit is restored afterwards.
This needs the application role to own the database. If the command is killed midway, the database administrator
resets the limit (`ALTER DATABASE youtube_archivar CONNECTION LIMIT -1`, or the earlier value). Errors are reported as
SQLSTATE codes and tool errors only, never the failing row: the dump holds API tokens, sessions and secrets.

Each dump and database has a generation: `django_migrations` marks the Django backend, `__drizzle_migrations` the new
server. A dump restores into a database of its own generation that holds no table the dump lacks, or into a clean
target. Anything else is refused unchanged. To prepare a clean target the bootstrap administrator runs:

```sql
DROP DATABASE youtube_archivar WITH (FORCE);
CREATE DATABASE youtube_archivar OWNER app;
\connect youtube_archivar
CREATE EXTENSION pg_trgm;
```

After the restore of a new-server dump, `migrate` applies migrations newer than it.

### pg-boss state in a restored dump

A new-server dump contains schema `pgboss` and the `task_run` rows as they were when `pg_dump` took its snapshot;
the restore replaces both. When workers start again:

- Queued jobs run, so tasks that were pending at backup time run after the restore (at-least-once, as before).
- Jobs that were running at backup time are stalled claims. After 120 seconds without a heartbeat the worker's recovery
  pass resumes a download without using up an attempt and fails every other task, which then needs an explicit new
  start. This includes the `run_backup` run that wrote the dump itself.
- The minute dispatcher reads the restored `task_schedule` rows; schedules whose `last_run_at` lies before a missed
  occurrence fire once.

Review pending and running tasks before starting the worker.

### Django-era dumps

A dump taken by the Django backend (`django_migrations`) never restores into a converted database. To roll back to
Django, deploy the previous image, prepare a clean target as above and restore the pre-cutover dump with that image's
`restore_backup` command (see the top of this page). Afterwards the database has no `pgboss` schema, no
`__drizzle_migrations` and no Better Auth table, and a later start of the new server converts it again. A rollback
never runs the new server's `migrate`.

The new server's `restore` role also accepts a Django dump into a clean target, to move old data forward on purpose;
the chain above then stops before `migrate` because it reports a django database. Convert it only deliberately,
after checking the result is the database you meant to convert, with `bun src/index.ts migrate`.
