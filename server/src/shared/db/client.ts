import { fileURLToPath } from "node:url";
import type { SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Env } from "../lib/env.ts";
import * as schema from "./schema/index.ts";

export { schema };

export type AppDatabase = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Runs statements on one connection (the database, or one transaction of it). */
export type Executor = {
	readonly db: AppDatabase;
	/** Raw rows of a statement, independent of the driver's result shape; callers narrow them with Zod. */
	rows(statement: SQL): Promise<Record<string, unknown>[]>;
};

/** A connected database: the Drizzle client plus the few driver-specific operations the shared layer needs. */
export type Database = Executor & {
	readonly kind: "postgres" | "pglite";
	/** One transaction on one session; it rolls back, and the promise rejects, if that session is lost. */
	transaction<T>(work: (tx: Executor) => Promise<T>): Promise<T>;
	close(): Promise<void>;
};

// The restricted role cannot create the default "drizzle" schema it does not need (rewrite record).
export const MIGRATIONS = {
	migrationsFolder: fileURLToPath(new URL("./migrations", import.meta.url)),
	migrationsSchema: "public",
	migrationsTable: "__drizzle_migrations",
} as const;

export type PostgresSettings = Pick<
	Env,
	"POSTGRES_HOST" | "POSTGRES_PORT" | "POSTGRES_DB" | "POSTGRES_USER" | "POSTGRES_PASSWORD"
>;

/** Connects with the application role. */
export function connectPostgres(settings: PostgresSettings, options: { max?: number } = {}): Database {
	const client = postgres({
		host: settings.POSTGRES_HOST,
		port: settings.POSTGRES_PORT,
		database: settings.POSTGRES_DB,
		username: settings.POSTGRES_USER,
		password: settings.POSTGRES_PASSWORD,
		max: options.max ?? 10,
		// "already exists, skipping" notices of the journal setup on every start are not news.
		onnotice: () => {},
	});
	const db = drizzle(client, { schema });
	type Target = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
	const executor = (target: Target): Executor => ({
		db: target,
		rows: async (statement) => [...(await target.execute(statement))],
	});
	return {
		...executor(db),
		kind: "postgres",
		// postgres-js runs a transaction on a leased connection and rejects every query once it closes.
		transaction: (work) => db.transaction((tx) => work(executor(tx))),
		close: () => client.end(),
	};
}
