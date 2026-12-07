import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { username } from "better-auth/plugins/username";
import { eq } from "drizzle-orm";
import type { AppDatabase } from "../../shared/db/client.ts";
import { appUser, authAccount, authSession, authVerification } from "../../shared/db/schema/index.ts";
import type { Env } from "../../shared/lib/env.ts";
import { trustedOrigins } from "../../shared/middleware/csrf.ts";
import { placeholderEmail } from "./accounts.ts";
import { isDjangoHash, verifyDjangoPassword } from "./django-password.ts";
import { adminFromClaims, type Oidc, oidcUsername } from "./oidc.ts";

export type AuthSettings = Pick<
	Env,
	| "APP_PASSWORD"
	| "APP_HOST"
	| "APP_USERNAME"
	| "APP_OIDC_ISSUER"
	| "APP_OIDC_CLIENT_ID"
	| "APP_OIDC_CLIENT_SECRET"
	| "APP_OIDC_REDIRECT_URI"
	| "APP_OIDC_ADMIN_GROUP"
> &
	Partial<Pick<Env, "FORWARDED_ALLOW_IPS">>;

/** Django's SESSION_COOKIE_NAME: the web UI and the Firefox extension send it. */
export const SESSION_COOKIE = "sessionid";

const DAY = 24 * 60 * 60;
// LoginApiView: remember_me "on" keeps the session a year, anything else two days.
const REMEMBERED = 365 * DAY;
const NOT_REMEMBERED = 2 * DAY;
// Django's Account.name length, counted in code points like Python's len().
const MAX_USERNAME_LENGTH = 150;

/** Seconds a password session lasts, the max_age of Django's session cookie. */
export function sessionLifetime(remember: boolean): number {
	return remember ? REMEMBERED : NOT_REMEMBERED;
}

/** What one password sign-in did, collected while Better Auth runs it. */
export type SignInAttempt = {
	readonly remember: boolean;
	/** The stored hash the password matched; the new session is bound to it. */
	verifiedHash: string | null;
	/** Whether a Django KDF ran for a stored Django hash. */
	djangoKdf: boolean;
	/** Whether Better Auth's own KDF ran (its hash of an unknown name, or a verify). */
	authKdf: boolean;
};

const attempts = new AsyncLocalStorage<SignInAttempt>();

/** Runs a password sign-in with its attempt record, which verify and the session hooks fill in. */
export function runSignIn<T>(attempt: SignInAttempt, work: () => Promise<T>): Promise<T> {
	return attempts.run(attempt, work);
}

/**
 * The credential version a session is bound to: a digest of the password hash it was created with.
 * A reset replaces the hash, so sessions from before it stop resolving even when created after it.
 */
export function credentialDigest(passwordHash: string): string {
	return createHash("sha256").update(passwordHash).digest("hex");
}

async function hash(password: string): Promise<string> {
	const attempt = attempts.getStore();
	if (attempt) attempt.authKdf = true;
	return hashPassword(password);
}

async function verify({ hash, password }: { hash: string; password: string }): Promise<boolean> {
	const attempt = attempts.getStore();
	let matches: boolean;
	if (isDjangoHash(hash)) {
		if (attempt) attempt.djangoKdf = !hash.startsWith("!");
		matches = await verifyDjangoPassword(hash, password);
	} else {
		if (attempt) attempt.authKdf = true;
		try {
			matches = await verifyPassword({ hash, password });
		} catch {
			// A malformed stored hash never matches, as in Django's check_password.
			matches = false;
		}
	}
	if (matches && attempt) attempt.verifiedHash = hash;
	return matches;
}

// Provider tokens stay transient (backend/docs/oidc.md): every account write drops them.
const PROVIDER_TOKENS = [
	"accessToken",
	"refreshToken",
	"idToken",
	"accessTokenExpiresAt",
	"refreshTokenExpiresAt",
	"scope",
];

function withoutProviderTokens<T extends Record<string, unknown>>(account: T): { data: T } {
	const data: Record<string, unknown> = { ...account };
	for (const field of PROVIDER_TOKENS) if (field in data) data[field] = null;
	return { data: data as T };
}

/** user/oidc.py new_account: three random names before giving up, as Django retries a taken one. */
async function freeUsername(db: AppDatabase): Promise<string> {
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const name = oidcUsername();
		const taken = await db.select({ id: appUser.id }).from(appUser).where(eq(appUser.username, name)).limit(1);
		if (taken.length === 0) return name;
	}
	throw new Error("Unable to allocate account name");
}

