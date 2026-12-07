import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/client.ts";

// Django's RuntimeStore (backend/common/src/runtime.py) as the job runner and playback progress need it: JSON
// messages in runtime_value, optionally expiring. The value column holds JSON text, as Django writes it.

/** Stores a message under key; it expires after expireSeconds, or never with null (RuntimeStore.set_message). */
export async function setMessage(
	executor: Executor,
	key: string,
	message: Record<string, unknown>,
	expireSeconds: number | null,
): Promise<void> {
	await executor.rows(sql`
		INSERT INTO runtime_value (key, value, expires_at)
		VALUES (${key}, ${JSON.stringify(message)}, CASE WHEN ${expireSeconds}::float8 IS NULL THEN NULL
			ELSE now() + make_interval(secs => ${expireSeconds}::float8) END)
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
	`);
}

/**
 * Stores a plain string under key, as RuntimeStore.set_message does for a str (no JSON); it expires after
 * expireSeconds, or never with null.
 */
export async function setText(
	executor: Executor,
	key: string,
	text: string,
	expireSeconds: number | null,
): Promise<void> {
	await executor.rows(sql`
		INSERT INTO runtime_value (key, value, expires_at)
		VALUES (${key}, ${text}, CASE WHEN ${expireSeconds}::float8 IS NULL THEN NULL
			ELSE now() + make_interval(secs => ${expireSeconds}::float8) END)
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
	`);
}

/** The unexpired value under key as stored, or null (RuntimeStore.get_message_str). */
export async function getText(executor: Executor, key: string): Promise<string | null> {
	const rows = z.array(z.object({ value: z.string() })).parse(
		await executor.rows(sql`
			SELECT value FROM runtime_value WHERE key = ${key} AND (expires_at IS NULL OR expires_at > now())
		`),
	);
	const [row] = rows;
	if (row === undefined) await executor.rows(sql`DELETE FROM runtime_value WHERE key = ${key} AND expires_at <= now()`);
	return row?.value ?? null;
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

/** The unexpired message under key, {} when there is none (RuntimeStore.get_message_dict); reading drops an expired one. */
export async function getMessage(executor: Executor, key: string): Promise<Record<string, unknown>> {
	const rows = z.array(z.object({ value: z.string() })).parse(
		await executor.rows(sql`
			SELECT value FROM runtime_value WHERE key = ${key} AND (expires_at IS NULL OR expires_at > now())
		`),
	);
	const [row] = rows;
	if (row === undefined) await executor.rows(sql`DELETE FROM runtime_value WHERE key = ${key} AND expires_at <= now()`);
	return row?.value ? (JSON.parse(row.value) as Record<string, unknown>) : {};
}

/** Unexpired keys starting with prefix, ordered (RuntimeStore.list_keys). */
export async function listKeys(executor: Executor, prefix: string): Promise<string[]> {
	return z
		.array(z.object({ key: z.string() }))
		.parse(
			await executor.rows(sql`
				SELECT key FROM runtime_value
				WHERE starts_with(key, ${prefix}) AND (expires_at IS NULL OR expires_at > now())
				ORDER BY key
			`),
		)
		.map((row) => row.key);
}

/** Deletes the message under key (RuntimeStore.del_message). */
export async function deleteMessage(executor: Executor, key: string): Promise<void> {
	await executor.rows(sql`DELETE FROM runtime_value WHERE key = ${key}`);
}
