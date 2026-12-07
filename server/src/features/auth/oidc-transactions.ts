import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getAuthStateVerificationIdentifier } from "better-auth";
import { sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";

/** Django's TRANSACTION_SECONDS: a sign-in must come back from the provider within five minutes. */
export const TRANSACTION_SECONDS = 300;
// Marks a state row whose callback is already being handled; Better Auth deletes the row after reading it.
const CLAIMED = "1970-01-01T00:00:00Z";

/**
 * user/oidc.py's OIDCTransaction fence over Better Auth's state rows (auth_verification "auth-state:<state>").
 * Better Auth reads a state row and deletes it separately, keeps it ten minutes and leaves an earlier
 * row usable when the browser starts again. This keeps Django's rules: one sign-in per browser, a
 * five-minute deadline, and exactly one callback that may reach the code exchange.
 */
export function createOidcTransactions(database: Database, secret: () => Promise<string>) {
	// Keyed by the installation's signing secret (secret.ts), never by the administrator password.
	async function mac(payload: string): Promise<string> {
		const key = createHash("sha256")
			.update(`youtube-archivar:oidc-transaction:${await secret()}`)
			.digest();
		return createHmac("sha256", key).update(payload).digest("base64url");
	}

	return {
		/** The browser's cookie for a started sign-in: its state and whether it asked with prompt=none. */
		async cookie(state: string, silent: boolean): Promise<string> {
			const payload = `${state}.${silent ? 1 : 0}`;
			return `${payload}.${await mac(payload)}`;
		},

		/** The sign-in a cookie names, or null for a missing or forged one. */
		async read(cookie: string | undefined): Promise<{ state: string; silent: boolean } | null> {
			const match = /^([A-Za-z0-9_-]{1,256})\.([01])\.([A-Za-z0-9_-]+)$/.exec(cookie ?? "");
			if (!match) return null;
			const [, state = "", silent = "", tag = ""] = match;
			const expected = Buffer.from(await mac(`${state}.${silent}`));
			const given = Buffer.from(tag);
			if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
			return { state, silent: silent === "1" };
		},

		/** A new sign-in supersedes the browser's earlier one; sign-ins past the deadline go too. */
		async begin(previous: string | null): Promise<void> {
			await database.rows(sql`
				DELETE FROM auth_verification
				WHERE identifier LIKE 'auth-state:%'
					AND (identifier = ${previous === null ? null : getAuthStateVerificationIdentifier(previous)}
						OR created_at < now() - make_interval(secs => ${TRANSACTION_SECONDS}))`);
		},

		/** Claims the state for this callback: true for exactly one request, and only before the deadline. */
		async claim(state: string): Promise<boolean> {
			const rows = await database.rows(sql`
				UPDATE auth_verification SET updated_at = ${CLAIMED}::timestamptz
				WHERE identifier = ${getAuthStateVerificationIdentifier(state)}
					AND updated_at <> ${CLAIMED}::timestamptz
					AND created_at >= now() - make_interval(secs => ${TRANSACTION_SECONDS})
				RETURNING id`);
			return rows.length === 1;
		},
	};
}

export type OidcTransactions = ReturnType<typeof createOidcTransactions>;
