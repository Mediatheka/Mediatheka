import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { connectPostgres, type Database, type Executor, type PostgresSettings } from "./client.ts";
import { createPgliteDatabase } from "./pglite.ts";
import { appUser, runtimeQueueState } from "./schema/index.ts";
import { detectState, migrateAtStartup, STARTUP_LOCK, StartupRefusedError } from "./startup.ts";
import { DISPOSABLE_COMMENT, holdTestDatabase, isDisposable, resetDatabase } from "./testing.ts";

// CI points this at an empty PostgreSQL 18 database owned by the restricted role "app" and marked disposable
// (image.yml); resetDatabase refuses any other database before its first statement.
const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
// Other test files empty the same database; they take turns.
// The returned release runs once the file's tests are done.
// Waiting for the other files may take minutes.
beforeAll(async () => (postgresUrl ? await holdTestDatabase(settingsFrom(postgresUrl)) : undefined), 600_000);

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

// Every committed migration, so the counts follow new migrations.
const MIGRATIONS = (
	JSON.parse(readFileSync(new URL("./migrations/meta/_journal.json", import.meta.url), "utf8")) as {
		entries: unknown[];
	}
).entries.length;

const TARGET_TABLES = [
	"__drizzle_migrations",
	"api_token",
	"app_settings",
	"app_user",
	"audiobook",
	"audiobook_library",
	"audiobook_part",
	"audiobook_progress",
	"audiobook_removed_video",
	"audiobook_settings",
	"auth_account",
	"auth_secret",
	"auth_session",
	"auth_verification",
	"channel",
	"channel_follow",
	"channel_request",
	"channel_request_requester",
	"download",
	"extension_key",
	"playlist",
	"playlist_entry",
	"runtime_queue_entry",
	"runtime_queue_state",
	"runtime_value",
	"subtitle_fragment",
	"task_run",
	"task_run_video",
	"task_schedule",
	"user_group",
	"user_group_member",
	"user_settings",
	"video",
	"video_watch",
];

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

async function strings(database: Executor, statement: ReturnType<typeof sql>): Promise<string[]> {
	return z
		.array(z.object({ value: z.string() }))
		.parse(await database.rows(statement))
		.map((row) => row.value);
}

const publicTables = (database: Executor) =>
	strings(
		database,
		sql`SELECT c.relname AS value FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`,
	);

// Drizzle wraps the driver error; the constraint is named in its cause.
async function violation(attempt: Promise<unknown>): Promise<string> {
	const error = await attempt.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	if (!(error instanceof Error) || !(error.cause instanceof Error)) throw new Error("expected a driver error");
	return error.cause.message;
}

const journalHashes = (database: Executor) =>
	strings(database, sql`SELECT hash AS value FROM public.__drizzle_migrations ORDER BY id`);

const JOURNAL_TABLE = sql`CREATE TABLE public.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`;
const DJANGO_MIGRATIONS = sql`CREATE TABLE django_migrations (id bigint PRIMARY KEY, app text, name text)`;

type Backend = { name: string; open(): Promise<Database>; close(): Promise<void> };

function backend(name: string, connect: () => Promise<Database>): Backend {
	const opened: Database[] = [];
	return {
		name,
		async open() {
			const database = await connect();
			opened.push(database);
			return database;
		},
		async close() {
			await Promise.all(opened.splice(0).map((database) => database.close()));
		},
	};
}

const pglite = backend("PGlite", () => createPgliteDatabase());
const postgres = postgresUrl
	? backend("PostgreSQL as the restricted role", async () => connectPostgres(settingsFrom(postgresUrl), { max: 1 }))
	: undefined;
const backends = postgres ? [pglite, postgres] : [pglite];

