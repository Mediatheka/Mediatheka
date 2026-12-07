import { createHash } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { z } from "zod";
import { type Executor, MIGRATIONS } from "./client.ts";
import {
	ALLOWED_TASKS,
	CREATED_TABLES,
	DJANGO_COLUMNS,
	DJANGO_MIGRATIONS,
	DROPPED_TABLES,
	MAINTENANCE_JOBS,
	PROCRASTINATE_TYPES,
	RENAMED_CHECKS,
	RENAMED_COLUMNS,
	RENAMED_INDEXES,
	RENAMED_TABLES,
	TRANSFORMED_TABLES,
} from "./django-mapping.ts";
import { applyMigrations, type ConvertDjango, StartupRefusedError } from "./startup.ts";

/**
 * The in-place conversion of a Django database (the server migration design, "Target schema and table mapping",
 * the database migration). It runs in the startup transaction from the migration-state assertion to the journal rows, so a failure
 * leaves the Django database exactly as it was.
 */
export type ConversionOptions = {
	/** APP_OIDC_ISSUER; every federated identity must carry exactly this issuer (P3). */
	oidcIssuer: string;
	/** Receives the report: row counts before and after, dropped tables and outstanding jobs. */
	log: (line: string) => void;
};

type Run = (statement: SQL) => Promise<Record<string, unknown>[]>;

const LISTED = 5;
const JOURNAL = "__drizzle_migrations";

const names = (rows: Record<string, unknown>[]) =>
	z
		.array(z.object({ name: z.string() }))
		.parse(rows)
		.map((r) => r.name);

function listed(items: readonly string[]): string {
	const shown = items.slice(0, LISTED).join(", ");
	return items.length > LISTED ? `${shown} and ${items.length - LISTED} more` : shown;
}

/** Issuer-scoped provider ID; features/auth/oidc.ts registers the configured provider under the same ID. */
export function oidcProviderId(issuer: string): string {
	return `oidc-${createHash("sha256").update(issuer, "utf8").digest("hex").slice(0, 16)}`;
}

const DJANGO_TABLES = [
	...RENAMED_TABLES.map(([django]) => django),
	...TRANSFORMED_TABLES,
	...DROPPED_TABLES.map(([table]) => table),
].sort();

/** The baseline's statements, split the way drizzle-kit applies them. */
function baseline() {
	const [first] = readMigrationFiles(MIGRATIONS);
	if (!first) throw new Error("the migrations folder holds no baseline");
	const statements = first.sql.map((statement) => statement.trim()).filter(Boolean);
	const tableOf = (pattern: RegExp) => (statement: string) => pattern.exec(statement)?.[1];
	const createdTable = tableOf(/^CREATE TABLE "(\w+)"/);
	const indexedTable = tableOf(/^CREATE (?:UNIQUE )?INDEX "\w+" ON "(\w+)"/);
	const created: ReadonlySet<string> = new Set(CREATED_TABLES);
	return {
		migration: first,
		tables: statements.flatMap((statement) => createdTable(statement) ?? []).sort(),
		createdTables: statements.filter((statement) => {
			const table = createdTable(statement) ?? indexedTable(statement);
			return table !== undefined && created.has(table);
		}),
		foreignKeys: statements.filter((statement) =>
			/^ALTER TABLE "\w+" ADD CONSTRAINT "\w+" FOREIGN KEY/.test(statement),
		),
	};
}

async function count(run: Run, table: string): Promise<number> {
	const [row] = await run(sql`SELECT count(*)::text AS n FROM ${sql.identifier(table)}`);
	return Number(z.object({ n: z.string() }).parse(row).n);
}

async function publicTables(run: Run): Promise<string[]> {
	return names(
		await run(sql`SELECT c.relname::text AS name FROM pg_class c
			WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 1`),
	);
}

function difference(left: readonly string[], right: readonly string[]): string[] {
	const other = new Set(right);
	return left.filter((item) => !other.has(item));
}

