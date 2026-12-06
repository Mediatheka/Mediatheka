import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppDatabase } from "../../shared/db/client.ts";
import { apiToken, appUser } from "../../shared/db/schema/index.ts";

// DRF's authtoken Token (one per account, kept from authtoken_token by the database migration). Keys are credentials:
// nothing here logs them, and only the token endpoint returns one.

/** The account a key belongs to, or null for an unknown key. */
export async function tokenAccount(db: AppDatabase, key: string): Promise<{ userId: number; isStaff: boolean } | null> {
	const [row] = await db
		.select({ userId: appUser.id, isStaff: appUser.isStaff })
		.from(apiToken)
		.innerJoin(appUser, eq(appUser.id, apiToken.userId))
		.where(eq(apiToken.key, key))
		.limit(1);
	return row ?? null;
}

/** Token.objects.get_or_create(user=…): the account's key, created on first read like Token.generate_key(). */
export async function readOrCreateToken(db: AppDatabase, userId: number): Promise<string> {
	const existing = async () =>
		(await db.select({ key: apiToken.key }).from(apiToken).where(eq(apiToken.userId, userId)).limit(1))[0]?.key;
	const found = await existing();
	if (found !== undefined) return found;
	// A concurrent first read may win; then both answer its key.
	await db
		.insert(apiToken)
		.values({ key: randomBytes(20).toString("hex"), created: new Date(), userId })
		.onConflictDoNothing({ target: apiToken.userId });
	const created = await existing();
	if (created === undefined) throw new Error(`no API token for account ${userId} after creating one`);
	return created;
}

/** Deletes the account's key; the next read creates a new one. */
export async function revokeToken(db: AppDatabase, userId: number): Promise<void> {
	await db.delete(apiToken).where(eq(apiToken.userId, userId));
}
