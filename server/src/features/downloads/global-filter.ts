import { sql } from "drizzle-orm";
import type { Executor } from "../../shared/db/client.ts";

/** The stored JSON path of the global title filter, for statements that must see it under their own lock. */
export const GLOBAL_TITLE_FILTER = sql`sections -> 'downloads' ->> 'title_filter'`;

/** The title filter of the application settings, which applies to every channel; empty when none is set. */
export async function globalTitleFilter(executor: Executor): Promise<string> {
	const [row] = await executor.rows(sql`SELECT ${GLOBAL_TITLE_FILTER} AS pattern FROM app_settings WHERE id = 1`);
	return typeof row?.pattern === "string" ? row.pattern : "";
}
