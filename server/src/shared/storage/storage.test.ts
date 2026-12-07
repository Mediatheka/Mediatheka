import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CACHE_FOLDERS, createStorage, type Storage, StorageError, StorageKeyError } from "./storage.ts";

const CHANNEL = "UCcontractAAAAAAAAAAAAAA";
let root: string;
let storage: Storage;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "storage-"));
	storage = createStorage({ mediaDir: join(root, "youtube"), cacheDir: join(root, "cache") });
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("layout", () => {
	it("places videos and subtitles as <channel_id>/<video_id> under the media folder", () => {
		expect(storage.mediaPath(CHANNEL, "contractV01")).toBe(join(root, "youtube", CHANNEL, "contractV01.mp4"));
		expect(storage.subtitlePath(CHANNEL, "contractV01", "en")).toBe(
			join(root, "youtube", CHANNEL, "contractV01.en.vtt"),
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
		const rejected: [() => string, string][] = [
			[() => storage.mediaPath("..", "contractV01"), "invalid channel ID"],
			[() => storage.mediaPath(`UC${"A".repeat(21)}/`, "contractV01"), "invalid channel ID"],
			[() => storage.mediaPath(CHANNEL, "../../etc/x"), "invalid video ID"],
			[() => storage.mediaPath(CHANNEL, "contractV01\n"), "invalid video ID"],
			[() => storage.subtitlePath(CHANNEL, "contractV01", "../en"), "invalid subtitle lang"],
			[() => storage.subtitlePath(CHANNEL, "contractV01", "e"), "invalid subtitle lang"],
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
		await mkdir(join(root, "youtube", CHANNEL), { recursive: true });
		const path = storage.mediaPath(CHANNEL, "contractV01");
		await writeFile(path, "abc");
		expect(await storage.stat(path)).toEqual({ size: 3 });
		const linked = storage.mediaPath(CHANNEL, "contractV02");
		await symlink(path, linked);
		expect(await storage.stat(linked)).toEqual({ size: 3 });
	});

	it("answers null for folders and missing files", async () => {
		await mkdir(join(root, "youtube", CHANNEL, "contractV03.mp4"), { recursive: true });
		expect(await storage.stat(storage.mediaPath(CHANNEL, "contractV03"))).toBeNull();
		expect(await storage.stat(storage.mediaPath(CHANNEL, "contractV04"))).toBeNull();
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
