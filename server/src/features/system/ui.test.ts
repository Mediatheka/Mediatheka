import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { allowedHosts, trustedOrigins, trustedProxies } from "../../shared/middleware/csrf.ts";
import { guessType } from "./mimetypes.ts";
import { uiRoots } from "./ui.ts";

const build = { version: "v2026.12.06.2042", revision: "b".repeat(40) };
const csrf = {
	trustedOrigins: trustedOrigins("http://localhost:8000"),
	secureCookie: false,
	allowedHosts: allowedHosts("http://localhost:8000"),
	trustsProxy: trustedProxies("127.0.0.1"),
};
const CSRF_SECRET = "abcdefghijklmnopqrstuvwxyzABCDEF";
// The contract's recording of Django's 404 page (contract/cases/40-frontend.json).
const NOT_FOUND_SHA = "5547992afdadb59737c5c0feb1a35dff294cd27145bf290c031737ecf8a2577d";
// Django's CSRF failure page for a missing cookie, as Django 6.0.9 answered POST / without one.
const CSRF_NO_COOKIE_SHA = "5f605387ee2a48a64734b723ed0ccb4b232943fb1883cb26c654f3b7314b2ed7";

let directory: string;
let app: ReturnType<typeof createApp>;

const sha256 = async (response: Response) =>
	createHash("sha256")
		.update(Buffer.from(await response.arrayBuffer()))
		.digest("hex");

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "ui-"));
	const roots = uiRoots(join(directory, "app"));
	await mkdir(join(roots.frontendRoot, "assets"), { recursive: true });
	await mkdir(join(roots.frontendRoot, "css"), { recursive: true });
	await mkdir(join(roots.frontendRoot, "favicon"), { recursive: true });
	await mkdir(join(roots.frontendRoot, "old"), { recursive: true });
	await mkdir(join(roots.staticRoot, "admin/css"), { recursive: true });
	await writeFile(join(roots.frontendRoot, "index.html"), "new entry");
	await writeFile(join(roots.frontendRoot, "old/index.html"), "classic entry");
	await writeFile(join(roots.frontendRoot, "assets/new.js"), "new asset");
	await writeFile(join(roots.frontendRoot, "assets/new.js.map"), "{}");
	await writeFile(join(roots.frontendRoot, "assets/packed.js.gz"), "gzip bytes");
	await writeFile(join(roots.frontendRoot, "css/site.css"), "body {}");
	await writeFile(join(roots.frontendRoot, "favicon/favicon.ico"), "icon");
	await writeFile(join(roots.staticRoot, "admin/css/base.css"), "admin css");
	await writeFile(join(directory, "secret.txt"), "outside");
	await symlink(join(directory, "secret.txt"), join(roots.frontendRoot, "assets/outside.js"));
	app = createApp({ build, start: "s1", ui: { ...roots, csrf } });
	return () => rm(directory, { recursive: true, force: true });
});

