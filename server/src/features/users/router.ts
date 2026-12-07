import { Hono } from "hono";
import { drfDateTime } from "../../shared/lib/datetime.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type AuthEnv, type Authenticate, requireAuth } from "../../shared/middleware/auth.ts";
import { parseUserConfigUpdate } from "./schema.ts";
import type { UsersService } from "./service.ts";

// DRF reads these through QueryDict, where "" of a nullable field means null.
const HTML_MEDIA_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data"];

function isHtmlInput(contentType: string | undefined): boolean {
	const mediaType = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return HTML_MEDIA_TYPES.includes(mediaType);
}

/**
 * /api/user/account/ (UserAccountView) and /api/user/me/ (UserConfigView): every signed-in account,
 * always its own record. timeZone is Django's TIME_ZONE, the TZ variable.
 */
export function usersRouter(deps: { service: UsersService; authenticate: Authenticate; timeZone: string }) {
	const { service, timeZone } = deps;
	const auth = requireAuth(deps.authenticate);
	return new Hono<AuthEnv>()
		.get("/api/user/account/", auth, async (c) => {
			const { lastLogin, ...account } = await service.account(c.get("userId"));
			return c.json({
				id: account.id,
				name: account.name,
				is_superuser: account.is_superuser,
				is_staff: account.is_staff,
				groups: account.groups,
				user_permissions: account.user_permissions,
				last_login: lastLogin === null ? null : drfDateTime(lastLogin, timeZone),
				can_manage_app: account.can_manage_app,
				can_administer: account.can_administer,
			});
		})
		.get("/api/user/me/", auth, async (c) => c.json(await service.readConfig(c.get("userId"))))
		.post("/api/user/me/", auth, async (c) => {
			const body = await readBody(c.req.raw);
			if ("status" in body) return c.json({ detail: body.detail }, body.status);
			const parsed = parseUserConfigUpdate(body.data as Json, { html: isHtmlInput(c.req.header("Content-Type")) });
			if ("errors" in parsed) return c.json(parsed.errors, 400);
			return c.json(await service.updateConfig(c.get("userId"), parsed.update));
		});
}
