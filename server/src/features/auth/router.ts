import { type Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { rotateCsrfCookie } from "../../shared/middleware/csrf.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { parseLogin } from "./schema.ts";
import type { AuthService } from "./service.ts";

function forwardCookies(c: Context, source: Headers): void {
	for (const cookie of source.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
}

/**
 * /api/user/login/, /logout/ and /auth-options/ with Django's answers (user/views.py, user/oidc.py),
 * and the API token of /api/appsettings/token/ (appsettings/views.py TokenView, admins only).
 */
export function authRouter(service: AuthService) {
	return new Hono<AuthEnv>()
		.get("/api/user/auth-options/", (c) =>
			c.json({
				oidc_enabled: service.oidcEnabled,
				oidc_login_url: service.oidcEnabled ? "/api/user/oidc/login/" : null,
				local_login_enabled: !service.oidcEnabled,
			}),
		)
		.post("/api/user/login/", async (c) => {
			// The view is csrf_exempt, but DRF still checks CSRF for a request that already has a session.
			const session = await service.sessionPrincipal(c);
			if (session && "failure" in session && session.failure === "csrf") {
				return c.json({ detail: `CSRF Failed: ${session.reason}` }, 403);
			}
			// OIDC disables password sign-in (backend/docs/oidc.md); its local fallback belongs to authentication.
			if (service.oidcEnabled) return c.json({ error: "Password login disabled" }, 403);
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const parsed = parseLogin(body.data);
			if ("errors" in parsed) return c.json(parsed.errors, 400);
			const cookies = await service.signIn(c, parsed.body);
			if (!cookies) return c.json({ error: "Invalid credentials" }, 400);
			forwardCookies(c, cookies);
			rotateCsrfCookie(c, service.csrf);
			return c.body(null, 204);
		})
		.post("/api/user/logout/", requireAuth(service.authenticate), async (c) => {
			// A token request has no session to end; with a session cookie Better Auth deletes it and clears the cookie.
			if (getCookie(c, SESSION_COOKIE) !== undefined) forwardCookies(c, await service.signOut(c));
			return c.body(null, 204);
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
