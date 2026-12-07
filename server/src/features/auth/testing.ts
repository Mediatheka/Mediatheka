import { Hono } from "hono";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { type AuthEnv, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import type { AuthSettings } from "./auth.ts";
import type { OidcTransport } from "./oidc.ts";
import { createAuthService } from "./service.ts";

// Made by Django 6.0.9's make_password with its default parameters for each hasher.
export const DJANGO_PASSWORD = "Korrekt Pferd Batterie Heftklammer ü";
export const DJANGO_HASHES = {
	pbkdf2_sha256: "pbkdf2_sha256$1200000$FdcjKU07xXVnwm4vI0Amr5$vhiIxBCqMhqDBczNmExPGnAr2LAY5Gi18EHPR7wGA0g=",
	pbkdf2_sha1: "pbkdf2_sha1$1200000$H68OYsDmuatO78ilrGlctW$2O/xmSNrt9BK3IgBJjnPMgqb84s=",
	scrypt:
		"scrypt$16384$CfpV6Vtj40Cj2pDBRBw5Tl$8$5$v8iBJL6NHoWKTCbp430JGMLpzeuIPJaFyqB+RpE/nK+HuLRWq4yOsduhghXsEuVNTuXsXq/6jUM21hwgyM3ioQ==",
	unusable: "!CM1KUICARo1Xes8FieEXHcih4bDlgtdeQ5KC6kG3",
} as const;

export const SETTINGS: AuthSettings = {
	APP_PASSWORD: "test-only-secret",
	APP_HOST: "https://yt.example.com",
	APP_USERNAME: "admin",
	APP_OIDC_ISSUER: "",
	APP_OIDC_CLIENT_ID: "",
	APP_OIDC_CLIENT_SECRET: "",
	APP_OIDC_REDIRECT_URI: "",
	APP_OIDC_ADMIN_GROUP: "",
};

/** A migrated in-memory database, the auth service and the app, plus an admin-only probe route. */
export async function createAuthHarness(settings: Partial<AuthSettings> = {}, oidcTransport?: OidcTransport) {
	const database: Database = await createPgliteDatabase();
	await migrateAtStartup(database);
	const service = createAuthService(database, { ...SETTINGS, ...settings }, { oidcTransport });
	const app = createApp({ build: { version: "local", revision: "unknown" }, start: "s1", auth: service });
	// No admin-only route is ported yet; this one stands in for DRF's AdminOnly views.
	app.route(
		"/",
		new Hono<AuthEnv>().get("/test/admin-only/", requireAuth(service.authenticate), requireAdmin, (c) =>
			c.json({ ok: true }),
		),
	);
	return { database, service, app };
}

/** A browser's cookie jar, enough for Set-Cookie with Max-Age=0 deletions. */
export class CookieJar {
	readonly cookies = new Map<string, string>();

	store(response: Response): this {
		for (const line of response.headers.getSetCookie()) {
			const [pair = "", ...attributes] = line.split(";");
			const index = pair.indexOf("=");
			const name = pair.slice(0, index).trim();
			const value = pair.slice(index + 1).trim();
			if (attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute)) || value === "")
				this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
		return this;
	}

	header(): string {
		return [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
	}
}
