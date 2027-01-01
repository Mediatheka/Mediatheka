import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { isChannelId, isVideoId } from "../sources/index.ts";
import type { Principal } from "./auth.ts";

/** The account of a browser extension's key, with its current role. */
export type ExtensionPrincipal = Principal & { keyId: number };

export type ExtensionKeys = {
	/** The account a key belongs to now, or null for an unknown, revoked or expired key. */
	resolve(key: string): Promise<ExtensionPrincipal | null>;
	/** Called for each admitted request; a refused one is no use and does not prolong the key. */
	recordUse(keyId: number): Promise<void>;
};

/** Without the auth feature every key is invalid. */
export const noExtensionKeys: ExtensionKeys = { resolve: async () => null, recordUse: async () => {} };

export const INVALID_EXTENSION_KEY = "Invalid extension key.";
const NOT_ALLOWED = "This key cannot be used here.";

const KEY = /^mtx_[0-9a-f]{64}$/;
// The whole first word of the header, so a malformed rest still counts as this scheme and is refused.
const SCHEME = /^\s*extension(?![!#$%&'*+.^_`|~0-9a-z-])/i;
const HEADER = /^\s*extension[ \t]+(\S+)\s*$/i;
const PRINCIPAL = "extensionPrincipal";

const isPlaylistId = (id: string) => /^[-a-zA-Z0-9_]+$/.test(id) && id !== "custom";

// What a key may do, and nothing else: "METHOD path", {} standing for one ID the check accepts. The routes still
// check the account's role. A new route is refused until it is listed here.
const ENDPOINTS: readonly (readonly [endpoint: string, isId?: (id: string) => boolean])[] = [
	["GET /api/user/account/"],
	["DELETE /api/user/extension-key/current/"],
	["GET /api/health/features/"],
	["GET /api/channel/request/"],
	["POST /api/channel/request/"],
	["GET /api/channel/search/"],
	["POST /api/channel/{}/follow/", isChannelId],
	["DELETE /api/channel/{}/follow/", isChannelId],
	["POST /api/channel/"],
	["GET /api/video/{}/", isVideoId],
	["GET /api/download/{}/", isVideoId],
	["POST /api/download/"],
	["GET /api/playlist/{}/", isPlaylistId],
	["POST /api/playlist/"],
	["POST /api/playlist/{}/", isPlaylistId],
	["GET /api/appsettings/cookie/"],
	["PUT /api/appsettings/cookie/"],
];

/**
 * path is Hono's c.req.path, the one its router matches: percent-decoded except for reserved characters, so an
 * encoded slash stays %2F and no ID check accepts it. HEAD, which Hono answers with the GET route, is not GET here.
 */
function allowed(method: string, path: string): boolean {
	const request = `${method} ${path}`;
	return ENDPOINTS.some(([endpoint, isId]) => {
		if (!isId) return request === endpoint;
		const [before = "", after = ""] = endpoint.split("{}");
		if (request.length <= before.length + after.length) return false;
		if (!request.startsWith(before) || !request.endsWith(after)) return false;
		return isId(request.slice(before.length, -after.length));
	});
}

/** Whether the request names the Extension scheme, in whatever form; then no other credential counts. */
export function hasExtensionScheme(c: Context): boolean {
	return SCHEME.test(c.req.header("Authorization") ?? "");
}

/** The key's account once the gate let the request through. */
export function extensionPrincipal(c: Context): ExtensionPrincipal | null {
	return c.get(PRINCIPAL) ?? null;
}

/**
 * Decides every request with an extension key before any route runs, public ones included: a bad key and a route
 * outside ENDPOINTS are refused. Mount it before every route.
 */
export function extensionKeyGate(keys: ExtensionKeys) {
	return createMiddleware(async (c, next) => {
		if (!hasExtensionScheme(c)) return next();
		const key = HEADER.exec(c.req.header("Authorization") ?? "")?.[1] ?? "";
		const principal = KEY.test(key) ? await keys.resolve(key) : null;
		if (!principal) return c.json({ detail: INVALID_EXTENSION_KEY }, 403);
		if (!allowed(c.req.method, c.req.path)) return c.json({ detail: NOT_ALLOWED }, 403);
		await keys.recordUse(principal.keyId);
		c.set(PRINCIPAL, principal);
		return next();
	});
}
