import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, download, playlist, playlistEntry, video } from "../../shared/db/schema/index.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import {
	type FetchedEntries,
	pendingDownloads,
	pinned,
	planWindow,
	type RollingWindowDeps,
	reconcileWindow,
	reconcileWindows,
} from "./rolling-window.ts";
import { scanSubscriptions, windowSize } from "./scan.ts";

// Ported from django:download/tests/test_src/test_rolling_window.py and test_rolling_hooks.py. As there, yt-dlp is
// the only double; deletion runs the real video removal against a temporary media directory. The scenario test
// replays fixtures/rolling-window-scenario.json, which Django's reconcile_windows (v2026.12.07.1)
// ran to write rolling-window-expected.json.

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const CONFIG = { subscriptions: { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 } };

let database: PgliteDatabase;
let mediaDir: string;
let lines: string[];
let logSpy: MockInstance;
let requests: { url: string; playlist_items: string | undefined }[];
let answers: Record<string, { entries: string[] } | { error: string } | (() => never)>;

const ytdlp: Pick<YtDlp, "listEntries"> = {
	listEntries: async (url, options = {}) => {
		requests.push({ url, playlist_items: options.playlistItems });
		const answer = answers[url];
		if (typeof answer === "function") return answer();
		if (!answer || "error" in answer) {
			return { ok: false, failure: { kind: "download", message: answer?.error ?? "no answer" } } as never;
		}
		const entries = answer.entries.map((id) => ({
			_type: "url",
			id,
			url: `https://www.youtube.com/watch?v=${id}`,
			title: `Title ${id}`,
		}));
		return { ok: true, value: { _type: "playlist" as const, id: url, entries } };
	},
};

function deps(): RollingWindowDeps {
	return { database, ytdlp, mediaDir, now: () => 1_700_000_000 };
}

function context(onCheck: (count: number) => boolean | Promise<boolean> = () => false): JobContext {
	let checks = 0;
	return {
		taskId: "task",
		name: "download_pending",
		retryCount: 0,
		progress: async () => {},
		checkpoint: async () => onCheck(++checks),
	};
}

async function addChannel(id: string, fields: { name?: string; subscribed?: boolean; overrides?: object } = {}) {
	await database.db.insert(channel).values({
		id,
		name: fields.name ?? id,
		description: "",
		active: true,
		subscribed: fields.subscribed ?? true,
		lastRefresh: 0,
		overrides: fields.overrides ?? { rolling_window_size: 2 },
		metadata: { channel_tabs: ["videos"] },
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
}

async function addVideo(
	id: string,
	channelId: string,
	fields: { type?: string; published?: string | null; duration?: number; metadata?: object; file?: boolean } = {},
) {
	const mediaUrl = `${channelId}/${id}.mp4`;
	await database.db.insert(video).values({
		id,
		channelId,
		title: `Title ${id}`,
		description: "",
		published: fields.published ? new Date(fields.published) : null,
		lastRefresh: 0,
		videoType: fields.type ?? "videos",
		active: true,
		duration: fields.duration ?? 0,
		mediaUrl,
		mediaSize: 0,
		tags: [],
		metadata: fields.metadata ?? {},
		podcast: false,
	});
	if (fields.file ?? true) {
		await mkdir(join(mediaDir, channelId), { recursive: true });
		await writeFile(join(mediaDir, mediaUrl), id);
	}
}

async function addPlaylist(id: string, fields: { subscribed: boolean; type: string; entries: string[] }) {
	await database.db.insert(playlist).values({
		id,
		name: id,
		description: "",
		channelId: "UCwindow",
		channelName: "",
		active: true,
		subscribed: fields.subscribed,
		sortOrder: "top",
		playlistType: fields.type,
		lastRefresh: 0,
		metadata: {},
	});
	if (fields.entries.length) {
		await database.db
			.insert(playlistEntry)
			.values(
				fields.entries.map((videoId, position) => ({ playlistId: id, videoId, position, title: `Title ${videoId}` })),
			);
	}
}

async function addDownload(
	id: string,
	fields: { channelId?: string; status?: string; type?: string; timestamp?: number; metadata?: object } = {},
) {
	await database.db.insert(download).values({
		id,
		channelId: fields.channelId ?? "c",
		title: `Title ${id}`,
		status: fields.status ?? "pending",
		videoType: fields.type ?? "videos",
		timestamp: fields.timestamp ?? 0,
		metadata: fields.metadata ?? {},
	});
}

async function videoIds(): Promise<string[]> {
	return (await database.db.select({ id: video.id }).from(video).orderBy(asc(video.id))).map((row) => row.id);
}

async function mediaFiles(dir = mediaDir): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await mediaFiles(path)));
		else found.push(relative(mediaDir, path));
	}
	return found.sort();
}