/** Refuses any schema this conversion was not written for, before it changes anything. */
async function assertDjangoState(run: Run): Promise<void> {
	const applied = z
		.array(z.object({ app: z.string(), name: z.string() }))
		.parse(await run(sql`SELECT app::text AS app, name::text AS name FROM django_migrations`))
		.map((row) => `${row.app}.${row.name}`);
	const expected = Object.entries(DJANGO_MIGRATIONS).flatMap(([app, list]) => list.map((name) => `${app}.${name}`));
	const missing = difference(expected, applied);
	const unexpected = difference(applied, expected);
	if (missing.length > 0 || unexpected.length > 0) {
		const parts = [
			missing.length > 0 ? `missing ${listed(missing)}` : "",
			unexpected.length > 0 ? `unexpected ${listed(unexpected)}` : "",
		].filter(Boolean);
		throw new StartupRefusedError(
			`django_migrations is not at the Django migrations this conversion was written for (${parts.join("; ")})`,
		);
	}
	const tables = await publicTables(run);
	const extra = difference(tables, DJANGO_TABLES);
	const absent = difference(DJANGO_TABLES, tables);
	if (extra.length > 0 || absent.length > 0) {
		const parts = [
			extra.length > 0 ? `unexpected ${listed(extra)}` : "",
			absent.length > 0 ? `missing ${listed(absent)}` : "",
		].filter(Boolean);
		throw new StartupRefusedError(`the Django schema has other tables than expected (${parts.join("; ")})`);
	}
}

/** P3: an identity of another issuer would silently stop matching its account; the runbook decides instead. */
async function assertIssuer(run: Run, issuer: string): Promise<void> {
	const others = names(
		await run(
			sql`SELECT DISTINCT issuer::text AS name FROM user_federatedidentity WHERE issuer <> ${issuer} ORDER BY 1`,
		),
	);
	if (others.length > 0) {
		const configured = issuer === "" ? "APP_OIDC_ISSUER is not set" : `APP_OIDC_ISSUER is ${issuer}`;
		throw new StartupRefusedError(
			`federated identities of another issuer exist (${listed(others)}); ${configured}. Decide per the cutover runbook before converting`,
		);
	}
}

/**
 * Better Auth refuses to key an account by "null", "undefined" or a blank subject (oauth2/account-key.mjs), which
 * Django accepted; such an identity could never sign in again. The runbook decides instead (like P3).
 */
export function unusableSubject(subject: string): boolean {
	return subject === "null" || subject === "undefined" || subject.trim().length === 0;
}

async function assertSubjects(run: Run): Promise<void> {
	const rows = z
		.array(z.object({ account: z.coerce.number(), subject: z.string() }))
		.parse(await run(sql`SELECT account_id AS account, subject FROM user_federatedidentity ORDER BY account_id`));
	const accounts = rows.filter((row) => unusableSubject(row.subject)).map((row) => String(row.account));
	if (accounts.length > 0) {
		throw new StartupRefusedError(
			`federated identities of accounts ${listed(accounts)} have a subject the new server cannot key ("null", ` +
				`"undefined" or blank); they could not sign in again. Decide per the cutover runbook before converting`,
		);
	}
}

const jobArgs = z.object({
	task_name: z.string(),
	args: z.array(z.unknown()),
	kwargs: z.record(z.string(), z.unknown()),
});

// Django's interruption rules (backend/task/jobs.py recover_stalled_jobs, ported in shared/jobs/recovery.ts): the
// worker is stopped for the cutover, so a job still marked doing lost its worker.
const TERMINAL: ReadonlySet<string> = new Set(["SUCCESS", "FAILURE", "REVOKED"]);
const DOWNLOAD_TASK = "download_pending";
const MAX_DOWNLOAD_INTERRUPTIONS = 5;

/** What becomes of a job's task_run row; replay moves the job's arguments into task_run.payload. */
type Decision = {
	status: "PENDING" | "FAILURE";
	interruptions: number;
	result: string | null;
	replay: boolean;
	/** The job has no task_run row yet. */
	created: boolean;
};

type OutstandingJob = { id: string; status: string; taskName: string; note: string; decision?: Decision };

