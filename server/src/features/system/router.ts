import { Hono } from "hono";
import { type AuthEnv, type Authenticate, requireAuth } from "../../shared/middleware/auth.ts";
import type { BuildIdentity, PingResponse } from "./schema.ts";

export function systemRouter(deps: { build: BuildIdentity; authenticate: Authenticate }) {
	return new Hono<AuthEnv>()
		.get("/api/health/", (c) => c.json("OK"))
		.get("/api/ping/", requireAuth(deps.authenticate), (c) =>
			c.json({
				response: "pong",
				user: c.get("userId"),
				version: deps.build.version,
				revision: deps.build.revision,
			} satisfies PingResponse),
		);
}
