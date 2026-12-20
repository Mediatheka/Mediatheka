import { Hono } from "hono";
import { type AuthEnv, type Authenticate, requireAuth } from "../../shared/middleware/auth.ts";
import type { BuildIdentity, PingResponse } from "./schema.ts";

/** enabled: false for a feature an administrator turned off, which is not degraded. */
export type FeatureHealth = { enabled?: boolean; available: boolean; reason: string | null };

export function systemRouter(deps: {
	build: BuildIdentity;
	authenticate: Authenticate;
	/** Optional features and whether they can work; one that cannot leaves the rest of the app running. */
	features?: () => Promise<Record<string, FeatureHealth>>;
}) {
	return (
		new Hono<AuthEnv>()
			.get("/api/health/", (c) => c.json("OK"))
			// Apart from /api/health/, whose plain "OK" container checks read: an unavailable audiobook library is degraded, not down.
			.get("/api/health/features/", async (c) => {
				const features = (await deps.features?.()) ?? {};
				const degraded = Object.values(features).some((feature) => feature.enabled !== false && !feature.available);
				return c.json({ status: degraded ? "degraded" : "ok", features });
			})
			.get("/api/ping/", requireAuth(deps.authenticate), (c) =>
				c.json({
					response: "pong",
					user: c.get("userId"),
					version: deps.build.version,
					revision: deps.build.revision,
				} satisfies PingResponse),
			)
	);
}
