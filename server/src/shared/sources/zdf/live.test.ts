import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type ChannelIndexDeps,
	indexChannel,
	indexDescribedChannel,
} from "../../../features/channels/index-channel.ts";
import { createDownloader } from "../../../features/downloads/downloader.ts";
import { createPendingList } from "../../../features/downloads/pending.ts";
import { videoThumbs } from "../../../features/downloads/thumbnails.ts";
import { rescanFilesystem } from "../../../features/maintenance/rescan.ts";
import { maintenanceDeps, mediaSamples } from "../../../features/maintenance/testing.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import { readArchiveTags } from "../../media-tools/archive-tags.ts";
import { createStorage } from "../../storage/index.ts";
import { createYtDlp } from "../../ytdlp/client.ts";
import { captureLog } from "../../ytdlp/testing/harness.ts";
import { memoryCookieStore } from "../../ytdlp/testing/memory-store.ts";
import { parseLinks } from "../index.ts";

// Opt-in: ZDF_LIVE=1 YTDLP_PYTHON=<python with the pinned yt-dlp and mutagen> bun run test src/shared/sources/zdf/live.test.ts
// Downloads real ZDF episodes at the web UI's 720p H.264 preset, sorted towards 360p, through the real queue, ZDF's
// API and yt-dlp, then restores each from the media folder into an empty index: logo! of 2026-12-18 (8 minutes,
// offered everywhere until 2027-12-18, with a sign-language rendition beside the standard one), and with the show's
// audio description switch on the heute-show of 2026-12-18 (36 minutes, also with audio description; add
// ZDF_LIVE_AD=1). Needs the network, ffmpeg and ffprobe; never runs by default or in CI.

const live = process.env.ZDF_LIVE === "1";
const SIZES = { channel_size: 1, live_channel_size: 1, shorts_channel_size: 1 };

type LiveEpisode = Readonly<{
	native: string;
	show: string;
	showName: string;
	title: string;
	published: string;
	until: string;
	season: number;
	episode: number;
	minimum: number;
	overrides: Record<string, unknown>;
	variant: string;
}>;
const LOGO: LiveEpisode = {
	native: "logo-vom-freitag-18-dezember-2026-102",
	show: "zdf.logo-154",
	showName: "logo!",
	title: "logo! vom Freitag, 18. Dezember 2026",
	published: "2026-12-18T18:25:00Z",
	until: "2027-12-18T18:25:00Z",
	season: 2026,
	episode: 347,
	minimum: 480,
	overrides: {},
	variant: "standard",
};
const HEUTE: LiveEpisode = {
	native: "heute-show-vom-18-dezember-2026-100",
	show: "zdf.heute-show-104",
	showName: "heute-show",
	title: "Welkes Weihnachts-Wahnsinn",
	published: "2026-12-18T21:30:00Z",
	until: "2027-12-18T22:00:00Z",
	season: 2026,
	episode: 33,
	minimum: 2100,
	overrides: { download_audio_description: true },
	variant: "audio_description",
};

