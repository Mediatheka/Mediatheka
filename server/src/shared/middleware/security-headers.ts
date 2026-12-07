import { createMiddleware } from "hono/factory";

// Django's SecurityMiddleware and XFrameOptionsMiddleware with their defaults (backend/config/settings.py sets none
// of SECURE_* or X_FRAME_OPTIONS): each header only when the response does not set it already.
const DEFAULTS: ReadonlyArray<readonly [string, string]> = [
	["X-Content-Type-Options", "nosniff"],
	["Referrer-Policy", "same-origin"],
	["Cross-Origin-Opener-Policy", "same-origin"],
	["X-Frame-Options", "DENY"],
];

export function securityHeaders() {
	return createMiddleware(async (c, next) => {
		await next();
		for (const [name, value] of DEFAULTS) {
			if (!c.res.headers.has(name)) c.header(name, value);
		}
	});
}
