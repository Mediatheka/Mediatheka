import { sql } from "drizzle-orm";
import { z } from "zod";
import { connectPostgres, type Database, MIGRATIONS, type PostgresSettings } from "../../shared/db/client.ts";
import { detectState } from "../../shared/db/startup.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { BackupDirError, backupDir, type OpenedBackup, openBackup, reopenBackup } from "./files.ts";
import { BACKUP_FILENAME, DUMP_SIGNATURE, POSTGRES_MAJOR } from "./schema.ts";
import { clientMajor, lastLine, reportedStates, runPgTool, runRestorePipeline, toolVersion } from "./tools.ts";

// The offline restore of config/management/commands/restore_backup.py, an entry role of src/index.ts. It keeps
// every safeguard of the Django command and adds the generation rule of the server migration design ("Restore and
// rollback"): pg_restore --clean drops only what the dump contains, so a dump goes only into a database of its own
// generation that holds nothing the dump lacks, or into a clean target.
//
// pg-boss's schema is replaced as a whole: pg_restore --clean cannot drop the constraints of its partitions
// ("cannot drop inherited constraint"), so the transaction drops the schema first and the dump recreates it. Django's
// command ran pg_restore --single-transaction; here psql runs pg_restore's script in one transaction instead, so the
// schema drop belongs to it.
//
// While it runs, the database admits no session beyond those already counted and psql's (CONNECTION LIMIT, which its
// owner may set): a web process or worker that reconnects after the check cannot get in, and psql checks once more
// inside its transaction, right before the first DDL, that no client but the check's session and its own is connected.

export type RestoreRequest = { filename: string; targetDatabase: string; quiesced: boolean };

export type RestoreOptions = {
	cacheDir: string;
	postgres: PostgresSettings;
	subprocessEnv: Readonly<Record<string, string>>;
	/** Where the bounded, allowlisted diagnostics of pg_restore and psql go. */
	log?: (text: string) => void;
	/** The check's session; it must use one connection, which fences the database while psql restores. */
	connect?: (settings: PostgresSettings) => Database;
	/** Tests only: runs after the target's checks, before the fence goes up. */
	checked?: () => Promise<void>;
	/** Tests only: runs once the database is fenced, right before psql connects. */
	fenced?: () => Promise<void>;
};

/** The schema generation of a dump or a database. */
export type Generation = "django" | "rewrite";

/** A refused or failed restore; refusals leave the database unchanged. */
export class RestoreError extends Error {
	override name = "RestoreError";
}

export const RESTORE_USAGE = "usage: restore <filename> --target-database <database> --quiesced";

/** argparse's reading of the Django command line: one file name, --target-database (also =value), --quiesced. */
export function parseRestoreArgs(args: readonly string[]): RestoreRequest | { usage: string } {
	const positional: string[] = [];
	let targetDatabase: string | undefined;
	let quiesced = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--quiesced") quiesced = true;
		else if (arg === "--target-database") {
			targetDatabase = args[++index];
			if (targetDatabase === undefined) return { usage: RESTORE_USAGE };
		} else if (arg.startsWith("--target-database=")) targetDatabase = arg.slice("--target-database=".length);
		else if (arg.startsWith("-")) return { usage: RESTORE_USAGE };
		else positional.push(arg);
	}
	const [filename] = positional;
	if (filename === undefined || positional.length !== 1 || targetDatabase === undefined)
		return { usage: RESTORE_USAGE };
	return { filename, targetDatabase, quiesced };
}

const JOURNAL = MIGRATIONS.migrationsTable;

/** The generation a pg_restore --list table of contents belongs to, from the tables it creates in public. */
export function dumpGeneration(toc: string): Generation | { refuse: string } {
	const tables = dumpTables(toc);
	const django = tables.has("public.django_migrations");
	const rewrite = tables.has(`public.${JOURNAL}`);
	if (django && rewrite) return { refuse: `the backup holds both django_migrations and ${JOURNAL}` };
	if (django) return "django";
	if (rewrite) return "rewrite";
	return { refuse: `the backup holds neither django_migrations nor ${JOURNAL}; it is no YouTube Archivar database` };
}

/** "schema.table" of every table a table of contents creates (not its TABLE DATA or TABLE ATTACH entries). */
export function dumpTables(toc: string): Set<string> {
	return tocNames(toc, /^\d+; \d+ \d+ TABLE (?!DATA |ATTACH )(\S+) (\S+) /);
}

/** "schema.table" of every table whose rows a table of contents holds. */
export function dumpTableData(toc: string): Set<string> {
	return tocNames(toc, /^\d+; \d+ \d+ TABLE DATA (\S+) (\S+) /);
}

