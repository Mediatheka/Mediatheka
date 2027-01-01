import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { AppDatabase, Database } from "../../shared/db/client.ts";
import { appUser, authAccount, authSession, extensionKey } from "../../shared/db/schema/index.ts";
import { credentialDigest } from "./auth.ts";

// Keys of browser extensions. A key follows the session that created it: one from a password session ends with that
// password, one from a provider session carries no digest, as that session does. Unlike a session it outlives
// signing out; it ends when revoked, unused for 90 days, or with its account. Only the digest is stored, and only
// createExtensionKey returns a key.

const DAY = 24 * 60 * 60 * 1000;
const UNUSED_LIFETIME = 90 * DAY;
const USE_RECORDED_EVERY = 60 * 60 * 1000;
const MAX_KEYS = 50;

export type ExtensionKeyInfo = { id: number; name: string; created: Date; lastUsed: Date | null };
export type CreatedExtensionKey = { id: number; key: string; name: string; created: Date };

type Reader = Pick<AppDatabase, "select">;

const digestOf = (key: string) => createHash("sha256").update(key).digest("hex");

const inUse = (now: Date) => {
	const since = new Date(now.getTime() - UNUSED_LIFETIME);
	return or(gt(extensionKey.lastUsed, since), and(isNull(extensionKey.lastUsed), gt(extensionKey.created, since)));
};

/**
 * Whether what was created with this credential digest still counts: until the account's password changes, or
 * regardless of any password without a digest.
 */
export async function credentialCheck(
	db: Reader,
	userId: number,
): Promise<(digest: string | null | undefined) => boolean> {
	const [credential] = await db
		.select({ password: authAccount.password })
		.from(authAccount)
		.where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, "credential")));
	const current = typeof credential?.password === "string" ? credentialDigest(credential.password) : null;
	return (digest) => !digest || digest === current;
}

/** The account of a working key, or null. */
export async function extensionKeyAccount(
	db: AppDatabase,
	key: string,
): Promise<{ keyId: number; userId: number; isStaff: boolean } | null> {
	const [row] = await db
		.select({
			keyId: extensionKey.id,
			userId: appUser.id,
			isStaff: appUser.isStaff,
			credentialDigest: extensionKey.credentialDigest,
		})
		.from(extensionKey)
		.innerJoin(appUser, eq(appUser.id, extensionKey.userId))
		.where(and(eq(extensionKey.digest, digestOf(key)), inUse(new Date())))
		.limit(1);
	if (!row || !(await credentialCheck(db, row.userId))(row.credentialDigest)) return null;
	return { keyId: row.keyId, userId: row.userId, isStaff: row.isStaff };
}

/** Records a use at most once an hour; the predicate decides, so of parallel requests one writes. */
export async function recordExtensionKeyUse(db: AppDatabase, keyId: number): Promise<void> {
	const now = new Date();
	const due = new Date(now.getTime() - USE_RECORDED_EVERY);
	await db
		.update(extensionKey)
		.set({ lastUsed: now })
		.where(and(eq(extensionKey.id, keyId), or(isNull(extensionKey.lastUsed), lte(extensionKey.lastUsed, due))));
}

/** The account's working keys, newest first. */
export async function listExtensionKeys(db: Reader, userId: number): Promise<ExtensionKeyInfo[]> {
	const rows = await db
		.select()
		.from(extensionKey)
		.where(and(eq(extensionKey.userId, userId), inUse(new Date())))
		.orderBy(desc(extensionKey.created), desc(extensionKey.id));
	const isCurrent = await credentialCheck(db, userId);
	return rows
		.filter((row) => isCurrent(row.credentialDigest))
		.map(({ id, name, created, lastUsed }) => ({ id, name, created, lastUsed }));
}

/** Creates a key for the session's account, or null when the session ended meanwhile. */
export async function createExtensionKey(
	database: Database,
	session: { id: number; userId: number },
	name: string,
): Promise<CreatedExtensionKey | null> {
	return database.transaction(async ({ db }) => {
		// Creations of one account take turns, also with changePassword: no key survives a change it raced.
		await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.id, session.userId)).for("update");
		const [live] = await db
			.select({ credentialDigest: authSession.credentialDigest })
			.from(authSession)
			.where(and(eq(authSession.id, session.id), eq(authSession.userId, session.userId)));
		if (!live || !(await credentialCheck(db, session.userId))(live.credentialDigest)) return null;
		const working = new Set((await listExtensionKeys(db, session.userId)).map(({ id }) => id));
		const leastRecentFirst = await db
			.select({ id: extensionKey.id })
			.from(extensionKey)
			.where(eq(extensionKey.userId, session.userId))
			.orderBy(asc(sql`coalesce(${extensionKey.lastUsed}, ${extensionKey.created})`), asc(extensionKey.id));
		const ids = leastRecentFirst.map(({ id }) => id);
		const kept = ids.filter((id) => working.has(id)).slice(-(MAX_KEYS - 1));
		const removed = ids.filter((id) => !kept.includes(id));
		if (removed.length > 0) await db.delete(extensionKey).where(inArray(extensionKey.id, removed));
		const key = `mtx_${randomBytes(32).toString("hex")}`;
		const [row] = await db
			.insert(extensionKey)
			.values({
				userId: session.userId,
				name,
				digest: digestOf(key),
				credentialDigest: live.credentialDigest,
				created: new Date(),
			})
			.returning({ id: extensionKey.id, created: extensionKey.created });
		if (!row) throw new Error("the extension key was not stored");
		return { id: row.id, key, name, created: row.created };
	});
}

/** Deletes one of the account's keys; false when it has no such key. */
export async function revokeExtensionKey(db: AppDatabase, userId: number, id: number): Promise<boolean> {
	const rows = await db
		.delete(extensionKey)
		.where(and(eq(extensionKey.id, id), eq(extensionKey.userId, userId)))
		.returning({ id: extensionKey.id });
	return rows.length > 0;
}