// One migrated database for the file, gone with its worker; each test starts from empty library tables.
beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
});

beforeEach(async () => {
	await database.rows(sql`DELETE FROM download`);
	await database.rows(sql`DELETE FROM playlist`);
	await database.rows(sql`DELETE FROM video`);
	await database.rows(sql`DELETE FROM channel`);
	mediaDir = await mkdtemp(join(tmpdir(), "rolling-window-"));
	lines = [];
	requests = [];
	answers = {};
	logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		lines.push(args.join(" "));
	});
});

afterEach(async () => {
	logSpy.mockRestore();
	await rm(mediaDir, { recursive: true, force: true });
});

const outcome = () => lines.filter((line) => line.includes("rolling"));

it.each(["ard.example", "yt_series_PLabc"])("keeps the pending-download guard for %s", async (owner) => {
	await addChannel(owner);
	await addDownload("pending", { channelId: owner });
	for (const mode of ["preview", "save"] as const) {
		expect(await planWindow(database, owner, [{ id: "new" }], { size: 1, overrides: {} }, mode)).toMatchObject({
			blocked: true,
		});
	}
});

it("keeps custom playlist pins on the queue while cleanup still waits for unpinned downloads", async () => {
	await addChannel("c");
	await addPlaylist("custom", { subscribed: false, type: "custom", entries: ["keep"] });
	for (const id of ["keep", "remove"]) await addDownload(id);
	const rule = { size: 1, overrides: {} };
	expect(await planWindow(database, "c", [{ id: "new" }], rule, "preview")).toMatchObject({ queued: ["remove"] });
	expect(await planWindow(database, "c", [{ id: "new" }], rule)).toMatchObject({ blocked: true });
});

it("ranks series by publication and breaks ties by higher episode number", async () => {
	const owner = "yt_series_PLabc";
	await addChannel(owner);
	for (const episode of [1, 2, 3]) {
		const id = `yt_episode_PLabc_abcdefghij${episode}`;
		await addVideo(id, owner, { published: episode === 3 ? "2024-01-01" : "2025-01-01" });
		await database.rows(sql`UPDATE video SET episode=${episode} WHERE id=${id}`);
	}
	expect(await planWindow(database, owner, [], { size: 1, overrides: {} })).toMatchObject({
		blocked: false,
		stale: ["yt_episode_PLabc_abcdefghij1", "yt_episode_PLabc_abcdefghij3"],
	});
});

describe("the recorded scenario", () => {
	it("deletes, ignores and reports exactly what Django did", async () => {
		const scenario = JSON.parse(await readFile(join(FIXTURES, "rolling-window-scenario.json"), "utf8"));
		const expected = JSON.parse(await readFile(join(FIXTURES, "rolling-window-expected.json"), "utf8"));
		for (const item of scenario.channels) await addChannel(item.id, item);
		for (const item of scenario.videos) await addVideo(item.id, item.channel, item);
		for (const item of scenario.playlists) await addPlaylist(item.id, item);
		for (const item of scenario.downloads) {
			await addDownload(item.id, { ...item, channelId: item.channel_id, type: item.video_type });
		}
		answers = scenario.answers;
		await reconcileWindows(deps(), scenario.config);
		const known = new Set(scenario.downloads.map((item: { id: string }) => item.id));
		const downloads = (await database.db.select().from(download).orderBy(asc(download.id))).map((row) => ({
			id: row.id,
			channel_id: row.channelId,
			title: row.title,
			status: row.status,
			video_type: row.videoType,
			timestamp: known.has(row.id) ? row.timestamp : "<now>",
			metadata: row.metadata,
		}));
		const entries: Record<string, string[]> = {};
		for (const list of await database.db.select().from(playlist).orderBy(asc(playlist.id))) {
			entries[list.id] = (
				await database.db
					.select({ videoId: playlistEntry.videoId })
					.from(playlistEntry)
					.where(eq(playlistEntry.playlistId, list.id))
					.orderBy(asc(playlistEntry.position))
			).map((row) => row.videoId);
		}
		expect({
			lines: outcome(),
			requests,
			videos: await videoIds(),
			files: await mediaFiles(),
			downloads,
			entries,
		}).toEqual(expected);
	});
});

