import { type Context, Hono } from "hono";
import { type CsrfPolicy, trustedProxies } from "../../shared/middleware/csrf.ts";
import { securityHeaders } from "../../shared/middleware/security-headers.ts";
import { startTimestamp } from "../../shared/middleware/start-timestamp.ts";
import { uiRouter } from "../system/ui.ts";
import { setupRouter } from "./router.ts";
import type { SetupService } from "./service.ts";

/** Tells the web UI that this answer comes from setup mode, so it opens the setup screens. */
export const SETUP_HEADER = "X-Setup-Required";

function unavailable(c: Context) {
	c.header(SETUP_HEADER, "1");
	c.header("Cache-Control", "no-store");
	c.header("Retry-After", "5");
	return c.json({ detail: "YouTube Archivar is not set up yet. Open the web UI to set it up." }, 503);
}

/**
 * The only server while setup is unfinished: health, the setup API, and the web UI for every page, which shows the
 * setup screens. Every other API, media and form request answers 503.
 */
export function createSetupApp(deps: {
	start: string;
	service: SetupService;
	ui: { frontendRoot: string; staticRoot: string };
	forwardedAllowIps: string;
}) {
	const policy: CsrfPolicy = {
		trustedOrigins: [],
		allowedHosts: [],
		secureCookie: false,
		trustsProxy: trustedProxies(deps.forwardedAllowIps),
	};
	const ui = uiRouter({ ...deps.ui, csrf: policy });
	return new Hono()
		.use(securityHeaders())
		.use(startTimestamp(deps.start))
		.get("/api/health/", (c) => c.json("OK"))
		.route("/", setupRouter(deps.service, policy))
		.all("/api/*", unavailable)
		.all("/media/*", unavailable)
		.all("*", async (c, next) => {
			if (c.req.method !== "GET" && c.req.method !== "HEAD") return unavailable(c);
			await next();
		})
		.route("/", ui);
}
