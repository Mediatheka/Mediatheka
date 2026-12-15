import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { connectPostgres, type Database, type PostgresSettings } from "../../shared/db/client.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { DISPOSABLE_COMMENT, postgresSettingsFromUrl } from "../../shared/db/testing.ts";
import { createBoss, createTaskQueue, ensureQueues } from "../../shared/jobs/index.ts";
import { waitFor } from "../../shared/jobs/testing.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import {
	clientsRefusal,
	dumpGeneration,
	dumpTables,
	parseRestoreArgs,
	RestoreError,
	type RestoreOptions,
	restoreBackup,
} from "./restore.ts";
import { createBackups } from "./service.ts";
import { connectionArgs } from "./tools.ts";

// Ported from django:appsettings/tests/test_postgres_backup_integration.py and the refusals of
// config/management/commands/restore_backup.py, plus the generation rule of the server migration design.

const TOC = `;
; Archive created at 2026-12-07 01:00:00 UTC
;
215; 1259 16390 TABLE public __drizzle_migrations app
216; 1259 16400 TABLE public task_run app
217; 1259 16410 TABLE pgboss job app
3456; 0 16390 TABLE DATA public __drizzle_migrations app
3457; 0 16400 TABLE DATA public task_run app
`;

describe("command line", () => {
	it("reads the Django command's arguments", () => {
		expect(parseRestoreArgs(["b.dump", "--target-database", "db", "--quiesced"])).toEqual({
			filename: "b.dump",
			targetDatabase: "db",
			quiesced: true,
		});
		expect(parseRestoreArgs(["--target-database=db", "b.dump"])).toEqual({
			filename: "b.dump",
			targetDatabase: "db",
			quiesced: false,
		});
		for (const args of [
			[],
			["b.dump"],
			["b.dump", "c.dump", "--target-database", "db"],
			["b.dump", "--target-database"],
			["b.dump", "--target-database", "db", "--force"],
		]) {
			expect(parseRestoreArgs(args)).toEqual({ usage: expect.stringMatching(/^usage: restore /) });
		}
	});

	it("reads the generation of a dump from its table of contents", () => {
		expect([...dumpTables(TOC)]).toEqual(["public.__drizzle_migrations", "public.task_run", "pgboss.job"]);
		expect(dumpGeneration(TOC)).toBe("rewrite");
		expect(dumpGeneration("215; 1259 16390 TABLE public django_migrations app\n")).toBe("django");
		expect(dumpGeneration(`${TOC}215; 1259 16390 TABLE public django_migrations app\n`)).toEqual({
			refuse: expect.stringMatching(/both django_migrations and __drizzle_migrations/),
		});
		expect(dumpGeneration("215; 1259 16390 TABLE public other app\n")).toEqual({
			refuse: expect.stringMatching(/no Mediatheka database/),
		});
	});
});

