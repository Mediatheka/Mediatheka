import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, asc, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { AppDatabase, Database } from "../../shared/db/client.ts";
import {
	appUser,
	authAccount,
	authSession,
	extensionKey,
	userGroup,
	userGroupMember,
} from "../../shared/db/schema/index.ts";
import { plural } from "../../shared/lib/plural.ts";

export type InitialAdminSettings = { APP_USERNAME: string | null; APP_PASSWORD: string; APP_OIDC_ISSUER: string };

export class AccountError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AccountError";
	}
}

// One key for every container; two startups cannot both create the administrator.
const LOCK = sql`hashtextextended('youtube-archivar:initial-admin', 0)`;

// Better Auth needs a unique email; accounts get the hidden placeholder of P2, never shown or mailed.
export function placeholderEmail(userId: number): string {
	return `user-${userId}@accounts.invalid`;
}

type Writer = Pick<AppDatabase, "insert" | "update">;

export type NewAccount = { username: string; passwordHash: string | null; isStaff: boolean; isSuperuser: boolean };

/**
 * Inserts an account the way the conversion maps Django's: username copied verbatim, the hash
 * stored as is. Unusable Django passwords ("!") get no credential row, so password sign-in fails for them.
 */
export async function insertAccount(db: Writer, account: NewAccount): Promise<number> {
	// The placeholder needs the generated ID; a random one holds the unique email until then.
	const [row] = await db
		.insert(appUser)
		.values({
			name: account.username,
			username: account.username,
			displayUsername: account.username,
			email: `pending-${randomUUID()}@accounts.invalid`,
			isStaff: account.isStaff,
			isSuperuser: account.isSuperuser,
		})
		.returning({ id: appUser.id });
	if (!row) throw new AccountError(`could not create the account "${account.username}"`);
	await db
		.update(appUser)
		.set({ email: placeholderEmail(row.id) })
		.where(eq(appUser.id, row.id));
	if (account.passwordHash !== null && !account.passwordHash.startsWith("!")) {
		await db
			.insert(authAccount)
			.values({ userId: row.id, providerId: "credential", accountId: String(row.id), password: account.passwordHash });
	}
	return row.id;
}

type Reader = Pick<AppDatabase, "select">;

/**
 * Why the account named APP_USERNAME cannot be the password fallback while OIDC is on,
 * or null when it can: it exists, is an administrator (check_admin: is_staff or the group "admin"),
 * has a password and no provider identity. Checked at startup and at every sign-in, so a demotion counts.
 */
export async function fallbackAdminProblem(db: Reader, username: string): Promise<string | null> {
	const [user] = await db
		.select({ id: appUser.id, isStaff: appUser.isStaff })
		.from(appUser)
		.where(eq(appUser.username, username))
		.limit(1);
	if (!user) return "does not exist";
	const [group] = await db
		.select({ id: userGroupMember.id })
		.from(userGroupMember)
		.innerJoin(userGroup, eq(userGroup.id, userGroupMember.groupId))
		.where(and(eq(userGroupMember.userId, user.id), eq(userGroup.name, "admin")))
		.limit(1);
	if (!user.isStaff && !group) return "is not an administrator";
	const [credential] = await db
		.select({ id: authAccount.id })
		.from(authAccount)
		.where(
			and(eq(authAccount.userId, user.id), eq(authAccount.providerId, "credential"), isNotNull(authAccount.password)),
		)
		.limit(1);
	if (!credential) return "has no password";
	const [identity] = await db
		.select({ id: authAccount.id })
		.from(authAccount)
		.where(and(eq(authAccount.userId, user.id), ne(authAccount.providerId, "credential")))
		.limit(1);
	if (identity) return "signs in through the OIDC provider";
	return null;
}

/**
 * envcheck's _create_superuser: creates the APP_USERNAME administrator once no superuser exists. With OIDC
 * it is the password fallback while the provider is down; Django skipped it then.
 * Returns the message envcheck prints.
 */
export async function ensureInitialAdmin(database: Database, settings: InitialAdminSettings): Promise<string> {
	if (settings.APP_USERNAME === null) return "skipped, administrators come from the OIDC administrator group";
	const name = settings.APP_USERNAME;
	const passwordHash = await hashPassword(settings.APP_PASSWORD);
	return database.transaction(async ({ db, rows }) => {
		await rows(sql`SELECT pg_advisory_xact_lock(${LOCK})`);
		if (settings.APP_OIDC_ISSUER) {
			// With OIDC the fallback is exactly the named account: another superuser does not stand in for it,
			// and an ordinary account of that name must not become a way around the provider.
			const problem = await fallbackAdminProblem(db, name);
			if (problem === null) return `fallback administrator ${name} exists`;
			if (problem !== "does not exist") {
				throw new AccountError(
					`APP_USERNAME "${name}" ${problem}, so it cannot be the password fallback while OIDC is configured; ` +
						"rename that account or choose another APP_USERNAME",
				);
			}
			await insertAccount(db, { username: name, passwordHash, isStaff: true, isSuperuser: true });
			return `created ${name}`;
		}
		const superusers = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.isSuperuser, true)).limit(1);
		if (superusers.length > 0) return "already exists";
		const taken = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.username, name)).limit(1);
		// Django fails here with an integrity error; say why instead.
		if (taken.length > 0) {
			throw new AccountError(`APP_USERNAME "${name}" names an existing account that is not an initial administrator`);
		}
		await insertAccount(db, { username: name, passwordHash, isStaff: true, isSuperuser: true });
		return `created ${name}`;
	});
}

