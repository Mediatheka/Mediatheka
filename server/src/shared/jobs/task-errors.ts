import { sql } from "drizzle-orm";

// Open task errors, shared by the task API and the history cleanup.

/**
 * Where a finished run sits in its task's history: by date_done, then id. A run without date_done (only rows from
 * before the rewrite can lack it) counts as older than every dated run. Listing, clearing and dismissal all use it.
 */
export const runPosition = (alias: string) =>
	sql.raw(`(coalesce(${alias}.date_done, '-infinity'::timestamptz), ${alias}.id)`);

/** Newest first, in the order of runPosition. */
export const NEWEST_FIRST = sql.raw(`coalesce(date_done, '-infinity'::timestamptz) DESC, id DESC`);

/** Whether the failure f is cleared: the same task succeeded after it. */
export const clearedBySuccess = (alias: string) => sql`
	EXISTS (
		SELECT 1 FROM task_run s
		WHERE s.name = ${sql.raw(alias)}.name AND s.status = 'SUCCESS' AND ${runPosition("s")} > ${runPosition(alias)}
	)
`;

/**
 * The ids of the open errors: per task, its newest failure that no administrator dismissed and no later success
 * cleared. One row per task keeps a task that fails every hour to one row.
 */
export const OPEN_ERROR_IDS = sql`
	SELECT DISTINCT ON (f.name) f.id FROM task_run f
	WHERE f.status = 'FAILURE' AND f.acknowledged_at IS NULL
		AND NOT ${clearedBySuccess("f")}
	ORDER BY f.name, coalesce(f.date_done, '-infinity'::timestamptz) DESC, f.id DESC
`;
