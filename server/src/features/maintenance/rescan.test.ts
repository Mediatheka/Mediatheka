import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { mediaTools } from "../../shared/media-tools/testing.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { FIXTURES as DOWNLOAD_FIXTURES } from "../downloads/testing.ts";
import { createScanner, RescanError, rescanFilesystem } from "./rescan.ts";
import {
	RECORDED_CHANNEL as CH,
	checksums,
	DJ,
	fixtureMedia,
	maintenanceDeps,
	mediaSamples,
	NEW,
	OTHER,
	type Samples,
} from "./testing.ts";

// backend/appsettings/src/filesystem.py Scanner on a fixture media folder with archives written by Django and by
// the new server. ffmpeg, ffprobe and a Python with mutagen (YTDLP_PYTHON) run for real and skip visibly where
// they are missing, except in CI. With ARCHIVE_DJANGO_PYTHON (a Python with backend/requirements.txt) and
// RESCAN_DJANGO_POSTGRES_URL (a disposable, Django-migrated database) Django's own rescan indexes a copy of the
// same folder and both indexes must be equal.

const { python, available } = mediaTools();
const djangoPython = process.env.ARCHIVE_DJANGO_PYTHON;
const djangoDatabase = process.env.RESCAN_DJANGO_POSTGRES_URL;
const BACKEND = join(import.meta.dirname, "../../../../backend");

let database: Database;
let samples: Samples;
let fixture: string;

beforeAll(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	if (!available) return;
	samples = mediaSamples();
	fixture = join(samples.dir, "media");
	await fixtureMedia(python, samples, fixture);
}, 120_000);

beforeEach(async () => {
	for (const table of ["subtitle_fragment", "video_watch", "video", "channel", "download", "runtime_queue_entry"]) {
		await database.rows(sql.raw(`DELETE FROM ${table}`));
	}
});

/** A copy of the fixture folder with its own empty cache. */
function folder() {
	const base = mkdtempSync(join(tmpdir(), "rescan-"));
	cpSync(fixture, join(base, "media"), { recursive: true, verbatimSymlinks: true });
	return createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
}

function files(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
}

/** The index as django_rescan.py prints it. */
async function snapshot(cacheDir: string, message: string) {
	const rows = (statement: ReturnType<typeof sql>) => database.rows(statement);
	return {
		message,
		channels: await rows(sql`
			SELECT id, name, description, active, subscribed, last_refresh::int AS last_refresh, overrides, metadata
			FROM channel ORDER BY id COLLATE "C"
		`),
		videos: await rows(sql`
			SELECT id, channel_id, title, description, extract(epoch FROM published)::bigint::int AS published,
				extract(epoch FROM downloaded_at)::bigint::int AS downloaded_at, last_refresh::int AS last_refresh,
				video_type, podcast, active, duration, media_url, media_size::int AS media_size, tags, metadata
			FROM video ORDER BY id COLLATE "C"
		`),
		fragments: await rows(sql`
			SELECT video_id, language, source, position, start, "end", text, metadata FROM subtitle_fragment
			ORDER BY video_id COLLATE "C", language COLLATE "C", source COLLATE "C", position
		`),
		downloads: await rows(sql`SELECT id, status FROM download ORDER BY id COLLATE "C"`),
		cache: files(cacheDir),
	};
}

/** Stamps of the run itself (refresh times of what came from YouTube) as "<now>". */
function withoutNow(value: unknown, from: number, to: number): unknown {
	if (typeof value === "number" && value >= from && value <= to) return "<now>";
	if (Array.isArray(value)) return value.map((item) => withoutNow(item, from, to));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutNow(item, from, to)]));
	}
	return value;
}

const EXPECTED_FAILURES = [
	["notachannel/abcdefghij1.mp4", "invalid archive filename"],
	[`${NEW}/duplicate01.mp4`, "multiple archive paths for this video ID"],
	[`${OTHER}/duplicate01.mp4`, "multiple archive paths for this video ID"],
	[
		`${OTHER}/mismatch001.mp4`,
		"unreadable embedded metadata; not available on YouTube (Missing metadata for this archive path)",
	],
	[`${NEW}/noAnswer001.mp4`, "no embedded metadata; not available on YouTube (Missing metadata for this archive path)"],
	[`${NEW}/not-an-id.mp4`, "invalid archive filename"],
];

