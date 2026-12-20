import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CACHE_FOLDERS,
	createStorage,
	newMediaUrl,
	type Storage,
	StorageError,
	StorageKeyError,
	validateMediaIds,
} from "./storage.ts";

const CHANNEL = "UCcontractAAAAAAAAAAAAAA";
let root: string;
let storage: Storage;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "storage-"));
	storage = createStorage({ mediaDir: join(root, "youtube"), cacheDir: join(root, "cache") });
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("layout", () => {
	it.each([
		["channel", "channels"],
		["series", "series"],
		["films", "films"],
	])("places %s by kind independently of source", (kind, folder) => {
		expect(newMediaUrl({ channel_id: CHANNEL, kind }, "contractV01")).toBe(`${folder}/${CHANNEL}/contractV01.mp4`);
	});
	it("rejects unknown kinds", () => {
		expect(() => newMediaUrl({ channel_id: CHANNEL, kind: "movie" }, "contractV01")).toThrow(StorageKeyError);
	});
	it("defaults to channels for videos without a kind", () => {
		expect(join(storage.mediaDir, newMediaUrl({ channel_id: CHANNEL }, "contractV01"))).toBe(
			join(root, "youtube", "channels", CHANNEL, "contractV01.mp4"),
		);
	});

	it("places artwork as ThumbManager does", () => {
		expect(storage.cachePath({ kind: "video-thumb", videoId: "Contract-01" })).toBe(
			join(root, "cache", "videos", "c", "Contract-01.jpg"),
		);
		expect(storage.cachePath({ kind: "channel-art", channelId: CHANNEL, artType: "tvart" })).toBe(
			join(root, "cache", "channels", `${CHANNEL}_tvart.jpg`),
		);
		expect(storage.cachePath({ kind: "playlist-thumb", playlistId: "WL" })).toBe(
			join(root, "cache", "playlists", "WL.jpg"),
		);
	});

	it("rejects identifiers outside Django's patterns with its messages", () => {
		const rejected: [() => unknown, string][] = [
			[() => validateMediaIds("..", "contractV01"), "invalid channel ID"],
			[() => validateMediaIds(`UC${"A".repeat(21)}/`, "contractV01"), "invalid channel ID"],
			[() => validateMediaIds(CHANNEL, "../../etc/x"), "invalid video ID"],
			[() => validateMediaIds(CHANNEL, "contractV01\n"), "invalid video ID"],
			[() => validateMediaIds(CHANNEL, "contractV01", "../en"), "invalid subtitle lang"],
			[() => validateMediaIds(CHANNEL, "contractV01", "e"), "invalid subtitle lang"],
			[() => storage.cachePath({ kind: "video-thumb", videoId: "..%2f..%2fx" }), "invalid video ID"],
			[
				() => storage.cachePath({ kind: "channel-art", channelId: CHANNEL, artType: "thumb/../x" }),
				"invalid channel art type",
			],
			[
				() => storage.cachePath({ kind: "channel-art", channelId: CHANNEL, artType: "thumbs" }),
				"invalid channel art type",
			],
			[() => storage.cachePath({ kind: "playlist-thumb", playlistId: "PL/../../../../etc" }), "invalid playlist ID"],
		];
		for (const [build, message] of rejected) {
			expect(build).toThrow(StorageKeyError);
			expect(build).toThrow(message);
		}
	});
});

describe("stat", () => {
	it("reports regular files and follows symbolic links, as Path.is_file()", async () => {
		await mkdir(join(root, "youtube", "channels", CHANNEL), { recursive: true });
		const path = join(storage.mediaDir, newMediaUrl({ channel_id: CHANNEL }, "contractV01"));
		await writeFile(path, "abc");
		expect(await storage.stat(path)).toEqual({ size: 3 });
		const linked = join(storage.mediaDir, newMediaUrl({ channel_id: CHANNEL }, "contractV02"));
		await symlink(path, linked);
		expect(await storage.stat(linked)).toEqual({ size: 3 });
	});

	it("answers null for folders and missing files", async () => {
		await mkdir(join(root, "youtube", "channels", CHANNEL, "contractV03.mp4"), { recursive: true });
		expect(await storage.stat(join(storage.mediaDir, newMediaUrl({ channel_id: CHANNEL }, "contractV03")))).toBeNull();
		expect(await storage.stat(join(storage.mediaDir, newMediaUrl({ channel_id: CHANNEL }, "contractV04")))).toBeNull();
	});
});

describe("ensureCacheFolders", () => {
	it("creates startup.py's cache folders and repeats safely", async () => {
		const folders = await storage.ensureCacheFolders();
		expect(folders).toEqual(CACHE_FOLDERS.map((folder) => join(root, "cache", folder)));
		await storage.ensureCacheFolders();
		for (const folder of folders) expect((await stat(folder)).isDirectory()).toBe(true);
	});

	it("names the folder it cannot create", async () => {
		await writeFile(join(root, "blocker"), "");
		const blocked = createStorage({ mediaDir: root, cacheDir: join(root, "blocker") });
		await expect(blocked.ensureCacheFolders()).rejects.toThrow(StorageError);
		await expect(blocked.ensureCacheFolders()).rejects.toThrow(`cache folder ${join(root, "blocker", "backup")}`);
	});
});
