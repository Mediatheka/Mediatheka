import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { username } from "better-auth/plugins/username";
import type { AppDatabase } from "../../shared/db/client.ts";
import { appUser, authAccount, authSession, authVerification } from "../../shared/db/schema/index.ts";
import type { Env } from "../../shared/lib/env.ts";
import { trustedOrigins } from "../../shared/middleware/csrf.ts";
import { isDjangoHash, verifyDjangoPassword } from "./django-password.ts";

export type AuthSettings = Pick<Env, "APP_PASSWORD" | "APP_OIDC_ISSUER" | "APP_HOST">;

/** Django's SESSION_COOKIE_NAME: the web UI and the Firefox extension send it. */
export const SESSION_COOKIE = "sessionid";

const DAY = 24 * 60 * 60;
// LoginApiView: remember_me "on" keeps the session a year, anything else two days.
const REMEMBERED = 365 * DAY;
const NOT_REMEMBERED = 2 * DAY;
// Django sets no limit; this only bounds the hashing work of one request.
const MAX_PASSWORD_LENGTH = 4096;
const MAX_USERNAME_LENGTH = 150;

async function verify({ hash, password }: { hash: string; password: string }): Promise<boolean> {
	if (isDjangoHash(hash)) return verifyDjangoPassword(hash, password);
	try {
		return await verifyPassword({ hash, password });
	} catch {
		// A malformed stored hash never matches, as in Django's check_password.
		return false;
	}
}

/**
 * Better Auth owns accounts, credentials and sessions.
 * Its HTTP handler is not mounted: the Django routes call its server API, so no sign-up or other
 * Better Auth endpoint is reachable from outside.
 */
export function createAuth(db: AppDatabase, settings: AuthSettings) {
	const secureCookies = Boolean(settings.APP_OIDC_ISSUER);
	return betterAuth({
		appName: "YouTube Archivar",
		// The first APP_HOST origin; nothing here builds callback URLs yet (OIDC, authentication, may need more).
		baseURL: trustedOrigins(settings.APP_HOST)[2] ?? "http://localhost",
		// Django's SECRET_KEY is the same digest: changing APP_PASSWORD ends every session, as today.
		secret: createHash("sha256").update(settings.APP_PASSWORD).digest("hex"),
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
		},
		emailAndPassword: {
			enabled: true,
			disableSignUp: true,
			maxPasswordLength: MAX_PASSWORD_LENGTH,
			password: { hash: hashPassword, verify },
		},
		session: { expiresIn: REMEMBERED, disableSessionRefresh: true },
		user: {
			additionalFields: {
				isStaff: { type: "boolean", input: false, required: false, defaultValue: false },
				isSuperuser: { type: "boolean", input: false, required: false, defaultValue: false },
				lastLogin: { type: "date", input: false, required: false },
			},
		},
		plugins: [
			// Django's Account.name: any name up to 150 characters, compared exactly (spike e).
			username({
				usernameNormalization: false,
				displayUsernameNormalization: false,
				minUsernameLength: 1,
				maxUsernameLength: MAX_USERNAME_LENGTH,
				usernameValidator: (name) => name.length > 0 && name.length <= MAX_USERNAME_LENGTH,
			}),
		],
		databaseHooks: {
			session: {
				create: {
					before: async (session, ctx) => {
						if (ctx?.body?.rememberMe === true) return;
						return { data: { ...session, expiresAt: new Date(Date.now() + NOT_REMEMBERED * 1000) } };
					},
					// Django's login() updates last_login; token requests do not.
					after: async (session, ctx) => {
						await ctx?.context.internalAdapter.updateUser(String(session.userId), { lastLogin: new Date() });
					},
				},
			},
		},
	});
}

export type Auth = ReturnType<typeof createAuth>;