describe("refusals before any connection", () => {
	let cacheDir: string;
	const settings: PostgresSettings = {
		POSTGRES_HOST: "localhost",
		POSTGRES_PORT: 5432,
		POSTGRES_DB: "mediatheka",
		POSTGRES_USER: "app",
		POSTGRES_PASSWORD: "unused",
	};
	const NAME = "backup-20261207T010203Z-manual.dump";

	beforeAll(async () => {
		cacheDir = await mkdtemp(join(tmpdir(), "restore-"));
		await mkdir(join(cacheDir, "backup"));
		await writeFile(join(cacheDir, "backup", NAME), "not a dump");
		await writeFile(join(cacheDir, "secret.dump"), "PGDMP");
		await symlink(join(cacheDir, "secret.dump"), join(cacheDir, "backup", "backup-20261207T010204Z-manual.dump"));
		return () => rm(cacheDir, { recursive: true, force: true });
	});

	const attempt = (request: { filename: string; targetDatabase: string; quiesced: boolean }) =>
		restoreBackup(request, {
			cacheDir,
			postgres: settings,
			subprocessEnv: {},
			connect: () => {
				throw new Error("connected although a check failed first");
			},
		});

	it.each([
		[{ filename: NAME, targetDatabase: "mediatheka", quiesced: false }, /^Stop Mediatheka web and workers/],
		[{ filename: NAME, targetDatabase: "other", quiesced: true }, /must match configured POSTGRES_DB/],
		[
			{ filename: "backup-20200101.zip", targetDatabase: "mediatheka", quiesced: true },
			/Invalid native backup filename/,
		],
		[{ filename: "../secret.dump", targetDatabase: "mediatheka", quiesced: true }, /Invalid native backup filename/],
		[
			{ filename: "backup-20261207T010205Z-auto.dump", targetDatabase: "mediatheka", quiesced: true },
			/Backup not found or not a regular file/,
		],
		[
			{ filename: "backup-20261207T010204Z-manual.dump", targetDatabase: "mediatheka", quiesced: true },
			/Backup not found or not a regular file/,
		],
		[
			{ filename: NAME, targetDatabase: "mediatheka", quiesced: true },
			/not a PostgreSQL custom-format dump; database unchanged/,
		],
	])("refuses %o", async (request, message) => {
		const error = await attempt(request).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(RestoreError);
		expect((error as Error).message).toMatch(message);
	});
});

// A PostgreSQL 18 server with the restricted role (SERVER_TEST_POSTGRES_URL) and its bootstrap administrator
// (PG_ADMIN_*), and the PostgreSQL 18 client tools on PATH, as in CI's "Check the new server" step.
const url = process.env.SERVER_TEST_POSTGRES_URL;
const adminUser = process.env.PG_ADMIN_USER;
const adminPassword = process.env.PG_ADMIN_PASSWORD;
const adminDb = process.env.PG_ADMIN_DB;
const ENTRY = join(import.meta.dirname, "..", "..", "index.ts");
const SERVER = join(import.meta.dirname, "..", "..", "..");

