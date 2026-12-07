import { createMiddleware } from "hono/factory";
import { TrieRouter } from "hono/router/trie-router";

// Django's CommonMiddleware with APPEND_SLASH (on by default; DEBUG off): a 404 for a path without its trailing slash
// becomes a 301 to the slashed path, query string kept, for every method, when the path itself matches no URL pattern
// and the slashed one does. Only the API's own routes count: the web UI, /media/ and static files keep their answers.

export type KnownRoute = Readonly<{ path: string }>;

/** Any path one of the routes answers, whatever the method, as Django's is_valid_path resolves without one. */
function matcher(routes: readonly KnownRoute[], prefix: string): (path: string) => boolean {
	const router = new TrieRouter<true>();
	for (const { path } of routes) {
		if (!path.startsWith(prefix)) continue;
		// Django's <path:…> converter needs at least one character; Hono's trailing * also matches none.
		router.add("ALL", path.endsWith("/*") ? `${path.slice(0, -1)}:rest{.+}` : path, true);
	}
	return (path) => router.match("GET", path)[0].length > 0;
}

/**
 * routes are read on the first request, once the app has registered all of them; mount this before every route and
 * inside the middleware Django runs outside CommonMiddleware (security headers, start timestamp).
 */
export function appendSlash(routes: () => readonly KnownRoute[], prefix = "/api/") {
	let known: ((path: string) => boolean) | undefined;
	return createMiddleware(async (c, next) => {
		await next();
		const path = c.req.path;
		if (c.res.status !== 404 || path.endsWith("/") || !path.startsWith(prefix)) return;
		known ??= matcher(routes(), prefix);
		if (known(path) || !known(`${path}/`)) return;
		const url = new URL(c.req.url);
		// Django replaces the response, so none of the 404's headers carry over; assigning over it would copy them.
		c.res = undefined;
		c.res = new Response(null, {
			status: 301,
			headers: {
				Location: `${url.pathname}/${url.search}`,
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": "0",
			},
		});
	});
}
