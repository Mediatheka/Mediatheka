import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { readArchiveTags, writeArchiveTags } from "../../shared/media-tools/archive-tags.ts";
import { mediaTools } from "../../shared/media-tools/testing.ts";
import {
	detectBaseName,
	idFromFilename,
	manualImport,
	matchFiles,
	refuseOtherSourceName,
	splitext,
} from "./manual-import.ts";
import { checksums, DJ, FIXTURES, ffmpeg, maintenanceDeps, mediaSamples, NEW, type Samples } from "./testing.ts";

// django:appsettings/src/manual.py: matching, identification and the import of a file with an intact archive
// block (moved unchanged) and of a converted file with its .info.json, cover and subtitle (tagged, then moved).

const { python, available } = mediaTools();

describe("import folder matching", () => {
	it("splits extensions as os.path.splitext does", () => {
		expect(splitext("/a/b.c/file.mp4")).toEqual(["/a/b.c/file", ".mp4"]);
		expect(splitext("/a/.hidden")).toEqual(["/a/.hidden", ""]);
		expect(splitext("/a/name.")).toEqual(["/a/name", "."]);
	});

	it("keeps language and .info suffixes in the base name", () => {
		expect(detectBaseName("/i/clip.info.json")).toEqual(["/i/clip", ".json"]);
		expect(detectBaseName("/i/clip.en.vtt")).toEqual(["/i/clip", ".vtt"]);
		// short2long reads the first two letters, so "english" counts as "en".
		expect(detectBaseName("/i/clip.english.mp4")).toEqual(["/i/clip", ".mp4"]);
		// "part" starts with "pa" (Pali); a suffix that is no language stays part of the name.
		expect(detectBaseName("/i/clip.part.mp4")).toEqual(["/i/clip", ".mp4"]);
		expect(detectBaseName("/i/clip.v2.mp4")).toEqual(["/i/clip.v2", ".mp4"]);
	});

	it("groups sorted files by base name and keeps only groups with media at the end", () => {
		const files = ["/i/a.en.vtt", "/i/a.info.json", "/i/a.mkv", "/i/a.png", "/i/b.txt", "/i/c.json"];
		expect(matchFiles(files)).toEqual([
			{ media: "/i/a.mkv", video_id: false, metadata: "/i/a.info.json", thumb: "/i/a.png", subtitle: ["/i/a.en.vtt"] },
		]);
	});

	it("finds the ID in brackets or at the end of the name", () => {
		expect(idFromFilename("/i/My clip [abcdefghijk].mkv")).toBe("abcdefghijk");
		expect(idFromFilename("/i/xabcdefghijk.mp4")).toBe("abcdefghijk");
		expect(idFromFilename("/i/short.mp4")).toBe(false);
	});

	it("recognises a stored ID of another source after any file-name separator, not inside a word", () => {
		for (const name of [
			"ard.jNQXAC9IVRw.mp4",
			"Film ard.jNQXAC9IVRw.mp4",
			"Film.ard.jNQXAC9IVRw.mp4",
			"Film-ard.jNQXAC9IVRw.mp4",
			"Film_ard.jNQXAC9IVRw.mp4",
			"Film [ard.jNQXAC9IVRw].mp4",
		]) {
			expect(() => refuseOtherSourceName(`/i/${name}`), name).toThrow("Manual import takes YouTube videos only");
		}
		for (const name of [
			"guard.jNQXAC9IVRw.mp4",
			"a guard.jNQXAC9IVRw.mp4",
			"Film-jNQXAC9IVRw.mp4",
			"x.jNQXAC9IVRw.mp4",
		]) {
			expect(() => refuseOtherSourceName(`/i/${name}`), name).not.toThrow();
		}
	});
});

let database: Database;
let samples: Samples;

beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
	if (available) samples = mediaSamples();
}, 120_000);

beforeEach(async () => {
	for (const table of ["subtitle_fragment", "video", "channel", "download", "runtime_queue_entry"]) {
		await database.rows(sql.raw(`DELETE FROM ${table}`));
	}
});

