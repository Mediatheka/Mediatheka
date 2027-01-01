import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { INVALID_EXTENSION_KEY } from "./extension-key.ts";

/** A signed-in account; isAdmin is Django's check_admin (is_staff or member of the group "admin"). */
export type Principal = { userId: number; isAdmin: boolean };

export type AuthResult =
	| Principal
	| { failure: "missing" | "invalid-token" | "extension-key" }
	// A malformed "Authorization: Token" header, with DRF's message.
	| { failure: "token-header"; reason: string }
	// A session request that fails the CSRF check (shared/middleware/csrf.ts), as DRF's SessionAuthentication rejects it.
	| { failure: "csrf"; reason: string };

/** Injected by app.ts (features/auth), so this layer never imports a feature. */
export type Authenticate = (c: Context) => Promise<AuthResult>;

// Django REST framework's messages; its session authentication answers 403, not 401.
const MESSAGES = {
	missing: "Authentication credentials were not provided.",
	"invalid-token": "Invalid token.",
	"extension-key": INVALID_EXTENSION_KEY,
	forbidden: "You do not have permission to perform this action.",
} as const;

// Python's bytes.split(): runs of ASCII whitespace separate the parts.
const ASCII_WHITESPACE = /[ \t\n\r\v\f]+/;

/**
 * DRF's TokenAuthentication reading "Authorization: Token <key>": null when the header names no token,
 * so session-only and anonymous requests fall through; otherwise the key or why the header is malformed.
 */
export function readTokenHeader(c: Context): { key: string } | { failure: "token-header"; reason: string } | null {
	const parts = (c.req.header("Authorization") ?? "").split(ASCII_WHITESPACE).filter(Boolean);
	if (parts[0]?.toLowerCase() !== "token") return null;
	if (parts.length === 1) return { failure: "token-header", reason: "Invalid token header. No credentials provided." };
	if (parts.length > 2) {
		return { failure: "token-header", reason: "Invalid token header. Token string should not contain spaces." };
	}
	// Header values arrive as Latin-1 bytes; DRF decodes the key as UTF-8.
	try {
		return { key: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(parts[1] ?? "", "latin1")) };
	} catch {
		return {
			failure: "token-header",
			reason: "Invalid token header. Token string should not contain invalid characters.",
		};
	}
}

/** Without the auth feature no account can sign in, so a presented token can only be invalid. */
export const noAccounts: Authenticate = async (c) => {
	const token = readTokenHeader(c);
	if (token === null) return { failure: "missing" };
	return "failure" in token ? token : { failure: "invalid-token" };
};

export type AuthEnv = { Variables: { userId: number; isAdmin: boolean } };

export function requireAuth(authenticate: Authenticate) {
	return createMiddleware<AuthEnv>(async (c, next) => {
		const result = await authenticate(c);
		if ("failure" in result) {
			const detail =
				result.failure === "csrf"
					? `CSRF Failed: ${result.reason}`
					: result.failure === "token-header"
						? result.reason
						: MESSAGES[result.failure];
			return c.json({ detail }, 403);
		}
		c.set("userId", result.userId);
		c.set("isAdmin", result.isAdmin);
		await next();
	});
}

/** DRF's AdminOnly after requireAuth: ordinary accounts get 403. */
export const requireAdmin = createMiddleware<AuthEnv>(async (c, next) => {
	if (!c.get("isAdmin")) return c.json({ detail: MESSAGES.forbidden }, 403);
	await next();
});
