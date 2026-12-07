import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { type Context, Hono } from "hono";
import { csrfFailureResponse, notFoundResponse } from "../../shared/lib/django-pages.ts";
import { type CsrfPolicy, csrfProblem } from "../../shared/middleware/csrf.ts";
import { guessType } from "./mimetypes.ts";

// Serving the built web UI like backend/common/views_frontend.py and the last patterns of backend/config/urls.py.

export type UiDeps = {
	/** Vite's build output, Django's FRONTEND_ROOT. */
	frontendRoot: string;
	/** collectstatic output, Django's STATIC_ROOT. */
	staticRoot: string;
	/** Django's CsrfViewMiddleware runs before these views, so unsafe methods meet it before the 405. */
	csrf: CsrfPolicy;
};

/** Django's BASE_DIR is APP_APP_DIR in the image: the build goes to /app/static, collectstatic to /app/staticfiles. */
export function uiRoots(appDir: string): Pick<UiDeps, "frontendRoot" | "staticRoot"> {
	return { frontendRoot: join(appDir, "static"), staticRoot: join(appDir, "staticfiles") };
}

const ASSET_CACHE: Readonly<Record<string, string>> = {
	assets: "public, max-age=31536000, immutable",
	css: "no-cache, must-revalidate",
	favicon: "public, max-age=3600",
	font: "public, max-age=3600",
	img: "public, max-age=3600",
};
const STATIC_CACHE = "public, max-age=3600";
const INDEX_CACHE = "no-store, no-cache, must-revalidate";

type Route =
	| { kind: "file"; root: "frontend" | "static"; path: string; cacheControl: string }
	| { kind: "index" }
	| { kind: "redirect"; route: string };

// The URL patterns in Django's order; `path` converters are [^\n]+, the fallback excludes api, admin, media, static
// and old. The path is Django's path_info without its leading slash.
function resolveRoute(path: string): Route | null {
	const staticFile = /^static\/([^\n]+)$/.exec(path);
	if (staticFile) return { kind: "file", root: "static", path: staticFile[1] ?? "", cacheControl: STATIC_CACHE };
	const asset = /^(assets|css|favicon|font|img)\/([^\n]+)$/.exec(path);
	if (asset) {
		const directory = asset[1] ?? "";
		return {
			kind: "file",
			root: "frontend",
			path: `${directory}/${asset[2] ?? ""}`,
			cacheControl: ASSET_CACHE[directory] ?? STATIC_CACHE,
		};
	}
	if (path === "new/") return { kind: "redirect", route: "" };
	const legacy = /^new\/([^\n]+)$/.exec(path);
	if (legacy) return { kind: "redirect", route: legacy[1] ?? "" };
	if (/^(?!(?:api|admin|media|static|old)(?:\/|$))[^\n]*$/.test(path)) return { kind: "index" };
	return null;
}

type NodeBindings = { incoming?: { url?: string } };

// The request target as the client sent it (uvicorn hands it to Django unnormalised); app.request in tests has none.
function requestTarget(c: Context): string {
	const raw = (c.env as NodeBindings | undefined)?.incoming?.url;
	if (raw?.startsWith("/")) return raw;
	const url = new URL(raw ?? c.req.url);
	return url.pathname + url.search;
}

// urllib.parse.unquote: percent escapes and raw bytes decode as UTF-8, invalid sequences become U+FFFD.
function unquote(value: string): string {
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	for (let i = 0; i < value.length; ) {
		const hex = value.slice(i + 1, i + 3);
		if (value[i] === "%" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
			bytes.push(Number.parseInt(hex, 16));
			i += 3;
			continue;
		}
		const char = String.fromCodePoint(value.codePointAt(i) ?? 0);
		const code = char.codePointAt(0) ?? 0;
		// Node hands the raw request line over byte by byte.
		if (code <= 0xff) bytes.push(code);
		else bytes.push(...encoder.encode(char));
		i += char.length;
	}
	return new TextDecoder().decode(Uint8Array.from(bytes));
}

// django.utils.encoding.iri_to_uri: quote() with Django's safe characters.
function iriToUri(iri: string): string {
	let uri = "";
	for (const char of iri) {
		uri += /^[A-Za-z0-9_.\-~/#%[\]=:;$&()+,!?*@']$/.test(char) ? char : encodeURIComponent(char);
	}
	return uri;
}

// _serve_file: the resolved path must stay below the root and be a file; symbolic links are followed first.
async function serveFile(root: string, relative: string, cacheControl: string): Promise<Response> {
	let file: string;
	let base: string;
	try {
		base = await realpath(root);
		file = await realpath(resolve(base, relative));
		if (!(file === base || file.startsWith(base + sep)) || !(await stat(file)).isFile()) return notFoundResponse();
	} catch {
		return notFoundResponse();
	}
	const body = await readFile(file);
	const { type, encoding } = guessType(file.slice(file.lastIndexOf(sep) + 1));
	const headers: Record<string, string> = {
		"Content-Type": type ?? "application/octet-stream",
		"Content-Length": String(body.byteLength),
		"Cache-Control": cacheControl,
	};
	if (encoding) headers["Content-Encoding"] = encoding;
	return new Response(body, { status: 200, headers });
}

async function serveIndex(frontendRoot: string): Promise<Response> {
	const response = await serveFile(frontendRoot, "index.html", INDEX_CACHE);
	if (response.status === 200) {
		response.headers.set("Pragma", "no-cache");
		response.headers.set("Expires", "0");
	}
	return response;
}

/**
 * The web UI and everything else no feature router answered: Django's 404 page for paths no pattern resolves.
 * Mount it last.
 */
export function uiRouter(deps: UiDeps) {
	return new Hono().all("*", async (c) => {
		const target = requestTarget(c);
		const query = target.includes("?") ? target.slice(target.indexOf("?") + 1) : "";
		const route = resolveRoute(unquote(target.split("?")[0] ?? "").replace(/^\//, ""));
		if (route === null) return notFoundResponse();

		// require_safe answers 405 after CsrfViewMiddleware passed the request.
		if (c.req.method !== "GET" && c.req.method !== "HEAD") {
			const problem = await csrfProblem(c, deps.csrf);
			if (problem) return csrfFailureResponse(problem);
			return new Response(null, {
				status: 405,
				headers: { Allow: "GET, HEAD", "Content-Type": "text/html; charset=utf-8", "Content-Length": "0" },
			});
		}

		switch (route.kind) {
			case "index":
				return serveIndex(deps.frontendRoot);
			case "file":
				return serveFile(
					route.root === "frontend" ? deps.frontendRoot : deps.staticRoot,
					route.path,
					route.cacheControl,
				);
			case "redirect": {
				// legacy_new_redirect: leading slashes and backslashes go, so the target stays on this site.
				const location = `/${route.route.replace(/^[/\\]+/, "")}${query ? `?${query}` : ""}`;
				return new Response(null, {
					status: 302,
					headers: {
						Location: iriToUri(location),
						"Content-Type": "text/html; charset=utf-8",
						"Content-Length": "0",
					},
				});
			}
		}
	});
}
