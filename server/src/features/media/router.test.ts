import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { saveChannel } from "../channels/index-channel.ts";
import { indexVideo } from "../videos/index-video.ts";

const CHANNEL = "UCcontractAAAAAAAAAAAAAA";
const VIDEO = "contractV01";
const PLAYLIST = "PLcontract000000000000000000000001";
const STREAM = `/media/stream/${CHANNEL}/${VIDEO}.mp4`;
const MISSING = { error: "file not found" };
const ANONYMOUS = { detail: "Authentication credentials were not provided." };
// 4096 bytes that differ at every offset.
const VIDEO_BYTES = Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 7 + (index >> 8)) % 256));
const SUBTITLE = "WEBVTT\n\n00:00:00.000 --> 00:00:02.500\nhello\n";
const JPEG = Buffer.from(
	"/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
	"base64",
);

// Sign-in is features/auth's; these tests only need who is asking and how DRF refuses a bad token.
const authenticate: Authenticate = async (c) => {
	const as = c.req.header("X-Test-As");
	if (as === "viewer") return { userId: 2, isAdmin: false };
	if (as === "bad-token") return { failure: "invalid-token" };
	return { failure: "missing" };
};

let database: Awaited<ReturnType<typeof createMigratedPgliteDatabase>>;
beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
	await saveChannel(database, { channel_id: CHANNEL, channel_name: "Channel" });
	for (const id of [VIDEO, "contractE00", "contractBIG"])
		await indexVideo(database, {
			youtube_id: id,
			title: id,
			channel: { channel_id: CHANNEL },
			media_url: `channels/${CHANNEL}/${id}.mp4`,
			subtitles: [{ lang: "en", media_url: `channels/${CHANNEL}/${id}.en.vtt` }],
		});
	return () => database.close();
});
let root: string;
let mediaDir: string;
let cacheDir: string;

const appWith = (staticAuthDisabled = false) =>
	createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		media: { database, storage: createStorage({ mediaDir, cacheDir }), staticAuthDisabled },
	});

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "media-"));
	mediaDir = join(root, "youtube");
	cacheDir = join(root, "cache");
	await mkdir(join(mediaDir, "channels", CHANNEL), { recursive: true });
	await writeFile(join(mediaDir, "channels", CHANNEL, `${VIDEO}.mp4`), VIDEO_BYTES);
	await writeFile(join(mediaDir, "channels", CHANNEL, "contractE00.mp4"), "");
	await writeFile(join(mediaDir, "channels", CHANNEL, `${VIDEO}.en.vtt`), SUBTITLE);
	await mkdir(join(cacheDir, "videos", "c"), { recursive: true });
	await mkdir(join(cacheDir, "channels"), { recursive: true });
	await mkdir(join(cacheDir, "playlists"), { recursive: true });
	await writeFile(join(cacheDir, "videos", "c", `${VIDEO}.jpg`), JPEG);
	await writeFile(join(cacheDir, "channels", `${CHANNEL}_banner.jpg`), JPEG);
	await writeFile(join(cacheDir, "playlists", `${PLAYLIST}.jpg`), JPEG);
	// Bait for traversal attempts: a file one level above the media and cache folders.
	await writeFile(join(root, "secret.mp4"), "secret");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
	appWith().request(path, { method, headers: { "X-Test-As": "viewer", ...headers } });
const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());

