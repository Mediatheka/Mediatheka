import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { imageInfo } from "../../shared/media-tools/image.ts";
import { mediaTools } from "../../shared/media-tools/testing.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { videoThumbs } from "./thumbnails.ts";

// ThumbManager.download_playlist_thumb rendered with ffmpeg instead of Pillow: 16:9 crop, 336×189, RGB JPEG.
// With ARCHIVE_DJANGO_PYTHON (a Python with backend/requirements.txt) Django renders the same sources with Pillow
// and both images must agree to a PSNR of at least 30 dB (JPEG encoders and resampling filters differ in detail).

const { available } = mediaTools();
const djangoPython = process.env.ARCHIVE_DJANGO_PYTHON;
const BACKEND = join(import.meta.dirname, "../../../../backend");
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

/** Django's rendering of the same source, by its own ThumbManager. */
function djangoArt(cacheDir: string, appDir: string, source: string, output: string) {
	const script = [
		"import os, shutil, sys, django",
		"django.setup()",
		"from download.src.thumbnails import ThumbManager",
		"url = False if sys.argv[1] == 'False' else sys.argv[1]",
		"ThumbManager(sys.argv[2], item_type='playlist').download_playlist_thumb(url)",
		"shutil.copyfile(os.path.join(os.environ['APP_CACHE_DIR'], 'playlists', sys.argv[2] + '.jpg'), sys.argv[3])",
	].join("\n");
	execFileSync(djangoPython as string, ["-c", script, source, PLAYLIST, output], {
		cwd: BACKEND,
		env: {
			...process.env,
			DJANGO_SETTINGS_MODULE: "config.settings",
			PYTHONPATH: BACKEND,
			APP_CACHE_DIR: cacheDir,
			APP_APP_DIR: appDir,
		},
	});
}

function psnr(a: string, b: string): number {
	const result = spawnSync("ffmpeg", ["-v", "info", "-i", a, "-i", b, "-lavfi", "psnr", "-f", "null", "-"]);
	const match = /average:([0-9.]+|inf)/.exec(result.stderr.toString());
	if (!match) throw new Error(`no PSNR: ${result.stderr.toString()}`);
	return match[1] === "inf" ? Number.POSITIVE_INFINITY : Number(match[1]);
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

	it.skipIf(!djangoPython)("matches Django's Pillow rendering closely", async () => {
		const h = setup();
		const results: Record<string, number> = {};
		mkdirSync(join(h.storage.cacheDir, "videos/w"), { recursive: true });
		ffmpeg("-i", join(h.sources, "wide.png"), "-q:v", "2", join(h.storage.cacheDir, "videos/w/widewidewid.jpg"));
		for (const [name, source] of [
			["cached 4:3", "videos/a/abcdefghijk.jpg"],
			["cached 2.4:1", "videos/w/widewidewid.jpg"],
			["placeholder", "False"],
		] as const) {
			const ours = join(h.base, `ours-${Object.keys(results).length}.jpg`);
			const theirs = join(h.base, `theirs-${Object.keys(results).length}.jpg`);
			await h.thumbs.playlistArt(PLAYLIST, source === "False" ? false : source);
			copyFileSync(h.target, ours);
			const djangoCache = mkdtempSync(join(tmpdir(), "playlist-art-django-"));
			execFileSync("cp", ["-R", join(h.storage.cacheDir, "videos"), join(djangoCache, "videos")]);
			mkdirSync(join(djangoCache, "playlists"), { recursive: true });
			djangoArt(djangoCache, h.appDir, source, theirs);
			results[name] = psnr(ours, theirs);
			// The placeholder case needs no art: start over for the next source.
			execFileSync("rm", ["-f", h.target]);
		}
		console.log(`playlist art PSNR against Pillow (dB): ${JSON.stringify(results)}`);
		for (const value of Object.values(results)) expect(value).toBeGreaterThanOrEqual(30);
	});
});
