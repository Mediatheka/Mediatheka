import { createMiddleware } from "hono/factory";

/** Every response names the server start so clients notice restarts (Django's StartTimeMiddleware). */
export function startTimestamp(start: string) {
	return createMiddleware(async (c, next) => {
		await next();
		c.header("X-Start-Timestamp", start);
	});
}
