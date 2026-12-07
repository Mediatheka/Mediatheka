import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../db/client.ts";
import type { CookieStore, CookieTransaction } from "../ytdlp/index.ts";

// The yt-dlp adapter's cookie port over Django's tables: runtime_value rows and downloads.cookie_import in
// app_settings (CookieHandler, AppConfig.update_config).

/**
 * Locks the app_settings row inside the transaction, creating it with the defaults when missing, as
 * AppConfig.update_config does through get_or_create. features/settings owns the defaults, so index.ts injects it.
 */
export type LockSettingsRow = (tx: Executor) => Promise<unknown>;

const valueRows = z.array(z.object({ value: z.string() }));

function transactionOn(tx: Executor, lockSettingsRow: LockSettingsRow): CookieTransaction {
	const read = async (key: string, lock: boolean) => {
		const rows = valueRows.parse(
			await tx.rows(sql`
				SELECT value FROM runtime_value WHERE key = ${key} AND (expires_at IS NULL OR expires_at > now())
				${lock ? sql`FOR UPDATE` : sql``}
			`),
		);
		return rows[0]?.value ?? null;
	};
	return {
		get: (key) => read(key, false),
		getForUpdate: (key) => read(key, true),
		async set(key, value, expiresInSeconds) {
			await tx.rows(sql`
				INSERT INTO runtime_value (key, value, expires_at)
				VALUES (${key}, ${value}, CASE WHEN ${expiresInSeconds}::float8 IS NULL THEN NULL
					ELSE now() + make_interval(secs => ${expiresInSeconds}::float8) END)
				ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
			`);
		},
		async delete(key) {
			await tx.rows(sql`DELETE FROM runtime_value WHERE key = ${key}`);
		},
		async setCookieImport(enabled) {
			await lockSettingsRow(tx);
			await tx.rows(sql`
				UPDATE app_settings SET sections = jsonb_set(sections, '{downloads,cookie_import}', to_jsonb(${enabled}::boolean))
				WHERE id = 1
			`);
		},
	};
}

export function postgresCookieStore(database: Database, lockSettingsRow: LockSettingsRow): CookieStore {
	return {
		transaction: (work) => database.transaction((tx) => work(transactionOn(tx, lockSettingsRow))),
	};
}