/**
 * Better Auth owns accounts, credentials and sessions.
 * Its HTTP handler is not mounted: the Django routes call its server API, so no sign-up or other
 * Better Auth endpoint is reachable from outside.
 */
export function createAuth(db: AppDatabase, settings: AuthSettings, oidc: Oidc, secret: string) {
	const secureCookies = Boolean(settings.APP_OIDC_ISSUER);
	return betterAuth({
		appName: "YouTube Archivar",
		// The first APP_HOST origin; OIDC sends APP_OIDC_REDIRECT_URI itself, so nothing derives URLs from it.
		baseURL: trustedOrigins(settings.APP_HOST)[2] ?? "http://localhost",
		// Generated, not derived from APP_PASSWORD like Django's SECRET_KEY (see loadAuthSecret).
		secret,
		database: drizzleAdapter(db, {
			provider: "pg",
			schema: { user: appUser, account: authAccount, session: authSession, verification: authVerification },
		}),
		telemetry: { enabled: false },
		advanced: {
			database: { generateId: "serial" },
			// The prefix would rename the cookie to __Secure-sessionid; Django marks it Secure only with OIDC.
			useSecureCookies: false,
			cookies: { session_token: { name: SESSION_COOKIE, attributes: { secure: secureCookies } } },
			// The OIDC state cookie too: Django marks its cookies Secure once OIDC is configured.
			defaultCookieAttributes: { secure: secureCookies },
		},
		emailAndPassword: {
			enabled: true,
			disableSignUp: true,
			// Django's login serializer has no limit. A long password costs one digest per KDF (HMAC
			// shortens keys longer than a block), so no bound against KDF work is needed.
			maxPasswordLength: Number.MAX_SAFE_INTEGER,
			password: { hash, verify },
		},
		session: {
			expiresIn: REMEMBERED,
			disableSessionRefresh: true,
			additionalFields: {
				credentialDigest: { type: "string", input: false, required: false },
			},
		},
		user: {
			additionalFields: {
				isStaff: { type: "boolean", input: false, required: false, defaultValue: false },
				isSuperuser: { type: "boolean", input: false, required: false, defaultValue: false },
				lastLogin: { type: "date", input: false, required: false },
			},
		},
		plugins: [
			// The provider exists only with an issuer; partial configuration fails each sign-in, as in Django.
			...(oidc.enabled ? [oidc.plugin] : []),
			// Django's Account.name: any name up to 150 characters, compared exactly (spike e).
			username({
				usernameNormalization: false,
				displayUsernameNormalization: false,
				minUsernameLength: 1,
				// The plugin counts UTF-16 units; 150 code points take at most 300 of them.
				maxUsernameLength: 2 * MAX_USERNAME_LENGTH,
				usernameValidator: (name) => name.length > 0 && [...name].length <= MAX_USERNAME_LENGTH,
			}),
		],
		databaseHooks: {
			user: {
				create: {
					// Only OIDC creates accounts through Better Auth: Django's random "oidc-…" name (user/oidc.py:284).
					before: async (user) => {
						if (!oidc.inFlow()) return;
						const username = await freeUsername(db);
						return { data: { ...user, name: username, username, displayUsername: username } };
					},
					// The hidden placeholder address of P2 needs the generated ID.
					after: async (user, ctx) => {
						if (!oidc.inFlow()) return;
						await ctx?.context.internalAdapter.updateUser(String(user.id), {
							email: placeholderEmail(Number(user.id)),
						});
					},
				},
			},
			account: {
				create: { before: async (account) => withoutProviderTokens(account) },
				update: { before: async (account) => withoutProviderTokens(account) },
			},
			session: {
				create: {
					before: async (session, ctx) => {
						const attempt = attempts.getStore();
						const remember = attempt ? attempt.remember : ctx?.body?.rememberMe === true;
						return {
							data: {
								...session,
								expiresAt: new Date(Date.now() + sessionLifetime(remember) * 1000),
								credentialDigest: attempt?.verifiedHash ? credentialDigest(attempt.verifiedHash) : null,
							},
						};
					},
					// Django's login() updates last_login; token requests do not. An OIDC sign-in also mirrors
					// APP_OIDC_ADMIN_GROUP onto is_staff on every login (user/oidc.py sync_admin, spike d).
					after: async (session, ctx) => {
						const claims = oidc.claims();
						await ctx?.context.internalAdapter.updateUser(String(session.userId), {
							lastLogin: new Date(),
							...(claims ? { isStaff: adminFromClaims(claims, settings.APP_OIDC_ADMIN_GROUP) } : {}),
						});
					},
				},
			},
		},
	});
}

export type Auth = ReturnType<typeof createAuth>;
