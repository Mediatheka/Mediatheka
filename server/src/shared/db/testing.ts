import { sql } from "drizzle-orm";
import postgres from "postgres";
import { z } from "zod";
import type { Database, PostgresSettings } from "./client.ts";

// A PostgreSQL database the tests may empty carries both: no production or Django database matches.
export const DISPOSABLE_NAME = /^disposable_/;
export const DISPOSABLE_COMMENT = "youtube-archivar disposable test database";

export function isDisposable({ name, comment }: { name: string; comment: string | null }): boolean {
	return DISPOSABLE_NAME.test(name) && comment === DISPOSABLE_COMMENT;
}

/** Throws unless the database is marked disposable; an in-memory PGlite created by the test always is. */
export async function assertDisposable(database: Database): Promise<void> {
	if (database.kind === "pglite") return;
	const target = z.object({ name: z.string(), comment: z.string().nullable() }).parse(
		(
			await database.rows(sql`
				SELECT datname AS name, shobj_description(oid, 'pg_database') AS comment
				FROM pg_database WHERE datname = current_database()
			`)
		)[0],
	);
	if (!isDisposable(target)) {
		throw new Error(
			`refusing to empty database "${target.name}": tests only empty a database named disposable_… ` +
				`whose comment is "${DISPOSABLE_COMMENT}"`,
		);
	}
}

/** Connection settings of a postgres:// URL such as SERVER_TEST_POSTGRES_URL. */
export function postgresSettingsFromUrl(url: string): PostgresSettings {
	const parsed = new URL(url);
	return {
		POSTGRES_HOST: parsed.hostname,
		POSTGRES_PORT: Number(parsed.port || 5432),
		POSTGRES_DB: decodeURIComponent(parsed.pathname.slice(1)),
		POSTGRES_USER: decodeURIComponent(parsed.username),
		POSTGRES_PASSWORD: decodeURIComponent(parsed.password),
	};
}

/**
 * Test files run in parallel; those that empty the one PostgreSQL test database take turns through this session
 * advisory lock. Resolves once the lock is held; the returned function releases it.
 */
export async function holdTestDatabase(settings: PostgresSettings): Promise<() => Promise<void>> {
	const client = postgres({
		host: settings.POSTGRES_HOST,
		port: settings.POSTGRES_PORT,
		database: settings.POSTGRES_DB,
		username: settings.POSTGRES_USER,
		password: settings.POSTGRES_PASSWORD,
		max: 1,
	});
	// Polls instead of waiting in the lock queue: startup.test.ts terminates the session that waits for an
	// advisory lock, and must find its own.
	for (;;) {
		const [row] = await client`SELECT pg_try_advisory_lock(hashtext('youtube-archivar:test-database')) AS held`;
		if (row?.held === true) return () => client.end();
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}

/**
 * Returns a disposable database to empty: drops what the role owns in public and pg-boss's schema.
 * pg_trgm belongs to the administrator and stays, as in production.
 */
export async function resetDatabase(database: Database): Promise<void> {
	await assertDisposable(database);
	await database.rows(sql`
		DO $$
		DECLARE r record;
		BEGIN
			FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) = current_user
			LOOP
				EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.relname);
			END LOOP;
		END $$
	`);
	await database.rows(sql`DROP SCHEMA IF EXISTS pgboss CASCADE`);
}