describe.skipIf(!available)("manual import", () => {
	it("moves a file with an intact archive block unchanged into the archive and indexes it from the block", async () => {
		const { deps, storage, calls } = maintenanceDeps(database, python, samples);
		const importDir = join(storage.cacheDir, "import");
		mkdirSync(importDir, { recursive: true });
		copyFileSync(join(FIXTURES, "django-written.mp4"), join(importDir, "Some download.mp4"));
		const before = checksums(importDir)["Some download.mp4"];

		const result = await manualImport(deps, false);

		expect(result).toMatch(/^\[\{'media': '.*Some download\.mp4', 'video_id': 'djWritten01', 'metadata': False/);
		expect(readdirSync(importDir)).toEqual([]);
		expect(checksums(storage.mediaDir)).toEqual({ [`channels/${DJ}/djWritten01.mp4`]: before });
		expect(calls).toEqual([]);
		expect(await database.rows(sql`SELECT id, channel_id, title, media_url FROM video`)).toEqual([
			{ id: "djWritten01", channel_id: DJ, title: "Django tést title", media_url: `channels/${DJ}/djWritten01.mp4` },
		]);
		expect(existsSync(storage.cachePath({ kind: "video-thumb", videoId: "djWritten01" }))).toBe(true);
	}, 120_000);

	it("converts, tags and moves a file described by its .info.json, with cover and subtitle", async () => {
		const { deps, storage, calls } = maintenanceDeps(database, python, samples, { subtitleIndex: true });
		const importDir = join(storage.cacheDir, "import");
		mkdirSync(importDir, { recursive: true });
		const base = join(importDir, "My clip [imprtJson01]");
		ffmpeg("-i", samples.sample, "-c", "copy", `${base}.mkv`);
		ffmpeg("-f", "lavfi", "-i", "testsrc=size=640x360", "-frames:v", "1", `${base}.png`);
		writeFileSync(`${base}.en.vtt`, "WEBVTT\n\n00:00.000 --> 00:01.000\nImported cue\n");
		writeFileSync(
			`${base}.info.json`,
			JSON.stringify({
				id: "imprtJson01",
				channel_id: NEW,
				title: "Imported clip",
				uploader: "Importer",
				upload_date: "20240115",
				description: "From an info.json",
				categories: ["People"],
				tags: ["import"],
				live_status: "was_live",
				format_id: "22",
				_version: { version: "2025.01.01" },
			}),
		);
		await manualImport(deps, false);

		expect(readdirSync(importDir)).toEqual([]);
		const archived = join(storage.mediaDir, "channels", NEW, "imprtJson01.mp4");
		const tags = await readArchiveTags(python, archived);
		expect(JSON.parse(tags.block ?? "{}")).toMatchObject({
			video_id: "imprtJson01",
			channel_id: NEW,
			channel_name: "Importer",
			published: "2024-01-15",
			video_type: "streams",
			format_id: "22",
			yt_dlp_version: "2025.01.01",
		});
		expect(tags.cover?.format).toBe("jpeg");
		expect(existsSync(join(storage.mediaDir, "channels", NEW, "imprtJson01.en.vtt"))).toBe(true);
		const [row] = await database.rows(sql`SELECT title, video_type, metadata -> 'subtitles' AS subtitles FROM video`);
		expect(row).toEqual({
			title: "Imported clip",
			video_type: "streams",
			subtitles: [
				{
					ext: "vtt",
					lang: "en",
					media_url: `channels/${NEW}/imprtJson01.en.vtt`,
					name: "en",
					source: "file",
					url: null,
				},
			],
		});
		expect(await database.rows(sql`SELECT text FROM subtitle_fragment`)).toEqual([{ text: "Imported cue" }]);
		// The channel lookup asks YouTube; the video itself comes from the .info.json.
		expect(calls.filter((url) => url.includes("watch?v="))).toEqual([]);
	}, 180_000);

	it("refuses a video of another source named by its sidecar, its file name or its embedded block", async () => {
		const { deps, storage } = maintenanceDeps(database, python, samples);
		const importDir = join(storage.cacheDir, "import");
		mkdirSync(importDir, { recursive: true });
		const refused = async (names: string[]) => {
			await expect(manualImport(deps, false)).rejects.toThrow("Manual import takes YouTube videos only");
			expect(await database.rows(sql`SELECT id FROM video`)).toEqual([]);
			expect(readdirSync(importDir).sort()).toEqual(names);
			for (const name of names) rmSync(join(importDir, name));
		};
		// The .info.json names it.
		ffmpeg("-i", samples.sample, "-c", "copy", join(importDir, "Film.mkv"));
		writeFileSync(
			join(importDir, "Film.info.json"),
			JSON.stringify({ id: "ard.Y3JpZDovL2V4YW1wbGUuY29tL2ZpbG0", channel_id: "ard.b3JnYW5pemF0aW9uX1dEUg" }),
		);
		await refused(["Film.info.json", "Film.mkv"]);
		// The file name alone: its last eleven characters would otherwise pass for the YouTube video jNQXAC9IVRw.
		for (const name of [
			"ard.jNQXAC9IVRw.mkv",
			"Film [ard.jNQXAC9IVRw].mkv",
			"Film ard.jNQXAC9IVRw.mkv",
			"Film.ard.jNQXAC9IVRw.mp4",
		]) {
			ffmpeg("-i", samples.sample, "-c", "copy", join(importDir, name));
			await refused([name]);
		}
		// The archive block embedded in an MP4 without an ID in its name.
		const embedded = join(importDir, "Some film.mp4");
		copyFileSync(join(FIXTURES, "django-written.mp4"), embedded);
		const { block } = await readArchiveTags(python, embedded);
		await writeArchiveTags(python, embedded, {
			title: "Some film",
			channelName: "WDR",
			description: null,
			published: null,
			block: { ...JSON.parse(block ?? "{}"), video_id: "ard.Y3JpZDovL2V4YW1wbGUuY29tL2ZpbG0" },
			cover: null,
		});
		await refused(["Some film.mp4"]);
		// A YouTube title that only happens to end in a word with a dot stays a YouTube import.
		expect(idFromFilename("/i/a guard.jNQXAC9IVRw.mp4")).toBe("jNQXAC9IVRw");
	}, 180_000);

	it("records an archive failure on the pending row and leaves the import in place", async () => {
		const { deps, storage } = maintenanceDeps(database, python, samples);
		const importDir = join(storage.cacheDir, "import");
		mkdirSync(importDir, { recursive: true });
		const base = join(importDir, "Broken [badCover001]");
		copyFileSync(samples.sample, `${base}.mp4`);
		writeFileSync(`${base}.jpg`, "not an image");
		writeFileSync(
			`${base}.info.json`,
			JSON.stringify({
				id: "badCover001",
				channel_id: NEW,
				title: "Broken",
				uploader: "Importer",
				upload_date: "20240115",
			}),
		);
		await database.rows(sql`
			INSERT INTO download (id, status, channel_id, title, video_type, timestamp, metadata)
			VALUES ('badCover001', 'pending', ${NEW}, 'Broken', 'videos', 1, '{}'::jsonb)
		`);
		await expect(manualImport(deps, false)).rejects.toThrow("No usable video thumbnail to archive");
		const [row] = await database.rows(sql`SELECT metadata ->> 'message' AS message FROM download`);
		expect(row).toEqual({ message: "No usable video thumbnail to archive" });
		expect(await database.rows(sql`SELECT id FROM video`)).toEqual([]);
		expect(readdirSync(importDir).sort()).toEqual([
			"Broken [badCover001].info.json",
			"Broken [badCover001].jpg",
			"Broken [badCover001].mp4",
		]);
	}, 120_000);
});
