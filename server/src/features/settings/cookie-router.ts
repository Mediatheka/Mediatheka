import { Hono } from "hono";
import { booleanField, charField, type Json } from "../../shared/lib/drf-fields.ts";
import { isHtmlInput, parseFlat } from "../../shared/lib/drf-serializer.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import type { Cookies } from "../../shared/ytdlp/index.ts";

export type CookieDeps = {
	/** The yt-dlp adapter's cookie handling; the web role passes the bundled yt-dlp's. */
	cookies: Pick<Cookies, "status" | "check" | "put" | "revoke">;
};

const PATH = "/api/appsettings/cookie/";

// CookieUpdateSerializer: cookie is a required, trimmed CharField; sync defaults to False.
const UPDATE = {
	cookie: { field: charField({ allowNull: false }), required: true },
	sync: { field: booleanField(), required: false, emptyHtml: false },
};

/**
 * /api/appsettings/cookie/ as CookieView answers it, AdminOnly: GET reports the stored validation, POST validates
 * against YouTube (or reuses the cached answer), PUT imports or syncs a cookie, DELETE revokes it. Cookie text never
 * leaves the adapter: answers carry only the validation state.
 */
export function cookieRouter({ cookies, authenticate }: CookieDeps & { authenticate: Authenticate }) {
	const admin = [requireAuth(authenticate), requireAdmin] as const;
	return new Hono<AuthEnv>()
		.get(PATH, ...admin, async (c) => c.json(await cookies.status()))
		.post(PATH, ...admin, async (c) => c.json(await cookies.check()))
		.put(PATH, ...admin, async (c) => {
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const parsed = parseFlat(body.data as Json, UPDATE, { html: isHtmlInput(c.req.header("Content-Type")) });
			if (!parsed.ok) return c.json(parsed.errors, 400);
			const answer = await cookies.put(parsed.value.cookie as string, parsed.value.sync === true);
			return answer.ok ? c.json(answer.body) : c.json({ error: answer.error }, answer.status);
		})
		.delete(PATH, ...admin, async (c) => {
			await cookies.revoke();
			return c.body(null, 204);
		})
		.on(["PATCH"], PATH, ...admin, methodNotAllowed("GET, POST, PUT, DELETE, HEAD, OPTIONS"));
}
