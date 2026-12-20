import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createYtDlp } from "./client.ts";
import { INVALID_COOKIE_FILE, YtDlpCancelledError } from "./errors.ts";
import { captureLog, tempDir, ytDlpPython } from "./testing/harness.ts";
import { memoryCookieStore } from "./testing/memory-store.ts";

// The real driver and yt-dlp against a local HTTP server: downloads, cookie jars,
// HTTP errors and cancellation without network access or real cookies.

const { python, available } = ytDlpPython();
const BODY = Buffer.alloc(256 * 1024, 7);
const SECRET = "synthetic-secret-value";

type Seen = { url: string; cookie: string | undefined };

function startServer(seen: Seen[], closed: string[]): Promise<Server> {
	const answered = new Map<string, number>();
	const server = createServer((request: IncomingMessage, response) => {
		const url = request.url ?? "/";
		const html = (body: string) => {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(`<html><body>${body}</body></html>`);
		};
		if (url.startsWith("/hls-forbidden-page")) {
			html('<video src="/forbidden/master.m3u8"></video>');
			return;
		}
		if (url.startsWith("/flaky-page")) {
			html('<video><source src="/flaky.mp4" type="video/mp4"><source src="/forbidden.mp4" type="video/mp4"></video>');
			return;
		}
		// Answers its first request, its format check, and refuses every later one.
		if (url.startsWith("/flaky")) {
			const count = (answered.get(url) ?? 0) + 1;
			answered.set(url, count);
			if (count > 1) {
				response.writeHead(403, { "content-type": "text/plain" }).end("not any more");
				return;
			}
		}
		seen.push({ url, cookie: request.headers.cookie });
		response.on("close", () => closed.push(url));
		if (url.startsWith("/forbidden-page")) {
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end('<html><body><video src="/forbidden.mp4" type="video/mp4"></video></body></html>');
			return;
		}
		if (url.startsWith("/forbidden")) {
			response.writeHead(403, { "content-type": "text/plain" }).end("not from here");
			return;
		}
		if (url.startsWith("/limited")) {
			response.writeHead(429, { "content-type": "text/plain" }).end("slow down");
			return;
		}
		if (url.startsWith("/page")) {
			response.writeHead(200, {
				"content-type": "text/plain; charset=utf-8",
				"set-cookie": "rotated=from-server; Path=/",
			});
			response.end("Grüße aus dem Test");
			return;
		}
		if (url.startsWith("/slow")) {
			response.writeHead(200, { "content-type": "video/mp4", "content-length": String(64 * 1024 * 1024) });
			const timer = setInterval(() => response.write(Buffer.alloc(16 * 1024)), 20);
			response.on("close", () => clearInterval(timer));
			return;
		}
		response.writeHead(200, {
			"content-type": "video/mp4",
			"content-length": String(BODY.length),
			"set-cookie": "rotated=from-server; Path=/",
		});
		response.end(request.method === "HEAD" ? undefined : BODY);
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe.skipIf(!available)("driver with yt-dlp", () => {
	const seen: Seen[] = [];
	const closed: string[] = [];
	let server: Server;
	let base: string;

	beforeAll(async () => {
		server = await startServer(seen, closed);
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		return () => new Promise<void>((resolve) => server.close(() => resolve()));
	});

	function setup(settings: Parameters<typeof memoryCookieStore>[0] = {}) {
		const cacheDir = tempDir("cache");
		const state = memoryCookieStore({ sleep_interval: null, ...settings });
		const { log, lines } = captureLog();
		const argvFile = join(cacheDir, "argv.txt");
		writeFileSync(argvFile, "");
		// Keeps the arguments of every start, to prove the cookie never is one.
		const recorder = join(cacheDir, "record-argv.sh");
		writeFileSync(recorder, 'f="$1"; shift; printf "%s\\n" "$@" >>"$f"; exec "$@"\n');
		const ytdlp = createYtDlp({
			python: ["bash", recorder, argvFile, ...python],
			cacheDir,
			settings: state.settings,
			store: state.store,
			log,
		});
		return { ytdlp, state, cacheDir, lines, argv: () => readFileSync(argvFile, "utf8") };
	}

	it("downloads with progress and stores the jar the server rotated", async () => {
		const { ytdlp, state, cacheDir, argv } = setup({ cookie_import: true });
		const jar = `# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t0\tsession\t${SECRET}\n`;
		await state.store.transaction((tx) => tx.set("cookie", jar, null));
		const updates: { status: string | null; fraction: number | null }[] = [];
		const result = await ytdlp.download(`${base}/video.mp4`, { onProgress: (update) => updates.push(update) });
		expect(result.ok && result.value.id).toBe("video");
		expect(statSync(join(cacheDir, "download", "video.mp4")).size).toBe(BODY.length);
		expect(updates.some((update) => update.status === "downloading" && (update.fraction ?? 0) > 0)).toBe(true);
		// Like Django's hook, the finished event has no ETA and reads "processing".
		expect(updates.at(-1)).toMatchObject({ status: "finished", fraction: null });
		expect(seen.some((request) => request.cookie?.includes(`session=${SECRET}`))).toBe(true);
		expect(state.get("cookie")).toContain("rotated\tfrom-server");
		expect(argv()).toContain("driver.py");
		expect(argv()).not.toContain(SECRET);
	}, 60_000);

	it("keeps the status of every stream request a download's format checks were refused", async () => {
		const { ytdlp } = setup();
		const result = await ytdlp.download(`${base}/forbidden-page`);
		// yt-dlp's message names no status once the checks dropped every format; the driver keeps them.
		expect(result).toMatchObject({
			ok: false,
			failure: { message: expect.stringContaining("Requested format is not available") },
		});
		expect(result.ok ? [] : result.failure.streams).toEqual([
			{ kind: "stream", formatId: expect.any(String), ok: false, status: 403 },
		]);
	}, 60_000);

	it("keeps the refused manifest of an HLS stream, which leaves no format to check", async () => {
		const { ytdlp } = setup();
		const result = await ytdlp.download(`${base}/hls-forbidden-page`);
		expect(result.ok).toBe(false);
		expect(result.ok ? [] : result.failure.streams).toEqual([
			{ kind: "manifest", formatId: null, ok: false, status: 403 },
		]);
	}, 60_000);

	it("keeps the stream requests that succeeded beside the refused ones", async () => {
		const { ytdlp } = setup();
		const result = await ytdlp.download(`${base}/flaky-page`);
		expect(result.ok).toBe(false);
		// yt-dlp checks the format it prefers, refused, then the flaky one, which answers, and downloads that, refused:
		// two 403s, and the check between them shows a stream that could be reached.
		expect(result.ok ? [] : result.failure.streams).toEqual([
			{ kind: "stream", formatId: "1", ok: false, status: 403 },
			{ kind: "stream", formatId: "0", ok: true, status: null },
			{ kind: "stream", formatId: "0", ok: false, status: 403 },
		]);
	}, 60_000);

	it("fetches text through yt-dlp and keeps the anonymous jar", async () => {
		const { ytdlp, state } = setup();
		const result = await ytdlp.fetchText(`${base}/page`);
		expect(result).toEqual({ ok: true, value: "Grüße aus dem Test" });
		expect(state.get("cookie_temp")).toContain("rotated\tfrom-server");
	}, 60_000);

	it("classifies HTTP 429 as rate limited", async () => {
		const { ytdlp } = setup();
		const result = await ytdlp.extractInfo(`${base}/limited.mp4`);
		expect(result).toMatchObject({ ok: false, failure: { kind: "rate_limited", reason: "rate_limit" } });
	}, 60_000);

	// test_invalid_cookie_fails_closed_without_leaking_contents
	it("fails closed on an invalid cookie without leaking it", async () => {
		const { ytdlp, state, lines, argv } = setup({ cookie_import: true });
		const invalid = `${SECRET}-invalid-header\n`;
		await state.store.transaction((tx) => tx.set("cookie", invalid, null));
		const requestsBefore = seen.length;
		const result = await ytdlp.extractInfo(`${base}/video.mp4`);
		expect(result).toEqual({
			ok: false,
			failure: { kind: "other", reason: "invalid_cookie", message: INVALID_COOKIE_FILE },
		});
		expect(seen.length).toBe(requestsBefore);
		expect(state.get("cookie")).toBe(invalid);
		expect(lines.join("\n")).not.toContain(SECRET);
		expect(argv()).not.toContain(SECRET);
	}, 60_000);

	it("stops a running download and its process group when cancelled", async () => {
		const { ytdlp, cacheDir } = setup();
		const controller = new AbortController();
		const started = Date.now();
		const download = ytdlp.download(`${base}/slow.mp4`, {
			signal: controller.signal,
			onProgress: () => controller.abort(),
		});
		await expect(download).rejects.toBeInstanceOf(YtDlpCancelledError);
		expect(Date.now() - started).toBeLessThan(30_000);
		await expect
			.poll(() => closed.filter((url) => url.startsWith("/slow")).length, { timeout: 10_000 })
			.toBeGreaterThan(0);
		expect(existsSync(join(cacheDir, "download", "slow.mp4"))).toBe(false);
	}, 60_000);

	it("reports the yt-dlp version in use", async () => {
		const { ytdlp } = setup();
		const version = await ytdlp.version();
		expect(version.version).toMatch(/^\d{4}\.\d{2}\.\d{2}/);
		expect(existsSync(join(version.path, "yt_dlp"))).toBe(true);
	}, 60_000);
});