describe.each(backends)("startup migrations on $name", (backend) => {
	let database: Database;

	beforeEach(async () => {
		database = await backend.open();
		await resetDatabase(database);
	});

	// Every test starts from an empty database (beforeEach), so none relies on what an earlier one left.
	afterEach(() => backend.close());

	it("applies the baseline to an empty database", async () => {
		expect(await detectState(database)).toEqual({ kind: "empty" });
		expect(await migrateAtStartup(database)).toEqual({ state: "empty" });
		expect(await publicTables(database)).toEqual(TARGET_TABLES);
		expect(await journalHashes(database)).toHaveLength(MIGRATIONS);
	});

	it("does nothing on a restart", async () => {
		await migrateAtStartup(database);
		const count = sql`SELECT count(*)::text AS value FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public'`;
		const journal = await journalHashes(database);
		const objects = await strings(database, count);
		expect(await migrateAtStartup(database)).toEqual({ state: "rewrite" });
		expect(await journalHashes(database)).toEqual(journal);
		expect(await strings(database, count)).toEqual(objects);
	});

	it("declares every foreign key with its delete action, not deferrable", async () => {
		await migrateAtStartup(database);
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
	});

	it("builds the full-text and trigram indexes and uses them", async () => {
		await migrateAtStartup(database);
		const indexes = await strings(
			database,
			sql`SELECT indexname || ': ' || indexdef AS value FROM pg_indexes
				WHERE schemaname = 'public' AND (indexdef LIKE '%USING gin%' OR indexdef LIKE '%USING gist%')
				ORDER BY indexname`,
		);
		expect(indexes.map((line) => line.split(":")[0])).toEqual([
			"channel_description_trgm",
			"channel_name_trgm_gist",
			"channel_text_fts",
			"playlist_description_trgm",
			"playlist_name_trgm_gist",
			"playlist_text_fts",
			"subtitle_text_fts",
			"subtitle_text_upper_trgm",
			"video_description_trgm",
			"video_text_fts",
			"video_title_trgm",
			"video_title_trgm_gist",
		]);
		expect(indexes.find((line) => line.startsWith("video_title_trgm_gist"))).toContain("gist_trgm_ops");
		expect(indexes.find((line) => line.startsWith("subtitle_text_upper_trgm"))).toContain("upper(text) gin_trgm_ops");
		expect(indexes.find((line) => line.startsWith("video_title_trgm"))).toContain("gin_trgm_ops");
		expect(indexes.find((line) => line.startsWith("video_text_fts"))).toContain("to_tsvector('english'::regconfig");

		await database.rows(sql`INSERT INTO channel (id, name, active, subscribed, last_refresh, overrides, metadata,
			subscription_schedule, check_generation, check_policy)
			VALUES ('UC1', 'Channel', true, true, 0, '{}', '{}', '{}', 0, 'auto')`);
		await database.rows(sql`INSERT INTO video (id, title, description, last_refresh, video_type, active, duration,
			media_url, media_size, tags, metadata, channel_id, podcast)
			VALUES ('v1', 'Archiving the moon landing', 'Apollo footage', 0, 'videos', true, 1, 'UC1/v1.mp4', 1,
			'[]', '{}', 'UC1', false)`);
		const plan = await database.transaction(async (tx) => {
			await tx.rows(sql`SET LOCAL enable_seqscan = off`);
			return z
				.array(z.record(z.string(), z.unknown()))
				.parse(
					await tx.rows(
						sql`EXPLAIN SELECT id FROM video WHERE title % 'moon landing' OR to_tsvector('english',
						coalesce(title, '') || ' ' || coalesce(description, '')) @@ websearch_to_tsquery('english', 'apollo')`,
					),
				)
				.flatMap((row) => Object.values(row))
				.join("\n");
		});
		expect(plan).toContain("video_title_trgm");
		expect(plan).toContain("video_text_fts");
		expect(
			await strings(
				database,
				sql`SELECT id AS value FROM video WHERE to_tsvector('english', coalesce(title, '') || ' ' ||
					coalesce(description, '')) @@ websearch_to_tsquery('english', 'apollo') AND title % 'moon landings'`,
			),
		).toEqual(["v1"]);
	});

	it("keeps bigint values exact up to 2^53 - 1 and refuses larger ones", async () => {
		await migrateAtStartup(database);
		const max = Number.MAX_SAFE_INTEGER;
		await database.rows(sql`INSERT INTO runtime_queue_state (queue, next_position) VALUES ('probe', 9007199254740991)`);
		const [state] = await database.db.select().from(runtimeQueueState).where(eq(runtimeQueueState.queue, "probe"));
		expect(state?.nextPosition).toBe(max);
		await database.db.insert(appUser).values({
			id: max,
			name: "max",
			email: "user-max@accounts.invalid",
			username: "max",
			isStaff: false,
			isSuperuser: false,
		});
		expect((await database.db.select({ id: appUser.id }).from(appUser))[0]?.id).toBe(max);

		for (const value of ["9007199254740992", "9007199254740993", "-9007199254740992"]) {
			expect(
				await violation(
					database.rows(
						sql`INSERT INTO runtime_queue_state (queue, next_position) VALUES (${value}, ${sql.raw(value)})`,
					),
				),
			).toContain('violates check constraint "runtime_queue_state_next_position_safe_integer"');
			expect(
				await violation(
					database.rows(sql`INSERT INTO app_user (id, name, email, username, is_staff, is_superuser)
					VALUES (${sql.raw(value)}, 'x', ${`user-${value}@accounts.invalid`}, ${value}, false, false)`),
				),
			).toContain('violates check constraint "app_user_id_safe_integer"');
		}
	});

	it("leaves a Django database to the conversion, inside the locked transaction", async () => {
		await database.rows(DJANGO_MIGRATIONS);
		await database.rows(sql`CREATE TABLE video_video (id varchar(64) PRIMARY KEY)`);
		expect(await detectState(database)).toEqual({ kind: "django" });

		let locks: string[] = [];
		expect(
			await migrateAtStartup(database, {
				convertDjango: async (tx) => {
					locks = await strings(
						tx,
						sql`SELECT objid::text AS value FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
					);
				},
			}),
		).toEqual({ state: "django" });
		expect(locks).toHaveLength(1);
		// The baseline never runs on a Django database.
		expect(await publicTables(database)).toEqual(["django_migrations", "video_video"]);
	});

	it("rolls back a failed conversion completely", async () => {
		await database.rows(DJANGO_MIGRATIONS);
		await expect(
			migrateAtStartup(database, {
				convertDjango: async (tx) => {
					await tx.rows(sql`CREATE TABLE half_converted (id integer)`);
					throw new Error("conversion failed");
				},
			}),
		).rejects.toThrow("conversion failed");
		expect(await publicTables(database)).toEqual(["django_migrations"]);
	});

	it("refuses a Django database while this build cannot convert it, on every start", async () => {
		await database.rows(DJANGO_MIGRATIONS);
		for (let start = 0; start < 2; start++) {
			await expect(migrateAtStartup(database)).rejects.toThrow(
				new StartupRefusedError("found a Django database, and this build cannot convert it yet"),
			);
			expect(await publicTables(database)).toEqual(["django_migrations"]);
		}
	});

	it("refuses a journal next to django_migrations, on every start", async () => {
		await migrateAtStartup(database);
		await database.rows(DJANGO_MIGRATIONS);
		const journal = await journalHashes(database);
		for (let start = 0; start < 2; start++) {
			await expect(migrateAtStartup(database)).rejects.toThrow(/both the Drizzle journal .* and django_migrations/);
			expect(await journalHashes(database)).toEqual(journal);
		}
	});

	it("refuses a journal next to a Django table without django_migrations, on every start", async () => {
		await migrateAtStartup(database);
		await database.rows(sql`CREATE TABLE video_video (id varchar(64) PRIMARY KEY)`);
		for (let start = 0; start < 2; start++) {
			await expect(migrateAtStartup(database)).rejects.toThrow(
				"refusing to migrate the database: the Drizzle journal exists beside Django tables (video_video), as after a partial restore",
			);
		}
	});

	it("refuses target tables without a journal, on every start", async () => {
		await migrateAtStartup(database);
		await database.rows(sql`DROP TABLE __drizzle_migrations`);
		for (let start = 0; start < 2; start++) {
			await expect(migrateAtStartup(database)).rejects.toThrow(
				/schema public holds tables \(api_token, app_settings, app_user, audiobook, audiobook_library and 28 more\)/,
			);
		}
		expect(await publicTables(database)).not.toContain("__drizzle_migrations");
	});

	it("refuses unknown tables instead of applying the baseline beside them", async () => {
		await database.rows(sql`CREATE TABLE something_else (id integer)`);
		await expect(migrateAtStartup(database)).rejects.toThrow(
			"refusing to migrate the database: schema public holds tables (something_else) but neither the Drizzle journal nor django_migrations",
		);
		expect(await publicTables(database)).toEqual(["something_else"]);
	});

	it("treats a journal without rows as empty and applies the baseline", async () => {
		await database.rows(JOURNAL_TABLE);
		expect(await detectState(database)).toEqual({ kind: "empty" });
		expect(await migrateAtStartup(database)).toEqual({ state: "empty" });
		expect(await journalHashes(database)).toHaveLength(MIGRATIONS);
	});

	it("refuses a journal without rows beside other tables", async () => {
		await database.rows(JOURNAL_TABLE);
		await database.rows(sql`CREATE TABLE something_else (id integer)`);
		await expect(migrateAtStartup(database)).rejects.toThrow(
			"the Drizzle journal records no migration but schema public holds tables (something_else)",
		);
	});
});

describe("startup migrations without pg_trgm", () => {
	it("refuse before any DDL and leave no journal, on every start", async () => {
		const database = await createPgliteDatabase({ trgm: false });
		try {
			for (let start = 0; start < 2; start++) {
				await expect(migrateAtStartup(database)).rejects.toThrow(
					"refusing to migrate the database: extension pg_trgm is missing; the database administrator installs it",
				);
				expect(await publicTables(database)).toEqual([]);
			}
		} finally {
			await database.close();
		}
	});
});

describe("the test database guard", () => {
	it("accepts only a disposable_ name with the marker comment", () => {
		expect(isDisposable({ name: "disposable_server_test", comment: DISPOSABLE_COMMENT })).toBe(true);
		for (const name of [
			"mediatheka",
			"mediatheka_test",
			"youtube_archivar",
			"youtube_archivar_test",
			"test_youtube_archivar",
			"server_disposable",
		]) {
			expect(isDisposable({ name, comment: DISPOSABLE_COMMENT })).toBe(false);
		}
		expect(isDisposable({ name: "disposable_server_test", comment: null })).toBe(false);
		expect(isDisposable({ name: "disposable_server_test", comment: "something else" })).toBe(false);
	});
});

describe.skipIf(!postgres)("PostgreSQL 18 under the restricted role", () => {
	const backend = postgres as Backend;
	const settings = postgresUrl ? settingsFrom(postgresUrl) : undefined;

	afterEach(() => backend.close());

	it("runs as a role without administrator rights on PostgreSQL 18", async () => {
		const database = await backend.open();
		const [role] = z
			.array(
				z.object({
					rolsuper: z.boolean(),
					rolcreatedb: z.boolean(),
					rolcreaterole: z.boolean(),
					rolreplication: z.boolean(),
					rolbypassrls: z.boolean(),
				}),
			)
			.parse(
				await database.rows(
					sql`SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles
						WHERE rolname = current_user`,
				),
			);
		expect(role).toEqual({
			rolsuper: false,
			rolcreatedb: false,
			rolcreaterole: false,
			rolreplication: false,
			rolbypassrls: false,
		});
		expect(await strings(database, sql`SELECT current_setting('server_version_num') AS value`)).toEqual([
			expect.stringMatching(/^18\d{4}$/),
		]);
	});

	it("refuses to empty a populated database without the disposable marker", async () => {
		const database = await backend.open();
		await resetDatabase(database);
		await migrateAtStartup(database);
		const name = sql.identifier(settings?.POSTGRES_DB ?? "");
		await database.rows(sql`COMMENT ON DATABASE ${name} IS NULL`);
		try {
			await expect(resetDatabase(database)).rejects.toThrow(/refusing to empty database/);
			expect(await publicTables(database)).toEqual(TARGET_TABLES);
		} finally {
			await database.rows(sql`COMMENT ON DATABASE ${name} IS ${sql.raw(`'${DISPOSABLE_COMMENT}'`)}`);
		}
	});

	it("lets two concurrent starts apply the baseline once", async () => {
		const first = await backend.open();
		await resetDatabase(first);
		const second = await backend.open();
		const results = await Promise.all([migrateAtStartup(first), migrateAtStartup(second)]);
		expect(results.map((result) => result.state).sort()).toEqual(["empty", "rewrite"]);
		expect(await journalHashes(first)).toHaveLength(MIGRATIONS);
	});

	it("fails and keeps nothing when its session is lost while holding the lock", async () => {
		const database = await backend.open();
		await resetDatabase(database);
		await database.rows(DJANGO_MIGRATIONS);
		const killer = await backend.open();
		await expect(
			migrateAtStartup(database, {
				convertDjango: async (tx) => {
					await tx.rows(sql`CREATE TABLE half_converted (id integer)`);
					const [pid] = await strings(tx, sql`SELECT pg_backend_pid()::text AS value`);
					await killer.rows(sql`SELECT pg_terminate_backend(${Number(pid)})`);
					await tx.rows(sql`SELECT 1`);
				},
			}),
		).rejects.toThrow();
		expect(await publicTables(killer)).toEqual(["django_migrations"]);
	});

	it("fails and keeps nothing when a waiting start loses its session", async () => {
		const holder = await backend.open();
		await resetDatabase(holder);
		const contender = await backend.open();
		const watcher = await backend.open();
		// The contender's pool has one connection, so its migration must wait on this backend.
		const [pid] = await strings(contender, sql`SELECT pg_backend_pid()::text AS value`);
		if (!pid) throw new Error("could not identify the contender's PostgreSQL session");
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let locked = () => {};
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const holding = holder.transaction(async (tx) => {
			await tx.rows(sql`SELECT pg_advisory_xact_lock(hashtextextended(${STARTUP_LOCK}, 0))`);
			locked();
			await held;
		});
		await Promise.race([lockTaken, holding]);
		// The server can deliver its FATAL response before pg_terminate_backend returns.
		const waiting = migrateAtStartup(contender).then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			let waiter: string | undefined;
			for (let attempt = 0; attempt < 50 && waiter === undefined; attempt++) {
				[waiter] = await strings(
					watcher,
					sql`SELECT pid::text AS value FROM pg_locks
						WHERE pid = ${Number(pid)} AND locktype = 'advisory' AND NOT granted`,
				);
				if (waiter === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
			}
			expect(waiter).toBe(pid);
			expect(await watcher.rows(sql`SELECT pg_terminate_backend(${Number(waiter)}, 5000) AS terminated`)).toEqual([
				{ terminated: true },
			]);
		} finally {
			release();
			await Promise.all([holding, waiting]);
		}
		expect(await waiting).toMatchObject({ code: "57P01" });
		expect(await publicTables(watcher)).toEqual([]);
		expect(await migrateAtStartup(watcher)).toEqual({ state: "empty" });
	});

	it("starts pg-boss after the migrations and keeps the journal state", async () => {
		const database = await backend.open();
		await resetDatabase(database);
		await migrateAtStartup(database);
		if (settings === undefined) throw new Error("no settings");
		const boss = new PgBoss({
			host: settings.POSTGRES_HOST,
			port: settings.POSTGRES_PORT,
			database: settings.POSTGRES_DB,
			user: settings.POSTGRES_USER,
			password: settings.POSTGRES_PASSWORD,
			schema: "pgboss",
		});
		const errors: unknown[] = [];
		boss.on("error", (error) => errors.push(error));
		await boss.start();
		try {
			await boss.createQueue("startup_probe");
			const id = await boss.send("startup_probe", { probe: true });
			const [job] = await boss.fetch("startup_probe");
			expect(job?.id).toBe(id);
			if (job) await boss.complete("startup_probe", job.id);
		} finally {
			await boss.stop({ graceful: false, timeout: 5_000 });
		}
		expect(errors).toEqual([]);
		expect(
			await strings(
				database,
				sql`SELECT pg_get_userbyid(nspowner) AS value FROM pg_namespace WHERE nspname = 'pgboss'`,
			),
		).toEqual([settings.POSTGRES_USER]);
		expect(await migrateAtStartup(database)).toEqual({ state: "rewrite" });
	});
});
