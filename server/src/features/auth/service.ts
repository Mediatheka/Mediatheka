import { APIError } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";
import { and, eq, ne } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Database } from "../../shared/db/client.ts";
import { authAccount, userGroup, userGroupMember } from "../../shared/db/schema/index.ts";
import { DEFAULT_FORWARDED_ALLOW_IPS } from "../../shared/lib/env.ts";
import { type Authenticate, type AuthResult, type Principal, readTokenHeader } from "../../shared/middleware/auth.ts";
import {
	allowedHosts,
	type CsrfPolicy,
	csrfProblem,
	trustedOrigins,
	trustedProxies,
} from "../../shared/middleware/csrf.ts";
import { type ExtensionKeys, extensionPrincipal, hasExtensionScheme } from "../../shared/middleware/extension-key.ts";
import { fallbackAdminProblem, resolveOidcAccount } from "./accounts.ts";
import {
	type Auth,
	type AuthSettings,
	createAuth,
	runSignIn,
	SESSION_COOKIE,
	type SignInAttempt,
	sessionLifetime,
} from "./auth.ts";
import { spendDjangoKdf } from "./django-password.ts";
import {
	type CreatedExtensionKey,
	createExtensionKey,
	credentialCheck,
	type ExtensionKeyInfo,
	extensionKeyAccount,
	listExtensionKeys,
	recordExtensionKeyUse,
	revokeExtensionKey,
} from "./extension-keys.ts";
import { firefoxWrites } from "./firefox.ts";
import { createOidc, type Oidc, type OidcTransport } from "./oidc.ts";
import { createOidcTransactions, type OidcTransactions } from "./oidc-transactions.ts";
import type { LoginBody } from "./schema.ts";
import { loadAuthSecret } from "./secret.ts";
import { readOrCreateToken, revokeToken, tokenAccount } from "./tokens.ts";

// Better Auth refuses unknown names, wrong passwords, unusable hashes and over-long input with these.
const REFUSED = new Set(["BAD_REQUEST", "UNAUTHORIZED", "UNPROCESSABLE_ENTITY"]);

export type AuthService = {
	/** Better Auth, built on first use once the signing secret is read from the database. */
	auth(): Promise<Auth>;
	readonly csrf: CsrfPolicy;
	issueFirefoxProof(c: Context): Promise<string | null>;
	readonly oidcEnabled: boolean;
	readonly oidc: Oidc;
	readonly oidcTransactions: OidcTransactions;
	/**
	 * Who may sign in with a password: everyone without OIDC; with OIDC only the APP_USERNAME administrator,
	 * the fallback while the provider is down, or nobody without APP_USERNAME.
	 */
	readonly passwordLogin: { kind: "everyone" } | { kind: "only"; username: string } | { kind: "nobody" };
	/** Whether the named account may use the password fallback right now (see fallbackAdminProblem). */
	isFallbackAdmin(username: string): Promise<boolean>;
	/** Whether the account signs in through the provider (Django's FederatedIdentity exists). */
	isFederated(userId: number): Promise<boolean>;
	/** The keys of browser extensions for the gate in front of every route (shared/middleware/extension-key.ts). */
	extensionKeys: ExtensionKeys;
	/** A new key for the request's session, or null when that session has ended. */
	createExtensionKey(c: Context, name: string): Promise<CreatedExtensionKey | null>;
	listExtensionKeys(userId: number): Promise<ExtensionKeyInfo[]>;
	/** Deletes one of the account's keys; false when it has no such key. */
	revokeExtensionKey(userId: number, id: number): Promise<boolean>;
	/**
	 * An extension key alone when the request names one; otherwise session first, then API token, like DRF's
	 * authentication classes on ApiBaseView.
	 */
	authenticate: Authenticate;
	/** The account's API token, created on first read (GET /api/appsettings/token/). */
	readToken(userId: number): Promise<string>;
	/** Deletes the account's API token (DELETE /api/appsettings/token/). */
	revokeToken(userId: number): Promise<void>;
	/** The session alone, which is all DRF checks on the login view; null without a valid session. */
	sessionPrincipal(c: Context): Promise<AuthResult | null>;
	/** Set-Cookie headers of the new session, or null for invalid credentials. */
	signIn(c: Context, body: LoginBody): Promise<Headers | null>;
	/** Ends the request's session; Set-Cookie headers that clear it. */
	signOut(c: Context): Promise<Headers>;
};