describe.runIf(live)("live ZDF download", () => {
	let database: Database;

	beforeAll(async () => {
		database = await createMigratedPgliteDatabase();
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('live', 'download_pending', 'STARTED', 0)
		`);
	});
	afterAll(async () => {
		await database.close();
	});

	async function download({ native, show, showName, title, overrides, variant, ...expected }: LiveEpisode) {
		const VIDEO = `zdf.${native}`;
		const NATIVE = native;
		const SHOW = show;
		// Each episode in a download run of its own.
		for (const table of [
			"task_run_video",
			"subtitle_fragment",
			"video",
			"channel",
			"download",
			"runtime_queue_entry",
		]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		const python = [process.env.YTDLP_PYTHON ?? "python"] as const;
		const base = mkdtempSync(join(tmpdir(), "zdf-live-"));
		const storage = createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
		const state = memoryCookieStore({
			// The 720p H.264 preset (frontend/src/new/lib/downloadFormat.ts), with a sort that must not shrink it.
			format:
				"(bv[vcodec^=avc1][aspect_ratio>=1][width<=1280][height<=720]/bv[vcodec^=avc1][aspect_ratio<1][width<=720][height<=1280]/bv[aspect_ratio>=1][width<=1280][height<=720]/bv[aspect_ratio<1][width<=720][height<=1280]/wv)+(ba[acodec^=mp4a]/ba)/b",
			format_sort: "res:360",
			sleep_interval: null,
			subtitle: "de",
			subtitle_index: true,
		});
		const { log } = captureLog();
		const ytdlp = createYtDlp({
			python,
			cacheDir: storage.cacheDir,
			settings: state.settings,
			store: state.store,
			log,
		});
		const samples = mediaSamples();
		const thumbs = videoThumbs({ storage, appDir: samples.appDir, tools: {} });
		const channelDeps: ChannelIndexDeps = {
			database,
			ytdlp,
			sizes: async () => SIZES,
			channelArt: (channelId, urls) => thumbs.channelArt(channelId, urls),
		};

		await createPendingList(
			{
				database,
				ytdlp,
				settings: async () => ({ sleepInterval: null, sizes: SIZES }),
				videoThumb: (videoId, url) => thumbs.download(videoId, url),
				channel: async () => {
					throw new Error("a ZDF episode names its show through the catalog");
				},
				playlist: async () => null,
				isShorts: async () => false,
				timeZone: "Europe/Berlin",
				describedChannel: (data) => indexDescribedChannel(channelDeps, data),
			},
			{},
		).parseUrlList(await parseLinks(`https://www.zdf.de/video/${NATIVE}`, async () => ""));
		await database.rows(sql`
			UPDATE channel SET overrides = overrides || ${JSON.stringify(overrides)}::jsonb WHERE id = ${SHOW}
		`);

		const downloader = createDownloader(
			{
				database,
				ytdlp,
				mediaDir: storage.mediaDir,
				cacheDir: storage.cacheDir,
				settings: state.settings,
				thumbs,
				python,
				tools: {},
				indexChannel: (db, channelId, fallback) =>
					indexChannel({ ...channelDeps, database: db }, channelId, { fallback }),
			},
			{
				taskId: "live",
				name: "download_pending",
				retryCount: 0,
				progress: async () => {},
				checkpoint: async () => false,
			},
		);
		expect(await downloader.runQueue()).toEqual([1, 0]);

		const folder = join(storage.mediaDir, "series", SHOW);
		const published = join(folder, `${VIDEO}.mp4`);
		expect(readdirSync(folder).sort()).toEqual([`${VIDEO}.de.vtt`, `${VIDEO}.mp4`]);
		expect(readFileSync(join(folder, `${VIDEO}.de.vtt`), "utf8")).toMatch(/^WEBVTT/);
		const probed = JSON.parse(
			execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", published], {
				encoding: "utf8",
			}),
		) as {
			format: { duration: string };
			streams: { codec_type: string; height?: number; disposition?: { attached_pic?: number } }[];
		};
		// The cover is a video stream too, marked as an attached picture.
		const video = probed.streams.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic);
		const tags = await readArchiveTags(python, published);
		const block = JSON.parse(tags.block ?? "{}");
		console.info(
			`live ZDF download: ${VIDEO} format=${block.format_id} yt-dlp=${block.yt_dlp_version} ${video?.height}p ${probed.format.duration}s`,
		);

		expect(video?.height).toBe(720);
		expect(probed.streams.some((stream) => stream.codec_type === "audio")).toBe(true);
		expect(Number(probed.format.duration)).toBeGreaterThan(expected.minimum);
		// The standard picture, never the sign-language rendition; the sound the switch asks for.
		expect(String(block.format_id)).not.toMatch(/dgs/i);
		if (variant === "standard") expect(String(block.format_id)).not.toMatch(/Audiodeskription|-ad-/i);
		// The whole file decodes, not only its header.
		execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", published, "-f", "null", "-"]);

		expect(block).toMatchObject({
			video_id: VIDEO,
			channel_id: SHOW,
			channel_name: showName,
			published: expected.published,
			video_url: `https://www.zdf.de/video/${NATIVE}`,
			variant,
			season: expected.season,
			episode: expected.episode,
			available_until: expected.until,
		});
		expect(tags).toMatchObject({ title, artist: showName, day: expected.published });
		for (const table of ["subtitle_fragment", "video", "channel", "download", "runtime_queue_entry"]) {
			await database.rows(sql.raw(`DELETE FROM ${table}`));
		}
		const rescan = maintenanceDeps(database, python, samples, { storage });
		await rescanFilesystem(rescan.deps, true);
		expect(rescan.calls).toEqual([]);
		expect(
			await database.rows(sql`
				SELECT v.id, v.source, v.channel_id, c.name AS channel_name, v.title, v.variant FROM video v
				JOIN channel c ON c.id = v.channel_id
			`),
		).toEqual([
			{
				id: VIDEO,
				source: "zdf",
				channel_id: SHOW,
				channel_name: showName,
				title,
				variant,
			},
		]);
		expect(existsSync(published)).toBe(true);
	}

	it("downloads an episode into the library and a rescan restores it under its show", async () => {
		await download(LOGO);
	}, 600_000);

	it.runIf(process.env.ZDF_LIVE_AD === "1")(
		"downloads an episode with the described sound as the same episode with the switch on",
		async () => {
			await download(HEUTE);
		},
		1_200_000,
	);
});
