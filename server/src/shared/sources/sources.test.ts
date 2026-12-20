import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { saveChannel } from "../../features/channels/index-channel.ts";
import { saveDownload } from "../../features/downloads/service.ts";
import { indexVideo } from "../../features/videos/index.ts";
import type { Database } from "../db/client.ts";
import { createMigratedPgliteDatabase } from "../db/pglite.ts";
import { UrlParseError } from "../lib/url-parser.ts";
import type { Authenticate } from "../middleware/auth.ts";
import { createStorage, StorageKeyError } from "../storage/index.ts";
import { newMediaUrl } from "../storage/storage.ts";
import { watchVideoId } from "../ytdlp/errors.ts";
import {
	channelUrl,
	idPattern,
	isChannelId,
	isVideoId,
	MAX_ID_LENGTH,
	parseLinks,
	registerSource,
	type Source,
	sourceName,
	sourceOfId,
	videoUrl,
	youtube,
} from "./index.ts";

const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_VIDEO = "jNQXAC9IVRw";
const MALFORMED_YOUTUBE = [
	"UCshort",
	`UC${"a".repeat(23)}`,
	`${YT_VIDEO}x`,
	"jNQXAC9IVR/",
	"..",
	`youtube.${YT_VIDEO}`,
];

// A test-only second source whose stored IDs are longer than the 64 characters the ID columns used to hold.
const NAME = "testsource";
const TEST_CHANNEL = `${NAME}.c${"C".repeat(80)}`;
const TEST_VIDEO = `${NAME}.v${"V".repeat(100)}`;
const TEST_QUEUED = `${NAME}.v${"Q".repeat(100)}`;
const HOST = "media.example.com";
const native = (id: string) => id.slice(NAME.length + 1);
const testSource: Source = {
	name: NAME,
	listings: ["videos"],
	recognises: (link) => link.netloc === HOST,
	parseLink: async (_word, link) => ({ type: "video", url: `${NAME}.${link.path.slice(1)}`, vid_type: "videos" }),
	downloads: true,
	isChannelId: (id) => /^testsource\.c[A-Za-z0-9_-]{80}$/.test(id),
	isVideoId: (id) => /^testsource\.v[A-Za-z0-9_-]{100}$/.test(id),
	channelUrl: (id, listing) => `https://${HOST}/channel/${native(id)}${listing ? `/${listing}` : ""}`,
	videoUrl: (id) => `https://${HOST}/${native(id)}`,
	videoIdOfUrl: (url) => (url.startsWith(`https://${HOST}/`) ? `${NAME}.${url.slice(HOST.length + 9)}` : null),
};

const noLookup = async () => {
	throw new UrlParseError("no lookup");
};

describe("with the built-in sources", () => {
	it("keeps YouTube IDs as they are and rejects malformed ones", () => {
		expect(sourceOfId(YT_CHANNEL)).toBe(youtube);
		expect(sourceName(YT_VIDEO)).toBe("youtube");
		expect(isChannelId(YT_CHANNEL)).toBe(true);
		expect(isVideoId(YT_VIDEO)).toBe(true);
		for (const id of MALFORMED_YOUTUBE) {
			expect(isChannelId(id), id).toBe(false);
			expect(isVideoId(id), id).toBe(false);
		}
		expect(videoUrl(YT_VIDEO)).toBe(`https://www.youtube.com/watch?v=${YT_VIDEO}`);
		expect(channelUrl(YT_CHANNEL)).toBe(`https://www.youtube.com/channel/${YT_CHANNEL}`);
		expect(channelUrl(YT_CHANNEL, "streams")).toBe(`https://www.youtube.com/channel/${YT_CHANNEL}/streams`);
	});

	it("routes YouTube IDs with Django's slug pattern and refuses other domains", async () => {
		// Django's slug, optionally after the prefix of a source other than YouTube.
		expect(idPattern()).toBe("(?:(?:ard|zdf)\\.)?[-a-zA-Z0-9_]+");
		const route = new RegExp(`^${idPattern()}$`);
		for (const id of [YT_CHANNEL, YT_VIDEO]) expect(route.test(id), id).toBe(true);
		expect(route.test(`${NAME}.v1`)).toBe(false);
		expect(sourceOfId(TEST_VIDEO)).toBeNull();
		expect(() => videoUrl(TEST_VIDEO)).toThrow();
		await expect(parseLinks(`https://${HOST}/x`, noLookup)).rejects.toThrow(`invalid domain: ${HOST}`);
	});
});

