import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { download } from "../../shared/db/schema/index.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { readArchiveTags } from "../../shared/media-tools/archive-tags.ts";
import { mediaTools } from "../../shared/media-tools/testing.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { downloadTargetOf, parseLinks as parseYoutubeUrls } from "../../shared/sources/index.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { failure } from "../../shared/ytdlp/errors.ts";
import { DOWNLOAD_SETTINGS_DEFAULTS, type DownloadSettings } from "../../shared/ytdlp/index.ts";
import { insertAccount } from "../auth/accounts.ts";
import { type ChannelIndexDeps, indexChannel } from "../channels/index-channel.ts";
import { rescanFilesystem } from "../maintenance/rescan.ts";
import { savePlaylist } from "../playlists/service.ts";
import { setWindow } from "../subscriptions/presets.ts";
import { applyRetention, previewRetention } from "../subscriptions/retention.ts";
import { reconcileWindows } from "../subscriptions/rolling-window.ts";
import { changeWatched, deleteVideo, findVideoRecords, videoWires } from "../videos/service.ts";
import { CHANNEL_QUEUE, createDownloader, type DownloaderDeps, RETRY_GAP_SECONDS, VIDEO_QUEUE } from "./downloader.ts";
import { createPendingList } from "./pending.ts";
import { claimRunVideos } from "./runs.ts";
import { deleteDownload, PENDING_QUEUE, updateStatus } from "./service.ts";
import { answers, recordedYtDlp } from "./testing.ts";
import { videoThumbs } from "./thumbnails.ts";
import { type LibraryAdd, numberEpisodes } from "./youtube-library.ts";

// django:download/src/yt_dlp_handler.py VideoDownloader with recorded yt-dlp answers: the download itself copies
// a generated MP4 where yt-dlp would write it. ffmpeg, ffprobe and a Python with mutagen run for real
// (YTDLP_PYTHON) and skip visibly where they are missing, except in CI; the title filter needs none of them.

const { python, available } = mediaTools();
const CH = "UC4QobU6STFB0P71PMvOGN5A";
const VIDEO = "jNQXAC9IVRw";
const TITLE = "PODCAST: The Joy of Why";

let database: Database;
let sample: string;
let png: Uint8Array;
let appDir: string;

beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
	const dir = mkdtempSync(join(tmpdir(), "downloader-fixtures-"));
	sample = join(dir, "sample.mp4");
	png = new Uint8Array();
	appDir = join(dir, "app");
	if (available) {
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
		ffmpeg("-f", "lavfi", "-i", "testsrc=size=640x480", "-frames:v", "1", join(dir, "thumb.png"));
		png = new Uint8Array(readFileSync(join(dir, "thumb.png")));
		mkdirSync(join(appDir, "static/img"), { recursive: true });
		ffmpeg(
			"-f",
			"lavfi",
			"-i",
			"color=gray:size=320x180",
			"-frames:v",
			"1",
			join(appDir, "static/img/default-video-thumb.jpg"),
		);
	}
});

beforeEach(async () => {
	for (const table of [
		"subtitle_fragment",
		"video",
		"channel",
		"download",
		"runtime_queue_entry",
		"runtime_value",
		"app_settings",
		"task_run",
	]) {
		await database.rows(sql.raw(`DELETE FROM ${table}`));
	}
	// The run of task(): a download run owns the videos it takes on.
	await database.rows(sql`
		INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('task-1', 'download_pending', 'STARTED', 0)
	`);
});

type Task = JobContext & { lines: string[][]; stop: boolean };

function task(retryCount = 0, taskId = "task-1"): Task {
	const state: Task = {
		taskId,
		name: "download_pending",
		retryCount,
		lines: [],
		stop: false,
		progress: async (lines) => {
			state.lines.push([...lines]);
		},
		checkpoint: async () => state.stop,
	};
	return state;
}

type Download = (
	videoId: string,
) => { ok: true; value: Record<string, unknown> } | { ok: false; failure: ReturnType<typeof failure> };

