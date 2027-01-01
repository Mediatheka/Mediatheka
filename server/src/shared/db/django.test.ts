import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { asc, eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../../app.ts";
import { createAuthService } from "../../features/auth/index.ts";
import { connectPostgres, type Database, type Executor, type PostgresSettings, schema } from "./client.ts";
import { createDjangoConversion } from "./django.ts";
import { createPgliteDatabase } from "./pglite.ts";
import { detectState, migrateAtStartup, StartupRefusedError } from "./startup.ts";
import { assertDisposable } from "./testing.ts";

// A disposable database built by scripts/django-conversion-database.sh (real Django migrations, the contract seed),
// owned by the restricted role. The tests convert it, so rebuild it before every run.
const djangoUrl = process.env.SERVER_TEST_DJANGO_URL;
if (process.env.CI && !djangoUrl) throw new Error("SERVER_TEST_DJANGO_URL must be set in CI");
// Written to stderr directly: Vitest drops console output of a file whose tests are all skipped.
if (!djangoUrl)
	process.stderr.write("warning: SERVER_TEST_DJANGO_URL is not set, skipping the Django conversion tests\n");

const ISSUER = "https://auth.example.com/application/o/mediatheka/";

function settingsFrom(url: string): PostgresSettings {
	const parsed = new URL(url);
	return {
		POSTGRES_HOST: parsed.hostname,
		POSTGRES_PORT: Number(parsed.port || 5432),
		POSTGRES_DB: decodeURIComponent(parsed.pathname.slice(1)),
		POSTGRES_USER: decodeURIComponent(parsed.username),
		POSTGRES_PASSWORD: decodeURIComponent(parsed.password),
	};
}

async function strings(database: Executor, statement: ReturnType<typeof sql>): Promise<string[]> {
	return z
		.array(z.object({ value: z.string().nullable() }))
		.parse(await database.rows(statement))
		.map((row) => row.value ?? "");
}

/** The schema as drizzle-kit and the API see it; NOT NULL constraint names are checked apart (PGlite is 17). */
async function describeSchema(database: Executor): Promise<Record<string, string[]>> {
	return {
		tables: await strings(
			database,
			sql`SELECT relname AS value FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
				ORDER BY 1`,
		),
		columns: await strings(
			database,
			sql`SELECT format('%s.%s %s %s %s default=%s identity=%s collation=%s', c.relname,
					row_number() OVER (PARTITION BY c.relname ORDER BY a.attnum), a.attname,
					format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END,
					coalesce(pg_get_expr(d.adbin, d.adrelid), ''), a.attidentity, a.attcollation::regcollation) AS value
				FROM pg_attribute a
				JOIN pg_class c ON c.oid = a.attrelid
				LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
				WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
				ORDER BY c.relname, a.attnum`,
		),
		indexes: await strings(
			database,
			sql`SELECT indexdef AS value FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`,
		),
		constraints: await strings(
			database,
			sql`SELECT format('%s %s %s %s deferrable=%s', conrelid::regclass, conname, contype, pg_get_constraintdef(oid),
					condeferrable) AS value
				FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n' ORDER BY 1`,
		),
		sequences: await strings(
			database,
			sql`SELECT format('%s %s start=%s increment=%s min=%s max=%s cache=%s cycle=%s owned=%s', schemaname, sequencename,
					start_value, increment_by, min_value, max_value, cache_size, cycle,
					(SELECT format('%s.%s', t.relname, a.attname) FROM pg_depend d
						JOIN pg_class t ON t.oid = d.refobjid
						JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
						WHERE d.objid = format('%I.%I', schemaname, sequencename)::regclass AND d.classid = 'pg_class'::regclass
							AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i'))) AS value
				FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`,
		),
		// Functions and types beyond table row types, except what extensions (pg_trgm) own.
		routines: await strings(
			database,
			sql`SELECT p.oid::regprocedure::text AS value FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
				AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
					AND d.deptype = 'e')
				ORDER BY 1`,
		),
		types: await strings(
			database,
			sql`SELECT t.typname AS value FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace
				AND t.typtype IN ('e', 'c', 'd') AND (t.typrelid = 0 OR (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c')
				AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid
					AND d.deptype = 'e')
				ORDER BY 1`,
		),
	};
}

/** Schema, sequence positions and the content of every table: equal means untouched. */
async function fingerprint(database: Executor): Promise<Record<string, string[]>> {
	const described = await describeSchema(database);
	const notNull = await strings(
		database,
		sql`SELECT format('%s %s', conrelid::regclass, conname) AS value FROM pg_constraint
			WHERE connamespace = 'public'::regnamespace AND contype = 'n' ORDER BY 1`,
	);
	const positions: string[] = [];
	for (const sequence of await strings(
		database,
		sql`SELECT relname AS value FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'S' ORDER BY 1`,
	)) {
		positions.push(
			...(await strings(
				database,
				sql`SELECT format('%s %s %s', ${sequence}::text, last_value, is_called) AS value FROM ${sql.identifier(sequence)}`,
			)),
		);
	}
	const content: string[] = [];
	for (const table of described.tables ?? []) {
		const [row] = await strings(
			database,
			sql`SELECT format('%s %s %s', ${table}::text, count(*), md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')))
				AS value FROM ${sql.identifier(table)} t`,
		);
		content.push(row ?? "");
	}
	return { ...described, notNull, positions, content };
}

// The foreign-key table of the server migration design: c = CASCADE, n = SET NULL, r = RESTRICT.
const FOREIGN_KEYS = [
	"api_token.user_id -> app_user c",
	"audiobook_part.book_id -> audiobook c",
	"audiobook_progress.book_id -> audiobook c",
	"audiobook_progress.user_id -> app_user c",
	"audiobook_removed_video.book_id -> audiobook c",
	"auth_account.user_id -> app_user c",
	"auth_session.user_id -> app_user c",
	"channel_follow.channel_id -> channel c",
	"channel_follow.user_id -> app_user c",
	"channel_request.decided_by_id -> app_user n",
	"channel_request.requested_by_id -> app_user c",
	"channel_request_requester.request_id -> channel_request c",
	"channel_request_requester.user_id -> app_user c",
	"extension_key.user_id -> app_user c",
	"playlist_entry.playlist_id -> playlist c",
	"subtitle_fragment.video_id -> video c",
	"task_run_video.task_id -> task_run c",
	"user_group_member.group_id -> user_group c",
	"user_group_member.user_id -> app_user c",
	"user_settings.user_id -> app_user c",
	"video.channel_id -> channel r",
	"video_watch.user_id -> app_user c",
	"video_watch.video_id -> video c",
];

// Rows for every table the contract seed leaves empty, above all the transformed and dropped ones.
const FIXTURE = [
	sql`INSERT INTO user_account (id, password, last_login, is_superuser, name, is_staff) VALUES
		(1002, '!unusable-since-oidc-sign-up', '2026-01-02T00:00:00Z', false, 'Jürgen', false),
		(1003, 'scrypt$16384$fixture$salt$hash', NULL, false, 'Robin', true)`,
	sql`INSERT INTO user_federatedidentity (id, issuer, subject, account_id) VALUES (7, ${ISSUER}, 'authentik-1002', 1002)`,
	sql`INSERT INTO auth_group (id, name) VALUES (3, 'admin')`,
	sql`INSERT INTO user_account_groups (id, account_id, group_id) VALUES (4, 1003, 3)`,
	sql`INSERT INTO user_account_user_permissions (account_id, permission_id) SELECT 1003, min(id) FROM auth_permission`,
	sql`INSERT INTO auth_group_permissions (group_id, permission_id) SELECT 3, min(id) FROM auth_permission`,
	sql`INSERT INTO django_session (session_key, session_data, expire_date)
		VALUES ('fixturesession', 'signed-with-the-django-secret', '2026-02-01T00:00:00Z')`,
	sql`INSERT INTO django_admin_log (action_time, object_id, object_repr, action_flag, change_message, content_type_id, user_id)
		SELECT '2026-01-01T00:00:00Z', '1', 'viewer', 2, '[]', min(id), 1 FROM django_content_type`,
	sql`INSERT INTO user_oidctransaction (state_hash, session_key, created_at)
		VALUES ('fixturestate', 'fixturesession', '2026-01-01T00:00:00Z')`,
	sql`INSERT INTO task_notificationurl (task_name, url) VALUES ('download_pending', 'ntfy://secret@example.com/topic')`,
	sql`INSERT INTO user_usersettings (account_id, "values") VALUES (1001, '{"page_size": 24}')`,
	sql`INSERT INTO common_runtimevalue (key, value, expires_at) VALUES ('progress:1001:contractV01', '{"position": 42}', NULL)`,
	sql`INSERT INTO common_runtimequeuestate (queue, next_position) VALUES ('download:pending', 3)`,
	sql`INSERT INTO common_queueentry (queue, value, position, claimed_until, claimed_by)
		VALUES ('download:pending', 'contractQ01', 2, '2026-01-01T00:00:00Z', '00000000-0000-4000-8000-000000000001')`,
	sql`INSERT INTO appsettings_applicationsettings (id, sections) VALUES (1, '{"downloads": {"limit_speed": 0}}')
		ON CONFLICT (id) DO NOTHING`,
	sql`INSERT INTO task_customperiodictask (name, schedule, task_config, last_run_at)
		VALUES ('update_subscribed', '0 8 *', '{}', '2026-01-01T08:00:00Z') ON CONFLICT (name) DO NOTHING`,
	sql`INSERT INTO task_jobstate (task_id, name, status, interruptions, command) VALUES
		('499', 'run_backup', 'SUCCESS', 0, NULL),
		('501', 'extract_download', 'PENDING', 0, NULL),
		('505', 'rescan_filesystem', 'STARTED', 0, NULL),
		('506', 'download_pending', 'RETRY', 5, NULL)`,
	// The crash window of django:task/jobs.py: the run is marked SUCCESS, the worker dies before Procrastinate hears.
	sql`INSERT INTO task_jobstate (task_id, name, status, result, date_done, interruptions)
		VALUES ('504', 'run_backup', 'SUCCESS', 'backup written', '2026-01-03T00:00:00Z', 0)`,
	sql`INSERT INTO procrastinate_workers (id, last_heartbeat) OVERRIDING SYSTEM VALUE VALUES (1, '2026-01-01T00:00:00Z')`,
	sql`INSERT INTO procrastinate_jobs (id, queue_name, task_name, lock, args, status, worker_id) VALUES
		(499, 'default', 'task.execute', 'task:run_backup',
			'{"task_name": "run_backup", "args": [], "kwargs": {}}', 'succeeded', NULL),
		(501, 'default', 'task.execute', NULL,
			'{"task_name": "extract_download", "args": [["https://www.youtube.com/watch?v=contractN01"]], "kwargs": {"auto_start": true}}',
			'todo', NULL),
		(502, 'default', 'task.execute', 'task:download_pending',
			'{"task_name": "download_pending", "args": [], "kwargs": {"auto_only": true}}', 'doing', 1),
		(503, 'default', 'dispatch_dynamic_schedules', 'task:maintenance', '{"timestamp": 1767225600}', 'todo', NULL),
		(504, 'default', 'task.execute', 'task:run_backup', '{"task_name": "run_backup", "args": [], "kwargs": {}}', 'doing', 1),
		(505, 'default', 'task.execute', NULL, '{"task_name": "rescan_filesystem", "args": [], "kwargs": {}}', 'doing', 1),
		(506, 'default', 'task.execute', NULL,
			'{"task_name": "download_pending", "args": [], "kwargs": {"auto_only": false}}', 'doing', 1),
		(507, 'default', 'task.execute', NULL,
			'{"task_name": "manual_import", "args": [], "kwargs": {"size": 9007199254740993}}', 'todo', NULL)`,
	sql`INSERT INTO procrastinate_periodic_defers (task_name, defer_timestamp, job_id, periodic_id)
		VALUES ('dispatch_dynamic_schedules', 1767225600, 503, '')`,
];

const DROPPED = [
	"task_notificationurl",
	"user_oidctransaction",
	"user_account_user_permissions",
	"auth_group_permissions",
	"auth_permission",
	"django_session",
	"django_admin_log",
	"django_content_type",
	"django_migrations",
	"procrastinate_events",
	"procrastinate_periodic_defers",
	"procrastinate_workers",
];

describe.skipIf(!djangoUrl)("converting a Django database on PostgreSQL 18", () => {
	let database: Database;
	let baseline: Database;
	const report: string[] = [];
	const conversion = (oidcIssuer: string) => createDjangoConversion({ oidcIssuer, log: (line) => report.push(line) });

	async function expectUntouched(attempt: () => Promise<unknown>, message: RegExp): Promise<void> {
		const before = await fingerprint(database);
		await expect(attempt()).rejects.toThrow(message);
		expect(await fingerprint(database)).toEqual(before);
		expect(await detectState(database)).toEqual({ kind: "django" });
	}

	beforeAll(async () => {
		// Parsed here, not in the describe body: Vitest runs that body even when the suite is skipped.
		const settings = settingsFrom(djangoUrl as string);
		database = connectPostgres(settings, { max: 1 });
		await assertDisposable(database);
		if ((await detectState(database)).kind !== "django") {
			throw new Error(
				`${settings.POSTGRES_DB} is not a Django database; rebuild it with scripts/django-conversion-database.sh`,
			);
		}
		for (const statement of FIXTURE) await database.rows(statement);
		baseline = await createPgliteDatabase();
		await migrateAtStartup(baseline);
		return async () => {
			await database.close();
			await baseline.close();
		};
	});

	it("refuses a database at other Django migrations and changes nothing", async () => {
		const [row] = z.array(z.object({ id: z.string(), applied: z.string() })).parse(
			await database.rows(sql`DELETE FROM django_migrations WHERE app = 'video' AND name = '0013_video_podcast'
					RETURNING id::text AS id, applied::text AS applied`),
		);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/django_migrations is not at the Django migrations this conversion was written for \(missing video\.0013_video_podcast\)/,
			);
		} finally {
			await database.rows(sql`INSERT INTO django_migrations (id, app, name, applied)
				VALUES (${row?.id}, 'video', '0013_video_podcast', ${row?.applied})`);
		}
		await database.rows(sql`INSERT INTO django_migrations (app, name, applied) VALUES ('video', '0014_future', now())`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/unexpected video\.0014_future/,
			);
		} finally {
			await database.rows(sql`DELETE FROM django_migrations WHERE name = '0014_future'`);
		}
	});

	it("refuses tables it was not written for", async () => {
		await database.rows(sql`CREATE TABLE video_videocomments (id integer)`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/the Django schema has other tables than expected \(unexpected video_videocomments\)/,
			);
		} finally {
			await database.rows(sql`DROP TABLE video_videocomments`);
		}
	});

	it("refuses columns the conversion would drop or never fill, with the migration history intact", async () => {
		await database.rows(sql`ALTER TABLE user_account ADD COLUMN nickname text`);
		await database.rows(sql`UPDATE user_account SET nickname = 'kept nowhere' WHERE id = 1001`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/the Django tables have other columns than expected \(unexpected user_account\.nickname text\)/,
			);
		} finally {
			await database.rows(sql`ALTER TABLE user_account DROP COLUMN nickname`);
		}
		const sizes = await database.rows(sql`SELECT id, preset_size FROM channel_channelrequest`);
		await database.rows(sql`ALTER TABLE channel_channelrequest DROP COLUMN preset_size`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/the Django tables have other columns than expected \(missing channel_channelrequest\.preset_size integer\)/,
			);
		} finally {
			await database.rows(sql`ALTER TABLE channel_channelrequest ADD COLUMN preset_size integer
				CONSTRAINT channel_channelrequest_preset_size_check CHECK (preset_size >= 0)`);
			await database.rows(sql`UPDATE channel_channelrequest r SET preset_size = s.preset_size
				FROM jsonb_to_recordset(${JSON.stringify(sizes)}::jsonb) AS s(id bigint, preset_size integer) WHERE r.id = s.id`);
		}
	});

	it("builds its database only over one marked disposable", async () => {
		const settings = settingsFrom(djangoUrl as string);
		const script = fileURLToPath(new URL("../../../../scripts/django-conversion-database.sh", import.meta.url));
		await database.rows(sql`COMMENT ON DATABASE ${sql.identifier(settings.POSTGRES_DB)} IS NULL`);
		try {
			// The owner may drop its own database: only the marker check stands between the script and this one.
			const built = spawnSync("bash", [script, settings.POSTGRES_DB], {
				encoding: "utf8",
				env: {
					PATH: process.env.PATH ?? "",
					POSTGRES_HOST: settings.POSTGRES_HOST,
					POSTGRES_PORT: String(settings.POSTGRES_PORT),
					POSTGRES_USER: settings.POSTGRES_USER,
					POSTGRES_PASSWORD: settings.POSTGRES_PASSWORD,
					PG_ADMIN_USER: settings.POSTGRES_USER,
					PG_ADMIN_PASSWORD: settings.POSTGRES_PASSWORD,
					PG_ADMIN_DB: settings.POSTGRES_DB,
				},
			});
			expect(built.stderr).toMatch(/refusing to drop .* without the comment 'mediatheka disposable test database'/);
			expect(built.status).toBe(1);
			expect(await detectState(database)).toEqual({ kind: "django" });
		} finally {
			await database.rows(
				sql`COMMENT ON DATABASE ${sql.identifier(settings.POSTGRES_DB)} IS 'mediatheka disposable test database'`,
			);
		}
	});

	it("stops on federated identities of another issuer (P3)", async () => {
		const refused = new RegExp(
			`federated identities of another issuer exist \\(${ISSUER.replace(/[.]/g, "\\.")}\\); APP_OIDC_ISSUER is https://other\\.example\\.com/`,
		);
		await expectUntouched(
			() => migrateAtStartup(database, { convertDjango: conversion("https://other.example.com/") }),
			refused,
		);
		await expectUntouched(
			() => migrateAtStartup(database, { convertDjango: conversion("") }),
			/APP_OIDC_ISSUER is not set/,
		);
		await expect(migrateAtStartup(database, { convertDjango: conversion("") })).rejects.toBeInstanceOf(
			StartupRefusedError,
		);
	});

	it("stops on subjects Better Auth cannot key, which Django accepted", async () => {
		for (const subject of ["null", "undefined", " \t"]) {
			await database.rows(
				sql`INSERT INTO user_federatedidentity (id, issuer, subject, account_id) VALUES (8, ${ISSUER}, ${subject}, 1001)`,
			);
			try {
				await expectUntouched(
					() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
					/federated identities of accounts 1001 have a subject the new server cannot key/,
				);
			} finally {
				await database.rows(sql`DELETE FROM user_federatedidentity WHERE id = 8`);
			}
		}
	});

	it("blocks on outstanding jobs of unknown tasks", async () => {
		await database.rows(sql`INSERT INTO procrastinate_jobs (id, queue_name, task_name, args, status)
			VALUES (900, 'default', 'task.execute', '{"task_name": "resync_metadata", "args": [], "kwargs": {}}', 'todo'),
			(901, 'default', 'review.dispatch', '{}', 'doing')`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/outstanding Procrastinate jobs of unknown tasks \(900 \(task\.execute resync_metadata\), 901 \(review\.dispatch\)\); drain the queue/,
			);
		} finally {
			await database.rows(sql`DELETE FROM procrastinate_jobs WHERE id IN (900, 901)`);
		}
	});

	it("leaves the Django database untouched when a step fails mid-way", async () => {
		// Collides with the rename of video_videowatch's identity sequence, after tables, indexes, data and keys moved.
		await database.rows(sql`CREATE SEQUENCE video_watch_id_seq`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/video_watch_id_seq/,
			);
		} finally {
			await database.rows(sql`DROP SEQUENCE video_watch_id_seq`);
		}
	});

	it("stops on a number beyond the safe integers of migration 0001", async () => {
		await database.rows(sql`UPDATE video_video SET media_size = 9007199254740992 WHERE id = 'contractV02'`);
		try {
			await expectUntouched(
				() => migrateAtStartup(database, { convertDjango: conversion(ISSUER) }),
				/video_media_size_safe_integer/,
			);
		} finally {
			await database.rows(sql`UPDATE video_video SET media_size = 4096 WHERE id = 'contractV02'`);
		}
	});

	it("converts to exactly the baseline schema in one step", async () => {
		report.length = 0;
		// A second connection enqueues like Django while the conversion runs: the conversion holds Django's writers
		// off from its first inspection, so the enqueue waits for the commit and then finds the Django tables gone.
		const writer = connectPostgres(settingsFrom(djangoUrl as string), { max: 1 });
		let enqueue: Promise<unknown> | undefined;
		const fenced = createDjangoConversion({
			oidcIssuer: ISSUER,
			log: (line) => {
				report.push(line);
				enqueue ??= writer
					.transaction(async (tx) => {
						await tx.rows(sql`INSERT INTO procrastinate_jobs (id, queue_name, task_name, args, status)
							VALUES (600, 'default', 'task.execute', '{"task_name": "run_backup", "args": [], "kwargs": {}}', 'todo')`);
						await tx.rows(sql`INSERT INTO task_jobstate (task_id, name, status, interruptions)
							VALUES ('600', 'run_backup', 'PENDING', 0)`);
					})
					.then(
						() => "committed",
						(error: unknown) =>
							String(error instanceof Error && error.cause instanceof Error ? error.cause.message : error),
					);
			},
		});
		try {
			expect(await migrateAtStartup(database, { convertDjango: fenced })).toEqual({ state: "django" });
			expect(await enqueue).toMatch(/relation "procrastinate_jobs" does not exist/);
		} finally {
			await writer.close();
		}

		expect(await describeSchema(database)).toEqual(await describeSchema(baseline));
		expect(
			await strings(
				database,
				sql`SELECT format('%s %s', hash, created_at) AS value FROM __drizzle_migrations ORDER BY id`,
			),
		).toEqual(
			await strings(
				baseline,
				sql`SELECT format('%s %s', hash, created_at) AS value FROM __drizzle_migrations ORDER BY id`,
			),
		);
		// PostgreSQL 18 names NOT NULL constraints; they follow the new table and column names like a fresh baseline.
		expect(
			await strings(
				database,
				sql`SELECT format('%s %s', c.relname, k.conname) AS value FROM pg_constraint k
					JOIN pg_class c ON c.oid = k.conrelid
					JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
					WHERE k.contype = 'n' AND k.connamespace = 'public'::regnamespace
						AND k.conname <> format('%s_%s_not_null', c.relname, a.attname)`,
			),
		).toEqual([]);
		expect(
			await strings(
				database,
				sql`SELECT format('%s.%s -> %s %s', c.conrelid::regclass, a.attname, c.confrelid::regclass, c.confdeltype)
					|| CASE WHEN c.condeferrable THEN ' deferrable' ELSE '' END AS value
				FROM pg_constraint c
				JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
				WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
				ORDER BY 1`,
			),
		).toEqual(FOREIGN_KEYS);

		expect(report).toContain("django conversion: row counts before");
		expect(report).toContain("  user_account: 4");
		expect(report).toContain("  procrastinate_jobs: 8");
		expect(report).toContain("django conversion: row counts after");
		expect(report).toContain("  app_user: 4");
		expect(report).toContain("  auth_account: 4");
		expect(report).toContain("  task_run: 7");
		expect(report).toContain("  outstanding job 501 extract_download (todo) moves into task_run.payload");
		expect(report).toContain(
			"  outstanding job 502 download_pending (doing) was interrupted (1 of 5 times) and moves into task_run.payload",
		);
		expect(report).toContain("  outstanding job 504 run_backup (doing) already ended SUCCESS and is not replayed");
		expect(report).toContain(
			"  outstanding job 505 rescan_filesystem (doing) was interrupted and ends FAILURE: Worker interrupted; explicit retry required",
		);
		expect(report).toContain(
			"  outstanding job 506 download_pending (doing) was interrupted and ends FAILURE: Worker interrupted 6 times; explicit retry required",
		);
		expect(report).toContain("  outstanding job 507 manual_import (todo) moves into task_run.payload");
		expect(report).toContain(
			"  outstanding job 503 dispatch_dynamic_schedules (todo) is dropped: the new worker runs its own maintenance",
		);
		expect(report).toContain("  task_notificationurl: 1 rows, notification services are dropped (decision 6)");
		expect(report).toContain("  django_session: 1 rows, every browser session ends at cutover (decision 9)");
		for (const table of DROPPED) expect(report.some((line) => line.startsWith(`  ${table}: `))).toBe(true);
	});

	it("keeps the data, read through the Drizzle schema", async () => {
		const { db } = database;
		const users = await db.select().from(schema.appUser).orderBy(asc(schema.appUser.id));
		expect(users.map((user) => [user.id, user.username, user.name, user.displayUsername, user.email])).toEqual([
			[1, "ci", "ci", "ci", "user-1@accounts.invalid"],
			[1001, "viewer", "viewer", "viewer", "user-1001@accounts.invalid"],
			[1002, "Jürgen", "Jürgen", "Jürgen", "user-1002@accounts.invalid"],
			[1003, "Robin", "Robin", "Robin", "user-1003@accounts.invalid"],
		]);
		expect(users.map((user) => [user.isStaff, user.isSuperuser, user.emailVerified, user.image])).toEqual([
			[true, true, false, null],
			[false, false, false, null],
			[false, false, false, null],
			[true, false, false, null],
		]);
		expect(users[2]?.lastLogin?.toISOString()).toBe("2026-01-02T00:00:00.000Z");

		const accounts = await db.select().from(schema.authAccount).orderBy(asc(schema.authAccount.id));
		const provider = `oidc-${createHash("sha256").update(ISSUER).digest("hex").slice(0, 16)}`;
		expect(accounts.map((account) => [account.providerId, account.accountId, account.userId])).toEqual([
			["credential", "1", 1],
			["credential", "1001", 1001],
			["credential", "1003", 1003],
			[provider, "authentik-1002", 1002],
		]);
		expect(accounts[1]?.password).toBe(
			"pbkdf2_sha256$1200000$contractviewersalt$PNFlFK7I5meETyVEB89xkRhqz1zhWG4VR2evnZOZGM4=",
		);
		expect(accounts[2]?.password).toBe("scrypt$16384$fixture$salt$hash");
		expect(accounts[3]?.password).toBeNull();

		expect(await db.select().from(schema.apiToken).orderBy(asc(schema.apiToken.userId))).toEqual([
			{ key: "contract0admin0token00000000000000000000", created: new Date("2026-01-01T00:00:00Z"), userId: 1 },
			{ key: "contract0viewer0token0000000000000000000", created: new Date("2026-01-01T00:00:00Z"), userId: 1001 },
		]);
		expect(await db.select().from(schema.userGroup)).toEqual([{ id: 3, name: "admin" }]);
		expect(await db.select().from(schema.userGroupMember)).toEqual([{ id: 4, userId: 1003, groupId: 3 }]);
		expect(await db.select().from(schema.userSettings)).toEqual([{ userId: 1001, values: { page_size: 24 } }]);

		const follows = await db.select().from(schema.channelFollow).orderBy(asc(schema.channelFollow.id));
		expect(follows.map((follow) => [follow.id, follow.userId, follow.channelId])).toEqual([
			[1, 1, "UCcontractAAAAAAAAAAAAAA"],
			[2, 1, "UCcontractBBBBBBBBBBBBBB"],
			[3, 1001, "UCcontractAAAAAAAAAAAAAA"],
		]);
		expect(await db.select().from(schema.videoWatch)).toEqual([
			{ id: 1, watchedAt: 1767312000, userId: 1001, videoId: "contractV01" },
		]);
		expect(await db.select().from(schema.channelRequestRequester)).toEqual([{ id: 1, requestId: 1, userId: 1001 }]);

		const [video] = await db.select().from(schema.video).where(eq(schema.video.id, "contractV01"));
		expect(video?.title).toBe("Alpha first video");
		expect(video?.published?.toISOString()).toBe("2025-01-01T12:00:00.000Z");
		expect(video?.tags).toEqual(["garden", "alpha"]);
		expect(video?.channelId).toBe("UCcontractAAAAAAAAAAAAAA");
		expect(
			(await db.select().from(schema.subtitleFragment).orderBy(asc(schema.subtitleFragment.position))).map(
				(fragment) => fragment.text,
			),
		).toEqual(["welcome to the contract garden", "tomatoes need sun"]);
		expect((await db.select().from(schema.playlistEntry)).length).toBe(4);
		expect((await db.select().from(schema.download)).map((row) => row.id).sort()).toEqual([
			"contractQ01",
			"contractQ02",
			"contractQ03",
		]);
		expect(await db.select().from(schema.runtimeQueueEntry)).toEqual([
			{
				id: 1,
				queue: "download:pending",
				value: "contractQ01",
				position: 2,
				claimedUntil: new Date("2026-01-01T00:00:00Z"),
				claimedBy: "00000000-0000-4000-8000-000000000001",
			},
		]);

		const runs = await db.select().from(schema.taskRun).orderBy(asc(schema.taskRun.taskId));
		expect(runs.map((run) => [run.taskId, run.name, run.status, run.interruptions, run.result])).toEqual([
			["499", "run_backup", "SUCCESS", 0, null],
			["501", "extract_download", "PENDING", 0, null],
			["502", "download_pending", "PENDING", 1, null],
			["504", "run_backup", "SUCCESS", 0, "backup written"],
			["505", "rescan_filesystem", "FAILURE", 0, "Worker interrupted; explicit retry required"],
			["506", "download_pending", "FAILURE", 6, "Worker interrupted 6 times; explicit retry required"],
			["507", "manual_import", "PENDING", 0, null],
		]);
		// A finished run is never replayed and keeps its completion; an interrupted one fails now.
		expect(runs[3]?.dateDone?.toISOString()).toBe("2026-01-03T00:00:00.000Z");
		expect(runs[4]?.dateDone).toBeInstanceOf(Date);
		expect(runs.map((run) => (run.payload === null ? null : run.taskId))).toEqual([
			null,
			"501",
			"502",
			null,
			null,
			null,
			"507",
		]);
		expect(runs[1]?.payload).toEqual({
			task_name: "extract_download",
			args: [["https://www.youtube.com/watch?v=contractN01"]],
			kwargs: { auto_start: true },
		});
		// Copied as jsonb: a JavaScript round trip would turn this into 9007199254740992.
		expect(await strings(database, sql`SELECT payload::text AS value FROM task_run WHERE task_id = '507'`)).toEqual([
			'{"args": [], "kwargs": {"size": 9007199254740993}, "task_name": "manual_import"}',
		]);

		// The full-text and trigram indexes still answer.
		expect(
			await strings(
				database,
				sql`SELECT id AS value FROM video WHERE to_tsvector('english', coalesce(title, '') || ' ' ||
					coalesce(description, '')) @@ websearch_to_tsquery('english', 'gardening') AND title % 'Alpha first'`,
			),
		).toEqual(["contractV01"]);
	});

	it("continues every ID sequence past the rows it carried and keeps positions ahead of them", async () => {
		const inserted = async (statement: ReturnType<typeof sql>) =>
			Number(z.array(z.object({ id: z.coerce.number() })).parse(await database.rows(statement))[0]?.id);
		// Accounts 1002 and 1003 were inserted with explicit IDs behind Django's sequence (1001).
		const account = await inserted(sql`INSERT INTO app_user (name, email, email_verified, created_at, updated_at,
				username, display_username, is_staff, is_superuser)
			VALUES ('new', 'new@example.com', false, now(), now(), 'new', 'new', false, false) RETURNING id`);
		expect(account).toBe(1004);
		expect(await inserted(sql`INSERT INTO user_group (name) VALUES ('viewers') RETURNING id`)).toBe(4);
		expect(
			await inserted(sql`INSERT INTO user_group_member (user_id, group_id) VALUES (${account}, 3) RETURNING id`),
		).toBe(5);
		// The seed set this sequence to 100, ahead of its three rows.
		expect(
			await inserted(sql`INSERT INTO channel_follow (user_id, channel_id, created_at)
				VALUES (${account}, 'UCcontractAAAAAAAAAAAAAA', now()) RETURNING id`),
		).toBe(101);
		const [highest] = await strings(database, sql`SELECT max(id)::text AS value FROM task_run`);
		expect(
			await inserted(sql`INSERT INTO task_run (task_id, name, status, interruptions)
				VALUES ('new', 'run_backup', 'PENDING', 0) RETURNING id`),
		).toBe(Number(highest) + 1);
		await database.rows(sql`DELETE FROM task_run WHERE task_id = 'new'`);
		await database.rows(sql`DELETE FROM user_group WHERE name = 'viewers'`);
		await database.rows(sql`DELETE FROM app_user WHERE id = ${account}`);
	});

	it("authenticates the API tokens Django issued, with their accounts and roles (#108)", async () => {
		const auth = createAuthService(database, {
			APP_PASSWORD: "unused",
			APP_HOST: "localhost",
			APP_USERNAME: null,
			APP_OIDC_ISSUER: "",
			APP_OIDC_CLIENT_ID: "",
			APP_OIDC_CLIENT_SECRET: "",
			APP_OIDC_REDIRECT_URI: "",
			APP_OIDC_ADMIN_GROUP: "",
		});
		const app = createApp({ build: { version: "local", revision: "unknown" }, start: "s1", auth });
		const as = (key: string) => ({ headers: { Authorization: `Token ${key}` } });
		const ping = await app.request("/api/ping/", as("contract0viewer0token0000000000000000000"));
		expect(await ping.json()).toEqual({ response: "pong", user: 1001, version: "local", revision: "unknown" });
		const admin = await app.request("/api/appsettings/token/", as("contract0admin0token00000000000000000000"));
		expect(await admin.json()).toEqual({ token: "contract0admin0token00000000000000000000" });
		const viewer = await app.request("/api/appsettings/token/", as("contract0viewer0token0000000000000000000"));
		expect(viewer.status).toBe(403);
	});

	it("treats every later start as a rewrite database and changes nothing", async () => {
		const before = await fingerprint(database);
		for (let start = 0; start < 2; start++) {
			expect(await migrateAtStartup(database, { convertDjango: conversion(ISSUER) })).toEqual({ state: "rewrite" });
		}
		expect(await fingerprint(database)).toEqual(before);
	});
});
