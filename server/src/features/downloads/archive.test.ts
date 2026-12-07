import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readArchiveTags } from "../../shared/media-tools/archive-tags.ts";
import { probeMedia } from "../../shared/media-tools/probe.ts";
import { mediaTools } from "../../shared/media-tools/testing.ts";
import { ArchiveCoverError, archiveBlock, isoDatetime, prepareArchive, publishArchive } from "./archive.ts";

// Ported from backend/video/tests of archive_metadata: the block, the tags, the chapters and the staging rules.
// Needs ffmpeg, ffprobe and a Python with mutagen (YTDLP_PYTHON); CI installs them, elsewhere they skip visibly.
// ARCHIVE_DJANGO_PYTHON=<python with backend/requirements.txt> also writes the same file with Django's
// stage_archive_metadata and requires both files to be byte-identical.

const { python, available } = mediaTools();
const djangoPython = process.env.ARCHIVE_DJANGO_PYTHON;
const BACKEND = join(import.meta.dirname, "../../../../backend");

const VIDEO = {
	youtube_id: "abcdefghijk",
	title: "Tést title",
	description: "Line1\nLine2 ✓",
	published: "2025-05-01",
	date_downloaded: 1767225600,
	tags: ["a", "ü"],
	category: ["Music"],
	vid_type: "videos",
	channel: { channel_id: `UC${"a".repeat(22)}`, channel_name: "Chan" },
};
const SOURCE = {
	timestamp: 1746057600,
	channel: "Chan Ü",
	uploader_id: "@chan",
	format_id: "137+140",
	requested_formats: [{ acodec: "none" }, { acodec: "mp4a", language: "en" }],
	chapters: [
		{ start_time: 0, end_time: 1.5, title: "Intro = #1" },
		{ start_time: 1.5, end_time: 3, title: "Rest" },
	],
};

function fixtures() {
	const dir = mkdtempSync(join(tmpdir(), "archive-"));
	const media = join(dir, "sample.mp4");
	const cover = join(dir, "cover.jpg");
	const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
	ffmpeg(
		"-f",
		"lavfi",
		"-i",
		"testsrc=size=320x180:rate=25",
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=440",
		"-t",
		"3",
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-shortest",
		media,
	);
	ffmpeg("-f", "lavfi", "-i", "testsrc=size=320x180", "-frames:v", "1", cover);
	return { dir, media, cover };
}

const deps = { python, tools: {}, isPlaceholder: async () => false };

describe("archive block", () => {
	it("is Django's version 1 block, keys in order", () => {
		expect(archiveBlock(VIDEO, SOURCE, "2026.08.19")).toEqual({
			schema_version: 1,
			video_id: "abcdefghijk",
			video_url: "https://www.youtube.com/watch?v=abcdefghijk",
			channel_id: VIDEO.channel.channel_id,
			channel_name: "Chan Ü",
			channel_handle: "@chan",
			published: "2025-05-01T00:00:00Z",
			tags: ["a", "ü"],
			category: ["Music"],
			language: "en",
			video_type: "videos",
			downloaded_at: "2026-01-01T00:00:00Z",
			format_id: "137+140",
			yt_dlp_version: "2026.08.19",
		});
		expect(Object.keys(archiveBlock(VIDEO, {}, null))[5]).toBe("channel_handle");
		expect(archiveBlock(VIDEO, { uploader_id: "UCx" }, null).channel_handle).toBeNull();
	});

	it("formats dates as _iso_datetime", () => {
		expect(isoDatetime("2025-05-01")).toBe("2025-05-01");
		expect(isoDatetime(1.5)).toBe("1970-01-01T00:00:01.500000Z");
		expect(isoDatetime("2025-05-01T12:00:00+02:00")).toBe("2025-05-01T10:00:00Z");
		expect(isoDatetime(null)).toBeNull();
	});
});

describe.runIf(available)("archive tags", () => {
	it("writes tags, cover and chapters that read back", async () => {
		const { media, cover } = fixtures();
		const size = await prepareArchive(deps, media, VIDEO, SOURCE, cover, { ytdlpVersion: "2026.08.19" });
		expect(size).toBe(readFileSync(media).length);
		const tags = await readArchiveTags(python, media);
		expect(JSON.parse(tags.block ?? "")).toEqual(archiveBlock(VIDEO, SOURCE, "2026.08.19"));
		expect(tags.block).toContain('"channel_name": "Chan Ü"');
		expect(tags).toMatchObject({
			title: "Tést title",
			artist: "Chan Ü",
			description: VIDEO.description,
			longDescription: VIDEO.description,
			day: "2025-05-01T00:00:00Z",
		});
		expect(tags.cover?.format).toBe("jpeg");
		const chapters = JSON.parse(
			execFileSync("ffprobe", ["-v", "quiet", "-print_format", "json", "-show_chapters", media]).toString(),
		).chapters;
		expect(chapters.map((chapter: { tags: { title: string } }) => chapter.tags.title)).toEqual(["Intro = #1", "Rest"]);
		expect((await probeMedia(media, { archived: true })).duration).toBe(3);
	});

	it("leaves the cached file untouched when the cover is unusable", async () => {
		const { dir, media } = fixtures();
		const before = readFileSync(media);
		const broken = join(dir, "broken.jpg");
		writeFileSync(broken, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
		await expect(prepareArchive(deps, media, VIDEO, SOURCE, broken, { ytdlpVersion: null })).rejects.toThrow(
			ArchiveCoverError,
		);
		await expect(
			prepareArchive({ ...deps, isPlaceholder: async () => true }, media, VIDEO, {}, join(dir, "cover.jpg"), {
				ytdlpVersion: null,
				requireRealCover: true,
			}),
		).rejects.toThrow("No usable video thumbnail to archive");
		expect(readFileSync(media).equals(before)).toBe(true);
	});

	it("publishes into the channel folder and removes the cached file", async () => {
		const { dir, media } = fixtures();
		const target = join(dir, "media", VIDEO.channel.channel_id, "abcdefghijk.mp4");
		await publishArchive(media, target);
		expect(readFileSync(target).length).toBeGreaterThan(0);
		expect(() => readFileSync(media)).toThrow();
	});

	it.runIf(djangoPython)("is byte-identical to the file Django writes", async () => {
		const { dir, media, cover } = fixtures();
		const djangoCopy = join(dir, "django", "abcdefghijk.mp4");
		mkdirSync(join(dir, "django"));
		copyFileSync(media, djangoCopy);
		writeFileSync(join(dir, "fixture.json"), JSON.stringify({ video: VIDEO, source: SOURCE }));
		const script = [
			"import json, shutil, sys, django",
			"django.setup()",
			"from video.src.archive_metadata import stage_archive_metadata",
			"fx = json.load(open(sys.argv[1]))",
			"with stage_archive_metadata(sys.argv[2], fx['video'], fx['source'], sys.argv[3], ytdlp_version='2026.08.19') as (staged, _):",
			"    shutil.copyfile(staged, sys.argv[4])",
		].join("\n");
		const djangoOut = join(dir, "django.mp4");
		execFileSync(djangoPython ?? "python", ["-c", script, join(dir, "fixture.json"), djangoCopy, cover, djangoOut], {
			cwd: BACKEND,
			env: { ...process.env, DJANGO_SETTINGS_MODULE: "config.settings", PYTHONPATH: BACKEND },
		});
		await prepareArchive(deps, media, VIDEO, SOURCE, cover, { ytdlpVersion: "2026.08.19" });
		expect(readFileSync(media).equals(readFileSync(djangoOut))).toBe(true);
	});
});
