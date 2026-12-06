import { sql } from "drizzle-orm";
import { type AnyPgColumn, check } from "drizzle-orm/pg-core";

/**
 * bigint columns are read in Drizzle's number mode, so the API keeps Django's JSON numbers. A value beyond
 * ±(2^53 − 1) would come back rounded, and the JSON clients could not hold it either; this check makes
 * PostgreSQL refuse it instead. Foreign keys need none: they can only hold a checked key.
 */
export function safeInteger(table: string, column: AnyPgColumn) {
	const bound = String(Number.MAX_SAFE_INTEGER);
	return check(
		`${table}_${column.name}_safe_integer`,
		sql`${column} BETWEEN ${sql.raw(`-${bound}`)} AND ${sql.raw(bound)}`,
	);
}
