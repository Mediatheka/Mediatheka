import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/client.ts";

// The part of Django's RuntimeStore (backend/common/src/runtime.py) the job runner needs: expiring JSON messages
// in runtime_value. The value column holds JSON text, as Django writes it.

/** Stores a message under key; it expires after expireSeconds (RuntimeStore.set_message with expire). */
export async function setMessage(
	executor: Executor,
	key: string,
	message: Record<string, unknown>,
	expireSeconds: number,
): Promise<void> {
	await executor.rows(sql`
		INSERT INTO runtime_value (key, value, expires_at)
		VALUES (${key}, ${JSON.stringify(message)}, now() + make_interval(secs => ${expireSeconds}))
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
	`);
}

/** Unexpired messages whose key starts with prefix, ordered by key (RuntimeStore.list_items). */
export async function listMessages(executor: Executor, prefix: string): Promise<unknown[]> {
	const rows = z.array(z.object({ value: z.string() })).parse(
		await executor.rows(sql`
			SELECT value FROM runtime_value
			WHERE starts_with(key, ${prefix}) AND (expires_at IS NULL OR expires_at > now())
			ORDER BY key
		`),
	);
	return rows.map((row) => (row.value ? JSON.parse(row.value) : {}));
}