describe("web UI", () => {
	it("serves the entry point for root and client-side routes without caching", async () => {
		for (const path of [
			"/",
			"/video/abc",
			"/login/?logged_out=1",
			"/new",
			"/oldx",
			"/apix",
			"/assets/",
			"/favicon.ico",
		]) {
			const response = await app.request(path);
			expect(response.status, path).toBe(200);
			expect(await response.text(), path).toBe("new entry");
			expect(response.headers.get("content-type")).toBe("text/html");
			expect(response.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate");
			expect(response.headers.get("pragma")).toBe("no-cache");
			expect(response.headers.get("expires")).toBe("0");
			expect(response.headers.get("x-start-timestamp")).toBe("s1");
		}
		const head = await app.request("/", { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		expect(head.headers.get("content-length")).toBe("9");
	});

	it("adds Django's security headers", async () => {
		const response = await app.request("/");
		expect(response.headers.get("x-frame-options")).toBe("DENY");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("referrer-policy")).toBe("same-origin");
		expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
	});

	it("serves build assets with their directory's cache policy and Python's content types", async () => {
		const asset = await app.request("/assets/new.js");
		expect(asset.status).toBe(200);
		expect(await asset.text()).toBe("new asset");
		expect(asset.headers.get("content-type")).toBe("text/javascript");
		expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

		const map = await app.request("/assets/new.js.map");
		expect(map.headers.get("content-type")).toBe("application/octet-stream");

		const packed = await app.request("/assets/packed.js.gz");
		expect(packed.headers.get("content-type")).toBe("text/javascript");
		expect(packed.headers.get("content-encoding")).toBe("gzip");

		const css = await app.request("/css/site.css");
		expect(css.headers.get("content-type")).toBe("text/css");
		expect(css.headers.get("cache-control")).toBe("no-cache, must-revalidate");

		const icon = await app.request("/favicon/favicon.ico");
		expect(icon.headers.get("content-type")).toBe("image/vnd.microsoft.icon");
		expect(icon.headers.get("cache-control")).toBe("public, max-age=3600");

		const admin = await app.request("/static/admin/css/base.css");
		expect(await admin.text()).toBe("admin css");
		expect(admin.headers.get("cache-control")).toBe("public, max-age=3600");
	});

	it("answers Django's 404 page for missing files, excluded prefixes and paths outside the root", async () => {
		for (const path of [
			"/assets/missing.js",
			"/font/missing.woff2",
			"/static/missing.css",
			"/static/",
			"/static",
			"/assets/outside.js",
			"/assets/..%2F..%2Fsecret.txt",
			"/static/%2Fetc%2Fhosts",
			"/old",
			"/old/",
			"/old/index.html",
			"/old/video/abc?t=12",
			"/api",
			"/api/not-a-route",
			"/media/not-a-file",
			"/admin/",
		]) {
			const response = await app.request(path);
			expect(response.status, path).toBe(404);
			expect(response.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
			expect(await sha256(response), path).toBe(NOT_FOUND_SHA);
		}
		expect((await app.request("/old/x", { method: "POST" })).status).toBe(404);
		expect((await app.request("/old/", { method: "HEAD" })).status).toBe(404);
	});

	it("redirects the former /new/ prefix to the same route at root", async () => {
		for (const [path, target] of [
			["/new/", "/"],
			["/new/video/abc?t=12", "/video/abc?t=12"],
			["/new/settings/", "/settings/"],
			["/new/channel/UCcontractAAAAAAAAAAAAAA/?tab=videos", "/channel/UCcontractAAAAAAAAAAAAAA/?tab=videos"],
			["/new//evil.test/", "/evil.test/"],
			["/new/%5C%5Cevil.test/", "/evil.test/"],
			["/new/a%2Fb", "/a/b"],
			["/new/%C3%A9t%C3%A9/x%20y?q=%C3%A9", "/%C3%A9t%C3%A9/x%20y?q=%C3%A9"],
		] as const) {
			const response = await app.request(path);
			expect(response.status, path).toBe(302);
			expect(response.headers.get("location"), path).toBe(target);
			expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
			expect(await response.text()).toBe("");
		}
	});

	it("checks CSRF on unsafe methods before refusing them like require_safe", async () => {
		const refused = await app.request("/", { method: "POST" });
		expect(refused.status).toBe(403);
		expect(refused.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(await sha256(refused)).toBe(CSRF_NO_COOKIE_SHA);

		const headers = { Cookie: `csrftoken=${CSRF_SECRET}`, "X-CSRFToken": CSRF_SECRET };
		for (const [method, path] of [
			["POST", "/"],
			["DELETE", "/assets/new.js"],
			["PUT", "/new/"],
		] as const) {
			const response = await app.request(path, { method, headers });
			expect(response.status, `${method} ${path}`).toBe(405);
			expect(response.headers.get("allow")).toBe("GET, HEAD");
			expect(await response.text()).toBe("");
		}
		const options = await app.request("/", { method: "OPTIONS" });
		expect(options.status).toBe(405);
	});

	it("leaves feature routes to their routers", async () => {
		const response = await app.request("/api/health/");
		expect(response.status).toBe(200);
		expect(await response.json()).toBe("OK");
	});
});

describe("guessType", () => {
	it("follows Python's mimetypes for names, suffixes and encodings", () => {
		expect(guessType("index.html")).toEqual({ type: "text/html", encoding: null });
		expect(guessType("logo.SVG")).toEqual({ type: "image/svg+xml", encoding: null });
		expect(guessType("site.webmanifest")).toEqual({ type: "application/manifest+json", encoding: null });
		expect(guessType("font.woff2")).toEqual({ type: "font/woff2", encoding: null });
		expect(guessType("archive.tgz")).toEqual({ type: "application/x-tar", encoding: "gzip" });
		expect(guessType("bundle.js.GZ")).toEqual({ type: "application/gzip", encoding: null });
		expect(guessType(".htaccess")).toEqual({ type: null, encoding: null });
		expect(guessType("README")).toEqual({ type: null, encoding: null });
	});
});

// Django's APPEND_SLASH (shared/middleware/append-slash.ts) on the assembled app, beside the web UI's own paths.
describe("trailing slash", () => {
	it.each(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
		"redirects %s of a known API route without its slash, query kept",
		async (method) => {
			const response = await app.request("/api/health?verbose=1&x=%2F", { method });
			expect(response.status).toBe(301);
			expect(response.headers.get("location")).toBe("/api/health/?verbose=1&x=%2F");
			expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(response.headers.get("x-start-timestamp")).toBe("s1");
			expect(await response.text()).toBe("");
		},
	);

	it("redirects a parameterised route only when the slashed path matches it", async () => {
		expect((await app.request("/api/ping")).headers.get("location")).toBe("/api/ping/");
		for (const path of ["/api/health/x", "/api/not-a-route", "/api"]) {
			const response = await app.request(path);
			expect(response.status, path).toBe(404);
			expect(response.headers.get("location"), path).toBeNull();
		}
		expect(await sha256(await app.request("/api/not-a-route"))).toBe(NOT_FOUND_SHA);
	});

	it("returns 404 for removed routes", async () => {
		const response = await app.request("/api/debug/issues");
		expect(response.status).toBe(404);
	});

	it("leaves the web UI, static files and media alone", async () => {
		for (const [path, status] of [
			["/video/abc", 200],
			["/apix", 200],
			["/css/missing.css", 404],
			["/static/missing.css", 404],
			["/media/thumb/video/abc", 404],
		] as const) {
			const response = await app.request(path);
			expect(response.status, path).toBe(status);
			expect(response.headers.get("location"), path).toBeNull();
		}
	});
});
