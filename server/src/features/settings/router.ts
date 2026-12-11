import { Hono } from "hono";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { matchChannelTitles } from "../../shared/lib/title-match.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { CustomThemeError } from "./custom-theme.ts";
import { parseSettingsUpdate, settingsFor } from "./schema.ts";
import type { SettingsService } from "./service.ts";

/**
 * /api/appsettings/config/ as AppConfigApiView answers it: every account reads (DRF's AdminWriteOnly),
 * only admins write. Values Django fails on with an uncaught exception throw, so the answer is 500 there too.
 */
export function settingsRouter(deps: { service: SettingsService; authenticate: Authenticate }) {
	const { service } = deps;
	const auth = requireAuth(deps.authenticate);
	return new Hono<AuthEnv>()
		.get("/api/appsettings/config/", auth, async (c) => c.json(settingsFor(await service.read(), c.get("isAdmin"))))
		.post("/api/appsettings/config/", auth, requireAdmin, async (c) => {
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const parsed = parseSettingsUpdate(body.data as Json);
			if ("errors" in parsed) return c.json(parsed.errors, 400);
			const pattern = parsed.update.downloads?.title_filter;
			if (pattern) {
				// Compiled as a channel's filter is on save, so the download path never meets an invalid one.
				try {
					await matchChannelTitles(pattern, []);
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
					return c.json({ downloads: { title_filter: [`Invalid regular expression: ${error.message}`] } }, 400);
				}
			}
			try {
				return c.json(settingsFor(await service.update(parsed.update), c.get("isAdmin")));
			} catch (error) {
				if (error instanceof CustomThemeError) return c.json({ error: error.message }, 400);
				throw error;
			}
		});
}