describe("windowSize", () => {
	it.each([true, false, 0, -1, 1.5, "3", [], {}, 2147483648])("refuses %j", (value) => {
		expect(() => windowSize({ rolling_window_size: value })).toThrow(RangeError);
	});

	it.each([null, 1, 30, 2147483647])("accepts %j", (value) => {
		expect(windowSize({ rolling_window_size: value })).toBe(value);
	});
});

describe("reconcileWindow", () => {
	beforeEach(async () => {
		await addChannel("c");
		await addVideo("new", "c", { published: "2026-02-02T00:00:00Z" });
		await addVideo("old", "c", { published: "2026-01-01T00:00:00Z" });
		await addVideo("short", "c", { type: "shorts" });
		await addVideo("live", "c", { type: "streams" });
	});

	const URL = "https://www.youtube.com/channel/c/videos";

	it("fetches one bounded page of the videos tab and deletes the archived regular video outside it", async () => {
		answers[URL] = { entries: ["new"] };
		await reconcileWindow(deps(), "c", CONFIG);
		expect(requests).toEqual([{ url: URL, playlist_items: ":2:1" }]);
		expect(outcome()).toEqual(["c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=1"]);
		expect(await videoIds()).toEqual(["live", "new", "short"]);
		expect(await mediaFiles()).toEqual(["c/live.mp4", "c/new.mp4", "c/short.mp4"]);
		const [row] = await database.db.select().from(download).where(eq(download.id, "old"));
		expect(row).toMatchObject({ status: "ignore", channelId: "c", videoType: "videos", timestamp: 1_700_000_000 });
		expect(row?.metadata).toEqual({
			channel_indexed: true,
			channel_name: "c",
			duration: "NA",
			published: "2026-01-01T00:00:00+00:00",
			vid_thumb_url: null,
			ignore_reason: "rolling_window",
		});
	});

	it.each([
		["a pending regular download inside the window", { entries: ["new"] }, true, "skipped, pending downloads"],
		["an empty lookup", { entries: [] }, false, "skipped, empty or invalid fetch"],
		["a failed lookup", { error: "ERROR: offline" }, false, "skipped, empty or invalid fetch"],
	])("deletes nothing on %s", async (_, answer, pending, reason) => {
		answers[URL] = answer;
		if (pending) await addDownload("new", { channelId: "c" });
		await reconcileWindow(deps(), "c", CONFIG);
		expect(outcome()).toEqual([`c: rolling window ${reason}`]);
		expect(await videoIds()).toEqual(["live", "new", "old", "short"]);
	});

	it("deletes nothing when the lookup throws", async () => {
		answers[URL] = () => {
			throw new Error("boom");
		};
		await reconcileWindow(deps(), "c", CONFIG);
		expect(outcome()).toEqual(["c: rolling window skipped, fetch failed: boom"]);
		expect(await videoIds()).toContain("old");
	});

	it("rejects entries without an ID", async () => {
		await reconcileWindow(deps(), "c", CONFIG, undefined, { entries: [{ id: "" }], fetchedLimit: 2 });
		expect(outcome()).toEqual(["c: rolling window skipped, empty or invalid fetch"]);
	});

	it.each([
		["no window", { subscriptions_channel_size: 5 }],
		["a regular-video page size of 0", { rolling_window_size: 2, subscriptions_channel_size: 0 }],
		["a global regular-video page size of 0", { rolling_window_size: 2 }, { subscriptions: { channel_size: 0 } }],
	])("is disabled with %s", async (_, overrides, config = CONFIG) => {
		await database.db.update(channel).set({ overrides }).where(eq(channel.id, "c"));
		await reconcileWindow(deps(), "c", config);
		expect(outcome()).toEqual(["c: rolling window skipped, disabled"]);
		expect(requests).toEqual([]);
	});

	it("stops before the lookup and before deleting", async () => {
		answers[URL] = { entries: ["new"] };
		await reconcileWindow(
			deps(),
			"c",
			CONFIG,
			context(() => true),
		);
		await reconcileWindow(
			deps(),
			"c",
			CONFIG,
			context((count) => count > 1),
		);
		expect(outcome()).toEqual(["c: rolling window skipped, stopped", "c: rolling window skipped, stopped"]);
		expect(requests).toHaveLength(1);
		expect(await videoIds()).toContain("old");
	});

	it("keeps a subscribed playlist's video outside the window", async () => {
		answers[URL] = { entries: ["new"] };
		await addPlaylist("PL", { subscribed: true, type: "regular", entries: ["old"] });
		await reconcileWindow(deps(), "c", CONFIG);
		expect(outcome()).toEqual(["c: rolling window size=2 fetched=1 archived=2 pinned=1 deleted=0"]);
		expect(await videoIds()).toContain("old");
	});

	it("does not wait for a queued playlist video outside the window", async () => {
		answers[URL] = { entries: ["new"] };
		await addPlaylist("PL", { subscribed: true, type: "regular", entries: ["queued"] });
		await addDownload("queued", { channelId: "c" });
		await reconcileWindow(deps(), "c", CONFIG);
		expect(outcome()).toEqual(["c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=1"]);
	});

	it("waits for a queued window video even when a playlist pins it", async () => {
		answers[URL] = { entries: ["new", "queued"] };
		await addPlaylist("PL", { subscribed: true, type: "regular", entries: ["queued"] });
		await addDownload("queued", { channelId: "c" });
		await reconcileWindow(deps(), "c", CONFIG);
		expect(outcome()).toEqual(["c: rolling window skipped, pending downloads"]);
	});

	it("prunes past a failed pending download and counts it", async () => {
		answers[URL] = { entries: ["new"] };
		await addDownload("members-only", {
			channelId: "c",
			metadata: { message: "Join this channel to get access" },
		});
		await reconcileWindow(deps(), "c", CONFIG);
		expect(outcome()).toEqual(["c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=1 errored=1"]);
		const statuses = await database.db.select({ id: download.id, status: download.status }).from(download);
		expect(statuses).toEqual(
			expect.arrayContaining([
				{ id: "old", status: "ignore" },
				{ id: "members-only", status: "pending" },
			]),
		);
	});

	it("keeps an existing ignore as it is", async () => {
		answers[URL] = { entries: ["new"] };
		await addDownload("old", { channelId: "c", status: "ignore", timestamp: 7, metadata: { channel_name: "kept" } });
		await reconcileWindow(deps(), "c", CONFIG);
		const [row] = await database.db.select().from(download).where(eq(download.id, "old"));
		expect(row).toMatchObject({ status: "ignore", timestamp: 7, metadata: { channel_name: "kept" } });
		expect(await videoIds()).not.toContain("old");
	});

	it("reuses fetched entries only with the current window", async () => {
		await reconcileWindow(deps(), "c", CONFIG, undefined, { entries: [{ id: "new" }], fetchedLimit: 3 });
		expect(outcome()).toEqual(["c: rolling window skipped, stale fetch limit"]);
		await reconcileWindow(deps(), "c", CONFIG, undefined, { entries: [{ id: "new" }], fetchedLimit: 2 });
		expect(outcome()[1]).toBe("c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=1");
		expect(requests).toEqual([]);
		expect(await videoIds()).toEqual(["live", "new", "short"]);
	});

	it.each([
		["a fresh lookup", undefined, "skipped, no longer subscribed"],
		["reused entries", { entries: [{ id: "new" }], fetchedLimit: 2 }, "skipped, retention policy changed"],
	] as [string, FetchedEntries | undefined, string][])(
		"deletes nothing when the channel is unsubscribed during cleanup with %s",
		async (_, fetched, reason) => {
			answers[URL] = { entries: ["new"] };
			const unsubscribe = context(async (count) => {
				if (count === 2) await database.db.update(channel).set({ subscribed: false }).where(eq(channel.id, "c"));
				return false;
			});
			await reconcileWindow(deps(), "c", CONFIG, unsubscribe, fetched);
			expect(outcome()).toEqual([
				`c: rolling window ${reason}`,
				"c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=0",
			]);
			expect(await videoIds()).toContain("old");
		},
	);

	it("refuses reused entries when the window changed meanwhile", async () => {
		const resize = context(async (count) => {
			if (count === 2) {
				await database.db
					.update(channel)
					.set({ overrides: { rolling_window_size: 5 } })
					.where(eq(channel.id, "c"));
			}
			return false;
		});
		await reconcileWindow(deps(), "c", CONFIG, resize, { entries: [{ id: "new" }], fetchedLimit: 2 });
		expect(outcome()[0]).toBe("c: rolling window skipped, retention policy changed");
		expect(await videoIds()).toContain("old");
	});
});