describe.skipIf(!url || !adminUser || !adminPassword || !adminDb)("native backups on PostgreSQL 18", () => {
	const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
	const names = {
		source: `disposable_backup_source_${suffix}`,
		clean: `disposable_backup_clean_${suffix}`,
		django: `disposable_backup_django_${suffix}`,
		cleanDjango: `disposable_backup_clean_django_${suffix}`,
		noTrgm: `disposable_backup_no_trgm_${suffix}`,
		probe: `disposable_backup_probe_${suffix}`,
		probeClean: `disposable_backup_probe_clean_${suffix}`,
		docsDjango: `disposable_backup_docs_django_${suffix}`,
	};
	const subprocessEnv = { PATH: process.env.PATH ?? "" };
	let base: PostgresSettings;
	let cacheDir: string;
	let admin: postgres.Sql;
	let dump: string;
	let second = 0;

	const settings = (database: string): PostgresSettings => ({ ...base, POSTGRES_DB: database });
	const postgresOptions = (database: string) => ({
		host: base.POSTGRES_HOST,
		port: base.POSTGRES_PORT,
		database,
		username: base.POSTGRES_USER,
		password: base.POSTGRES_PASSWORD,
		onnotice: () => {},
	});
	// Distinct instants, so no two backups of the run share a name.
	const backups = (database: string) =>
		createBackups({
			cacheDir,
			database: connectPostgres(settings(database), { max: 1 }),
			postgres: settings(database),
			subprocessEnv,
			now: () => new Date(Date.UTC(2026, 11, 7, 1, 0, second++)),
		});

	async function withDatabase<T>(database: string, work: (db: Database) => Promise<T>): Promise<T> {
		const db = connectPostgres(settings(database), { max: 1 });
		try {
			return await work(db);
		} finally {
			await db.close();
		}
	}

	async function createDatabase(name: string, { trgm = true } = {}) {
		await admin.unsafe(`CREATE DATABASE "${name}" OWNER "${base.POSTGRES_USER}"`);
		await admin.unsafe(`COMMENT ON DATABASE "${name}" IS '${DISPOSABLE_COMMENT}'`);
		if (!trgm) return;
		const inside = postgres({
			host: base.POSTGRES_HOST,
			port: base.POSTGRES_PORT,
			database: name,
			username: adminUser,
			password: adminPassword,
			max: 1,
			onnotice: () => {},
		});
		await inside`CREATE EXTENSION pg_trgm`;
		await inside.end();
	}

	function entryEnv(database: string, extra: Record<string, string> = {}) {
		return {
			PATH: process.env.PATH ?? "",
			APP_HOST: "http://localhost",
			APP_USERNAME: "admin",
			APP_PASSWORD: "test-only",
			APP_CACHE_DIR: cacheDir,
			// A media folder the test user can write, so the startup step has no folder to warn about.
			APP_MEDIA_DIR: join(cacheDir, "media"),
			APP_AUDIOBOOKS_DIR: join(cacheDir, "audiobooks"),
			APP_APP_DIR: join(cacheDir, "app"),
			TZ: "UTC",
			POSTGRES_HOST: base.POSTGRES_HOST,
			POSTGRES_PORT: String(base.POSTGRES_PORT),
			POSTGRES_DB: database,
			POSTGRES_USER: base.POSTGRES_USER,
			POSTGRES_PASSWORD: base.POSTGRES_PASSWORD,
			...extra,
		};
	}

	function entry(database: string, args: string[]) {
		const result = spawnSync("bun", [ENTRY, ...args], { env: entryEnv(database), encoding: "utf8", timeout: 120_000 });
		return { code: result.status, stdout: result.stdout, stderr: result.stderr };
	}

	const restore = (database: string, filename = dump, extra: Record<string, string> = {}) => {
		const args = [ENTRY, "restore", filename, "--target-database", database, "--quiesced"];
		const result = spawnSync("bun", args, { env: entryEnv(database, extra), encoding: "utf8", timeout: 120_000 });
		return { code: result.status, stdout: result.stdout, stderr: result.stderr };
	};

	/** A database with the setting the probe table's index and check read, set as its administrator would. */
	const setProbe = (database: string, value: string) =>
		admin.unsafe(`ALTER DATABASE "${database}" SET app.restore_probe = '${value}'`);

	const connectionLimit = async (database: string) =>
		Number((await admin`SELECT datconnlimit FROM pg_database WHERE datname = ${database}`)[0]?.datconnlimit);

	async function withConnectionLimit(database: string, limit: number, work: () => Promise<void>) {
		const previousLimit = await connectionLimit(database);
		await admin.unsafe(`ALTER DATABASE "${database}" CONNECTION LIMIT ${limit}`);
		try {
			await work();
			expect(await connectionLimit(database)).toBe(limit);
		} finally {
			await admin.unsafe(`ALTER DATABASE "${database}" CONNECTION LIMIT ${previousLimit}`);
		}
	}

	async function expectNoClients(database: string) {
		await waitFor(
			async () => {
				const rows = await admin`SELECT pid FROM pg_stat_activity
				WHERE datname = ${database} AND backend_type = 'client backend'`;
				return rows.length === 0 ? true : undefined;
			},
			`all clients to disconnect from ${database}`,
			5_000,
		);
	}

	/** pg_dump of a database with extra options, stored under a backup name. */
	function rawDump(database: string, filename: string, options: string[]) {
		const result = spawnSync(
			"pg_dump",
			[
				"--format=custom",
				"--no-owner",
				"--no-acl",
				"--exclude-extension=pg_trgm",
				...options,
				"--host",
				base.POSTGRES_HOST,
				"--port",
				String(base.POSTGRES_PORT),
				"--username",
				base.POSTGRES_USER,
				"--dbname",
				database,
				"--file",
				join(cacheDir, "backup", filename),
			],
			{ env: { PATH: process.env.PATH ?? "", PGPASSWORD: base.POSTGRES_PASSWORD }, encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
	}

	beforeAll(async () => {
		base = postgresSettingsFromUrl(url as string);
		admin = postgres({
			host: base.POSTGRES_HOST,
			port: base.POSTGRES_PORT,
			database: adminDb,
			username: adminUser,
			password: adminPassword,
			max: 1,
			onnotice: () => {},
		});
		cacheDir = await mkdtemp(join(tmpdir(), "backup-roundtrip-"));
		// An audiobooks folder too, so the startup step has nothing to warn about.
		await mkdir(join(cacheDir, "audiobooks"));
		await createDatabase(names.source);
		await withDatabase(names.source, async (db) => {
			await migrateAtStartup(db);
			await db.rows(sql`
				INSERT INTO task_schedule (name, schedule, task_config) VALUES ('run_backup', '0 18 0', '{"rotate": 3}')
			`);
			// pg-boss's schema and one queued run_backup belong in the dump like any other state.
			const boss = createBoss({ settings: settings(names.source) }, { role: "web" });
			await boss.start();
			await ensureQueues(boss, TASK_JOBS.keys());
			await createTaskQueue({ database: db, boss, jobs: TASK_JOBS }).enqueue("run_backup", {});
			await boss.stop({ graceful: false });
		});
		return async () => {
			for (const name of Object.values(names)) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
			await admin.end();
			await rm(cacheDir, { recursive: true, force: true });
		};
	});

	const rotateOf = (database: string) =>
		withDatabase(database, async (db) =>
			String(
				(await db.rows(sql`SELECT task_config ->> 'rotate' AS rotate FROM task_schedule WHERE name = 'run_backup'`))[0]
					?.rotate,
			),
		);

	it("dumps the database with the PostgreSQL 18 client as the application role", async () => {
		const service = backups(names.source);
		dump = (await service.create("manual")).split("/").at(-1) as string;
		expect(dump).toMatch(/^backup-\d{8}T\d{6}Z-manual\.dump$/);
		expect((await service.list()).map((file) => file.filename)).toEqual([dump]);
	});

	it("refuses while another client is connected and changes nothing", async () => {
		await withConnectionLimit(names.source, 40, async () => {
			await withDatabase(names.source, async (db) => {
				await db.rows(sql`UPDATE task_schedule SET task_config = '{"rotate": 7}' WHERE name = 'run_backup'`);
				const result = restore(names.source);
				expect(result.code).toBe(1);
				expect(result.stderr).toMatch(/Restore refused: 1 other database client connected/);
			});
			await expectNoClients(names.source);
		});
		expect(await rotateOf(names.source)).toBe("7");
	});

	it("rolls a failed restore back completely", async () => {
		// A dependent view makes pg_restore --clean fail after it began dropping; one transaction keeps everything.
		await withDatabase(names.source, (db) => db.rows(sql`CREATE VIEW backup_guard AS SELECT name FROM task_schedule`));
		const result = restore(names.source);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/PostgreSQL restore failed; inspect database state before retry/);
		expect(await rotateOf(names.source)).toBe("7");
		await withDatabase(names.source, async (db) => {
			expect(await db.rows(sql`SELECT count(*)::int AS count FROM backup_guard`)).toEqual([{ count: 1 }]);
			await db.rows(sql`DROP VIEW backup_guard`);
		});
	});

	it("refuses a database holding tables the dump lacks", async () => {
		await withDatabase(names.source, (db) => db.rows(sql`CREATE TABLE leftover (id int)`));
		const result = restore(names.source);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/holds tables the backup lacks \(public\.leftover\)/);
		await withDatabase(names.source, (db) => db.rows(sql`DROP TABLE leftover`));
	});

	it("refuses a schema-only archive that would empty populated tables", async () => {
		const name = "backup-20200101T000001Z-manual.dump";
		rawDump(names.source, name, ["--schema-only"]);
		const result = restore(names.source, name);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/Restore refused: the backup holds no rows for public\.__drizzle_migrations/);
		expect(await rotateOf(names.source)).toBe("7");
	});

	it("refuses an archive without pg-boss's schema where it would clear the queue", async () => {
		const name = "backup-20200101T000002Z-manual.dump";
		rawDump(names.source, name, ["--exclude-schema=pgboss"]);
		const jobs = () =>
			withDatabase(names.source, async (db) => (await db.rows(sql`SELECT count(*)::int AS count FROM pgboss.job`))[0]);
		const before = await jobs();
		expect(before).toEqual({ count: 1 });
		const result = restore(names.source, name);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/holds a pg-boss queue \(schema pgboss\) the backup cannot recreate/);
		expect(await jobs()).toEqual(before);
		expect(await rotateOf(names.source)).toBe("7");
	});

	it("refuses a backup folder that is a symbolic link", async () => {
		const elsewhere = await mkdtemp(join(tmpdir(), "backup-link-"));
		try {
			await symlink(join(cacheDir, "backup"), join(elsewhere, "backup"));
			const result = restore(names.source, dump, { APP_CACHE_DIR: elsewhere });
			expect(result.code).toBe(1);
			expect(result.stderr).toMatch(/Restore refused: .*backup must be a directory, not a symbolic link/);
		} finally {
			await rm(elsewhere, { recursive: true, force: true });
		}
	});

	const restoreWith = (options: Partial<Pick<RestoreOptions, "checked" | "fenced" | "log" | "postgres">>) =>
		restoreBackup(
			{ filename: dump, targetDatabase: names.source, quiesced: true },
			{ cacheDir, postgres: settings(names.source), subprocessEnv, log: () => {}, ...options },
		);

	it("admits no further session while it restores, and puts the connection limit back", async () => {
		await withConnectionLimit(names.source, 40, async () => {
			const worker = postgres({ ...postgresOptions(names.source), max: 1 });
			// A WAL sender appears in pg_stat_activity but consumes no slot in the database's connection limit.
			const replication = postgres({
				...postgresOptions(names.source),
				username: adminUser,
				password: adminPassword,
				max: 1,
				fetch_types: false,
				connection: { replication: "database" },
			});
			try {
				expect(
					await replication`SELECT backend_type FROM pg_stat_activity WHERE pid = pg_backend_pid()`.simple(),
				).toEqual([{ backend_type: "walsender" }]);
				await expect(
					restoreWith({
						checked: async () => {
							// The worker takes psql's slot after the initial check and holds it through the restore.
							await worker`SELECT 1`;
						},
						fenced: async () => {
							expect(await connectionLimit(names.source)).toBe(2);
							// Unlike the application pool, psql makes one connection attempt.
							const late = spawnSync("psql", ["-X", ...connectionArgs(settings(names.source)), "-c", "SELECT 1"], {
								env: { ...subprocessEnv, PGPASSWORD: base.POSTGRES_PASSWORD, LC_ALL: "C" },
								encoding: "utf8",
								timeout: 10_000,
							});
							expect(late.status).toBe(2);
							expect(late.stderr).toMatch(/too many connections for database/);
						},
					}),
				).rejects.toThrow("PostgreSQL restore failed");
			} finally {
				await Promise.all([worker.end(), replication.end()]);
			}
			await expectNoClients(names.source);
		});
		expect(await rotateOf(names.source)).toBe("7");
	});

	it("checks for other clients on psql's own connection right before the first change", async () => {
		const logged: string[] = [];
		const intruder = postgres({ ...postgresOptions(names.source), max: 1 });
		try {
			await expect(
				restoreWith({
					// PostgreSQL admits the administrator regardless of the connection limit.
					postgres: {
						...settings(names.source),
						POSTGRES_USER: adminUser as string,
						POSTGRES_PASSWORD: adminPassword as string,
					},
					// A worker reconnects after the first client check. psql sees it inside the transaction.
					checked: async () => {
						await intruder`SELECT 1`;
					},
					log: (line) => logged.push(line),
				}),
			).rejects.toThrow("another database client connected before the restore began");
		} finally {
			await intruder.end();
		}
		expect(logged).toEqual([expect.stringMatching(/^psql:<stdin>:\d+: ERROR: {2}YA001$/)]);
		expect(await connectionLimit(names.source)).toBe(-1);
		await expectNoClients(names.source);
		expect(await rotateOf(names.source)).toBe("7");
	});

	it("rolls back a late failure after large objects and keeps the queue and data", { timeout: 120_000 }, async () => {
		// A source with a large object, a queued job, and a probe table: its unique index reads a setting, so it
		// builds in the source and fails in post-data (after the large objects) where the setting makes keys collide.
		await createDatabase(names.probe);
		await withDatabase(names.probe, async (db) => {
			await migrateAtStartup(db);
			await db.rows(sql`
				INSERT INTO task_schedule (name, schedule, task_config) VALUES ('run_backup', '0 18 0', '{"rotate": 3}')
			`);
			const boss = createBoss({ settings: settings(names.probe) }, { role: "web" });
			await boss.start();
			await ensureQueues(boss, TASK_JOBS.keys());
			await createTaskQueue({ database: db, boss, jobs: TASK_JOBS }).enqueue("run_backup", {});
			await boss.stop({ graceful: false });
			await db.rows(sql`SELECT lo_from_bytea(0, 'large object')`);
			await db.rows(sql`
				CREATE FUNCTION restore_key(value text) RETURNS text IMMUTABLE LANGUAGE sql
				AS $$ SELECT CASE WHEN current_setting('app.restore_probe', true) = 'collide' THEN 'same' ELSE value END $$
			`);
			await db.rows(sql`
				CREATE TABLE restore_probe (
					name text,
					token text CHECK (current_setting('app.restore_probe', true) IS DISTINCT FROM 'reject')
				)
			`);
			await db.rows(sql`INSERT INTO restore_probe VALUES ('a', 'tok-secret-1'), ('b', 'tok-secret-2')`);
			await db.rows(sql`CREATE UNIQUE INDEX restore_probe_key ON restore_probe (restore_key(name))`);
		});
		const probeDump = (await backups(names.probe).create("manual")).split("/").at(-1) as string;

		const state = () =>
			withDatabase(names.probe, async (db) => ({
				rotate: (await db.rows(sql`SELECT task_config ->> 'rotate' AS rotate FROM task_schedule`))[0],
				jobs: (await db.rows(sql`SELECT count(*)::int AS count FROM pgboss.job`))[0],
				objects: (await db.rows(sql`SELECT count(*)::int AS count FROM pg_largeobject_metadata`))[0],
				extra: (await db.rows(sql`SELECT count(*)::int AS count FROM restore_probe`))[0],
			}));
		await withDatabase(names.probe, async (db) => {
			await db.rows(sql`UPDATE task_schedule SET task_config = '{"rotate": 9}'`);
			await db.rows(sql`INSERT INTO restore_probe VALUES ('c', 'tok-secret-3')`);
		});
		const before = await state();
		expect(before).toEqual({ rotate: { rotate: "9" }, jobs: { count: 1 }, objects: { count: 1 }, extra: { count: 3 } });
		await setProbe(names.probe, "collide");
		const result = restore(names.probe, probeDump);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/psql:<stdin>:\d+: ERROR: {2}23505/);
		expect(result.stderr).toMatch(/PostgreSQL restore failed/);
		expect(await state()).toEqual(before);

		// The same dump, failing on a row in a clean target: the row's token never reaches the output.
		await createDatabase(names.probeClean);
		await setProbe(names.probeClean, "reject");
		const leaked = restore(names.probeClean, probeDump);
		expect(leaked.code).toBe(1);
		expect(leaked.stderr).toMatch(/psql:<stdin>:\d+: ERROR: {2}23514/);
		expect(leaked.stdout + leaked.stderr).not.toMatch(/tok-secret|restore_probe_key|CONTEXT|DETAIL/);
	});

	it("restores into its own generation", async () => {
		await withConnectionLimit(names.source, 40, async () => {
			const result = restore(names.source);
			expect(result.stderr).toBe("");
			expect(result.code).toBe(0);
			expect(result.stdout).toContain(`restored ${dump} (rewrite database) into ${names.source}`);
			await expectNoClients(names.source);
		});
		expect(await rotateOf(names.source)).toBe("3");
	});

	it("migrates after the documented restore only when it restored a new-server dump", {
		timeout: 120_000,
	}, async () => {
		const doc = await readFile(join(SERVER, "..", "docs", "postgresql-backup.md"), "utf8");
		const block = /```sh\n(dump=[^\n]*\n[\s\S]*?src\/index\.ts migrate)\n```/.exec(doc)?.[1];
		expect(block).toBeDefined();
		const documented = (database: string) => {
			const script = (block as string)
				.replace(/^dump=.*$/m, `dump=${dump}`)
				.replace(/^database=.*$/m, `database=${database}`);
			const result = spawnSync("/bin/sh", ["-c", script], {
				cwd: SERVER,
				env: entryEnv(database),
				encoding: "utf8",
				timeout: 120_000,
			});
			return { code: result.status, stdout: result.stdout, stderr: result.stderr };
		};
		// A refused restore leaves a Django database as it was, and migrate never converts it.
		await createDatabase(names.docsDjango);
		await withDatabase(names.docsDjango, (db) =>
			db.rows(sql`CREATE TABLE django_migrations (id bigserial PRIMARY KEY, app text, name text, applied timestamptz)`),
		);
		const refused = documented(names.docsDjango);
		expect(refused.code).not.toBe(0);
		expect(refused.stderr).toMatch(/Restore refused: the backup is a rewrite dump/);
		expect(refused.stdout).not.toContain("database migrated");
		expect(
			await withDatabase(names.docsDjango, (db) =>
				db.rows(sql`SELECT to_regclass('public.__drizzle_migrations') IS NULL AS untouched`),
			),
		).toEqual([{ untouched: true }]);

		const migrated = documented(names.source);
		expect(migrated.stderr).toBe("");
		expect(migrated.code).toBe(0);
		expect(migrated.stdout).toContain(`restored ${dump} (rewrite database) into ${names.source}`);
		expect(migrated.stdout).toContain("database migrated (found: rewrite)");
	});

	it("restores into an empty database with pg_trgm, and the application starts on it", {
		timeout: 180_000,
	}, async () => {
		await createDatabase(names.clean);
		expect(restore(names.clean).code).toBe(0);
		const migrated = entry(names.clean, ["migrate"]);
		expect(migrated.stderr).toBe("");
		expect(migrated.stdout).toContain("database migrated (found: rewrite)");

		const port = await freePort();
		const web = spawn("bun", [ENTRY, "web"], { env: entryEnv(names.clean, { APP_PORT: String(port) }) });
		// The worker prepares yt-dlp first, so PATH needs the image's Python with yt-dlp, as in CI.
		const worker = spawn("bun", [ENTRY, "worker"], { env: entryEnv(names.clean) });
		let workerOutput = "";
		worker.stdout?.on("data", (chunk) => {
			workerOutput += chunk;
		});
		worker.stderr?.on("data", (chunk) => {
			workerOutput += chunk;
		});
		try {
			const health = await waitFor(async () => fetchOk(`http://127.0.0.1:${port}/api/health/`), "web health");
			expect(health).toBe(200);

			// The download flow of the backup page against this server: sign in, HEAD, then the attachment itself.
			const base = `http://127.0.0.1:${port}`;
			const login = await fetch(`${base}/api/user/login/`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username: "admin", password: "test-only" }),
			});
			expect(login.status).toBe(204);
			const cookie = login.headers
				.getSetCookie()
				.map((line) => line.split(";")[0])
				.join("; ");
			const url = `${base}/api/appsettings/backup/${dump}/download/`;
			const bytes = await readFile(join(cacheDir, "backup", dump));
			const expected = {
				"content-type": "application/octet-stream",
				"content-length": String(bytes.length),
				"content-disposition": `attachment; filename="${dump}"`,
			};
			const pick = (response: Response) =>
				Object.fromEntries(Object.keys(expected).map((key) => [key, response.headers.get(key)]));
			expect((await fetch(url, { method: "HEAD" })).status).toBe(403);
			const head = await fetch(url, { method: "HEAD", headers: { Cookie: cookie } });
			expect(head.status).toBe(200);
			expect(pick(head)).toEqual(expected);
			expect(await head.arrayBuffer()).toHaveProperty("byteLength", 0);
			const download = await fetch(url, { headers: { Cookie: cookie } });
			expect(download.status).toBe(200);
			expect(pick(download)).toEqual(expected);
			expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
			// The worker takes the run_backup the dump held queued and writes an automatic backup of the restored data.
			const result = await waitFor(
				async () => {
					if (worker.exitCode !== null) throw new Error(`the worker exited: ${workerOutput}`);
					return withDatabase(names.clean, async (db) => {
						const [row] = await db.rows(sql`SELECT status, result FROM task_run WHERE name = 'run_backup'`);
						return row?.status === "SUCCESS" || row?.status === "FAILURE" ? row : undefined;
					});
				},
				"the restored run_backup",
				120_000,
			);
			expect(result).toEqual({ status: "SUCCESS", result: expect.stringMatching(/backup-\d{8}T\d{6}Z-auto\.dump$/) });
		} finally {
			await stop(web);
			await stop(worker);
		}
	});

	it("restores a dump of the other generation only into a clean target", async () => {
		await createDatabase(names.django);
		await withDatabase(names.django, (db) =>
			db.rows(sql`CREATE TABLE django_migrations (id bigserial PRIMARY KEY, app text, name text, applied timestamptz)`),
		);
		const djangoDump = (await backups(names.django).create("manual")).split("/").at(-1) as string;

		const refused = restore(names.source, djangoDump);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toMatch(
			new RegExp(
				`the backup is a django dump but ${names.source} holds rewrite\\. .*drops and recreates ${names.source}`,
			),
		);
		expect(await rotateOf(names.source)).toBe("3");

		await createDatabase(names.cleanDjango);
		const restored = restore(names.cleanDjango, djangoDump);
		expect(restored.code).toBe(0);
		expect(restored.stdout).toContain("(django database)");
	});

	it("refuses a clean target without pg_trgm", async () => {
		await createDatabase(names.noTrgm, { trgm: false });
		const result = restore(names.noTrgm);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/extension pg_trgm is missing/);
	});

	it("refuses a file that only starts like a dump", async () => {
		const fake = "backup-20200101T000000Z-update.dump";
		await writeFile(join(cacheDir, "backup", fake), "PGDMP but nothing else");
		const result = restore(names.source, fake);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/Backup is not a valid archive .*database unchanged/);
	});
});

async function freePort(): Promise<number> {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	server.close();
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

async function fetchOk(url: string): Promise<number | undefined> {
	try {
		return (await fetch(url)).status;
	} catch {
		return undefined;
	}
}

async function stop(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	await once(child, "exit");
}

describe("clientsRefusal", () => {
	it.each([
		[0, "0 other database clients connected"],
		[1, "1 other database client connected"],
		[3, "3 other database clients connected"],
	])("names %d clients in the right form", (count, text) => {
		expect(clientsRefusal(count)).toBe(`Restore refused: ${text}; stop web, workers, and scheduler`);
	});
});