// Django's set_expiry(): the session cookie's Max-Age and Expires follow the session's own lifetime.
function withCookieAge(source: Headers, seconds: number): Headers {
	const headers = new Headers();
	const expires = new Date(Date.now() + seconds * 1000).toUTCString();
	for (const cookie of source.getSetCookie()) {
		const isSession = cookie.startsWith(`${SESSION_COOKIE}=`);
		const attributes = isSession
			? cookie
					.split(";")
					.filter((part, index) => index === 0 || !/^\s*(max-age|expires)=/i.test(part))
					.concat([` Max-Age=${seconds}`, ` Expires=${expires}`])
					.join(";")
			: cookie;
		headers.append("Set-Cookie", attributes);
	}
	return headers;
}

export function createAuthService(
	database: Database,
	settings: AuthSettings,
	options: {
		oidcTransport?: OidcTransport;
		/** Origins the web setup recorded and administrators added, read at every check so changes apply at once. */
		origins?: () => readonly string[];
	} = {},
): AuthService {
	// APP_HOST and the stored origins, in the space-separated form APP_HOST has.
	const hosts = () => [settings.APP_HOST, ...(options.origins?.() ?? [])].filter(Boolean).join(" ");
	const oidc = createOidc(settings, options.oidcTransport, (providerId, subject) =>
		resolveOidcAccount(database, providerId, subject),
	);
	// The signing secret lives in the database. It is read on first use, so the web process starts and answers
	// health while PostgreSQL is still unreachable; a failed read is retried by the next request.
	let secret: Promise<string> | undefined;
	const loadSecret = (): Promise<string> => {
		secret ??= loadAuthSecret(database).catch((error: unknown) => {
			secret = undefined;
			throw error;
		});
		return secret;
	};
	let pending: Promise<Auth> | undefined;
	const auth = (): Promise<Auth> => {
		pending ??= loadSecret()
			.then((value) => createAuth(database.db, { ...settings, APP_HOST: hosts() }, oidc, value))
			.catch((error: unknown) => {
				pending = undefined;
				throw error;
			});
		return pending;
	};
	const csrf: CsrfPolicy = {
		get trustedOrigins() {
			return trustedOrigins(hosts());
		},
		secureCookie: Boolean(settings.APP_OIDC_ISSUER),
		get allowedHosts() {
			return allowedHosts(hosts());
		},
		trustsProxy: trustedProxies(settings.FORWARDED_ALLOW_IPS ?? DEFAULT_FORWARDED_ALLOW_IPS),
	};

	// check_admin (common/views_base.py): is_staff or membership in the group named "admin".
	async function isAdmin(userId: number, isStaff: boolean): Promise<boolean> {
		if (isStaff) return true;
		const rows = await database.db
			.select({ id: userGroupMember.id })
			.from(userGroupMember)
			.innerJoin(userGroup, eq(userGroup.id, userGroupMember.groupId))
			.where(and(eq(userGroupMember.userId, userId), eq(userGroup.name, "admin")))
			.limit(1);
		return rows.length > 0;
	}

	// A password session counts only while the credential it was created with is current: Django's
	// session hash check. Other sessions (OIDC, authentication) carry no digest.
	async function currentSession(c: Context) {
		if (hasExtensionScheme(c)) return null;
		if (getCookie(c, SESSION_COOKIE) === undefined) return null;
		const found = await (await auth()).api.getSession({ headers: c.req.raw.headers });
		if (!found) return null;
		const isCurrent = await credentialCheck(database.db, Number(found.user.id));
		if (!isCurrent(found.session.credentialDigest)) return null;
		return found;
	}

	// Every refused sign-in costs one Django KDF and one Better Auth KDF, whether the name is unknown,
	// has no password, or holds either kind of hash, so the answer time tells none of them apart.
	async function equalizeRefusal(attempt: SignInAttempt, password: string): Promise<void> {
		if (!attempt.djangoKdf) await spendDjangoKdf(password);
		if (!attempt.authKdf) await hashPassword(password);
	}

	const firefox = firefoxWrites(database);
	async function sessionPrincipal(c: Context): Promise<AuthResult | null> {
		const found = await currentSession(c);
		if (!found) return null;
		// SessionAuthentication enforces CSRF only once the session resolved to an account.
		const proof = c.req.header("X-YTA-Proof");
		const problem =
			proof === undefined
				? await csrfProblem(c, csrf)
				: (await firefox.consume(c, found.session, proof))
					? null
					: "Invalid Firefox proof.";
		if (problem) return { failure: "csrf", reason: problem };
		const userId = Number(found.user.id);
		const principal: Principal = { userId, isAdmin: await isAdmin(userId, found.user.isStaff === true) };
		return principal;
	}

	// TokenAuthentication: no CSRF check, a token request carries no ambient browser credential.
	async function tokenPrincipal(c: Context): Promise<AuthResult> {
		const header = readTokenHeader(c);
		if (header === null) return { failure: "missing" };
		if ("failure" in header) return header;
		const account = await tokenAccount(database.db, header.key);
		if (!account) return { failure: "invalid-token" };
		const principal: Principal = { userId: account.userId, isAdmin: await isAdmin(account.userId, account.isStaff) };
		return principal;
	}

	return {
		auth,
		csrf,
		oidcEnabled: oidc.enabled,
		oidc,
		oidcTransactions: createOidcTransactions(database, loadSecret),
		passwordLogin: !oidc.enabled
			? { kind: "everyone" }
			: settings.APP_USERNAME
				? { kind: "only", username: settings.APP_USERNAME }
				: { kind: "nobody" },
		isFallbackAdmin: async (username) => (await fallbackAdminProblem(database.db, username)) === null,
		async isFederated(userId) {
			const rows = await database.db
				.select({ id: authAccount.id })
				.from(authAccount)
				.where(and(eq(authAccount.userId, userId), ne(authAccount.providerId, "credential")))
				.limit(1);
			return rows.length > 0;
		},
		async issueFirefoxProof(c) {
			const found = await currentSession(c);
			if (!found) return null;
			return firefox.issue(c, found.session, await isAdmin(Number(found.user.id), found.user.isStaff === true));
		},
		sessionPrincipal,
		authenticate: async (c) => {
			if (hasExtensionScheme(c)) return extensionPrincipal(c) ?? { failure: "extension-key" };
			const session = await sessionPrincipal(c);
			if (session) return session;
			return c.req.header("X-YTA-Proof") === undefined ? tokenPrincipal(c) : { failure: "missing" };
		},
		extensionKeys: {
			async resolve(key) {
				const account = await extensionKeyAccount(database.db, key);
				if (!account) return null;
				const { keyId, userId, isStaff } = account;
				return { keyId, userId, isAdmin: await isAdmin(userId, isStaff) };
			},
			recordUse: (keyId) => recordExtensionKeyUse(database.db, keyId),
		},
		async createExtensionKey(c, name) {
			const found = await currentSession(c);
			if (!found) return null;
			return createExtensionKey(database, { id: Number(found.session.id), userId: Number(found.user.id) }, name);
		},
		listExtensionKeys: (userId) => listExtensionKeys(database.db, userId),
		revokeExtensionKey: (userId, id) => revokeExtensionKey(database.db, userId, id),
		readToken: (userId) => readOrCreateToken(database.db, userId),
		revokeToken: (userId) => revokeToken(database.db, userId),
		async signIn(c, body) {
			const previous = await currentSession(c);
			const attempt: SignInAttempt = {
				remember: body.rememberMe,
				verifiedHash: null,
				djangoKdf: false,
				authKdf: false,
			};
			const { api } = await auth();
			let headers: Headers;
			try {
				// rememberMe stays true for Better Auth: false would drop the cookie's Max-Age, while Django's
				// cookie always lasts as long as the session. The attempt carries the real choice to the hook.
				({ headers } = await runSignIn(attempt, () =>
					api.signInUsername({
						body: { username: body.username, password: body.password, rememberMe: true },
						headers: c.req.raw.headers,
						returnHeaders: true,
					}),
				));
			} catch (error) {
				if (error instanceof APIError && REFUSED.has(String(error.status))) {
					await equalizeRefusal(attempt, body.password);
					return null;
				}
				throw error;
			}
			// Django's login() never keeps the previous session key: it flushes it for another account
			// and cycles it for the same one.
			if (previous) await (await (await auth()).$context).internalAdapter.deleteSession(previous.session.token);
			return withCookieAge(headers, sessionLifetime(attempt.remember));
		},
		async signOut(c) {
			const { headers } = await (await auth()).api.signOut({ headers: c.req.raw.headers, returnHeaders: true });
			return headers;
		},
	};
}
