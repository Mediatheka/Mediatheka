import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

export type AuthResult = { userId: number } | { failure: "missing" | "invalid-token" };

export type Authenticate = (c: Context) => Promise<AuthResult>;

// Django REST framework's messages; its session authentication answers 403, not 401.
const MESSAGES = {
	missing: "Authentication credentials were not provided.",
	"invalid-token": "Invalid token.",
} as const;

/**
 * No accounts, sessions or API tokens exist on this server yet (account sessions add them),
 * so a presented token can only be invalid.
 */
export const noAccounts: Authenticate = async (c) =>
	/^Token\s/i.test(c.req.header("Authorization") ?? "") ? { failure: "invalid-token" } : { failure: "missing" };

export type AuthEnv = { Variables: { userId: number } };

export function requireAuth(authenticate: Authenticate) {
	return createMiddleware<AuthEnv>(async (c, next) => {
		const result = await authenticate(c);
		if ("failure" in result) return c.json({ detail: MESSAGES[result.failure] }, 403);
		c.set("userId", result.userId);
		await next();
	});
}