function decide(
	status: string,
	taskName: string,
	state: { status: string; interruptions: number } | null,
): Pick<OutstandingJob, "note" | "decision"> {
	const created = state === null;
	const interruptions = state?.interruptions ?? 0;
	// Django marks the run done before Procrastinate hears of it; a worker lost in between leaves it doing.
	if (state !== null && TERMINAL.has(state.status)) {
		return { note: `already ended ${state.status} and is not replayed` };
	}
	if (status === "todo") {
		return {
			note: "moves into task_run.payload",
			decision: { status: "PENDING", interruptions, result: null, replay: true, created },
		};
	}
	if (taskName === DOWNLOAD_TASK && interruptions + 1 <= MAX_DOWNLOAD_INTERRUPTIONS) {
		return {
			note: `was interrupted (${interruptions + 1} of ${MAX_DOWNLOAD_INTERRUPTIONS} times) and moves into task_run.payload`,
			decision: { status: "PENDING", interruptions: interruptions + 1, result: null, replay: true, created },
		};
	}
	const counted = taskName === DOWNLOAD_TASK ? interruptions + 1 : interruptions;
	const result =
		taskName === DOWNLOAD_TASK
			? `Worker interrupted ${counted} times; explicit retry required`
			: "Worker interrupted; explicit retry required";
	return {
		note: `was interrupted and ends FAILURE: ${result}`,
		decision: { status: "FAILURE", interruptions: counted, result, replay: false, created },
	};
}

/**
 * Outstanding Procrastinate jobs: allowlisted tasks move into task_run.payload by Django's interruption rules, the
 * worker's own jobs end, anything else refuses the conversion. The arguments are only validated here; the database
 * copies them, so no JSON number loses precision on the way through JavaScript.
 */
async function outstandingJobs(run: Run): Promise<OutstandingJob[]> {
	const rows = z
		.array(
			z.object({
				id: z.string(),
				task_name: z.string(),
				status: z.string(),
				args: z.unknown(),
				state: z.string().nullable(),
				interruptions: z.number().nullable(),
			}),
		)
		.parse(
			await run(sql`SELECT j.id::text AS id, j.task_name::text AS task_name, j.status::text AS status, j.args,
					s.status::text AS state, s.interruptions::integer AS interruptions
				FROM procrastinate_jobs j LEFT JOIN task_jobstate s ON s.task_id = j.id::text
				WHERE j.status IN ('todo', 'doing') ORDER BY j.id`),
		);
	const unknown: string[] = [];
	const jobs = rows.map((row): OutstandingJob => {
		if (row.task_name === "task.execute") {
			const parsed = jobArgs.safeParse(row.args);
			if (parsed.success && ALLOWED_TASKS.has(parsed.data.task_name)) {
				const state = row.state === null ? null : { status: row.state, interruptions: row.interruptions ?? 0 };
				const taskName = parsed.data.task_name;
				return { id: row.id, status: row.status, taskName, ...decide(row.status, taskName, state) };
			}
			unknown.push(`${row.id} (task.execute ${parsed.success ? parsed.data.task_name : "with unreadable arguments"})`);
		} else if (!MAINTENANCE_JOBS.has(row.task_name)) {
			unknown.push(`${row.id} (${row.task_name})`);
		}
		return {
			id: row.id,
			status: row.status,
			taskName: row.task_name,
			note: "is dropped: the new worker runs its own maintenance",
		};
	});
	if (unknown.length > 0) {
		throw new StartupRefusedError(
			`outstanding Procrastinate jobs of unknown tasks (${listed(unknown)}); drain the queue before converting`,
		);
	}
	return jobs;
}

/** The columns of every carried table: a column the projection omits would be dropped, a missing one never filled. */
async function assertColumns(run: Run): Promise<void> {
	const found = z
		.array(z.object({ name: z.string() }))
		.parse(
			await run(sql`SELECT format('%s.%s %s%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod),
					CASE WHEN a.attnotnull THEN ' not null' ELSE '' END) AS name
				FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
				WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped
					AND c.relname IN (SELECT jsonb_array_elements_text(${JSON.stringify(Object.keys(DJANGO_COLUMNS))}::jsonb))
				ORDER BY c.relname, a.attnum`),
		)
		.map((row) => row.name);
	const expected = Object.entries(DJANGO_COLUMNS).flatMap(([table, columns]) =>
		columns.map((column) => `${table}.${column}`),
	);
	const unexpected = difference(found, expected);
	const missing = difference(expected, found);
	if (unexpected.length > 0 || missing.length > 0) {
		const parts = [
			unexpected.length > 0 ? `unexpected ${listed(unexpected)}` : "",
			missing.length > 0 ? `missing ${listed(missing)}` : "",
		].filter(Boolean);
		throw new StartupRefusedError(`the Django tables have other columns than expected (${parts.join("; ")})`);
	}
}

/** The value nextval would return next. */
async function nextValue(run: Run, sequence: string): Promise<bigint> {
	const [row] = await run(sql`SELECT last_value::text AS last_value, is_called FROM ${sql.identifier(sequence)}`);
	const { last_value, is_called } = z.object({ last_value: z.string(), is_called: z.boolean() }).parse(row);
	return BigInt(last_value) + (is_called ? 1n : 0n);
}