function harness(options: { download?: Download; settings?: Partial<DownloadSettings>; clock?: { now: number } } = {}) {
	const base = mkdtempSync(join(tmpdir(), "downloader-"));
	const storage = createStorage({ mediaDir: join(base, "media"), cacheDir: join(base, "cache") });
	const recorded = recordedYtDlp();
	const thumbs = videoThumbs({
		storage,
		appDir,
		tools: {},
		fetch: async () => new Response(png),
		sleep: async () => {},
	});
	const subtitleText = "WEBVTT\n\n00:00.000 --> 00:01.000\nHello <b>zoo</b> &amp; friends\n";
	const ytdlp = {
		...recorded,
		async download(videoId: string, { onProgress }: { onProgress?: (progress: never) => void } = {}) {
			const answer = options.download?.(videoId);
			if (answer && !answer.ok) return answer;
			mkdirSync(join(base, "cache", "download"), { recursive: true });
			copyFileSync(sample, join(base, "cache", "download", `${videoId}.mp4`));
			onProgress?.({
				videoId,
				title: "Me at the zoo",
				status: "downloading",
				fraction: 0.5,
				message: "50.0%",
			} as never);
			const info = answer?.value ?? answers()[`https://www.youtube.com/watch?v=${videoId}`];
			return {
				ok: true as const,
				value: {
					...info,
					chapters: [{ start_time: 0, end_time: 2, title: "All of it" }],
					subtitles: { en: [{ ext: "vtt", url: "https://example.com/en.vtt", name: "English" }] },
				} as never,
			};
		},
		async version() {
			return { version: "2026.08.19", channel: null, releaseGitHead: null, path: "" };
		},
		async fetchText() {
			return { ok: true as const, value: subtitleText };
		},
	};
	const channelDeps: ChannelIndexDeps = {
		database,
		ytdlp,
		sizes: async () => ({ channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 }),
		channelArt: (channelId, urls) => thumbs.channelArt(channelId, urls),
	};
	const deps: DownloaderDeps = {
		database,
		ytdlp,
		mediaDir: storage.mediaDir,
		cacheDir: storage.cacheDir,
		settings: async () => ({
			...DOWNLOAD_SETTINGS_DEFAULTS,
			sleep_interval: null,
			subtitle: "en",
			subtitle_index: true,
			...options.settings,
		}),
		thumbs,
		python,
		tools: {},
		indexChannel: (db, channelId, fallback) => indexChannel({ ...channelDeps, database: db }, channelId, { fallback }),
		...(options.clock ? { now: () => options.clock?.now ?? 0 } : {}),
	};
	return { base, storage, deps, ytdlp, thumbs };
}

async function queueVideo(ids = VIDEO, autoStart = false, library?: LibraryAdd) {
	const entries = await parseYoutubeUrls(ids, async () => "");
	await createPendingList(
		{
			database,
			ytdlp: recordedYtDlp({
				...answers(),
				"https://www.youtube.com/playlist?list=PL1234567890123456": {
					id: "PL1234567890123456",
					title: "Example series",
					entries: [{ id: VIDEO }],
				},
			}),
			settings: async () => ({
				sleepInterval: null,
				sizes: { channel_size: 1, live_channel_size: 1, shorts_channel_size: 1 },
			}),
			videoThumb: async () => {},
			channel: async () => ({ channel_id: CH, channel_name: "jawed" }),
			playlist: async () => null,
			isShorts: async () => false,
			timeZone: "UTC",
		},
		{ autoStart, library },
	).parseUrlList(entries);
}

async function pendingRow(id = VIDEO) {
	const [row] = await database.rows(sql`SELECT status, metadata FROM download WHERE id = ${id}`);
	return row as { status: string; metadata: Record<string, unknown> } | undefined;
}