describe("pinned and pendingDownloads", () => {
	it("pins only entries of subscribed and custom playlists", async () => {
		await addPlaylist("subscribed", { subscribed: true, type: "regular", entries: ["in-subscribed"] });
		await addPlaylist("indexed", { subscribed: false, type: "regular", entries: ["in-indexed"] });
		await addPlaylist("custom", { subscribed: false, type: "custom", entries: ["in-custom"] });
		const ids = new Set(["in-subscribed", "in-indexed", "in-custom", "elsewhere"]);
		expect(await pinned(database, ids)).toEqual(new Set(["in-subscribed", "in-custom"]));
		expect(await pinned(database, new Set())).toEqual(new Set());
		await database.db.update(playlist).set({ subscribed: false }).where(eq(playlist.id, "subscribed"));
		expect(await pinned(database, ids)).toEqual(new Set(["in-custom"]));
	});

	it("tells downloadable pending rows from failed ones", async () => {
		await addDownload("queued", { channelId: "c" });
		await addDownload("failed", { channelId: "c", metadata: { message: "Video unavailable" } });
		await addDownload("short", { channelId: "c", type: "shorts" });
		await addDownload("ignored", { channelId: "c", status: "ignore" });
		await addDownload("elsewhere", { channelId: "other" });
		expect(await pendingDownloads(database, "c")).toEqual({ downloadable: new Set(["queued"]), errored: 1 });
	});
});

