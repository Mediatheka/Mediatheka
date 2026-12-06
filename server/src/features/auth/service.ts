import { APIError } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Database } from "../../shared/db/client.ts";
import { userGroup, userGroupMember } from "../../shared/db/schema/index.ts";
import { type Authenticate, type AuthResult, type Principal, readTokenHeader } from "../../shared/middleware/auth.ts";
import { type CsrfPolicy, csrfProblem, trustedOrigins } from "../../shared/middleware/csrf.ts";
import { type Auth, type AuthSettings, createAuth, SESSION_COOKIE } from "./auth.ts";
import type { LoginBody } from "./schema.ts";
import { readOrCreateToken, revokeToken, tokenAccount } from "./tokens.ts";

// Better Auth refuses unknown names, wrong passwords, unusable hashes and over-long input with these.
const REFUSED = new Set(["BAD_REQUEST", "UNAUTHORIZED", "UNPROCESSABLE_ENTITY"]);

export type AuthService = {
	readonly auth: Auth;
	readonly csrf: CsrfPolicy;
	readonly oidcEnabled: boolean;
	/** Session first, then API token, like DRF's authentication classes on ApiBaseView. */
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

export function createAuthService(database: Database, settings: AuthSettings): AuthService {
	const auth = createAuth(database.db, settings);
	const csrf: CsrfPolicy = {
		trustedOrigins: trustedOrigins(settings.APP_HOST),
		secureCookie: Boolean(settings.APP_OIDC_ISSUER),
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

	async function sessionPrincipal(c: Context): Promise<AuthResult | null> {
		if (getCookie(c, SESSION_COOKIE) === undefined) return null;
		const found = await auth.api.getSession({ headers: c.req.raw.headers });
		if (!found) return null;
		// SessionAuthentication enforces CSRF only once the session resolved to an account.
		const problem = csrfProblem(c, csrf);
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
		oidcEnabled: Boolean(settings.APP_OIDC_ISSUER),
		sessionPrincipal,
		authenticate: async (c) => (await sessionPrincipal(c)) ?? tokenPrincipal(c),
		readToken: (userId) => readOrCreateToken(database.db, userId),
		revokeToken: (userId) => revokeToken(database.db, userId),
		async signIn(c, body) {
			try {
				const { headers } = await auth.api.signInUsername({
					body: { username: body.username, password: body.password, rememberMe: body.rememberMe },
					headers: c.req.raw.headers,
					returnHeaders: true,
				});
				return headers;
			} catch (error) {
				if (error instanceof APIError && REFUSED.has(String(error.status))) return null;
				throw error;
			}
		},
		async signOut(c) {
			const { headers } = await auth.api.signOut({ headers: c.req.raw.headers, returnHeaders: true });
			return headers;
		},
	};
}
