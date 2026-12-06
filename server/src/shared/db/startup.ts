import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { z } from "zod";
import { type Database, type Executor, MIGRATIONS } from "./client.ts";

/**
 * What the startup step finds before it runs any DDL.
 * - rewrite: the Drizzle journal records applied migrations and no Django table is left; pending ones are applied.
 * - empty: public holds no table (or only a journal without rows); the baseline is applied.
 * - django: django_migrations without a journal; the in-place conversion runs.
 * - refuse: anything else; the server names the state and never guesses.
 */
export type DatabaseState =
	| { kind: "rewrite" }
	| { kind: "empty" }
	| { kind: "django" }
	| { kind: "refuse"; reason: string };

export type StartupResult = { state: "rewrite" | "empty" | "django" };

/**
 * Converts a Django database inside the startup transaction, which holds the lock; it writes the journal rows
 * (applyMigrations) in the same transaction. Provided by the database migration.
 */
export type ConvertDjango = (tx: Executor) => Promise<void>;

export class StartupRefusedError extends Error {
	constructor(reason: string) {
		super(`refusing to migrate the database: ${reason}`);
		this.name = "StartupRefusedError";
	}
}

// One key for every container of this application; concurrent starts wait instead of racing.
export const STARTUP_LOCK = "youtube-archivar:startup-migrations";
const LOCK = sql`hashtextextended(${STARTUP_LOCK}, 0)`;
const JOURNAL = "__drizzle_migrations";
const LISTED = 5;

// Every table of the Django schema (the mapping's source tables). Beside a journal one means a partial restore.
const DJANGO_TABLES: ReadonlySet<string> = new Set([
	"appsettings_applicationsettings",
	"auth_group",
	"auth_group_permissions",
	"auth_permission",
	"authtoken_token",
	"channel_channel",
	"channel_channelfollow",
	"channel_channelrequest",
	"channel_channelrequest_requesters",
	"common_queueentry",
	"common_runtimequeuestate",
	"common_runtimevalue",
	"django_admin_log",
	"django_content_type",
	"django_migrations",
	"django_session",
	"download_download",
	"playlist_playlist",
	"playlist_playlistentry",
	"procrastinate_events",
	"procrastinate_jobs",
	"procrastinate_periodic_defers",
	"procrastinate_workers",
	"task_customperiodictask",
	"task_jobstate",
	"task_notificationurl",
	"user_account",
	"user_account_groups",
	"user_account_user_permissions",
	"user_federatedidentity",
	"user_oidctransaction",
	"user_usersettings",
	"video_subtitlefragment",
	"video_video",
	"video_videowatch",
]);

const stateRow = z.object({
	journal: z.boolean(),
	django: z.boolean(),
	trgm: z.boolean(),
	tables: z.array(z.string()),
});
const countRow = z.object({ count: z.coerce.number() });

function listed(names: readonly string[]): string {
	const more = names.length > LISTED ? ` and ${names.length - LISTED} more` : "";
	return `${names.slice(0, LISTED).join(", ")}${more}`;
}

export async function detectState(tx: Executor): Promise<DatabaseState> {
	const row = stateRow.parse(
		(
			await tx.rows(sql`
				SELECT
					to_regclass(${`public.${JOURNAL}`}) IS NOT NULL AS journal,
					to_regclass('public.django_migrations') IS NOT NULL AS django,
					EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS trgm,
					coalesce(
						(SELECT array_agg(c.relname::text ORDER BY c.relname)
						FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
						WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')),
						'{}'
					) AS tables
			`)
		)[0],
	);
	const others = row.tables.filter((name) => name !== JOURNAL);
	let state: DatabaseState;
	if (row.journal && row.django) {
		state = { kind: "refuse", reason: `both the Drizzle journal (${JOURNAL}) and django_migrations exist` };
	} else if (row.journal) {
		const applied = countRow.parse(
			(await tx.rows(sql`SELECT count(*) AS count FROM ${sql.identifier("public")}.${sql.identifier(JOURNAL)}`))[0],
		).count;
		const leftovers = others.filter((name) => DJANGO_TABLES.has(name));
		if (leftovers.length > 0) {
			state = {
				kind: "refuse",
				reason: `the Drizzle journal exists beside Django tables (${listed(leftovers)}), as after a partial restore`,
			};
		} else if (applied > 0) {
			state = { kind: "rewrite" };
		} else if (others.length === 0) {
			// A journal without rows is what an interrupted drizzle-kit migrate leaves; nothing was applied.
			state = { kind: "empty" };
		} else {
			state = {
				kind: "refuse",
				reason: `the Drizzle journal records no migration but schema public holds tables (${listed(others)})`,
			};
		}
	} else if (row.django) {
		state = { kind: "django" };
	} else if (row.tables.length === 0) {
		state = { kind: "empty" };
	} else {
		state = {
			kind: "refuse",
			reason: `schema public holds tables (${listed(row.tables)}) but neither the Drizzle journal nor django_migrations`,
		};
	}
	if (state.kind !== "refuse" && !row.trgm) {
		return {
			kind: "refuse",
			reason:
				"extension pg_trgm is missing; the database administrator installs it (docker_assets/postgres-init/10-app-role.sh)",
		};
	}
	return state;
}

/**
 * Applies pending migrations inside the caller's transaction, with drizzle-kit's journal layout and rule
 * (a migration is pending when its folderMillis is newer than the last journaled created_at), so
 * drizzle-kit migrate and this step read each other's journal.
 */
export async function applyMigrations(tx: Executor): Promise<number> {
	const journal = sql`${sql.identifier(MIGRATIONS.migrationsSchema)}.${sql.identifier(MIGRATIONS.migrationsTable)}`;
	await tx.rows(
		sql`CREATE TABLE IF NOT EXISTS ${journal} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
	);
	const [last] = z
		.array(z.object({ created_at: z.coerce.number().nullable() }))
		.parse(await tx.rows(sql`SELECT created_at FROM ${journal} ORDER BY created_at DESC LIMIT 1`));
	let applied = 0;
	for (const migration of readMigrationFiles(MIGRATIONS)) {
		if (last?.created_at != null && last.created_at >= migration.folderMillis) continue;
		for (const statement of migration.sql) await tx.rows(sql.raw(statement));
		await tx.rows(sql`INSERT INTO ${journal} (hash, created_at) VALUES (${migration.hash}, ${migration.folderMillis})`);
		applied++;
	}
	return applied;
}

const noConversion: ConvertDjango = async () => {
	throw new StartupRefusedError("found a Django database, and this build cannot convert it yet");
};

/**
 * Brings the database to the current schema in one transaction holding a transaction-scoped advisory lock:
 * a second container waits and then finds the journal, and a lost session rolls back everything,
 * journal included, instead of continuing without the lock.
 */
export function migrateAtStartup(
	database: Database,
	{ convertDjango = noConversion }: { convertDjango?: ConvertDjango } = {},
): Promise<StartupResult> {
	return database.transaction(async (tx) => {
		await tx.rows(sql`SELECT pg_advisory_xact_lock(${LOCK})`);
		const state = await detectState(tx);
		switch (state.kind) {
			case "refuse":
				throw new StartupRefusedError(state.reason);
			case "django":
				await convertDjango(tx);
				break;
			case "rewrite":
			case "empty":
				await applyMigrations(tx);
				break;
		}
		return { state: state.kind };
	});
}