describe("with a second source", () => {
	let unregister: () => void;
	let database: Database;
	let root: string;
	let mediaDir: string;
	let cacheDir: string;

	beforeAll(async () => {
		unregister = registerSource(testSource);
		database = await createMigratedPgliteDatabase();
		root = await mkdtemp(join(tmpdir(), "sources-"));
		mediaDir = join(root, "media");
		cacheDir = join(root, "cache");
	});

	afterAll(async () => {
		unregister();
		await database.close();
		await rm(root, { recursive: true, force: true });
	});

	it("refuses a taken or malformed source name", () => {
		expect(() => registerSource({ ...testSource })).toThrow();
		expect(() => registerSource({ ...youtube })).toThrow();
		expect(() => registerSource({ ...testSource, name: "bad.name" })).toThrow();
	});

	it("never lets IDs of two sources collide", () => {
		expect(TEST_CHANNEL.length).toBeGreaterThan(64);
		expect(TEST_VIDEO.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
		expect(sourceOfId(TEST_VIDEO)).toBe(testSource);
		expect(sourceOfId(YT_VIDEO)).toBe(youtube);
		// A YouTube ID holds no dot, every other source's ID starts with its name and one.
		expect(youtube.isVideoId(TEST_VIDEO)).toBe(false);
		expect(youtube.isChannelId(TEST_CHANNEL)).toBe(false);
		expect(testSource.isVideoId(YT_VIDEO)).toBe(false);
		expect(isVideoId(TEST_VIDEO)).toBe(true);
		expect(isChannelId(TEST_CHANNEL)).toBe(true);
		expect(isChannelId(TEST_VIDEO)).toBe(false);
		expect(isVideoId(`${NAME}.v${"V".repeat(99)}`)).toBe(false);
		expect(isVideoId(`${NAME}.${YT_VIDEO}`)).toBe(false);
		for (const id of MALFORMED_YOUTUBE) expect(isVideoId(id), id).toBe(false);
	});

	it("asks the source of an ID for its pages and the source of a link for its IDs", async () => {
		expect(videoUrl(TEST_VIDEO)).toBe(`https://${HOST}/${native(TEST_VIDEO)}`);
		expect(channelUrl(TEST_CHANNEL, "videos")).toBe(`https://${HOST}/channel/${native(TEST_CHANNEL)}/videos`);
		expect(videoUrl(YT_VIDEO)).toBe(`https://www.youtube.com/watch?v=${YT_VIDEO}`);
		expect(watchVideoId(videoUrl(TEST_VIDEO))).toBe(TEST_VIDEO);
		expect(watchVideoId(videoUrl(YT_VIDEO))).toBe(YT_VIDEO);
		expect(await parseLinks(`${videoUrl(TEST_VIDEO)} ${YT_VIDEO}`, noLookup)).toEqual([
			{ type: "video", url: TEST_VIDEO, vid_type: "videos" },
			{ type: "video", url: YT_VIDEO, vid_type: "unknown" },
		]);
		await expect(parseLinks("https://other.example.com/x", noLookup)).rejects.toThrow("invalid domain");
	});

	it("names folders and files by the stored ID and refuses malformed YouTube IDs", () => {
		const storage = createStorage({ mediaDir, cacheDir });
		expect(join(mediaDir, newMediaUrl({ channel_id: TEST_CHANNEL }, TEST_VIDEO))).toBe(
			join(mediaDir, "channels", TEST_CHANNEL, `${TEST_VIDEO}.mp4`),
		);

		expect(storage.cachePath({ kind: "channel-art", channelId: TEST_CHANNEL, artType: "thumb" })).toBe(
			join(cacheDir, "channels", `${TEST_CHANNEL}_thumb.jpg`),
		);
		expect(join(mediaDir, newMediaUrl({ channel_id: YT_CHANNEL }, YT_VIDEO))).toBe(
			join(mediaDir, "channels", YT_CHANNEL, `${YT_VIDEO}.mp4`),
		);
		expect(() => join(mediaDir, newMediaUrl({ channel_id: "UCshort" }, YT_VIDEO))).toThrow(
			new StorageKeyError("invalid channel ID"),
		);
		expect(() => join(mediaDir, newMediaUrl({ channel_id: YT_CHANNEL }, `youtube.${YT_VIDEO}`))).toThrow(
			new StorageKeyError("invalid video ID"),
		);
		expect(() => join(mediaDir, newMediaUrl({ channel_id: TEST_CHANNEL }, `${NAME}.v${"V".repeat(99)}/`))).toThrow(
			StorageKeyError,
		);
	});

	it("stores a channel, a video and a download with their source", async () => {
		await saveChannel(database, { channel_id: TEST_CHANNEL, channel_name: "Test channel" });
		await saveChannel(database, { channel_id: YT_CHANNEL, channel_name: "YouTube channel" });
		await indexVideo(database, {
			youtube_id: TEST_VIDEO,
			channel: { channel_id: TEST_CHANNEL },
			title: "Test video",
			media_url: "series/Show/Episode.mp4",
			subtitles: [{ lang: "en", media_url: "series/Show/English.vtt" }],
		});
		await database.transaction((tx) =>
			saveDownload(tx, {
				youtube_id: TEST_QUEUED,
				channel_id: TEST_CHANNEL,
				title: "Queued",
				status: "pending",
				vid_type: "videos",
				timestamp: 1,
			}),
		);
		const rows = await database.rows(sql`
			SELECT 'channel' AS kind, id, source FROM channel
			UNION ALL SELECT 'video', id, source FROM video
			UNION ALL SELECT 'download', id, source FROM download
			ORDER BY 1, 2
		`);
		expect(rows).toEqual([
			{ kind: "channel", id: YT_CHANNEL, source: "youtube" },
			{ kind: "channel", id: TEST_CHANNEL, source: NAME },
			{ kind: "download", id: TEST_QUEUED, source: NAME },
			{ kind: "video", id: TEST_VIDEO, source: NAME },
		]);
	});

	it("serves the channel and its media under the existing routes", async () => {
		await mkdir(join(mediaDir, "series", "Show"), { recursive: true });
		await writeFile(join(mediaDir, "series", "Show", "Episode.mp4"), "video");
		await writeFile(join(mediaDir, "series", "Show", "English.vtt"), "WEBVTT\n");
		const authenticate: Authenticate = async () => ({ userId: 1, isAdmin: true });
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			channels: { database, mediaDir },
			media: { database, storage: createStorage({ mediaDir, cacheDir }), staticAuthDisabled: true },
		});
		const detail = await app.request(`/api/channel/${TEST_CHANNEL}/`);
		expect(detail.status).toBe(200);
		expect(((await detail.json()) as { channel_id: string }).channel_id).toBe(TEST_CHANNEL);
		const stream = await app.request(`/media/stream/${TEST_CHANNEL}/${TEST_VIDEO}.mp4`);
		expect(stream.status).toBe(200);
		expect(await stream.text()).toBe("video");
		const subtitle = await app.request(`/media/subtitle/${TEST_CHANNEL}/${TEST_VIDEO}.en.vtt`);
		expect(await subtitle.text()).toBe("WEBVTT\n");
		const malformed = await app.request(`/media/stream/UCshort/${YT_VIDEO}.mp4`);
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toEqual({ error: "invalid channel ID" });
		// A prefix no source owns does not match the route at all.
		expect((await app.request(`/media/stream/other.c1/${YT_VIDEO}.mp4`)).status).toBe(404);
	});
});

// Only the YouTube source builds YouTube links; audiobooks stay YouTube-only on purpose.
it("keeps YouTube links out of server code outside the YouTube source and audiobooks", () => {
	const src = fileURLToPath(new URL("../..", import.meta.url));
	const exempt = ["shared/sources/youtube/", "features/audiobooks/"];
	const offending = readdirSync(src, { recursive: true, encoding: "utf8" })
		.map((path) => relative(src, join(src, path)))
		.filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes("fixtures/"))
		.filter((path) => !exempt.some((prefix) => path.startsWith(prefix)))
		.filter((path) => /youtube\.com|youtu\.be/.test(readFileSync(join(src, path), "utf8")));
	expect(offending).toEqual([]);
});
