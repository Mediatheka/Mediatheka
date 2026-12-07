import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Database } from "../../shared/db/client.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, download, playlist, video } from "../../shared/db/schema/index.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import type { TagPython } from "../../shared/media-tools/archive-tags.ts";
import { createStorage, type Storage } from "../../shared/storage/index.ts";
import { type ChannelIndexDeps, indexChannel } from "../channels/index-channel.ts";
import { prepareArchive } from "../downloads/archive.ts";
import { recordedYtDlp } from "../downloads/testing.ts";
import { videoThumbs } from "../downloads/thumbnails.ts";
import { getSettings } from "../settings/index.ts";
import { SETTINGS_DEFAULTS } from "../settings/schema.ts";
import type { MaintenanceDeps } from "./deps.ts";

// Rows and a task context for the maintenance tests, shaped as Django's test fixtures create them.

export const CH = `UC${"a".repeat(22)}`;
export const VID = "abcdefghijk";

export async function addChannel(
	database: PgliteDatabase,
	id = CH,
	fields: {
		name?: string;
		description?: string;
		active?: boolean;
		lastRefresh?: number;
		metadata?: Record<string, unknown>;
	} = {},
) {
	await database.db.insert(channel).values({
		id,
		name: fields.name ?? "",
		description: fields.description ?? "",
		active: fields.active ?? true,
		subscribed: false,
		lastRefresh: fields.lastRefresh ?? 0,
		overrides: {},
		metadata: fields.metadata ?? {},
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
}

export async function addVideo(
	database: PgliteDatabase,
	id: string,
	fields: {
		channelId?: string;
		active?: boolean;
		title?: string;
		description?: string;
		lastRefresh?: number;
		metadata?: Record<string, unknown>;
	} = {},
) {
	const channelId = fields.channelId ?? CH;
	await database.db.insert(video).values({
		id,
		channelId,
		title: fields.title ?? "",
		description: fields.description ?? "",
		lastRefresh: fields.lastRefresh ?? 0,
		videoType: "videos",
		active: fields.active ?? true,
		duration: 0,
		mediaUrl: `${channelId}/${id}.mp4`,
		mediaSize: 0,
		tags: [],
		metadata: fields.metadata ?? {},
		podcast: false,
	});
}

export async function addPlaylist(
	database: PgliteDatabase,
	id: string,
	fields: {
		name?: string;
		active?: boolean;
		type?: string;
		lastRefresh?: number;
		metadata?: Record<string, unknown>;
	} = {},
) {
	await database.db.insert(playlist).values({
		id,
		name: fields.name ?? "",
		description: "",
		channelId: "",
		channelName: "",
		active: fields.active ?? true,
		subscribed: false,
		sortOrder: "top",
		playlistType: fields.type ?? "regular",
		lastRefresh: fields.lastRefresh ?? 0,
		metadata: fields.metadata ?? {},
	});
}

export async function addDownload(
	database: PgliteDatabase,
	id: string,
	fields: { status?: string; metadata?: Record<string, unknown> } = {},
) {
	await database.db.insert(download).values({
		id,
		channelId: CH,
		title: id,
		status: fields.status ?? "pending",
		videoType: "videos",
		timestamp: 0,
		metadata: fields.metadata ?? {},
	});
}

/** A task context that records progress lines; checkpoint reports a stop after stopAfter checks. */
export function taskContext(name: JobContext["name"], stopAfter = Number.POSITIVE_INFINITY) {
	const progress: string[][] = [];
	let checks = 0;
	const context: JobContext = {
		taskId: "task",
		name,
		retryCount: 0,
		progress: async (lines) => {
			progress.push([...lines]);
		},
		checkpoint: async () => ++checks > stopAfter,
	};
	return { context, progress };
}

// Fixtures of the rescan and import tests: a media folder with archives written by Django (the committed
// fixtures/django-written.mp4, written by Django's archive code at v2026.12.07.1) and by the new server's writer, files outside
// the layout, and the dependencies of the maintenance code with recorded yt-dlp answers.

export const FIXTURES = join(import.meta.dirname, "fixtures");
/** The channel of jNQXAC9IVRw in the recorded answers (downloads/fixtures/answers.json). */
export const RECORDED_CHANNEL = "UC4QobU6STFB0P71PMvOGN5A";
export const NEW = "UCnewserverwrittenfixt01";
export const DJ = "UCdjangowrittenfixture01";
export const OTHER = "UCotherchannelfolder0001";

export const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

/** A short MP4 with video and audio, a JPEG cover and the placeholder artwork Django ships. */
export function mediaSamples() {
	const dir = mkdtempSync(join(tmpdir(), "maintenance-samples-"));
	const sample = join(dir, "sample.mp4");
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
		"2",
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-shortest",
		sample,
	);
	const cover = join(dir, "cover.jpg");
	ffmpeg("-f", "lavfi", "-i", "testsrc=size=480x360", "-frames:v", "1", cover);
	const appDir = join(dir, "app");
	mkdirSync(join(appDir, "static/img"), { recursive: true });
	for (const name of ["default-video-thumb.jpg", "default-playlist-thumb.jpg"]) {
		ffmpeg("-f", "lavfi", "-i", "color=gray:size=320x180", "-frames:v", "1", join(appDir, "static/img", name));
	}
	return { dir, sample, cover, appDir };
}

export type Samples = ReturnType<typeof mediaSamples>;

/** An MP4 tagged by the new server's archive writer, as a download leaves it. */
export async function serverWritten(
	python: TagPython,
	samples: Samples,
	target: string,
	{ videoId, channelId, channelName }: { videoId: string; channelId: string; channelName: string },
) {
	mkdirSync(join(target, ".."), { recursive: true });
	copyFileSync(samples.sample, target);
	await prepareArchive(
		{ python, tools: {}, isPlaceholder: async () => false },
		target,
		{
			youtube_id: videoId,
			title: `Server title ${videoId}`,
			description: "Written by the new server\n✓",
			published: 1746057600,
			date_downloaded: 1767225600,
			tags: ["server", "fixture"],
			category: ["Music"],
			vid_type: "videos",
			channel: { channel_id: channelId, channel_name: channelName },
		},
		{ channel: channelName, uploader_id: "@server", format_id: "137+140", language: "en" },
		samples.cover,
		{ ytdlpVersion: "2026.08.19" },
	);
}

const VTT =
	"WEBVTT\n\n00:00.000 --> 00:01.000\nHello <b>archive</b> & friends\n\n00:01.000 --> 00:02.000\nSecond cue\n";

/**
 * The fixture media folder: archives of both writers with a sidecar, an untagged file YouTube knows, files
 * that cannot be indexed (no answer, a block naming another folder, one ID in two folders, names outside the
 * layout) and files the rescan never looks at (nested, top level, a link, other extensions).
 */
export async function fixtureMedia(python: TagPython, samples: Samples, mediaDir: string): Promise<void> {
	mkdirSync(mediaDir, { recursive: true });
	await serverWritten(python, samples, join(mediaDir, NEW, "tsWritten01.mp4"), {
		videoId: "tsWritten01",
		channelId: NEW,
		channelName: "New Server Channel",
	});
	writeFileSync(join(mediaDir, NEW, "tsWritten01.en.vtt"), VTT);
	writeFileSync(join(mediaDir, NEW, "tsWritten01.de.vtt"), "not a WebVTT file\n");
	mkdirSync(join(mediaDir, DJ), { recursive: true });
	copyFileSync(join(FIXTURES, "django-written.mp4"), join(mediaDir, DJ, "djWritten01.mp4"));
	mkdirSync(join(mediaDir, RECORDED_CHANNEL), { recursive: true });
	copyFileSync(samples.sample, join(mediaDir, RECORDED_CHANNEL, "jNQXAC9IVRw.mp4"));
	copyFileSync(samples.sample, join(mediaDir, NEW, "noAnswer001.mp4"));
	await serverWritten(python, samples, join(mediaDir, OTHER, "mismatch001.mp4"), {
		videoId: "mismatch001",
		channelId: NEW,
		channelName: "New Server Channel",
	});
	await serverWritten(python, samples, join(mediaDir, NEW, "duplicate01.mp4"), {
		videoId: "duplicate01",
		channelId: NEW,
		channelName: "New Server Channel",
	});
	copyFileSync(join(mediaDir, NEW, "duplicate01.mp4"), join(mediaDir, OTHER, "duplicate01.mp4"));
	copyFileSync(samples.sample, join(mediaDir, NEW, "not-an-id.mp4"));
	mkdirSync(join(mediaDir, "notachannel"), { recursive: true });
	copyFileSync(samples.sample, join(mediaDir, "notachannel", "abcdefghij1.mp4"));
	copyFileSync(samples.sample, join(mediaDir, "stray0000001.mp4"));
	mkdirSync(join(mediaDir, NEW, "nested"), { recursive: true });
	copyFileSync(samples.sample, join(mediaDir, NEW, "nested", "deepvideo01.mp4"));
	symlinkSync("tsWritten01.mp4", join(mediaDir, NEW, "symlinked01.mp4"));
	writeFileSync(join(mediaDir, NEW, "readme.txt"), "not media\n");
}

/** SHA-256 of every file and link target below dir, by relative path. */
export function checksums(dir: string): Record<string, string> {
	const sums: Record<string, string> = {};
	const walk = (folder: string) => {
		for (const name of readdirSync(folder)) {
			const path = join(folder, name);
			const info = lstatSync(path);
			if (info.isSymbolicLink()) sums[relative(dir, path)] = `link:${readlinkSync(path)}`;
			else if (info.isDirectory()) walk(path);
			else sums[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
		}
	};
	walk(dir);
	return sums;
}

/** The maintenance dependencies over recorded yt-dlp answers, with the stored settings. */
export function maintenanceDeps(
	database: Database,
	python: TagPython,
	samples: Samples,
	{ storage, subtitleIndex }: { storage?: Storage; subtitleIndex?: boolean } = {},
) {
	const base = mkdtempSync(join(tmpdir(), "maintenance-"));
	const store = storage ?? createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
	const recorded = recordedYtDlp();
	const thumbs = videoThumbs({
		storage: store,
		appDir: samples.appDir,
		tools: {},
		fetch: async () => new Response(readFileSync(samples.cover)),
		sleep: async () => {},
	});
	const channelDeps: ChannelIndexDeps = {
		database,
		ytdlp: recorded,
		// The defaults Django's comparison run has too; read without a connection, as indexing holds a transaction.
		sizes: async () => SETTINGS_DEFAULTS.subscriptions,
		channelArt: (channelId, urls) => thumbs.channelArt(channelId, urls),
	};
	const deps: MaintenanceDeps = {
		database,
		storage: store,
		python,
		tools: {},
		ytdlp: recorded,
		thumbs,
		settings: () => getSettings(database),
		subtitleSettings: async () => {
			const downloads = (await getSettings(database)).downloads;
			return subtitleIndex === undefined ? downloads : { ...downloads, subtitle_index: subtitleIndex };
		},
		indexChannel: (db, channelId, options) => indexChannel({ ...channelDeps, database: db }, channelId, options),
		sleep: async () => {},
	};
	return { deps, storage: store, calls: recorded.calls };
}
