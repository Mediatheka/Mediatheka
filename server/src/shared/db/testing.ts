import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./client.ts";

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