describe.skipIf(!available)("filesystem rescan", () => {
	it("indexes both writers' archives without YouTube, reports files outside the layout and changes no file", async () => {
		const storage = folder();
		const before = checksums(storage.mediaDir);
		const { deps, calls } = maintenanceDeps(database, python, samples, { storage, subtitleIndex: true });
		const message = await rescanFilesystem(deps, true);

		expect(checksums(storage.mediaDir)).toEqual(before);
		// Only the untagged file and the ones whose block failed ask YouTube.
		expect(calls.filter((url) => url.includes("watch?v=")).sort()).toEqual([
			"https://www.youtube.com/watch?v=jNQXAC9IVRw",
			"https://www.youtube.com/watch?v=mismatch001",
			"https://www.youtube.com/watch?v=noAnswer001",
		]);
		expect(message.split("\n")).toEqual([
			"6 files could not be indexed, untouched.",
			...EXPECTED_FAILURES.map(([path, reason]) => `${path}: ${reason}`),
		]);

		const index = await snapshot(storage.cacheDir, message);
		expect(index.channels.map((row) => [row.id, row.name, row.subscribed, row.description])).toEqual([
			[CH, "jawed", false, null],
			// ChannelSerializer represents the left-out description and art URLs as None.
			[DJ, "Django Channel ✓", false, null],
			[NEW, "New Server Channel", false, null],
		]);
		expect(index.channels[1]?.metadata).toEqual({
			channel_banner_url: null,
			channel_tabs: [],
			channel_thumb_url: null,
			channel_tvart_url: null,
		});
		const byId = Object.fromEntries(index.videos.map((row) => [row.id, row]));
		expect(Object.keys(byId)).toEqual(["djWritten01", "jNQXAC9IVRw", "tsWritten01"]);
		expect(byId.djWritten01).toMatchObject({
			channel_id: DJ,
			// CharField strips the title as Django's serializer does.
			title: "Django tést title",
			description: "Written by Django\nsecond line ✓",
			published: 1709164800,
			downloaded_at: 1767225600,
			last_refresh: 1767225600,
			media_url: `${DJ}/djWritten01.mp4`,
			media_size: statSync(join(storage.mediaDir, DJ, "djWritten01.mp4")).size,
			tags: ["django", "fixture"],
		});
		expect(byId.tsWritten01).toMatchObject({
			channel_id: NEW,
			title: "Server title tsWritten01",
			published: 1746057600,
			metadata: {
				subtitles: [
					{ ext: "vtt", lang: "en", media_url: `${NEW}/tsWritten01.en.vtt`, name: "en", source: "file", url: null },
				],
			},
		});
		expect(index.fragments.map((row) => [row.video_id, row.language, row.source, row.text])).toEqual([
			["tsWritten01", "en", "file", "Hello archive & friends Second cue\n"],
		]);
		// Covers of both archives and the channel icon of the Django fixture, restored from the files; the untagged
		// file has no cover to restore and the rescan downloads none.
		expect(index.cache).toEqual([`channels/${DJ}_thumb.jpg`, "videos/d/djWritten01.jpg", "videos/t/tsWritten01.jpg"]);
	}, 120_000);

	it("stops at the first file it cannot index unless errors are ignored", async () => {
		const { deps } = maintenanceDeps(database, python, samples, { storage: folder() });
		await expect(rescanFilesystem(deps, false)).rejects.toThrow(
			new RescanError("abcdefghij1: invalid archive filename"),
		);
	}, 120_000);

	it("drops rows whose file is gone unless watched, keeps ignores, fulfils pending downloads and repairs", async () => {
		const storage = folder();
		const { deps } = maintenanceDeps(database, python, samples, { storage, subtitleIndex: true });
		await rescanFilesystem(deps, true);
		await database.rows(sql`
			INSERT INTO app_user (id, name, email, username, is_staff, is_superuser)
			VALUES (9001, 'viewer', 'viewer@example.com', 'viewer', false, false)
		`);
		await database.rows(sql`INSERT INTO video_watch (watched_at, user_id, video_id) VALUES (1, 9001, 'djWritten01')`);
		unlinkSync(join(storage.mediaDir, DJ, "djWritten01.mp4"));
		unlinkSync(join(storage.mediaDir, CH, "jNQXAC9IVRw.mp4"));
		// A missing cover and missing cue index are repaired on the unchanged row; nothing else is rewritten.
		rmSync(join(storage.cacheDir, "videos/t/tsWritten01.jpg"));
		await database.rows(sql`DELETE FROM subtitle_fragment`);
		const [refresh] = await database.rows(sql`SELECT last_refresh FROM video WHERE id = 'tsWritten01'`);
		for (const [id, status] of [
			["tsWritten01", "pending"],
			["noAnswer001", "ignore"],
		]) {
			await database.rows(sql`
				INSERT INTO download (id, status, channel_id, title, video_type, timestamp, metadata)
				VALUES (${id}, ${status}, ${NEW}, 'queued', 'videos', 1, '{}'::jsonb)
			`);
		}

		const scanner = createScanner(deps, { ignoreError: true });
		await scanner.scan();
		expect(scanner.toDelete.map((pair) => pair.id).sort()).toEqual(["djWritten01", "jNQXAC9IVRw"]);
		await scanner.apply();

		const ids = (await database.rows(sql`SELECT id FROM video ORDER BY id COLLATE "C"`)).map((row) => row.id);
		expect(ids).toEqual(["djWritten01", "tsWritten01"]);
		expect(existsSync(join(storage.cacheDir, "videos/t/tsWritten01.jpg"))).toBe(true);
		expect(await database.rows(sql`SELECT video_id, language FROM subtitle_fragment`)).toEqual([
			{ video_id: "tsWritten01", language: "en" },
		]);
		expect(await database.rows(sql`SELECT last_refresh FROM video WHERE id = 'tsWritten01'`)).toEqual([refresh]);
		// Only an already indexed file was fulfilled: its pending row stays until a rescan indexes it anew.
		expect(await database.rows(sql`SELECT id, status FROM download ORDER BY id COLLATE "C"`)).toEqual([
			{ id: "noAnswer001", status: "ignore" },
			{ id: "tsWritten01", status: "pending" },
		]);
	}, 120_000);

	it("fulfils the pending download of a file it indexes and leaves an ignored one", async () => {
		const storage = folder();
		const { deps } = maintenanceDeps(database, python, samples, { storage });
		for (const [id, status] of [
			["tsWritten01", "pending"],
			["djWritten01", "ignore"],
		]) {
			await database.rows(sql`
				INSERT INTO download (id, status, channel_id, title, video_type, timestamp, metadata)
				VALUES (${id}, ${status}, ${NEW}, 'queued', 'videos', 1, '{}'::jsonb)
			`);
		}
		await rescanFilesystem(deps, true);
		expect(await database.rows(sql`SELECT id, status FROM download`)).toEqual([
			{ id: "djWritten01", status: "ignore" },
		]);
	}, 120_000);

	it.skipIf(!djangoPython || !djangoDatabase)(
		"leaves the same index as Django's rescan of the same folder",
		async () => {
			const from = Math.trunc(Date.now() / 1000) - 5;
			const storage = folder();
			const { deps } = maintenanceDeps(database, python, samples, { storage });
			const message = await rescanFilesystem(deps, true);
			const ours = await snapshot(storage.cacheDir, message);

			const copy = folder();
			const url = new URL(djangoDatabase as string);
			const output = execFileSync(
				djangoPython as string,
				[join(import.meta.dirname, "fixtures/django_rescan.py"), join(DOWNLOAD_FIXTURES, "answers.json")],
				{
					cwd: BACKEND,
					env: {
						...process.env,
						DJANGO_SETTINGS_MODULE: "config.settings",
						PYTHONPATH: BACKEND,
						APP_MEDIA_DIR: copy.mediaDir,
						APP_CACHE_DIR: copy.cacheDir,
						POSTGRES_HOST: url.hostname,
						POSTGRES_PORT: url.port || "5432",
						POSTGRES_DB: url.pathname.slice(1),
						POSTGRES_USER: decodeURIComponent(url.username),
						POSTGRES_PASSWORD: decodeURIComponent(url.password),
						TZ: "UTC",
					},
					maxBuffer: 64 * 1024 * 1024,
				},
			).toString();
			const theirs = JSON.parse(output.trim().split("\n").at(-1) ?? "{}");
			const to = Math.trunc(Date.now() / 1000) + 5;
			expect(withoutNow(ours, from, to)).toEqual(withoutNow(theirs, from, to));
		},
		180_000,
	);
});
