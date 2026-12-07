import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { imageInfo } from "../../shared/media-tools/image.ts";
import { mediaTools } from "../../shared/media-tools/testing.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { videoThumbs } from "./thumbnails.ts";

// ThumbManager.download_playlist_thumb rendered with ffmpeg instead of Pillow: 16:9 crop, 336×189, RGB JPEG.

const { available } = mediaTools();
const PLAYLIST = "PL0123456789abcdef";

const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

function setup() {
	const base = mkdtempSync(join(tmpdir(), "playlist-art-"));
	const storage = createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
	const appDir = join(base, "app");
	mkdirSync(join(appDir, "static/img"), { recursive: true });
	ffmpeg(
		"-f",
		"lavfi",
		"-i",
		"color=blue:size=640x360",
		"-frames:v",
		"1",
		join(appDir, "static/img/default-playlist-thumb.jpg"),
	);
	const sources = join(base, "sources");
	mkdirSync(sources);
	// A 4:3 thumbnail in the cache (cropped) and a wide 2.4:1 web image (padded with black bands).
	mkdirSync(join(storage.cacheDir, "videos/a"), { recursive: true });
	ffmpeg(
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=640x480",
		"-frames:v",
		"1",
		join(storage.cacheDir, "videos/a/abcdefghijk.jpg"),
	);
	ffmpeg("-f", "lavfi", "-i", "testsrc2=size=1200x500", "-frames:v", "1", join(sources, "wide.png"));
	const fetched: string[] = [];
	const thumbs = videoThumbs({
		storage,
		appDir,
		tools: {},
		fetch: async (url) => {
			fetched.push(url);
			return new Response(readFileSync(join(sources, "wide.png")));
		},
		sleep: async () => {},
	});
	return {
		base,
		storage,
		appDir,
		sources,
		thumbs,
		fetched,
		target: storage.cachePath({ kind: "playlist-thumb", playlistId: PLAYLIST }),
	};
}

describe.skipIf(!available)("playlist art", () => {
	it("renders a cached video thumbnail and a fetched image at 336×189", async () => {
		const h = setup();
		await h.thumbs.playlistArt(PLAYLIST, "videos/a/abcdefghijk.jpg");
		expect(await imageInfo(new Uint8Array(readFileSync(h.target)))).toEqual({
			codec: "mjpeg",
			width: 336,
			height: 189,
		});
		await h.thumbs.playlistArt(PLAYLIST, "https://i.ytimg.com/vi/x/hqdefault.jpg");
		expect(h.fetched).toEqual(["https://i.ytimg.com/vi/x/hqdefault.jpg"]);
		expect(await imageInfo(new Uint8Array(readFileSync(h.target)))).toEqual({
			codec: "mjpeg",
			width: 336,
			height: 189,
		});
	});

	it("falls back to the placeholder only while no art exists, and fails on a missing cache file", async () => {
		const h = setup();
		await h.thumbs.playlistArt(PLAYLIST, false);
		const placeholder = statSync(h.target).mtimeMs;
		writeFileSync(h.target, "kept");
		await h.thumbs.playlistArt(PLAYLIST, false);
		expect(readFileSync(h.target, "utf8")).toBe("kept");
		expect(placeholder).toBeGreaterThan(0);
		await expect(h.thumbs.playlistArt(PLAYLIST, "videos/z/zzzzzzzzzzz.jpg")).rejects.toThrow();
		await expect(h.thumbs.playlistArt(PLAYLIST, "../outside.jpg")).rejects.toThrow("not a cache path");
	});
});