describe("GET /media/stream/<channel_id>/<video_id>.mp4", () => {
	it.each(["series", "films"])("streams stored video and subtitle paths under %s", async (folder) => {
		const id = folder === "series" ? "contractS01" : "contractF01";
		const base = `${folder}/${CHANNEL}/${id}`;
		await mkdir(join(mediaDir, folder, CHANNEL), { recursive: true });
		await writeFile(join(mediaDir, `${base}.mp4`), VIDEO_BYTES);
		await writeFile(join(mediaDir, `${base}.captions.vtt`), SUBTITLE);
		await indexVideo(database, {
			youtube_id: id,
			title: id,
			channel: { channel_id: CHANNEL },
			media_url: `${base}.mp4`,
			subtitles: [{ lang: "en", media_url: `${base}.captions.vtt` }],
		});
		expect(await bytes(await get(`/media/stream/${CHANNEL}/${id}.mp4`))).toEqual(VIDEO_BYTES);
		expect(await (await get(`/media/subtitle/${CHANNEL}/${id}.en.vtt`)).text()).toBe(SUBTITLE);
	});

	it("serves the whole file with Accept-Ranges", async () => {
		const response = await get(STREAM);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		expect(response.headers.get("accept-ranges")).toBe("bytes");
		expect(response.headers.get("content-length")).toBe("4096");
		expect(response.headers.get("content-range")).toBeNull();
		expect(response.headers.get("cache-control")).toBeNull();
		expect((await bytes(response)).equals(VIDEO_BYTES)).toBe(true);
	});

	it("answers single and suffix ranges with 206 and Content-Range", async () => {
		const cases: [string, number, number][] = [
			["bytes=0-99", 0, 99],
			["bytes=4000-", 4000, 4095],
			["bytes=-100", 3996, 4095],
			["bytes=100-262243", 100, 4095],
			["bytes=-99999", 0, 4095],
		];
		for (const [header, start, end] of cases) {
			const response = await get(STREAM, { Range: header });
			expect(response.status, header).toBe(206);
			expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/4096`);
			expect(response.headers.get("content-length")).toBe(String(end - start + 1));
			expect(response.headers.get("accept-ranges")).toBe("bytes");
			expect((await bytes(response)).equals(VIDEO_BYTES.subarray(start, end + 1))).toBe(true);
		}
	});

	it("answers 416 with the file size for ranges outside the file", async () => {
		for (const header of ["bytes=5000-6000", "bytes=4096-", "bytes=10-2", "bytes=-0"]) {
			const response = await get(STREAM, { Range: header });
			expect(response.status, header).toBe(416);
			expect(response.headers.get("content-range")).toBe("bytes */4096");
			expect(response.headers.get("content-length")).toBe("0");
			expect(response.headers.get("content-type")).toBe("video/mp4");
			expect((await bytes(response)).length).toBe(0);
		}
	});

	it("serves the whole file for multipart or malformed ranges and whenever If-Range is sent", async () => {
		const variants: Record<string, string>[] = [
			{ Range: "bytes=0-1,4-5" },
			{ Range: "bytes=x-1" },
			{ Range: "bytes=0-1", "If-Range": "x" },
		];
		for (const headers of variants) {
			const response = await get(STREAM, headers);
			expect(response.status).toBe(200);
			expect((await bytes(response)).length).toBe(4096);
		}
	});

	it("answers HEAD with the full length and no body, ignoring Range", async () => {
		const response = await get(STREAM, { Range: "bytes=0-9" }, "HEAD");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-length")).toBe("4096");
		expect(response.headers.get("content-range")).toBeNull();
		expect((await bytes(response)).length).toBe(0);
	});

	it("serves an empty file and refuses every range of it", async () => {
		const path = `/media/stream/${CHANNEL}/contractE00.mp4`;
		const whole = await get(path);
		expect(whole.status).toBe(200);
		expect(whole.headers.get("content-length")).toBe("0");
		expect((await get(path, { Range: "bytes=-1" })).status).toBe(416);
	});

	it("answers missing files and invalid identifiers like Django", async () => {
		const missing = await get(`/media/stream/${CHANNEL}/contractX99.mp4`);
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual(MISSING);
		const channel = await get("/media/stream/not-a-channel/contractV01.mp4");
		expect(channel.status).toBe(400);
		expect(await channel.json()).toEqual({ error: "invalid channel ID" });
		const video = await get(`/media/stream/${CHANNEL}/short.mp4`);
		expect(video.status).toBe(400);
		expect(await video.json()).toEqual({ error: "invalid video ID" });
	});
});

describe("subtitles and artwork", () => {
	it("serves subtitles as text/vtt with a private Cache-Control", async () => {
		const response = await get(`/media/subtitle/${CHANNEL}/${VIDEO}.en.vtt`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/vtt");
		expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
		expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(SUBTITLE)));
		expect(await response.text()).toBe(SUBTITLE);
		const missing = await get(`/media/subtitle/${CHANNEL}/${VIDEO}.de.vtt`);
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual(MISSING);
		const lang = await get(`/media/subtitle/${CHANNEL}/${VIDEO}.x.vtt`);
		expect(lang.status).toBe(400);
		expect(await lang.json()).toEqual({ error: "invalid subtitle lang" });
	});

	it("serves video thumbnails, channel art and playlist thumbnails as JPEG", async () => {
		for (const path of [
			`/media/thumb/video/${VIDEO}.jpg`,
			`/media/thumb/channel/${CHANNEL}/banner.jpg`,
			`/media/thumb/playlist/${PLAYLIST}.jpg`,
		]) {
			const response = await get(path);
			expect(response.status, path).toBe(200);
			expect(response.headers.get("content-type")).toBe("image/jpeg");
			expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
			expect((await bytes(response)).equals(JPEG)).toBe(true);
		}
		// Artwork ignores Range, as Django's HttpResponse does.
		const ranged = await get(`/media/thumb/video/${VIDEO}.jpg`, { Range: "bytes=0-1" });
		expect(ranged.status).toBe(200);
		expect((await bytes(ranged)).length).toBe(JPEG.length);
	});

	it("answers missing artwork and invalid identifiers like Django", async () => {
		const expected: [string, number, unknown][] = [
			["/media/thumb/video/contractX99.jpg", 404, MISSING],
			["/media/thumb/video/short.jpg", 400, { error: "invalid video ID" }],
			[`/media/thumb/channel/${CHANNEL}/thumb.jpg`, 404, MISSING],
			[`/media/thumb/channel/${CHANNEL}/poster.jpg`, 400, { error: "invalid channel art type" }],
			["/media/thumb/channel/UCshort/thumb.jpg", 400, { error: "invalid channel ID" }],
			["/media/thumb/playlist/PLcontractUnknown0000000000000000.jpg", 404, MISSING],
			["/media/thumb/playlist/PL.jpg", 400, { error: "invalid playlist ID" }],
		];
		for (const [path, status, body] of expected) {
			const response = await get(path);
			expect(response.status, path).toBe(status);
			expect(await response.json()).toEqual(body);
		}
	});
});

describe("auth", () => {
	const ROUTES = [
		STREAM,
		`/media/subtitle/${CHANNEL}/${VIDEO}.en.vtt`,
		`/media/thumb/video/${VIDEO}.jpg`,
		`/media/thumb/channel/${CHANNEL}/banner.jpg`,
		`/media/thumb/playlist/${PLAYLIST}.jpg`,
	];

	it("refuses anonymous requests and bad tokens with DRF's 403 before looking at the path", async () => {
		const app = appWith();
		for (const path of [
			...ROUTES,
			"/media/stream/not-a-channel/contractV01.mp4",
			`/media/thumb/video/missing0000.jpg`,
		]) {
			const anonymous = await app.request(path);
			expect(anonymous.status, path).toBe(403);
			expect(await anonymous.json()).toEqual(ANONYMOUS);
			const bad = await app.request(path, { headers: { "X-Test-As": "bad-token" } });
			expect(bad.status).toBe(403);
			expect(await bad.json()).toEqual({ detail: "Invalid token." });
		}
	});

	it("opens every route with DISABLE_STATIC_AUTH, public Cache-Control and no credential check", async () => {
		const app = appWith(true);
		for (const path of ROUTES) {
			for (const headers of [{}, { "X-Test-As": "bad-token" }]) {
				const response = await app.request(path, { headers });
				expect(response.status, path).toBe(200);
				if (path !== STREAM) expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
			}
		}
	});

	it("answers unsafe methods 405 after authentication, as DRF does", async () => {
		const anonymous = await appWith().request(STREAM, { method: "POST" });
		expect(anonymous.status).toBe(403);
		const viewer = await get(STREAM, {}, "DELETE");
		expect(viewer.status).toBe(405);
		expect(viewer.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
		expect(await viewer.json()).toEqual({ detail: 'Method "DELETE" not allowed.' });
		expect((await appWith(true).request(STREAM, { method: "PUT" })).status).toBe(405);
	});
});

describe("path traversal", () => {
	it("never reaches files outside the media and cache folders", async () => {
		const attempts = [
			"/media/stream/..%2F/secret.mp4",
			`/media/stream/${CHANNEL}/..%2F..%2Fsecret.mp4`,
			`/media/stream/${CHANNEL}/%2e%2e%2f%2e%2e%2fsecret.mp4`,
			"/media/stream/%2E%2E/secret.mp4",
			`/media/stream/${CHANNEL}/..%5C..%5Csecret.mp4`,
			`/media/stream/${CHANNEL}/%00secret0000.mp4`,
			"/media/subtitle/..%2F../secret.en.vtt",
			"/media/thumb/video/..%2F..%2F..%2Fsecret.jpg",
			"/media/thumb/channel/..%2F..%2F/secret.jpg",
			`/media/thumb/channel/${CHANNEL}/..%2F..%2Fsecret.jpg`,
			"/media/thumb/playlist/..%2F..%2Fsecret.jpg",
			"/media/thumb/playlist/%2e%2e%2f%2e%2e%2fsecret.jpg",
		];
		for (const path of attempts) {
			const response = await get(path);
			// Django's slug converter does not match these either: 404 (or 400 for a slug that is no valid ID).
			expect([400, 404], path).toContain(response.status);
			expect((await bytes(response)).toString()).not.toContain("secret");
		}
	});

	it("does not route paths Django's slug converter rejects, even for anonymous requests", async () => {
		const response = await appWith().request("/media/stream/a.b/contractV01.mp4");
		expect(response.status).toBe(404);
	});
});

describe("streaming a large sparse file over HTTP", () => {
	// 5 GiB, beyond 32-bit offsets; sparse, so it takes no disk space.
	const SIZE = 5 * 2 ** 30;
	const MARK = Buffer.from("end of the archive");
	let bigRoot: string;
	let server: ReturnType<typeof serve>;
	let base: string;

	beforeAll(async () => {
		bigRoot = await mkdtemp(join(tmpdir(), "media-big-"));
		await mkdir(join(bigRoot, "youtube", "channels", CHANNEL), { recursive: true });
		const handle = await open(join(bigRoot, "youtube", "channels", CHANNEL, "contractBIG.mp4"), "w");
		await handle.truncate(SIZE);
		await handle.write(MARK, 0, MARK.length, SIZE - MARK.length);
		await handle.close();
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			media: {
				database,
				storage: createStorage({ mediaDir: join(bigRoot, "youtube"), cacheDir: join(bigRoot, "cache") }),
				staticAuthDisabled: true,
			},
		});
		server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
		await once(server, "listening");
		// Returned teardown runs after the block's tests.
		const teardown = async () => {
			server.close();
			await rm(bigRoot, { recursive: true, force: true });
		};
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/media/stream/${CHANNEL}/contractBIG.mp4`;
		return teardown;
	});

	it("keeps Content-Length and answers ranges past 4 GiB", async () => {
		const head = await fetch(base, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe(String(SIZE));

		const tail = await fetch(base, { headers: { Range: `bytes=-${MARK.length}` } });
		expect(tail.status).toBe(206);
		expect(tail.headers.get("content-range")).toBe(`bytes ${SIZE - MARK.length}-${SIZE - 1}/${SIZE}`);
		expect((await bytes(tail)).equals(MARK)).toBe(true);

		const seek = await fetch(base, { headers: { Range: "bytes=4294967296-4294967300" } });
		expect(seek.status).toBe(206);
		expect(seek.headers.get("content-range")).toBe(`bytes 4294967296-4294967300/${SIZE}`);
		expect([...(await bytes(seek))]).toEqual([0, 0, 0, 0, 0]);

		const beyond = await fetch(base, { headers: { Range: `bytes=${SIZE}-` } });
		expect(beyond.status).toBe(416);
		expect(beyond.headers.get("content-range")).toBe(`bytes */${SIZE}`);
	});

	it("streams a whole response without holding it in memory, and stops when the client leaves", async () => {
		const response = await fetch(base);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-length")).toBe(String(SIZE));
		const reader = response.body?.getReader();
		if (!reader) throw new Error("no body");
		// Read 768 MiB and compare memory with what holding it would cost.
		const target = 768 * 2 ** 20;
		const before = process.memoryUsage();
		let received = 0;
		let peak = 0;
		while (received < target) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`stream ended after ${received} bytes`);
			received += value.length;
			const now = process.memoryUsage();
			peak = Math.max(peak, now.rss - before.rss, now.arrayBuffers - before.arrayBuffers);
		}
		await reader.cancel();
		expect(peak).toBeLessThan(256 * 2 ** 20);

		// The server still answers afterwards: the abandoned stream did not wedge it.
		const again = await fetch(base, { headers: { Range: "bytes=0-3" } });
		expect(again.status).toBe(206);
		expect(
			createHash("sha256")
				.update(await bytes(again))
				.digest("hex"),
		).toBe(createHash("sha256").update(Buffer.alloc(4)).digest("hex"));
	}, 60_000);
});
