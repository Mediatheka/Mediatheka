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

// Opt-in: ARD_LIVE=1 YTDLP_PYTHON=<python with the pinned yt-dlp and mutagen> bun run test src/shared/sources/ard/live.test.ts
// Downloads one real ARD episode (an NDR report of 3 minutes, offered until 2028-12-16) at the web UI's 1080p H.264 preset, sorted towards 360p, through the real
// queue, ARD's API and yt-dlp, then restores it from the media folder into an empty index. Needs the network,
// ffmpeg and ffprobe; never runs by default or in CI.

const live = process.env.ARD_LIVE === "1";
const NATIVE = "Y3JpZDovL25kci5kZS8wNjJjZGE2My1hNTY4LTQ5YjktODUwOS0yMDJmNmY0NzJlMzc";
const VIDEO = `ard.${NATIVE}`;
const SHOW = "ard.Y3JpZDovL25kci5kZS8xMDIz";
const TITLE = "Doku zeigt Entstehung des Holocaust-Mahnmals in Hannover";
const SIZES = { channel_size: 1, live_channel_size: 1, shorts_channel_size: 1 };

describe.runIf(live)("live ARD download", () => {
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

	it("downloads an episode into the library and a rescan restores it under its show", async () => {
		const python = [process.env.YTDLP_PYTHON ?? "python"] as const;
		const base = mkdtempSync(join(tmpdir(), "ard-live-"));
		const storage = createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
		const state = memoryCookieStore({
			// The 1080p H.264 preset (frontend/src/new/lib/downloadFormat.ts), with a sort that must not shrink it.
			format:
				"(bv[vcodec^=avc1][aspect_ratio>=1][width<=1920][height<=1080]/bv[vcodec^=avc1][aspect_ratio<1][width<=1080][height<=1920]/bv[aspect_ratio>=1][width<=1920][height<=1080]/bv[aspect_ratio<1][width<=1080][height<=1920]/wv)+(ba[acodec^=mp4a]/ba)/b",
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
					throw new Error("an ARD episode names its show through the catalog");
				},
				playlist: async () => null,
				isShorts: async () => false,
				timeZone: "Europe/Berlin",
				describedChannel: (data) => indexDescribedChannel(channelDeps, data),
			},
			{},
		).parseUrlList(await parseLinks(`https://www.ardmediathek.de/video/${NATIVE}`, async () => ""));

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
			`live ARD download: ${VIDEO} format=${block.format_id} yt-dlp=${block.yt_dlp_version} ${video?.height}p ${probed.format.duration}s`,
		);

		expect(video?.height).toBe(1080);
		expect(probed.streams.some((stream) => stream.codec_type === "audio")).toBe(true);
		expect(Number(probed.format.duration)).toBeGreaterThan(180);
		// The whole file decodes, not only its header.
		execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", published, "-f", "null", "-"]);

		expect(block).toMatchObject({
			video_id: VIDEO,
			channel_id: SHOW,
			channel_name: "Hallo Niedersachsen",
			published: "2026-12-16T18:30:00Z",
			variant: "standard",
			available_until: "2028-12-16T18:30:00Z",
		});
		expect(tags).toMatchObject({ title: TITLE, artist: "Hallo Niedersachsen", day: "2026-12-16T18:30:00Z" });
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
				source: "ard",
				channel_id: SHOW,
				channel_name: "Hallo Niedersachsen",
				title: TITLE,
				variant: "standard",
			},
		]);
		expect(existsSync(published)).toBe(true);
	}, 600_000);
});