function tocNames(toc: string, entry: RegExp): Set<string> {
	const names = new Set<string>();
	for (const line of toc.split("\n")) {
		const match = entry.exec(line);
		if (match) names.add(`${match[1]}.${match[2]}`);
	}
	return names;
}

/**
 * Why an archive cannot restore a whole database, or null: every table in public, the journal among them, needs its
 * rows. A schema-only or table-filtered dump would replace populated tables with empty ones.
 */
export function dumpDataProblem(toc: string): string | null {
	const data = dumpTableData(toc);
	const missing = [...dumpTables(toc)].filter((table) => table.startsWith("public.") && !data.has(table));
	if (missing.length === 0) return null;
	const shown = missing.slice(0, 5).join(", ") + (missing.length > 5 ? `, … (${missing.length} tables)` : "");
	return `the backup holds no rows for ${shown}; a schema-only or partial dump cannot restore the database`;
}

/** Whether an archive recreates pg-boss's queue: its schema and the rows of its tables. */
export function dumpRecreatesQueue(toc: string): boolean {
	const schema = toc.split("\n").some((line) => /^\d+; \d+ \d+ SCHEMA - pgboss /.test(line));
	return schema && [...dumpTableData(toc)].some((table) => table.startsWith("pgboss."));
}

const versionRow = z.object({ version: z.string(), database: z.string(), pid: z.number(), limit: z.number() });
const countRow = z.object({ count: z.coerce.number() });
const catalogRow = z.object({
	relations: z.coerce.number(),
	pgboss: z.boolean(),
	trgm: z.boolean(),
	tables: z.array(z.string()),
});

const pgTrgmMissing = (database: string) =>
	`Restore refused: extension pg_trgm is missing in ${database}; the database administrator installs it first`;

function cleanTargetSteps(postgres: PostgresSettings): string {
	return (
		`A dump restores only into a database of its own generation holding nothing the dump lacks, or into a clean ` +
		`target: the database administrator drops and recreates ${postgres.POSTGRES_DB} owned by ` +
		`${postgres.POSTGRES_USER} and installs pg_trgm, then run this command again. Database unchanged. ` +
		`See docs/postgresql-backup.md.`
	);
}

/** The fence's session: its process id, and the connection limit to put back afterwards. */
type Fence = { pid: number; limit: number };

// Raised inside psql's transaction right before the first DDL; psql reports only the SQLSTATE.
const FENCE_STATES = {
	clients: "YA001",
	database: "YA002",
	version: "YA003",
} as const;

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** psql's first statements: one transaction, the checks on its own connection, then pg-boss's schema goes. */
export function restorePrelude(database: string, fence: Pick<Fence, "pid">): string {
	return [
		// pg_restore --single-transaction begins with its own BEGIN, a no-op warning inside this transaction.
		"SET client_min_messages = error;",
		"BEGIN;",
		"DO $fence$ BEGIN",
		`\tIF current_database() <> ${literal(database)} THEN`,
		`\t\tRAISE EXCEPTION 'restore connected to another database' USING ERRCODE = '${FENCE_STATES.database}';`,
		"\tEND IF;",
		`\tIF current_setting('server_version_num')::int / 10000 <> ${POSTGRES_MAJOR} THEN`,
		`\t\tRAISE EXCEPTION 'restore connected to another server version' USING ERRCODE = '${FENCE_STATES.version}';`,
		"\tEND IF;",
		"\tIF EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()",
		`\t\tAND backend_type = 'client backend' AND pid NOT IN (pg_backend_pid(), ${fence.pid})) THEN`,
		`\t\tRAISE EXCEPTION 'another client is connected' USING ERRCODE = '${FENCE_STATES.clients}';`,
		"\tEND IF;",
		"END $fence$;",
		"DROP SCHEMA IF EXISTS pgboss CASCADE;",
	].join("\n");
}

/** Sets the database's connection limit; only its owner (or a superuser) may. */
async function setConnectionLimit(database: Database, name: string, limit: number): Promise<void> {
	if (!Number.isInteger(limit) || limit < -1) throw new RestoreError(`invalid connection limit ${limit}`);
	await database.rows(sql`ALTER DATABASE ${sql.identifier(name)} CONNECTION LIMIT ${sql.raw(String(limit))}`);
}

