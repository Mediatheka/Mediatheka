import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDatabase, Database } from "../../shared/db/client.ts";
import { appUser, authAccount, authSession } from "../../shared/db/schema/index.ts";

export type InitialAdminSettings = { APP_USERNAME: string | null; APP_PASSWORD: string };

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

/**
 * envcheck's _create_superuser: creates the APP_USERNAME administrator once no superuser exists. With OIDC
 * it is the password fallback while the provider is down; Django skipped it then.
 * Returns the message envcheck prints.
 */
export async function ensureInitialAdmin(database: Database, settings: InitialAdminSettings): Promise<string> {
	if (settings.APP_USERNAME === null) return "skipped, admins come from the OIDC admin group";
	const name = settings.APP_USERNAME;
	const passwordHash = await hashPassword(settings.APP_PASSWORD);
	return database.transaction(async ({ db, rows }) => {
		await rows(sql`SELECT pg_advisory_xact_lock(${LOCK})`);
		const superusers = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.isSuperuser, true)).limit(1);
		if (superusers.length > 0) return "superuser already created";
		const taken = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.username, name)).limit(1);
		// Django fails here with an integrity error; say why instead.
		if (taken.length > 0) {
			throw new AccountError(`APP_USERNAME "${name}" names an existing account that is not a superuser`);
		}
		await insertAccount(db, { username: name, passwordHash, isStaff: true, isSuperuser: true });
		return `new superuser with name ${name} created`;
	});
}

/**
 * The offline password reset, like Django's change_password command: sets a usable password
 * (also for accounts that had none) and ends the account's sessions, as Django's session hash check did.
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
				`Username '${name}' does not exist. Available username(s) are:\n${names.map((row) => row.username).join(", ")}`,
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
	});
}
