import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { rotateCsrfCookie } from "../../shared/middleware/csrf.ts";
import { extensionPrincipal } from "../../shared/middleware/extension-key.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { CALLBACK_PATH, SILENT_ERRORS, safeNext } from "./oidc.ts";
import { TRANSACTION_SECONDS } from "./oidc-transactions.ts";
import { parseExtensionKeyName, parseLogin } from "./schema.ts";
import type { AuthService } from "./service.ts";

// Django's never_cache.
const NEVER_CACHE = "max-age=0, no-cache, no-store, must-revalidate, private";
// Better Auth redirects every refused callback here; the callback route answers with Django's redirects instead.
const OIDC_FAILED = "/login/?oidc_error=1";
// The browser's sign-in in progress, signed: its state and whether it asked with prompt=none (oidc-transactions.ts).
const TRANSACTION_COOKIE = "oidc_transaction";
const TRANSACTION_COOKIE_PATH = "/api/user/oidc/";

function forwardCookies(c: Context, source: Headers): void {
	for (const cookie of source.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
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
 * the API token of /api/appsettings/token/ (appsettings/views.py TokenView, admins only),
 * and the keys of browser extensions under /api/user/extension-key/.
 */
export function authRouter(service: AuthService) {
	const { oidc } = service;
	// A session with its CSRF check, never a token or a key: a leaked credential must not mint another.
	const sessionOnly = requireAuth(async (c) => (await service.sessionPrincipal(c)) ?? { failure: "missing" });
	return new Hono<AuthEnv>()
		.get("/api/user/auth-options/", (c) =>
			c.json({
				oidc_enabled: service.oidcEnabled,
				oidc_login_url: service.oidcEnabled ? "/api/user/oidc/login/" : null,
				// Decision 7: with OIDC the form stays for the APP_USERNAME fallback; Django reported false.
				local_login_enabled: service.passwordLogin.kind !== "nobody",
			}),
		)
		.post("/api/user/firefox-proof/", async (c) => {
			c.header("Cache-Control", NEVER_CACHE);
			const proof = await service.issueFirefoxProof(c);
			return proof ? c.json({ proof }) : c.json({ detail: "Firefox write denied." }, 403);
		})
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
			// The name alone is not enough: only a local administrator with a password is the fallback.
			if (policy.kind === "only" && !(await service.isFallbackAdmin(policy.username))) return disabled();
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
		.get("/api/user/extension-key/", sessionOnly, async (c) => {
			const keys = await service.listExtensionKeys(c.get("userId"));
			c.header("Cache-Control", NEVER_CACHE);
			return c.json({
				data: keys.map(({ id, name, created, lastUsed }) => ({
					id,
					name,
					created: created.toISOString(),
					last_used: lastUsed?.toISOString() ?? null,
				})),
			});
		})
		.post("/api/user/extension-key/", sessionOnly, async (c) => {
			c.header("Cache-Control", NEVER_CACHE);
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const parsed = parseExtensionKeyName(body.data);
			if ("errors" in parsed) return c.json(parsed.errors, 400);
			const created = await service.createExtensionKey(c, parsed.name);
			if (!created) return c.json({ detail: "Authentication credentials were not provided." }, 403);
			const { id, key, name } = created;
			return c.json({ id, key, name, created: created.created.toISOString() }, 201);
		})
		.delete("/api/user/extension-key/current/", requireAuth(service.authenticate), async (c) => {
			// Only a request made with a key has a current one.
			const principal = extensionPrincipal(c);
			if (!principal) return c.json({ detail: "Not found." }, 404);
			await service.revokeExtensionKey(principal.userId, principal.keyId);
			return c.body(null, 204);
		})
		.delete("/api/user/extension-key/:id/", sessionOnly, async (c) => {
			const id = /^[0-9]{1,15}$/.test(c.req.param("id")) ? Number(c.req.param("id")) : null;
			const revoked = id !== null && (await service.revokeExtensionKey(c.get("userId"), id));
			return revoked ? c.body(null, 204) : c.json({ detail: "Not found." }, 404);
		})
		.get("/api/user/oidc/login/", async (c) => {
			if (!oidc.enabled) return unavailable(c);
			try {
				const silent = c.req.query("prompt") === "none";
				const transactions = service.oidcTransactions;
				await transactions.begin((await transactions.read(getCookie(c, TRANSACTION_COOKIE)))?.state ?? null);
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
				// One sign-in at a time per browser: the next start deletes this one's state.
				setCookie(c, TRANSACTION_COOKIE, await transactions.cookie(state, silent), {
					path: TRANSACTION_COOKIE_PATH,
					httpOnly: true,
					sameSite: "Lax",
					secure: service.csrf.secureCookie,
					maxAge: TRANSACTION_SECONDS,
				});
				c.header("Cache-Control", NEVER_CACHE);
				return c.redirect(response.url, 302);
			} catch {
				return failure(c);
			}
		})
		.get(CALLBACK_PATH, async (c) => {
			if (!oidc.enabled) return unavailable(c);
			const query = new URL(c.req.url).searchParams;
			const transaction = await service.oidcTransactions.read(getCookie(c, TRANSACTION_COOKIE));
			if (["state", "code", "error"].some((key) => query.getAll(key).length > 1)) return failure(c);
			const state = query.get("state") ?? "";
			if (!state || state.length > 256) return failure(c);
			// This browser's sign-in, claimed by exactly one request before any code exchange (user/oidc.py's fence).
			if (transaction?.state !== state) return failure(c);
			// Malformed callbacks above leave the sign-in to the real one, as Django's fence does.
			deleteCookie(c, TRANSACTION_COOKIE, { path: TRANSACTION_COOKIE_PATH });
			let answer: Response;
			try {
				if (!(await service.oidcTransactions.claim(state))) return failure(c);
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
			if (providerError && SILENT_ERRORS.has(providerError) && reported === providerError && transaction.silent) {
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