describe("reconcileWindows", () => {
	const URL = "https://www.youtube.com/channel/c/videos";

	beforeEach(async () => {
		await addChannel("c");
		await addVideo("new", "c", { published: "2026-02-02T00:00:00Z" });
		await addVideo("old", "c", { published: "2026-01-01T00:00:00Z" });
		answers[URL] = { entries: ["new"] };
	});

	it.each(["videos", "shorts"] as const)(
		"isolates pending downloads, failed lookups, and invalid sizes on %s",
		async (type) => {
			const shorts = "https://www.youtube.com/channel/c/shorts";
			const other = type === "videos" ? "shorts" : "videos";
			const url = type === "videos" ? URL : shorts;
			const overrides = { rolling_window_size: 1, rolling_window_shorts_size: 1 };
			await database.db.update(channel).set({ overrides });
			answers[shorts] = { entries: ["s-new"] };
			await addVideo("s-new", "c", { type: "shorts" });
			await addVideo("s-old", "c", { type: "shorts" });
			await addVideo("s-pin", "c", { type: "shorts" });
			await addPlaylist("custom", { type: "custom", subscribed: false, entries: ["s-pin"] });
			await addDownload("waiting", { type });
			await reconcileWindows(deps(), CONFIG);
			expect(requests).toEqual([URL, shorts].map((url) => ({ url, playlist_items: ":1:1" })));
			expect(await videoIds()).toEqual(
				type === "videos" ? ["new", "old", "s-new", "s-pin"] : ["new", "s-new", "s-old", "s-pin"],
			);
			expect(
				await database.rows(
					sql`SELECT video_type,metadata->>'ignore_reason' AS reason FROM download WHERE status='ignore'`,
				),
			).toEqual([{ video_type: other, reason: "rolling_window" }]);
			await database.rows(sql`DELETE FROM download WHERE id='waiting'`);
			for (const [i, answer] of [{ error: "unavailable" }, { entries: [] }, { entries: [""] }, null].entries()) {
				await addVideo(`stale${i}`, "c", { type: other });
				if (answer) answers[url] = answer;
				else
					await database.db.update(channel).set({
						overrides: {
							...overrides,
							[type === "videos" ? "rolling_window_size" : "rolling_window_shorts_size"]: "bad",
						},
					});
				await reconcileWindows(deps(), CONFIG);
				expect(await videoIds()).not.toContain(`stale${i}`);
				expect(await videoIds()).toContain(type === "videos" ? "old" : "s-old");
				expect(await videoIds()).toContain("s-pin");
			}
		},
	);

	it("rechecks the global Shorts switch after its lookup", async () => {
		await database.db.update(channel).set({ overrides: { rolling_window_shorts_size: 1 } });
		await addVideo("s-old", "c", { type: "shorts" });
		answers["https://www.youtube.com/channel/c/shorts"] = { entries: ["s-new"] };
		await reconcileWindows(
			deps(),
			CONFIG,
			context(async (count) => {
				if (count === 2)
					await database.rows(
						sql`INSERT INTO app_settings(id,sections) VALUES (1,'{"subscriptions":{"shorts_channel_size":0}}') ON CONFLICT(id) DO UPDATE SET sections=excluded.sections`,
					);
				return false;
			}),
		);
		expect(await videoIds()).toContain("s-old");
		await database.rows(sql`DELETE FROM app_settings WHERE id=1`);
	});

	it("reconciles a subscribed channel with a window", async () => {
		await reconcileWindows(deps(), CONFIG);
		expect(await videoIds()).toEqual(["new"]);
	});

	it("leaves an unsubscribed channel, its videos and its window alone", async () => {
		await database.db.update(channel).set({ subscribed: false }).where(eq(channel.id, "c"));
		await reconcileWindows(deps(), CONFIG);
		expect(requests).toEqual([]);
		await reconcileWindow(deps(), "c", CONFIG, undefined, { entries: [{ id: "new" }], fetchedLimit: 2 });
		expect(await videoIds()).toEqual(["new", "old"]);
		const [row] = await database.db.select({ overrides: channel.overrides }).from(channel);
		expect(row?.overrides).toEqual({ rolling_window_size: 2 });
	});

	it("reports a stored window it cannot read and goes on", async () => {
		await addChannel("broken", { name: "a", overrides: { rolling_window_size: "3" } });
		await reconcileWindows(deps(), CONFIG);
		expect(outcome()).toEqual([
			"broken: rolling cleanup refused: rolling_window_size must be 1–2147483647 (integer) or null",
			"c: rolling window size=2 fetched=1 archived=2 pinned=0 deleted=1",
		]);
		expect(existsSync(join(mediaDir, "c/old.mp4"))).toBe(false);
	});
});

describe("the scan hook", () => {
	it("reconciles after a manual channel scan that queued nothing", async () => {
		await addChannel("c", { overrides: {} });
		const calls: unknown[] = [];
		const added = await scanSubscriptions(
			{
				database,
				queueVideos: async () => 0,
				channelTabs: async () => [],
				reconcileWindows: async (config, task) => {
					calls.push([typeof config, task]);
				},
			},
			null,
		);
		expect(added).toBe(0);
		expect(calls).toEqual([["object", undefined]]);
	});
});