/** user/oidc.py new_account's name: "oidc-" and 24 random bytes in hex, three tries as Django retries a taken one. */
async function freeOidcUsername(db: Reader): Promise<string> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const name = `oidc-${randomBytes(24).toString("hex")}`;
		const taken = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.username, name)).limit(1);
		if (taken.length === 0) return name;
	}
	throw new AccountError("Unable to allocate account name");
}

async function identityOwner(db: Reader, providerId: string, subject: string): Promise<number | undefined> {
	const [row] = await db
		.select({ userId: authAccount.userId })
		.from(authAccount)
		.where(and(eq(authAccount.providerId, providerId), eq(authAccount.accountId, subject)))
		.limit(1);
	return row?.userId;
}

class IdentityTaken extends Error {}

/**
 * user/oidc.py resolve_account: the account of a provider identity, created with its identity in one
 * transaction on first login. A concurrent first login that loses the insert rolls back its account and
 * signs in as the winner, so no account is orphaned or duplicated. Better Auth then only finds the identity.
 */
export async function resolveOidcAccount(
	database: Database,
	providerId: string,
	subject: string,
	testing: { beforeCreate?: () => Promise<void> } = {},
): Promise<number> {
	const existing = await identityOwner(database.db, providerId, subject);
	if (existing !== undefined) return existing;
	await testing.beforeCreate?.();
	try {
		return await database.transaction(async ({ db }) => {
			const userId = await insertAccount(db, {
				username: await freeOidcUsername(db),
				passwordHash: null,
				isStaff: false,
				isSuperuser: false,
			});
			const [identity] = await db
				.insert(authAccount)
				.values({ userId, providerId, accountId: subject })
				.onConflictDoNothing({ target: [authAccount.providerId, authAccount.accountId] })
				.returning({ id: authAccount.id });
			if (!identity) throw new IdentityTaken();
			return userId;
		});
	} catch (error) {
		if (!(error instanceof IdentityTaken)) throw error;
		const winner = await identityOwner(database.db, providerId, subject);
		if (winner === undefined) throw new AccountError("OIDC identity vanished during sign-in");
		return winner;
	}
}

/**
 * The offline password reset, like Django's change_password command: sets a usable password
 * (also for accounts that had none) and ends the account's sessions, as Django's session hash check did, and its
 * extension keys.
 */
export async function changePassword(database: Database, name: string, password: string): Promise<void> {
	// Better Auth's own KDF, the one its configuration hashes new passwords with.
	const hash = await hashPassword(password);
	// One transaction: the new password never commits while older sessions survive. A sign-in that checked
	// the old password and creates its session after this commit is bound to the old hash and never resolves.
	await database.transaction(async ({ db }) => {
		const [user] = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.username, name)).for("update");
		if (!user) {
			const names = await db.select({ username: appUser.username }).from(appUser).orderBy(asc(appUser.id));
			throw new AccountError(
				missingUserMessage(
					name,
					names.map((row) => row.username),
				),
			);
		}
		const credential = and(eq(authAccount.userId, user.id), eq(authAccount.providerId, "credential"));
		const updated = await db
			.update(authAccount)
			.set({ password: hash, updatedAt: new Date() })
			.where(credential)
			.returning({ id: authAccount.id });
		if (updated.length === 0) {
			await db
				.insert(authAccount)
				.values({ userId: user.id, providerId: "credential", accountId: String(user.id), password: hash });
		}
		await db.delete(authSession).where(eq(authSession.userId, user.id));
		await db.delete(extensionKey).where(eq(extensionKey.userId, user.id));
	});
}

/** Why a password change found no account, naming the ones there are as Django's changepassword does. */
export function missingUserMessage(name: string, usernames: readonly string[]): string {
	if (usernames.length === 0) return `Username '${name}' does not exist. There are no usernames.`;
	return `Username '${name}' does not exist. ${plural(usernames.length, "Available username is", "Available usernames are")}:\n${usernames.join(", ")}`;
}