/** The checks against the target database: PostgreSQL 18, no other client, and the generation rule. */
async function checkTarget(
	database: Database,
	postgres: PostgresSettings,
	dump: Generation,
	toc: string,
): Promise<Fence> {
	const [server] = z.array(versionRow).parse(
		await database.rows(sql`
			SELECT current_setting('server_version_num') AS version, current_database() AS database,
				pg_backend_pid() AS pid, datconnlimit AS limit
			FROM pg_database WHERE datname = current_database()
		`),
	);
	if (!server) throw new RestoreError("the target database could not be read");
	if (server.database !== postgres.POSTGRES_DB) {
		throw new RestoreError(`Restore refused: connected to ${server.database}, not ${postgres.POSTGRES_DB}`);
	}
	const version = server.version;
	if (!/^\d+$/.test(version) || Math.floor(Number(version) / 10000) !== POSTGRES_MAJOR) {
		throw new RestoreError(
			`PostgreSQL ${POSTGRES_MAJOR} required for restore; target reports ${JSON.stringify(version)}`,
		);
	}
	const [clients] = z.array(countRow).parse(
		await database.rows(sql`
			SELECT count(*) AS count FROM pg_stat_activity
			WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
		`),
	);
	// No count at all refuses too: the restore never runs beside clients it could not count.
	if (clients?.count !== 0) throw new RestoreError(clientsRefusal(clients?.count ?? 0));
	const [catalog] = z.array(catalogRow).parse(
		await database.rows(sql`
			SELECT
				(SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
					WHERE n.nspname = 'public') AS relations,
				EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss') AS pgboss,
				EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS trgm,
				coalesce(
					(SELECT array_agg(n.nspname || '.' || c.relname ORDER BY n.nspname, c.relname)
					FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
					WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition),
					'{}'
				) AS tables
		`),
	);
	if (!catalog) throw new RestoreError("the target database catalog could not be read");
	if (!catalog.trgm) throw new RestoreError(pgTrgmMissing(postgres.POSTGRES_DB));
	const fence = { pid: server.pid, limit: server.limit };
	// A clean target: no relation in public and no pg-boss schema (pg_trgm adds functions and types there, no relation).
	if (catalog.relations === 0 && !catalog.pgboss) return fence;
	const state = await detectState(database);
	const target = state.kind === "rewrite" || state.kind === "django" ? state.kind : null;
	if (target !== dump) {
		const found = target ?? (state.kind === "refuse" ? state.reason : "a database that is not clean");
		throw new RestoreError(
			`Restore refused: the backup is a ${dump} dump but ${postgres.POSTGRES_DB} holds ${found}. ${cleanTargetSteps(postgres)}`,
		);
	}
	const inDump = dumpTables(toc);
	const leftovers = catalog.tables.filter((table) => !inDump.has(table));
	if (leftovers.length > 0) {
		throw new RestoreError(
			`Restore refused: ${postgres.POSTGRES_DB} holds tables the backup lacks (${leftovers.join(", ")}), which ` +
				`pg_restore --clean would leave behind. ${cleanTargetSteps(postgres)}`,
		);
	}
	// The restore drops schema pgboss; only an archive that recreates it may replace the target's queue.
	if (catalog.pgboss && !dumpRecreatesQueue(toc)) {
		throw new RestoreError(
			`Restore refused: ${postgres.POSTGRES_DB} holds a pg-boss queue (schema pgboss) the backup cannot recreate; ` +
				`restoring would clear it. ${cleanTargetSteps(postgres)}`,
		);
	}
	return fence;
}

/** Restores one backup in a single transaction; resolves the dump's generation. */
export async function restoreBackup(request: RestoreRequest, options: RestoreOptions): Promise<Generation> {
	const {
		cacheDir,
		postgres,
		subprocessEnv,
		log = (text) => console.error(text),
		connect = (settings) => connectPostgres(settings, { max: 1 }),
		checked,
		fenced,
	} = options;
	if (!request.quiesced) {
		throw new RestoreError(
			"Stop YouTube Archivar web and workers; pass --quiesced only after verifying no clients remain.",
		);
	}
	if (request.targetDatabase !== postgres.POSTGRES_DB) {
		throw new RestoreError("--target-database must match configured POSTGRES_DB");
	}
	if (!BACKUP_FILENAME.test(request.filename)) throw new RestoreError("Invalid native backup filename");
	const dir = backupDir(cacheDir);
	const opened = await openBackup(dir, request.filename).catch((error: unknown) => {
		if (error instanceof BackupDirError) throw new RestoreError(`Restore refused: ${error.message}`);
		throw error;
	});
	if (!opened) throw new RestoreError(`Backup not found or not a regular file: ${request.filename}`);
	try {
		return await restoreOpened(opened, dir, { postgres, subprocessEnv, log, connect, checked, fenced });
	} finally {
		await opened.handle.close();
	}
}

