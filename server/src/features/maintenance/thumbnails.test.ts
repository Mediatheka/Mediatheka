import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createStorage, type Storage } from "../../shared/storage/index.ts";
import { videoThumbs } from "../downloads/thumbnails.ts";
import { addChannel, addDownload, addPlaylist, addVideo, CH, taskContext, VID } from "./testing.ts";
import { cleanUpThumbnails, type ThumbnailCheckDeps, validateThumbnails } from "./thumbnails.ts";

// Ported from backend/download/src/thumbnails.py ThumbValidator and test_failed_channel_art_keeps_the_existing_images:
// missing artwork is fetched again, existing artwork stays, orphaned artwork is deleted.

let database: PgliteDatabase;
let cache: string;
let storage: Storage;
let fetched: string[];
let playlistArt: [string, string | false][];

function deps(): ThumbnailCheckDeps {
	// Every fetch answers 404 and there is no placeholder artwork, so nothing is written: fetched shows what was tried.
	const thumbs = videoThumbs({
		storage,
		appDir: join(cache, "no-app"),
		tools: {},
		fetch: async (url) => {
			fetched.push(url);
			return new Response(null, { status: 404 });
		},
		sleep: async () => {},
	});
	return {
		database,
		storage,
		videoThumb: (videoId, url, options) => thumbs.download(videoId, url, options),
		channelArt: (channelId, urls, options) => thumbs.channelArt(channelId, urls, options),
		playlistArt: async (playlistId, source) => {
			playlistArt.push([playlistId, source]);
		},
	};
}

async function touch(...parts: string[]) {
	const path = join(cache, ...parts);
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, parts.join("/"));
	return path;
}

const list = async (...parts: string[]) => (await readdir(join(cache, ...parts))).sort();

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	cache = await mkdtemp(join(tmpdir(), "thumbnail-check-"));
	storage = createStorage({ mediaDir: join(cache, "media"), cacheDir: cache });
	await storage.ensureCacheFolders();
	fetched = [];
	playlistArt = [];
	await addChannel(database, CH, {
		metadata: {
			channel_thumb_url: "https://example.com/c-thumb",
			channel_banner_url: "https://example.com/c-banner",
			channel_tvart_url: "https://example.com/c-tvart",
		},
	});
});

afterEach(async () => {
	await database.close();
	await rm(cache, { recursive: true, force: true });
});

describe("validate", () => {
	it("fetches only the missing artwork of active items and pending downloads", async () => {
		await addVideo(database, VID, { metadata: { vid_thumb_url: "https://example.com/v-present" } });
		await addVideo(database, "bcdefghijkl", { metadata: { vid_thumb_url: "https://example.com/v-missing" } });
		await addVideo(database, "cdefghijklm", {
			active: false,
			metadata: { vid_thumb_url: "https://example.com/v-inactive" },
		});
		await addDownload(database, "defghijklmn", { metadata: { vid_thumb_url: "https://example.com/d-pending" } });
		await addDownload(database, "efghijklmno", {
			status: "ignore",
			metadata: { vid_thumb_url: "https://example.com/d-ignored" },
		});
		await addChannel(database, `UC${"b".repeat(22)}`, {
			active: false,
			metadata: { channel_thumb_url: "https://example.com/c-inactive" },
		});
		await addPlaylist(database, `PL${"a".repeat(20)}`, {
			metadata: { playlist_thumbnail: "https://example.com/p-missing" },
		});
		await addPlaylist(database, `PL${"b".repeat(20)}`, {
			metadata: { playlist_thumbnail: "https://example.com/p-present" },
		});
		await addPlaylist(database, `PL${"c".repeat(20)}`, { metadata: { playlist_thumbnail: false } });
		await addPlaylist(database, `PL${"d".repeat(20)}`, { active: false });
		await touch("videos", "a", `${VID}.jpg`);
		await touch("channels", `${CH}_banner.jpg`);
		await touch("playlists", `PL${"b".repeat(20)}.jpg`);

		await validateThumbnails(deps());

		const urls = [...new Set(fetched)];
		expect(urls).toEqual([
			"https://example.com/v-missing",
			"https://example.com/d-pending",
			"https://example.com/c-thumb",
			"https://example.com/c-tvart",
		]);
		expect(playlistArt).toEqual([
			[`PL${"a".repeat(20)}`, "https://example.com/p-missing"],
			[`PL${"c".repeat(20)}`, false],
		]);
	});

	it("keeps existing channel art when nothing new could be fetched", async () => {
		const paths = await Promise.all(["thumb", "banner", "tvart"].map((kind) => touch("channels", `${CH}_${kind}.jpg`)));
		const before = await Promise.all(paths.map((path) => readFile(path, "utf8")));
		const thumbs = videoThumbs({
			storage,
			appDir: join(cache, "no-app"),
			tools: {},
			fetch: async () => new Response(null, { status: 404 }),
		});
		await thumbs.channelArt(CH, { thumb: "", banner: "https://example.com/b", tvart: null });
		expect(await Promise.all(paths.map((path) => readFile(path, "utf8")))).toEqual(before);
	});
});

describe("clean up", () => {
	it("deletes artwork of items that are no longer indexed", async () => {
		const playlistId = `PL${"a".repeat(20)}`;
		await addVideo(database, VID);
		await addDownload(database, "AXXXXXXXXXX");
		await addPlaylist(database, playlistId);
		await touch("videos", "a", `${VID}.jpg`);
		await touch("videos", "a", "AXXXXXXXXXX.jpg");
		await touch("videos", "a", "aOrphan0000.jpg");
		await touch("videos", "b", "bOrphan0000.jpg");
		await touch("channels", `${CH}_thumb.jpg`);
		await touch("channels", `UC${"z".repeat(22)}_banner.jpg`);
		await touch("channels", `UC${"z".repeat(22)}_tvart.jpg`);
		await touch("playlists", `${playlistId}.jpg`);
		await touch("playlists", "PLorphan00000.jpg");
		const { context, progress } = taskContext("thumbnail_check");

		await cleanUpThumbnails(deps(), context);

		expect(await list("videos", "a")).toEqual(["AXXXXXXXXXX.jpg", `${VID}.jpg`]);
		expect(await list("videos", "b")).toEqual([]);
		expect(await list("channels")).toEqual([`${CH}_thumb.jpg`]);
		expect(await list("playlists")).toEqual([`${playlistId}.jpg`]);
		expect(progress).toEqual([
			["[thumbs][video][a] delete 1 unused thumbnails"],
			["[thumbs][video][b] delete 1 unused thumbnails"],
			["[thumbs][channel] delete 1 unused channel art"],
			["[thumbs][playlist] delete 1 unused playlist art"],
		]);
	});
});