async function restart(run: Run, table: string, column: string, next: bigint): Promise<void> {
	// ALTER ... RESTART is transactional, unlike setval and nextval; DDL takes no parameters, next is a bigint.
	await run(
		sql`ALTER TABLE ${sql.identifier(table)} ALTER COLUMN ${sql.identifier(column)} RESTART WITH ${sql.raw(next.toString())}`,
	);
}

async function convert(run: Run, { oidcIssuer, log }: ConversionOptions): Promise<void> {
	const plan = baseline();
	// Fences Django's writers before the first inspection: nothing changes between what is checked, counted and
	// copied. EXCLUSIVE still lets readers through; the DDL below upgrades the locks.
	const sources = await publicTables(run);
	await run(
		sql`LOCK TABLE ${sql.join(
			sources.map((table) => sql.identifier(table)),
			sql`, `,
		)} IN EXCLUSIVE MODE`,
	);
	await assertDjangoState(run);
	await assertColumns(run);
	await assertIssuer(run, oidcIssuer);
	await assertSubjects(run);
	const jobs = await outstandingJobs(run);

	const before = new Map<string, number>();
	for (const table of DJANGO_TABLES) before.set(table, await count(run, table));
	const decisions = jobs.flatMap(({ id, decision }) => (decision ? [{ id, ...decision }] : []));
	const newTaskRuns = decisions.filter((decision) => decision.created).length;
	const [accounts] = await run(sql`SELECT
		count(*) FILTER (WHERE password <> '' AND password NOT LIKE '!%')::text AS credentials FROM user_account`);
	const credentials = Number(z.object({ credentials: z.string() }).parse(accounts).credentials);

	log("django conversion: row counts before");
	for (const [table, rows] of before) log(`  ${table}: ${rows}`);
	for (const job of jobs) log(`  outstanding job ${job.id} ${job.taskName} (${job.status}) ${job.note}`);

	// Django's foreign keys are deferrable without delete actions; the baseline's replace them at the end.
	const foreignKeys = z.array(z.object({ table: z.string(), name: z.string() })).parse(
		await run(sql`SELECT c.relname::text AS table, k.conname::text AS name FROM pg_constraint k
				JOIN pg_class c ON c.oid = k.conrelid
				WHERE k.contype = 'f' AND k.connamespace = 'public'::regnamespace ORDER BY 1, 2`),
	);
	for (const { table, name } of foreignKeys) {
		await run(sql`ALTER TABLE ${sql.identifier(table)} DROP CONSTRAINT ${sql.identifier(name)}`);
	}

	for (const [django, target] of RENAMED_TABLES) {
		await run(sql`ALTER TABLE ${sql.identifier(django)} RENAME TO ${sql.identifier(target)}`);
	}
	for (const [table, django, target] of RENAMED_COLUMNS) {
		await run(
			sql`ALTER TABLE ${sql.identifier(table)} RENAME COLUMN ${sql.identifier(django)} TO ${sql.identifier(target)}`,
		);
	}
	for (const [django, target] of RENAMED_INDEXES) {
		await run(sql`ALTER INDEX ${sql.identifier(django)} RENAME TO ${sql.identifier(target)}`);
	}
	for (const [table, django, target] of RENAMED_CHECKS) {
		await run(
			sql`ALTER TABLE ${sql.identifier(table)} RENAME CONSTRAINT ${sql.identifier(django)} TO ${sql.identifier(target)}`,
		);
	}

	await run(sql`ALTER TABLE task_run ADD COLUMN payload jsonb`);
	// Set-based and inside PostgreSQL: the job's arguments are copied as jsonb, never parsed and serialised again.
	const decided = sql`jsonb_to_recordset(${JSON.stringify(decisions)}::jsonb)
		AS d(id bigint, status text, interruptions smallint, result text, replay boolean)`;
	await run(sql`UPDATE task_run t SET status = d.status, interruptions = d.interruptions,
			payload = CASE WHEN d.replay THEN j.args END,
			result = CASE WHEN d.replay THEN t.result ELSE d.result END,
			date_done = CASE WHEN d.replay THEN t.date_done ELSE now() END
		FROM ${decided} JOIN procrastinate_jobs j ON j.id = d.id
		WHERE t.task_id = d.id::text`);
	// Explicit IDs above the highest row: nextval would draw a value that a rollback cannot return. The identity
	// sequence moves past them below.
	await run(sql`INSERT INTO task_run (id, task_id, name, status, interruptions, payload, result, date_done)
		SELECT m.base + row_number() OVER (ORDER BY d.id), d.id::text, j.args ->> 'task_name', d.status, d.interruptions,
			CASE WHEN d.replay THEN j.args END, d.result, CASE WHEN d.replay THEN NULL ELSE now() END
		FROM ${decided} JOIN procrastinate_jobs j ON j.id = d.id
		CROSS JOIN (SELECT coalesce(max(id), 0) AS base FROM task_run) m
		WHERE NOT EXISTS (SELECT 1 FROM task_run t WHERE t.task_id = d.id::text)`);

	for (const statement of plan.createdTables) await run(sql.raw(statement));
	await run(sql`INSERT INTO app_user (id, name, email, email_verified, image, created_at, updated_at, username,
			display_username, is_staff, is_superuser, last_login)
		SELECT id, name, 'user-' || id || '@accounts.invalid', false, NULL, now(), now(), name, name, is_staff,
			is_superuser, last_login
		FROM user_account ORDER BY id`);
	// The next account gets the ID Django would have given it, or a later one if a row already holds it (below).
	await restart(run, "app_user", "id", await nextValue(run, "user_account_id_seq"));
	// Django hashes are copied verbatim; password authentication verifies them. Unusable ones ("!" prefix) sign in only through OIDC.
	await run(sql`INSERT INTO auth_account (account_id, provider_id, user_id, password, created_at, updated_at)
		SELECT id::text, 'credential', id, password, now(), now() FROM user_account
		WHERE password <> '' AND password NOT LIKE '!%' ORDER BY user_account.id`);
	await run(sql`INSERT INTO auth_account (account_id, provider_id, user_id, created_at, updated_at)
		SELECT subject, ${oidcProviderId(oidcIssuer)}, account_id, now(), now() FROM user_federatedidentity ORDER BY id`);

	// Procrastinate's triggers use its functions and its functions use its tables' row types: triggers go first.
	const triggers = z.array(z.object({ table: z.string(), name: z.string() })).parse(
		await run(sql`SELECT c.relname::text AS table, t.tgname::text AS name FROM pg_trigger t
				JOIN pg_class c ON c.oid = t.tgrelid
				WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace ORDER BY 1, 2`),
	);
	for (const { table, name } of triggers) {
		if (!table.startsWith("procrastinate_")) throw new Error(`unexpected trigger ${name} on ${table}`);
		await run(sql`DROP TRIGGER ${sql.identifier(name)} ON ${sql.identifier(table)}`);
	}
	const functions = names(
		await run(sql`SELECT p.oid::regprocedure::text AS name FROM pg_proc p
			WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'procrastinate\\_%'
			AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
			ORDER BY 1`),
	);
	for (const name of functions) await run(sql`DROP FUNCTION ${sql.raw(name)}`);
	for (const table of [...TRANSFORMED_TABLES, ...DROPPED_TABLES.map(([name]) => name)]) {
		await run(sql`DROP TABLE ${sql.identifier(table)}`);
	}
	for (const type of PROCRASTINATE_TYPES) await run(sql`DROP TYPE ${sql.identifier(type)}`);

	for (const statement of plan.foreignKeys) await run(sql.raw(statement));

	// Identity sequences and PostgreSQL 18's named NOT NULL constraints follow the table and column names.
	const sequences = z.array(z.object({ sequence: z.string(), target: z.string() })).parse(
		await run(sql`SELECT s.relname::text AS sequence, format('%s_%s_seq', t.relname, a.attname) AS target
				FROM pg_depend d
				JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
				JOIN pg_class t ON t.oid = d.refobjid
				JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
				WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'i'
					AND t.relnamespace = 'public'::regnamespace AND s.relname <> format('%s_%s_seq', t.relname, a.attname)
				ORDER BY 1`),
	);
	for (const { sequence, target } of sequences) {
		await run(sql`ALTER SEQUENCE ${sql.identifier(sequence)} RENAME TO ${sql.identifier(target)}`);
	}
	// A Django row inserted with an explicit ID leaves its sequence behind: continue every identity past its rows and
	// keep positions that are already ahead.
	const identities = z.array(z.object({ table: z.string(), column: z.string(), sequence: z.string() })).parse(
		await run(sql`SELECT t.relname::text AS table, a.attname::text AS column, s.relname::text AS sequence
				FROM pg_depend d
				JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
				JOIN pg_class t ON t.oid = d.refobjid
				JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
				WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'i'
					AND t.relnamespace = 'public'::regnamespace
				ORDER BY 1`),
	);
	for (const { table, column, sequence } of identities) {
		const [row] = await run(
			sql`SELECT coalesce(max(${sql.identifier(column)}), 0)::text AS highest FROM ${sql.identifier(table)}`,
		);
		const highest = BigInt(z.object({ highest: z.string() }).parse(row).highest);
		if (highest >= (await nextValue(run, sequence))) await restart(run, table, column, highest + 1n);
	}

	const notNull = z.array(z.object({ table: z.string(), name: z.string(), target: z.string() })).parse(
		await run(sql`SELECT c.relname::text AS table, k.conname::text AS name,
					format('%s_%s_not_null', c.relname, a.attname) AS target
				FROM pg_constraint k
				JOIN pg_class c ON c.oid = k.conrelid
				JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
				WHERE k.contype = 'n' AND k.connamespace = 'public'::regnamespace
					AND k.conname <> format('%s_%s_not_null', c.relname, a.attname)
				ORDER BY 1, 2`),
	);
	for (const { table, name, target } of notNull) {
		await run(
			sql`ALTER TABLE ${sql.identifier(table)} RENAME CONSTRAINT ${sql.identifier(name)} TO ${sql.identifier(target)}`,
		);
	}

	// The same journal drizzle-kit's migrator keeps; the conversion produced exactly the baseline.
	await run(sql`CREATE TABLE IF NOT EXISTS "public".${sql.identifier(JOURNAL)} (
		id SERIAL PRIMARY KEY,
		hash text NOT NULL,
		created_at bigint
	)`);
	await run(sql`INSERT INTO "public".${sql.identifier(JOURNAL)} ("hash", "created_at")
		VALUES (${plan.migration.hash}, ${plan.migration.folderMillis})`);

	const tables = await publicTables(run);
	const expectedTables = [...plan.tables, JOURNAL].sort();
	if (tables.join() !== expectedTables.join()) {
		throw new Error(
			`the converted schema has other tables than the baseline (unexpected: ${listed(difference(tables, expectedTables))}; missing: ${listed(difference(expectedTables, tables))})`,
		);
	}

	const after = new Map<string, number>();
	for (const table of plan.tables) after.set(table, await count(run, table));
	const expected = new Map<string, number>(
		RENAMED_TABLES.map(([django, target]) => [target, before.get(django) ?? Number.NaN]),
	);
	expected.set("task_run", (before.get("task_jobstate") ?? Number.NaN) + newTaskRuns);
	expected.set("app_user", before.get("user_account") ?? Number.NaN);
	expected.set("auth_account", credentials + (before.get("user_federatedidentity") ?? Number.NaN));
	expected.set("auth_session", 0);
	expected.set("auth_verification", 0);
	const mismatches = plan.tables.filter((table) => after.get(table) !== expected.get(table));
	if (mismatches.length > 0) {
		throw new Error(
			`row counts after the conversion do not add up: ${mismatches.map((table) => `${table} ${after.get(table)} (expected ${expected.get(table)})`).join(", ")}`,
		);
	}

	log("django conversion: row counts after");
	for (const [table, rows] of after) log(`  ${table}: ${rows}`);
	log("django conversion: dropped on purpose");
	for (const [table, reason] of DROPPED_TABLES) log(`  ${table}: ${before.get(table)} rows, ${reason}`);
	const finished = (before.get("procrastinate_jobs") ?? 0) - jobs.length;
	log(`  procrastinate_jobs: ${finished} finished jobs, Procrastinate is replaced by pg-boss`);
	log(
		`  user_account.password: ${(before.get("user_account") ?? 0) - credentials} unusable hashes get no credential row`,
	);
}

/**
 * The startup hook for a Django database. It runs inside the startup transaction, which holds the lock, and ends
 * by applying the migrations after the baseline (0001_safe_integers bounds number-mode bigints: a value beyond
 * ±(2^53 − 1) stops the conversion like any other failure).
 */
export function createDjangoConversion(options: ConversionOptions): ConvertDjango {
	return async (tx: Executor) => {
		await convert(tx.rows, options);
		await applyMigrations(tx);
	};
}