/** The restore of one checked, open backup file; every tool reads that very file. */
async function restoreOpened(
	opened: OpenedBackup,
	dir: string,
	options: Required<Pick<RestoreOptions, "postgres" | "subprocessEnv" | "log" | "connect">> &
		Pick<RestoreOptions, "checked" | "fenced">,
): Promise<Generation> {
	const { postgres, subprocessEnv, log, connect, checked, fenced } = options;
	const head = Buffer.alloc(DUMP_SIGNATURE.length);
	await opened.handle.read(head, 0, head.length, 0);
	if (head.toString("latin1") !== DUMP_SIGNATURE) {
		throw new RestoreError("Backup is not a PostgreSQL custom-format dump; database unchanged");
	}
	for (const tool of ["pg_restore", "psql"] as const) {
		const version = await toolVersion(tool, subprocessEnv);
		if (clientMajor(version) !== POSTGRES_MAJOR) {
			throw new RestoreError(`PostgreSQL ${POSTGRES_MAJOR} ${tool} required; found ${JSON.stringify(version)}`);
		}
	}
	const listed = await withReopened(dir, opened, (stdin) =>
		runPgTool("pg_restore", ["--list"], { env: subprocessEnv, stdin, timeoutMs: 30_000 }),
	);
	if (listed.code !== 0) {
		throw new RestoreError(`Backup is not a valid archive (${lastLine(listed.stderr)}); database unchanged`);
	}
	const generation = dumpGeneration(listed.stdout);
	if (typeof generation !== "string") throw new RestoreError(`Restore refused: ${generation.refuse}`);
	const dataProblem = dumpDataProblem(listed.stdout);
	if (dataProblem) throw new RestoreError(`Restore refused: ${dataProblem}; database unchanged`);

	// The check's session stays open until the end: the fence counts it, and psql's check knows its process id.
	const database = connect(postgres);
	try {
		const fence = await checkTarget(database, postgres, generation, listed.stdout);
		await checked?.();
		// Every session the server counts against the limit (this one, autovacuum, a superuser's) plus psql's.
		const [sessions] = z
			.array(countRow)
			.parse(
				await database.rows(sql`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database()`),
			);
		const fenceLimit = (sessions?.count ?? 1) + 1;
		await setConnectionLimit(database, postgres.POSTGRES_DB, fenceLimit).catch((error: unknown) => {
			if (error instanceof RestoreError) throw error;
			throw new RestoreError(
				`Restore refused: the connection limit of ${postgres.POSTGRES_DB} could not be set; the application role ` +
					`${postgres.POSTGRES_USER} must own the database. Database unchanged.`,
			);
		});
		let restored: Awaited<ReturnType<typeof runRestorePipeline>>;
		try {
			await fenced?.();
			restored = await withReopened(dir, opened, (archive) =>
				runRestorePipeline(archive, restorePrelude(postgres.POSTGRES_DB, fence), postgres, {
					env: subprocessEnv,
					timeoutMs: 3_600_000,
				}),
			);
		} finally {
			await setConnectionLimit(database, postgres.POSTGRES_DB, fence.limit).catch(() => {
				throw new RestoreError(
					`The connection limit of ${postgres.POSTGRES_DB} stays at ${fenceLimit}: run ALTER DATABASE ${postgres.POSTGRES_DB} ` +
						`CONNECTION LIMIT ${fence.limit} as its owner, and inspect database state before retry`,
				);
			});
		}
		for (const line of restored.diagnostics) log(line);
		if (restored.restoreCode !== 0 || restored.psqlCode !== 0 || !restored.complete) {
			if (reportedStates(restored.diagnostics).includes(FENCE_STATES.clients)) {
				throw new RestoreError(
					"Restore refused: another database client connected before the restore began; stop web, workers, " +
						"and scheduler. Database unchanged.",
				);
			}
			throw new RestoreError("PostgreSQL restore failed; inspect database state before retry");
		}
		return generation;
	} finally {
		await database.close();
	}
}

/** Runs work with a fresh handle on the checked file, so each tool reads it from its start. */
async function withReopened<T>(
	dir: string,
	opened: OpenedBackup,
	work: (handle: OpenedBackup["handle"]) => Promise<T>,
): Promise<T> {
	const handle = await reopenBackup(dir, opened).catch((error: unknown) => {
		if (error instanceof BackupDirError) throw new RestoreError(`Restore refused: ${error.message}`);
		throw error;
	});
	try {
		return await work(handle);
	} finally {
		await handle.close();
	}
}

/** Why a restore refuses to start beside other clients of the database. */
export function clientsRefusal(count: number): string {
	return `Restore refused: ${countOf(count, "other database client", "other database clients")} connected; stop web, workers, and scheduler`;
}
