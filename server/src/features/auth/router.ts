import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { rotateCsrfCookie } from "../../shared/middleware/csrf.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { CALLBACK_PATH, SILENT_ERRORS, safeNext } from "./oidc.ts";
import { parseLogin } from "./schema.ts";
import type { AuthService } from "./service.ts";

// Django's never_cache.
const NEVER_CACHE = "max-age=0, no-cache, no-store, must-revalidate, private";
// Better Auth redirects every refused callback here; the callback route answers with Django's redirects instead.
const OIDC_FAILED = "/login/?oidc_error=1";
// Marks a prompt=none sign-in, bound to its state like Django's oidc_silent_state session key.
const SILENT_COOKIE = "oidc_silent";

function forwardCookies(c: Context, source: Headers): void {
	for (const cookie of source.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
}

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function redirect(c: Context, location: string): Response {
	c.header("Cache-Control", NEVER_CACHE);
	c.header("Referrer-Policy", "no-referrer");
	return c.redirect(location, 302);
}

/** user/oidc.py failure(): never echoes provider errors, configuration or tokens. */
function failure(c: Context): Response {
	console.warn("OIDC authentication failed");
	return redirect(c, OIDC_FAILED);
}

function unavailable(c: Context): Response {
	c.header("Cache-Control", NEVER_CACHE);
	return c.json({ error: "OIDC unavailable" }, 404);
}

/**
 * /api/user/login/, /logout/ and /auth-options/ with Django's answers (user/views.py, user/oidc.py),
 * the OIDC sign-in of /api/user/oidc/login/ and its registered callback,
 * and the API token of /api/appsettings/token/ (appsettings/views.py TokenView, admins only).
 */
export function authRouter(service: AuthService) {
	const { oidc } = service;
	return new Hono<AuthEnv>()
		.get("/api/user/auth-options/", (c) =>
			c.json({
				oidc_enabled: service.oidcEnabled,
				oidc_login_url: service.oidcEnabled ? "/api/user/oidc/login/" : null,
				// Decision 7: with OIDC the form stays for the APP_USERNAME fallback; Django reported false.
				local_login_enabled: service.passwordLogin.kind !== "nobody",
			}),
		)
		.post("/api/user/login/", async (c) => {
			// The view is csrf_exempt, but DRF still checks CSRF for a request that already has a session.
			const session = await service.sessionPrincipal(c);
			if (session && "failure" in session && session.failure === "csrf") {
				return c.json({ detail: `CSRF Failed: ${session.reason}` }, 403);
			}
			const policy = service.passwordLogin;
			// With OIDC every refusal is Django's 403, so the answer tells nobody which name is the fallback.
			const disabled = () => c.json({ error: "Password login disabled" }, 403);
			if (policy.kind === "nobody") return disabled();
			const body = await readBody(c.req.raw);
			if ("status" in body) return policy.kind === "only" ? disabled() : c.json({ detail: body.detail }, body.status);
			const parsed = parseLogin(body.data);
			if ("errors" in parsed) return policy.kind === "only" ? disabled() : c.json(parsed.errors, 400);
			if (policy.kind === "only" && parsed.body.username !== policy.username) return disabled();
			const cookies = await service.signIn(c, parsed.body);
			if (!cookies) return policy.kind === "only" ? disabled() : c.json({ error: "Invalid credentials" }, 400);
			forwardCookies(c, cookies);
			rotateCsrfCookie(c, service.csrf);
			return c.body(null, 204);
		})
		.post("/api/user/logout/", requireAuth(service.authenticate), async (c) => {
			// Django: a federated account gets the provider's end-session URL after the local logout.
			const federated = oidc.enabled && (await service.isFederated(c.get("userId")));
			// A token request has no session to end; with a session cookie Better Auth deletes it and clears the cookie.
			if (getCookie(c, SESSION_COOKIE) !== undefined) forwardCookies(c, await service.signOut(c));
			const url = federated ? await oidc.logoutUrl() : null;
			return url ? c.json({ logout_url: url }) : c.body(null, 204);
		})
		.get("/api/user/oidc/login/", async (c) => {
			if (!oidc.enabled) return unavailable(c);
			try {
				const silent = c.req.query("prompt") === "none";
				const { api } = await service.auth();
				const { headers, response } = await oidc.run(() =>
					api.signInSocial({
						body: {
							provider: oidc.providerId,
							callbackURL: safeNext(c.req.query("next")),
							errorCallbackURL: OIDC_FAILED,
							disableRedirect: true,
							...(silent ? { additionalParams: { prompt: "none" } } : {}),
						},
						headers: new Headers(),
						returnHeaders: true,
					}),
				);
				if (!response.url) return failure(c);
				const state = new URL(response.url).searchParams.get("state") ?? "";
				forwardCookies(c, headers);
				// One sign-in at a time per browser; a newer one replaces the marker of an older one.
				if (silent) {
					setCookie(c, SILENT_COOKIE, sha256(state), {
						path: CALLBACK_PATH,
						httpOnly: true,
						sameSite: "Lax",
						secure: service.csrf.secureCookie,
						maxAge: 300,
					});
				} else deleteCookie(c, SILENT_COOKIE, { path: CALLBACK_PATH });
				c.header("Cache-Control", NEVER_CACHE);
				return c.redirect(response.url, 302);
			} catch {
				return failure(c);
			}
		})
		.get(CALLBACK_PATH, async (c) => {
			if (!oidc.enabled) return unavailable(c);
			const query = new URL(c.req.url).searchParams;
			const silentMarker = getCookie(c, SILENT_COOKIE);
			deleteCookie(c, SILENT_COOKIE, { path: CALLBACK_PATH });
			if (["state", "code", "error"].some((key) => query.getAll(key).length > 1)) return failure(c);
			const state = query.get("state") ?? "";
			if (!state || state.length > 256) return failure(c);
			let answer: Response;
			try {
				const { api } = await service.auth();
				answer = await oidc.run(() =>
					api.callbackOAuth({
						params: { id: oidc.providerId },
						query: Object.fromEntries(query),
						headers: c.req.raw.headers,
						asResponse: true,
					}),
				);
			} catch {
				return failure(c);
			}
			forwardCookies(c, answer.headers);
			const signedIn = answer.headers
				.getSetCookie()
				.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`) && !cookie.startsWith(`${SESSION_COOKIE}=;`));
			const location = answer.headers.get("Location") ?? "";
			if (answer.status === 302 && signedIn) {
				// Django's login() rotates the CSRF token; the target is the safe next path stored in the state.
				rotateCsrfCookie(c, service.csrf);
				return redirect(c, safeNext(location));
			}
			// A provider error passes through Better Auth unchanged only once the state checked out.
			const providerError = query.get("error");
			const reported = location ? new URL(location, "http://local").searchParams.get("error") : null;
			if (
				providerError &&
				SILENT_ERRORS.has(providerError) &&
				reported === providerError &&
				silentMarker === sha256(state)
			) {
				return redirect(c, "/login/?oidc_silent=1");
			}
			return failure(c);
		})
		.get("/api/appsettings/token/", requireAuth(service.authenticate), requireAdmin, async (c) =>
			c.json({ token: await service.readToken(c.get("userId")) }),
		)
		.delete("/api/appsettings/token/", requireAuth(service.authenticate), requireAdmin, async (c) => {
			// Django answers 500 when there is no token to delete; revoking nothing is not an error here.
			await service.revokeToken(c.get("userId"));
			return c.body(null, 204);
		});
}