describe("Keep Latest before a download", () => {
	const old = "abcdefghijk";
	const tab = `https://www.youtube.com/channel/${CH}/videos`;

	beforeEach(async () => {
		await database.rows(sql`DELETE FROM playlist WHERE id = 'PLpin'`);
		await queueVideo(`${old} ${VIDEO}`);
		await database.rows(sql`INSERT INTO channel(id,name,active,subscribed,last_refresh,overrides,metadata,subscription_schedule,check_generation,check_policy)
			VALUES (${CH},'jawed',true,true,0,'{"rolling_window_size":1}','{}','{}',0,'inherit')`);
	});

	it.runIf(available).each([VIDEO, old])(
		"finishes across a save and keeps the latest video at cleanup (%s)",
		async (latest) => {
			await setWindow(database, CH, null);
			const h = harness();
			const listings: string[] = [];
			const retention = {
				...h.deps,
				enqueue: async () => {
					throw new Error("Unexpected job");
				},
			};
			const deps: DownloaderDeps = {
				...h.deps,
				ytdlp: {
					...h.ytdlp,
					listEntries: async (url) => {
						// The first download was already running when the window was saved. It can move back into it.
						const id = listings.length ? latest : VIDEO;
						listings.push(id);
						return recordedYtDlp({ [tab]: { entries: [{ id }] } }).listEntries(url);
					},
					download: async (id, options) => {
						if (id === old) {
							const counted = await previewRetention(retention, CH, 1);
							expect(counted).toMatchObject({ delete_count: 0, queued_count: 0 });
							expect(await applyRetention(retention, CH, 1, counted?.confirmation ?? null)).toMatchObject({
								dequeued: 0,
							});
						}
						return h.ytdlp.download(id, options);
					},
				},
				reconcileWindows: async (job) => {
					expect(await database.rows(sql`SELECT id FROM video ORDER BY id`)).toEqual([{ id: old }, { id: VIDEO }]);
					await reconcileWindows(deps, {}, job);
				},
			};
			expect(await createDownloader(deps, task()).runQueue()).toEqual([2, 0]);
			expect(listings).toEqual([VIDEO, latest]);
			expect(await database.rows(sql`SELECT id FROM video`)).toEqual([{ id: latest }]);
			expect(await pendingRow(latest)).toBeUndefined();
			expect(await pendingRow(latest === VIDEO ? old : VIDEO)).toMatchObject({
				status: "ignore",
				metadata: { ignore_reason: "rolling_window" },
			});
		},
	);

	it.each(["videos", "shorts", "neither", "off"])(
		"keeps equal-sized tab caches separate when %s is outside",
		async (outside) => {
			const shorts = tab.replace("/videos", "/shorts");
			await database.rows(sql`UPDATE download SET video_type='shorts' WHERE id=${old}`);
			await setWindow(database, CH, 1, "shorts");
			if (outside === "off")
				await database.rows(sql`UPDATE channel SET overrides=overrides||'{"subscriptions_shorts_channel_size":0}'`);
			const listing = recordedYtDlp({
				[shorts]: { entries: [{ id: outside === "shorts" || outside === "off" ? "latest" : old }] },
				[tab]: { entries: [{ id: outside === "videos" ? "latest" : VIDEO }] },
			});
			const attempts: string[] = [];
			const h = harness({
				download: (id) => {
					attempts.push(id);
					return { ok: false, failure: failure("ERROR: stop here") };
				},
			});
			await createDownloader({ ...h.deps, ytdlp: { ...h.ytdlp, listEntries: listing.listEntries } }, task()).runQueue();
			expect(listing.calls).toEqual(outside === "off" ? [tab] : [shorts, tab]);
			const kept = outside === "videos" ? [old] : outside === "shorts" ? [VIDEO] : [old, VIDEO];
			expect(attempts).toEqual(kept);
			expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual(kept);
			expect(await database.rows(sql`SELECT video_id FROM task_run_video ORDER BY video_id`)).toEqual(
				[...kept].sort().map((video_id) => ({ video_id })),
			);
		},
	);

	it.each(["shorts", "videos"])("a failed %s lookup does not prevent the other type's removal", async (broken) => {
		await database.rows(sql`UPDATE download SET video_type='shorts' WHERE id=${old}`);
		await setWindow(database, CH, 1, "shorts");
		const attempts: string[] = [];
		const h = harness({
			download: (id) => {
				attempts.push(id);
				return { ok: false, failure: failure("ERROR: stop here") };
			},
		});
		const listing = recordedYtDlp(
			Object.fromEntries(
				["videos", "shorts"].map((type) => [
					tab.replace("/videos", `/${type}`),
					type === broken ? { error: "unavailable" } : { entries: [{ id: "latest" }] },
				]),
			),
		);
		await createDownloader({ ...h.deps, ytdlp: { ...h.ytdlp, listEntries: listing.listEntries } }, task()).runQueue();
		expect(attempts).toEqual([broken === "shorts" ? old : VIDEO]);
		expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual(attempts);
	});

	it("drops an older manual item and uses one bounded listing for both downloads", async () => {
		const downloads: string[] = [];
		const h = harness({
			download: (id) => {
				downloads.push(id);
				return available
					? { ok: true, value: answers()[`https://www.youtube.com/watch?v=${id}`] ?? {} }
					: { ok: false, failure: failure("ERROR: stop here") };
			},
		});
		const requests: (string | undefined)[] = [];
		const deps: DownloaderDeps = {
			...h.deps,
			ytdlp: {
				...h.ytdlp,
				listEntries: async (url, options) => {
					requests.push(options?.playlistItems);
					return h.ytdlp.listEntries(url);
				},
			},
		};
		expect(await createDownloader(deps, task()).runQueue()).toEqual(available ? [1, 0] : [0, 1]);
		expect(requests).toEqual([":1:1"]);
		expect(h.ytdlp.calls.filter((url) => url === tab)).toHaveLength(1);
		expect(downloads).toEqual([VIDEO]);
		expect(await pendingRow(old)).toBeUndefined();
		expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).not.toContain(old);
		expect(await database.rows(sql`SELECT video_id FROM task_run_video`)).toEqual([{ video_id: VIDEO }]);
	});

	it.each(["failure", "empty", "invalid"])("caches a listing %s and lets both downloads proceed", async (kind) => {
		const downloads: string[] = [];
		const h = harness({
			download: (id) => {
				downloads.push(id);
				return { ok: false, failure: failure("ERROR: stop here") };
			},
		});
		const listing = recordedYtDlp({
			[tab]: kind === "failure" ? { error: "ERROR: offline" } : { entries: kind === "empty" ? [] : [{ id: "" }] },
		});
		await createDownloader({ ...h.deps, ytdlp: { ...h.ytdlp, listEntries: listing.listEntries } }, task()).runQueue();
		expect(listing.calls).toEqual([tab]);
		expect(downloads).toEqual([old, VIDEO]);
		expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual([old, VIDEO]);
	});

	it.each(["removed", "ignored", "expired", "reclaimed", "changed"])(
		"continues after the item is %s during lookup",
		async (change) => {
			const downloads: string[] = [];
			const h = harness({
				download: (id) => {
					downloads.push(id);
					return { ok: false, failure: failure("ERROR: stop here") };
				},
			});
			const other = runtimeQueue(database, PENDING_QUEUE);
			const deps: DownloaderDeps = {
				...h.deps,
				ytdlp: {
					...h.ytdlp,
					listEntries: async (url) => {
						if (change === "removed") await deleteDownload(database, old);
						else if (change === "ignored") await updateStatus(database, old, "ignore");
						else if (change === "changed")
							await database.rows(sql`UPDATE download SET video_type = 'shorts' WHERE id = ${old}`);
						else {
							await database.rows(sql`UPDATE runtime_queue_entry SET claimed_until = now() WHERE value = ${old}`);
							if (change === "reclaimed") expect((await other.getNext())?.value).toBe(old);
						}
						return h.ytdlp.listEntries(url);
					},
				},
			};
			expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 1]);
			expect(downloads).toEqual([VIDEO]);
			expect(h.ytdlp.calls).toEqual([tab]);
			if (change === "removed") expect(await pendingRow(old)).toBeUndefined();
			else if (change === "ignored") expect((await pendingRow(old))?.status).toBe("ignore");
			else if (change === "reclaimed") expect(await other.renew(old)).toBe(true);
			else expect((await other.getNext())?.value).toBe(old);
		},
	);

	it("propagates a database failure while removing a download and releases the claim", async () => {
		await database.rows(sql`
			CREATE FUNCTION refuse_dequeue() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'refused'; END $$
		`);
		await database.rows(sql`
			CREATE TRIGGER refuse_dequeue BEFORE DELETE ON download FOR EACH ROW EXECUTE FUNCTION refuse_dequeue()
		`);
		try {
			await expect(createDownloader(harness().deps, task()).runQueue()).rejects.toThrow(/DELETE FROM download/);
			expect((await runtimeQueue(database, PENDING_QUEUE).getNext())?.value).toBe(old);
		} finally {
			await database.rows(sql`DROP FUNCTION refuse_dequeue() CASCADE`);
		}
	});

	it.each(["unsubscribed", "disabled", "invalid"])("downloads without listing when the window is %s", async (kind) => {
		if (kind === "unsubscribed") await database.rows(sql`UPDATE channel SET subscribed = false`);
		if (kind === "disabled")
			await database.rows(sql`UPDATE channel SET overrides = overrides || '{"subscriptions_channel_size":0}'`);
		if (kind === "invalid") await database.rows(sql`UPDATE channel SET overrides = '{"rolling_window_size":-1}'`);
		const downloads: string[] = [];
		const h = harness({
			download: (id) => {
				downloads.push(id);
				return { ok: false, failure: failure("ERROR: stop here") };
			},
		});
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await createDownloader(h.deps, task()).runQueue();
		expect(warn.mock.calls.filter(([line]) => String(line).includes("rolling_window_size"))).toHaveLength(
			kind === "invalid" ? 1 : 0,
		);
		expect(h.ytdlp.calls).toEqual([]);
		expect(downloads).toEqual([old, VIDEO]);
	});

	it.each(["pin", "custom pin", "Shorts pin", "resize"])("respects a %s during the network lookup", async (change) => {
		const shorts = tab.replace("/videos", "/shorts");
		const listing = recordedYtDlp({ [shorts]: { entries: [{ id: "latest" }] } });
		if (change === "Shorts pin") {
			await database.rows(sql`UPDATE download SET video_type='shorts' WHERE id=${old}`);
			await setWindow(database, CH, 1, "shorts");
		}
		const downloads: string[] = [];
		const h = harness({
			download: (id) => {
				downloads.push(id);
				return { ok: false, failure: failure("ERROR: stop here") };
			},
		});
		const deps: DownloaderDeps = {
			...h.deps,
			ytdlp: {
				...h.ytdlp,
				listEntries: async (url) => {
					if (change === "resize") await setWindow(database, CH, 2);
					else if (change !== "Shorts pin" || url === shorts)
						await database.transaction(async ({ db }) =>
							savePlaylist(db, {
								id: "PLpin",
								name: "Example",
								description: "",
								channelId: CH,
								channelName: "Example",
								active: true,
								subscribed: change !== "custom pin",
								sortOrder: "top",
								type: change === "custom pin" ? "custom" : "regular",
								lastRefresh: 0,
								entries: [{ youtube_id: old, title: "t", uploader: null, idx: 0, downloaded: false }],
								extra: {},
							}),
						);
					if (url === shorts) return listing.listEntries(url);
					return h.ytdlp.listEntries(url);
				},
			},
		};
		await createDownloader(deps, task()).runQueue();
		expect(downloads).toEqual([old, VIDEO]);
		if (change === "Shorts pin") {
			expect(listing.calls).toEqual([shorts]);
			expect(await pendingRow(old)).toMatchObject({ status: "pending" });
		}
		expect(h.ytdlp.calls.filter((url) => url === tab)).toHaveLength(change === "resize" ? 2 : 1);
	});
});

describe.runIf(available)("download pending", () => {
	it("archives one native video independently as a channel video, film and episode", async () => {
		await queueVideo();
		await queueVideo(VIDEO, false, { kind: "film", title: "Zoo", year: 1998 });
		await queueVideo("PL1234567890123456", false, { kind: "series", season: 2 });
		const h = harness({
			download: (id) => ({
				ok: true,
				value: answers()[`https://www.youtube.com/watch?v=${downloadTargetOf(id)}`] ?? {},
			}),
		});
		expect(await createDownloader(h.deps, task()).runQueue()).toEqual([3, 0]);
		const rows = await database.rows(sql`SELECT id,channel_id,media_url FROM video ORDER BY media_url`);
		expect(rows.map((r) => r.media_url)).toEqual([
			`channels/${CH}/${VIDEO}.mp4`,
			"films/Zoo (1998)/Zoo (1998).mp4",
			"series/Example series/Season 02/Example series - S02E01 - Me at the zoo.mp4",
		]);
		for (const row of rows) {
			const path = join(h.storage.mediaDir, String(row.media_url));
			expect(existsSync(path)).toBe(true);
			const block = JSON.parse((await readArchiveTags(python, path)).block ?? "{}");
			expect(block).toMatchObject({
				video_id: row.id,
				channel_id: row.channel_id,
				video_url: `https://www.youtube.com/watch?v=${VIDEO}`,
			});
			if (row.id !== VIDEO) {
				const nfo = readFileSync(path.replace(/\.mp4$/, ".nfo"), "utf8");
				if (block.kind === "series") {
					expect(block).toMatchObject({ season: 2, episode: 1, channel_name: "Example series" });
					expect(nfo).toContain("<episode>1</episode>");
				} else expect(nfo).toContain("<year>1998</year>");
			}
		}

		// Restore from the files into an empty index, with no source lookup.
		const restored = await createMigratedPgliteDatabase();
		try {
			await rescanFilesystem(
				{
					database: restored,
					storage: h.storage,
					python,
					tools: {},
					thumbs: h.thumbs,
					subtitleSettings: h.deps.settings,
					settings: async () => ({ downloads: await h.deps.settings() }),
					ytdlp: {
						extractInfo: async () => {
							throw new Error("Unexpected lookup");
						},
					},
					indexChannel: async () => {
						throw new Error("Unexpected channel lookup");
					},
				},
				false,
			);
			expect(await restored.rows(sql`SELECT id,channel_id,media_url FROM video ORDER BY media_url`)).toEqual(rows);
			const recovered = await numberEpisodes(restored, String(rows[2]?.channel_id), ["next"]);
			expect(recovered.numbers.get(String(rows[2]?.id))).toBe(1);
			expect(recovered.numbers.get("next")).toBe(2);
			const userId = await insertAccount(restored.db, {
				username: "viewer",
				isStaff: false,
				isSuperuser: false,
				passwordHash: null,
			});
			const film = String(rows[1]?.id);
			await changeWatched(restored, async () => "", { youtubeId: film, isWatched: true, userId });
			const records = await findVideoRecords(
				restored.db,
				rows.map((r) => String(r.id)),
			);
			const wires = await videoWires(restored, userId, records);
			expect(wires.find((w) => w.youtube_id === film)).toMatchObject({
				kind: "film",
				source: "youtube",
				player: { watched: true },
			});
			expect(wires.find((w) => w.youtube_id === VIDEO)).toMatchObject({ kind: "video", player: { watched: false } });
			expect(wires.find((w) => w.youtube_id === rows[2]?.id)).toMatchObject({
				kind: "episode",
				source: "youtube",
				season: 2,
				episode: 1,
				player: { watched: false },
			});
			expect(await deleteVideo(restored, h.storage.mediaDir, film)).toBe(true);
			expect(existsSync(join(h.storage.mediaDir, String(rows[1]?.media_url)))).toBe(false);
			expect(existsSync(join(h.storage.mediaDir, String(rows[0]?.media_url)))).toBe(true);
			expect(await restored.rows(sql`SELECT id FROM video WHERE id=${VIDEO}`)).toEqual([{ id: VIDEO }]);
		} finally {
			await restored.close();
		}
	});

	it("works only on the videos it took on when it started; a video added meanwhile waits for the next run", async () => {
		await queueVideo();
		const h = harness();
		// What runQueue does first, done here so a video can arrive after the start.
		await claimRunVideos(database, "task-1", { autoOnly: false }, { now: 0, resumed: false });
		const late = "zzzzzzzzzzz";
		await database.db.insert(download).values({
			id: late,
			channelId: CH,
			title: "Added during the run",
			status: "pending",
			videoType: "videos",
			timestamp: 2,
			metadata: {},
		});
		await runtimeQueue(database, PENDING_QUEUE).add(late);
		expect(await createDownloader(h.deps, task()).runQueue()).toEqual([1, 0]);
		expect((await pendingRow(late))?.status).toBe("pending");
		expect(
			await database.rows(sql`SELECT video_id, finished_at IS NOT NULL AS done FROM task_run_video ORDER BY video_id`),
		).toEqual([{ video_id: VIDEO, done: true }]);
	});

	it("downloads, indexes, tags and publishes <channel_id>/<video_id>.mp4", async () => {
		await queueVideo();
		const h = harness();
		const run = task();
		expect(await createDownloader(h.deps, run).runQueue()).toEqual([1, 0]);

		const published = join(h.storage.mediaDir, "channels", CH, `${VIDEO}.mp4`);
		expect(existsSync(published)).toBe(true);
		expect(existsSync(join(h.storage.cacheDir, "download", `${VIDEO}.mp4`))).toBe(false);
		expect(await pendingRow()).toBeUndefined();
		expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual([]);
		expect(await runtimeQueue(database, CHANNEL_QUEUE).getAll()).toEqual([CH]);
		expect(await runtimeQueue(database, VIDEO_QUEUE).getAll()).toEqual([VIDEO]);

		const [channel] = await database.rows(sql`SELECT name, active FROM channel WHERE id = ${CH}`);
		expect(channel).toEqual({ name: "jawed", active: true });
		const [video] = await database.rows(
			sql`SELECT title, video_type, media_url, metadata FROM video WHERE id = ${VIDEO}`,
		);
		expect(video).toMatchObject({
			title: "Me at the zoo",
			video_type: "videos",
			media_url: `channels/${CH}/${VIDEO}.mp4`,
		});
		const metadata = (video as { metadata: Record<string, unknown> }).metadata;
		expect(metadata.subtitles).toEqual([
			{
				ext: "vtt",
				lang: "en",
				media_url: `channels/${CH}/${VIDEO}.en.vtt`,
				name: "English",
				source: "user",
				url: "https://example.com/en.vtt",
			},
		]);
		expect(readFileSync(join(h.storage.mediaDir, "channels", CH, `${VIDEO}.en.vtt`), "utf8")).toContain(
			"Hello <b>zoo</b>",
		);
		const [fragment] = await database.rows(sql`SELECT text, position FROM subtitle_fragment WHERE video_id = ${VIDEO}`);
		expect(fragment).toEqual({ text: "Hello zoo & friends", position: 1 });
		expect(existsSync(h.thumbs.path(VIDEO))).toBe(true);
		expect(existsSync(h.storage.cachePath({ kind: "channel-art", channelId: CH, artType: "thumb" }))).toBe(true);

		const tags = await readArchiveTags(python, published);
		const block = JSON.parse(tags.block ?? "{}");
		expect(block).toMatchObject({
			schema_version: 1,
			video_id: VIDEO,
			channel_id: CH,
			channel_name: "jawed",
			channel_handle: "@jawed",
			published: "2005-04-24T03:31:52Z",
			video_type: "videos",
			yt_dlp_version: "2026.08.19",
		});
		expect(tags).toMatchObject({ title: "Me at the zoo", artist: "jawed", day: "2005-04-24T03:31:52Z" });
		expect(tags.cover?.format).toBe("jpeg");
		expect(run.lines).toContainEqual(["Processing Video: Me at the zoo", "Move downloaded file to archive"]);
		expect(run.lines).toContainEqual(["Me at the zoo", "50.0%"]);
	}, 60_000);

	it("keeps a failed download pending with its message and skips it until it is due", async () => {
		await queueVideo();
		const clock = { now: 2_000_000_000 };
		const h = harness({
			clock,
			download: () => ({ ok: false, failure: failure("ERROR: [youtube] jNQXAC9IVRw: Video unavailable") }),
		});
		expect(await createDownloader(h.deps, task()).runQueue()).toEqual([0, 1]);
		const failed = await pendingRow();
		expect(failed).toEqual({
			status: "pending",
			metadata: expect.objectContaining({
				message: "ERROR: [youtube] jNQXAC9IVRw: Video unavailable",
				first_failed_at: clock.now,
				last_failed_at: clock.now,
				retry_task_id: "task-1",
			}),
		});
		expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual([VIDEO]);

		// Not due yet, and an automatic run never retries failures.
		expect(await createDownloader(h.deps, task()).runQueue()).toEqual([0, 0]);
		expect(await createDownloader(h.deps, task()).runQueue(true)).toEqual([0, 0]);
		// A retry of the same job takes it again.
		expect(await createDownloader(h.deps, task(1)).runQueue()).toEqual([0, 1]);

		// The daily retry is a new run: no new failure, no job id, first failure kept.
		clock.now += RETRY_GAP_SECONDS + 60;
		await database.rows(sql`
			INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('task-2', 'download_pending', 'STARTED', 0)
		`);
		expect(await createDownloader(h.deps, task(0, "task-2")).runQueue()).toEqual([0, 0]);
		const retried = await pendingRow();
		expect(retried?.metadata).toMatchObject({ first_failed_at: 2_000_000_000, last_failed_at: clock.now });
		expect(retried?.metadata).not.toHaveProperty("retry_task_id");
	});

	it("stops after three new failures in a row", async () => {
		await queueVideo("jNQXAC9IVRw abcdefghijk shortsvid01");
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			VALUES ('zzzzzzzzzzz', ${CH}, 'Fourth', 'pending', 'videos', 9, '{"channel_name": "jawed"}')
		`);
		await runtimeQueue(database, PENDING_QUEUE).add("zzzzzzzzzzz");
		const attempts: string[] = [];
		const h = harness({
			download: (id) => {
				attempts.push(id);
				return { ok: false, failure: failure("ERROR: HTTP Error 403: Forbidden") };
			},
		});
		expect(await createDownloader(h.deps, task()).runQueue()).toEqual([0, 3]);
		expect(attempts).toHaveLength(3);
	});

	it("releases the lease without counting a failure when stopped", async () => {
		await queueVideo();
		const h = harness();
		const run = task();
		run.stop = true;
		expect(await createDownloader(h.deps, run).runQueue()).toEqual([0, 0]);
		expect((await pendingRow())?.status).toBe("pending");
		expect((await pendingRow())?.metadata).not.toHaveProperty("message");
	});

	it("records an unusable cover as the failure and leaves nothing published", async () => {
		await queueVideo();
		const h = harness();
		const deps = { ...h.deps, thumbs: { ...h.thumbs, isPlaceholder: async () => true } };
		expect(await createDownloader(deps, task()).runQueue()).toEqual([0, 1]);
		expect((await pendingRow())?.metadata.message).toBe("No usable video thumbnail to archive");
		expect(existsSync(join(h.storage.mediaDir, "channels", CH, `${VIDEO}.mp4`))).toBe(false);
		const videos = await database.rows(sql`SELECT id FROM video`);
		expect(videos).toEqual([]);
	});
});

// test_auto_ignore.py: the channel's title filter is a Unicode PCRE2 search, checked right before each download.
describe("title filter", () => {
	it.runIf(available).each([
		["(?L)invalid", /compile error/],
		["(*LIMIT_MATCH=1)title", /match limit exceeded/],
	] as const)(
		"releases the claim and leaves the item pending when %s cannot be evaluated",
		async (pattern, error) => {
			const blockedChannel = "UCblockedchannel";
			await database.rows(sql`
			INSERT INTO channel (id, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
			VALUES (${blockedChannel}, 'Blocked', '', true, false, 0,
				${JSON.stringify({ auto_ignore_filter: pattern })}::jsonb, '{}', '{}', 0, 'inherit')
		`);
			const pending = runtimeQueue(database, PENDING_QUEUE);
			const blockedIds = ["blocked00001", "blocked00002", "blocked00003"];
			for (const id of blockedIds) {
				await database.rows(sql`
				INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
				VALUES (${id}, ${blockedChannel}, 'A title', 'pending', 'videos', 1, '{}')
			`);
				await pending.add(id);
			}
			await queueVideo();
			const clock = { now: 2_000_000_000 };
			const h = harness({ clock });
			expect(await createDownloader(h.deps, task()).runQueue()).toEqual([1, 0]);
			expect(existsSync(join(h.storage.mediaDir, "channels", CH, `${VIDEO}.mp4`))).toBe(true);
			expect(await pending.getAll()).toEqual(blockedIds);
			for (const id of blockedIds) {
				const row = await pendingRow(id);
				expect(row).toMatchObject({
					status: "pending",
					metadata: { message: expect.stringMatching(error), last_failed_at: clock.now },
				});
				expect(row?.metadata.message).toMatch(/retry/i);
				expect(row?.metadata).not.toHaveProperty("retry_task_id");
			}
			clock.now += 60;
			expect(await createDownloader(h.deps, task(1)).runQueue()).toEqual([0, 0]);
			expect((await pendingRow(blockedIds[0]))?.metadata.last_failed_at).toBe(clock.now - 60);
			expect((await pending.getNext())?.value).toBe(blockedIds[0]);
		},
		60000,
	);

	const cases: [string | null, string | null, boolean][] = [
		[TITLE, `New episode | ${TITLE}`, true],
		[TITLE, "A mathematics video", false],
		[`^${TITLE}`, `New episode | ${TITLE}`, false],
		[`(?i)${TITLE}`, TITLE.toLowerCase(), true],
		[TITLE, TITLE.toLowerCase(), false],
		["", TITLE, false],
		[null, TITLE, false],
		[".*", null, false],
	];
	for (const [pattern, title, expected] of cases) {
		it(`${JSON.stringify(pattern)} on ${JSON.stringify(title)} ignores: ${expected}`, async () => {
			await database.rows(sql`
				INSERT INTO channel (id, name, description, active, subscribed, last_refresh, overrides, metadata,
					subscription_schedule, check_generation, check_policy)
				VALUES (${CH}, 'jawed', '', true, false, 0, ${JSON.stringify(pattern === null ? {} : { auto_ignore_filter: pattern })}::jsonb,
					'{}'::jsonb, '{}'::jsonb, 0, 'inherit')
			`);
			await database.rows(sql`
				INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
				VALUES ('podcastid01', ${CH}, ${title ?? ""}, 'pending', 'videos', 1, '{"channel_name": "jawed"}')
			`);
			await runtimeQueue(database, PENDING_QUEUE).add("podcastid01");
			const downloads: string[] = [];
			const h = harness({
				download: (id) => {
					downloads.push(id);
					return { ok: false, failure: failure("ERROR: stop here") };
				},
			});
			const [downloaded] = await createDownloader(h.deps, task()).runQueue();
			expect(downloaded).toBe(0);
			const row = await pendingRow("podcastid01");
			if (expected) {
				expect(row).toEqual({ status: "ignore", metadata: { channel_name: "jawed", ignore_reason: "title_filter" } });
				expect(downloads).toEqual([]);
				expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual([]);
			} else {
				expect(row?.status).toBe("pending");
				expect(downloads).toEqual(["podcastid01"]);
			}
		});
	}

	// The global filter of the application settings applies to every channel in addition to its own.
	const both: [string, string | null, string | null, boolean, string | null][] = [
		["a global match ignores with the global reason", TITLE, null, true, "global_title_filter"],
		["a global match also ignores a video whose channel is not indexed", TITLE, null, false, "global_title_filter"],
		["a channel match keeps the channel's reason", "mathematics", TITLE, true, "title_filter"],
		["the global filter names the reason when both match", TITLE, TITLE, true, "global_title_filter"],
		["no match of either filter downloads", "mathematics", "physics", true, null],
		["an empty global filter ignores nothing", "", null, true, null],
	];
	for (const [name, global, own, indexed, reason] of both) {
		it(name, async () => {
			await database.rows(sql`
				INSERT INTO app_settings (id, sections) VALUES (1, ${JSON.stringify({ downloads: { title_filter: global } })}::jsonb)
				ON CONFLICT (id) DO UPDATE SET sections = jsonb_set(app_settings.sections, '{downloads,title_filter}', ${JSON.stringify(global)}::jsonb)
			`);
			if (indexed) {
				await database.rows(sql`
					INSERT INTO channel (id, name, description, active, subscribed, last_refresh, overrides, metadata,
						subscription_schedule, check_generation, check_policy)
					VALUES (${CH}, 'jawed', '', true, false, 0, ${JSON.stringify(own === null ? {} : { auto_ignore_filter: own })}::jsonb,
						'{}'::jsonb, '{}'::jsonb, 0, 'inherit')
				`);
			}
			await database.rows(sql`
				INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
				VALUES ('podcastid01', ${CH}, ${`New episode | ${TITLE}`}, 'pending', 'videos', 1, '{}')
			`);
			await runtimeQueue(database, PENDING_QUEUE).add("podcastid01");
			const downloads: string[] = [];
			const h = harness({
				download: (id) => {
					downloads.push(id);
					return { ok: false, failure: failure("ERROR: stop here") };
				},
			});
			const job = task();
			await createDownloader(h.deps, job).runQueue();
			const row = await pendingRow("podcastid01");
			if (reason) {
				expect(row).toEqual({ status: "ignore", metadata: { ignore_reason: reason } });
				expect(downloads).toEqual([]);
				expect(await runtimeQueue(database, PENDING_QUEUE).getAll()).toEqual([]);
				const filter = reason === "title_filter" ? "channel" : "global";
				expect(job.lines.map((lines) => lines[1])).toContain(`Auto-ignored by ${filter} title filter`);
			} else {
				expect(row?.status).toBe("pending");
				expect(downloads).toEqual(["podcastid01"]);
			}
		});
	}

	it("fails the item when the stored global filter cannot be evaluated", async () => {
		await database.rows(sql`
			INSERT INTO app_settings (id, sections) VALUES (1, '{"downloads": {"title_filter": "(?L)invalid"}}'::jsonb)
			ON CONFLICT (id) DO UPDATE SET sections = jsonb_set(app_settings.sections, '{downloads,title_filter}', '"(?L)invalid"'::jsonb)
		`);
		await database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			VALUES ('podcastid01', ${CH}, 'A title', 'pending', 'videos', 1, '{}')
		`);
		const pending = runtimeQueue(database, PENDING_QUEUE);
		await pending.add("podcastid01");
		const downloads: string[] = [];
		const h = harness({
			download: (id) => {
				downloads.push(id);
				return { ok: false, failure: failure("ERROR: stop here") };
			},
		});
		expect(await createDownloader(h.deps, task()).runQueue()).toEqual([0, 0]);
		expect(downloads).toEqual([]);
		const row = await pendingRow("podcastid01");
		expect(row?.status).toBe("pending");
		expect(row?.metadata.message).toMatch(/^Check the global title filter, then retry this video\. .*compile error/);
		expect(await pending.getAll()).toEqual(["podcastid01"]);
	});
});
