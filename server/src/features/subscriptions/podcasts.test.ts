import { eq, sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import { createPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, video } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import {
	createBoss,
	createTaskQueue,
	ensureQueues,
	type JobContext,
	registry,
	startWorker,
	type TaskQueue,
	type Worker,
} from "../../shared/jobs/index.ts";
import { readJobs, waitForStatus } from "../../shared/jobs/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { fails, fixture, ok, replayedYtDlp } from "../../shared/ytdlp/testing/harness.ts";
import { saveChannel } from "../channels/index-channel.ts";
import { applyStartupDefaults, createSettingsService } from "../settings/index.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import { createSponsorBlockLookup, indexVideo } from "../videos/index.ts";
import { type SubscriptionJobsDeps, subscriptionJobs } from "./jobs.ts";
import { podcastSummary, refreshChannelPodcasts } from "./podcasts.ts";

// django:channel/tests/test_podcasts.py on PGlite. Every yt-dlp request goes through the real adapter and is
// answered with driver output in the shape of the recorded fixtures (shared/ytdlp/fixtures).

const CHANNEL_ID = `UC${"a".repeat(22)}`;
const TAB = `https://www.youtube.com/channel/${CHANNEL_ID}/podcasts`;
const PLAYLIST = "https://www.youtube.com/playlist?list=PLfirst";
const KINDS = ["videos", "streams", "shorts"] as const;
const EPISODES = ["episodevid1", "episodestr1", "episodesho1"];
const CONFIG = "/api/appsettings/config/";

const entry = (id: string, title = `Title ${id}`) => ({ _type: "url", id, url: `https://example.com/${id}`, title });
const listing = (id: string, entries: object[]) => ({ _type: "playlist", id, title: id, entries });

let database: PgliteDatabase;
let boss: PgBoss;
let queue: TaskQueue;
let worker: Worker | undefined;
let yt: ReturnType<typeof replayedYtDlp>;
/** Driver output per URL: one result line, a recorded fixture, or a function that produces one. */
type Answer = object | string | (() => Promise<object> | object);
let answers: Map<string, Answer>;
let calls: string[];

/** Answers each URL with its recorded driver output; any other URL fails the test. */
const ytdlp: SubscriptionJobsDeps["ytdlp"] = {
	extractInfo: async () => {
		throw new Error("unexpected extractInfo");
	},
	listEntries: async (url, options) => {
		calls.push(url);
		const answer = answers.get(url);
		if (!answer) throw new Error(`unexpected listing ${url}`);
		const line = typeof answer === "function" ? await answer() : answer;
		yt.driver.answer(typeof line === "string" ? line : [line]);
		return yt.ytdlp.listEntries(url, options);
	},
};

function jobs(overrides: Partial<SubscriptionJobsDeps> = {}) {
	return subscriptionJobs({
		database,
		enqueue: queue.enqueue,
		timeZone: "UTC",
		ytdlp,
		resolveChannel: async () => CHANNEL_ID,
		indexChannel: async () => {},
		queueVideos: async () => 0,
		observeChannel: async () => {
			throw new Error("no channel checks here");
		},
		channelTabs: async () => ["videos"],
		sleep: async () => {},
		...overrides,
	});
}

function job(name: string) {
	const found = jobs().find((definition) => definition.name === name);
	if (!found) throw new Error(`no job ${name}`);
	return found;
}

function context(
	name: "update_subscribed" | "refresh_podcasts" = "update_subscribed",
): JobContext & { lines: string[][] } {
	const lines: string[][] = [];
	return {
		taskId: "task",
		name,
		retryCount: 0,
		lines,
		progress: async (progress) => {
			lines.push([...progress]);
		},
		checkpoint: async () => false,
	};
}

async function setDetection(enabled: boolean) {
	await createSettingsService(database).update({ subscriptions: { podcast_detection: enabled } } as never);
}

async function addChannel(
	id: string,
	subscribed: boolean,
	metadata: Record<string, unknown> = { channel_tabs: ["videos"] },
) {
	await database.db.insert(channel).values({
		id,
		name: id,
		description: "",
		active: true,
		subscribed,
		lastRefresh: 0,
		overrides: {},
		metadata,
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
}

async function addVideo(id: string, channelId: string, videoType: string, podcast = false) {
	await database.db.insert(video).values({
		id,
		channelId,
		title: id,
		lastRefresh: 0,
		videoType,
		active: true,
		duration: 1,
		mediaUrl: `${channelId}/${id}.mp4`,
		mediaSize: 1,
		tags: [],
		metadata: { streams: [], category: [] },
		podcast,
	});
}

async function marked(channelId = CHANNEL_ID): Promise<string[]> {
	const rows = await database.db
		.select({ id: video.id })
		.from(video)
		.where(sql`${video.channelId} = ${channelId} AND ${video.podcast}`);
	return rows.map((row) => row.id).sort();
}

async function podcastsOf(channelId = CHANNEL_ID): Promise<unknown> {
	const [row] = await database.db.select({ metadata: channel.metadata }).from(channel).where(eq(channel.id, channelId));
	return (row?.metadata as Record<string, unknown> | undefined)?.podcasts;
}

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	await applyStartupDefaults(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "worker" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
	queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	worker = undefined;
	yt = replayedYtDlp();
	calls = [];
	await addChannel(CHANNEL_ID, true);
	for (const [index, kind] of KINDS.entries()) await addVideo(EPISODES[index] as string, CHANNEL_ID, kind);
	answers = new Map<string, Answer>([
		[TAB, ok(listing(CHANNEL_ID, [entry("PLfirst", "Podcast")]))],
		[
			PLAYLIST,
			ok(
				listing(
					"PLfirst",
					[...EPISODES, "newvideo001"].map((id) => entry(id)),
				),
			),
		],
	]);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await worker?.stop();
	await boss.stop({ graceful: false });
	await database.close();
});

describe("a subscription check", () => {
	it("refreshes the marks, which save_channel keeps and later indexed videos get", async () => {
		await setDetection(true);
		expect(await job("update_subscribed").run({ automatic: null }, context())).toBeNull();
		expect(calls).toEqual([TAB, PLAYLIST]);
		const podcasts = (await podcastsOf()) as { checked_at: unknown; playlists: unknown };
		expect(Number.isInteger(podcasts.checked_at)).toBe(true);
		expect(podcasts.playlists).toEqual([{ id: "PLfirst", title: "Podcast", video_ids: [...EPISODES, "newvideo001"] }]);
		expect(await marked()).toEqual([...EPISODES].sort());

		await saveChannel(database, { channel_id: CHANNEL_ID, channel_name: "renamed" });
		expect(await database.db.select({ name: channel.name }).from(channel).where(eq(channel.id, CHANNEL_ID))).toEqual([
			{ name: "renamed" },
		]);
		expect(await podcastsOf()).toEqual(podcasts);
		const later = await indexVideo(database, {
			youtube_id: "newvideo001",
			channel: { channel_id: CHANNEL_ID },
			vid_type: "shorts",
		});
		expect(later).toMatchObject({ podcast: true, videoType: "shorts" });
	});

	it("looks nothing up while detection is off, the default", async () => {
		expect(await job("update_subscribed").run({ automatic: null }, context())).toBeNull();
		expect(calls).toEqual([]);
		expect(await podcastsOf()).toBeUndefined();
	});

	it("keeps the marks when a lookup fails and clears them for a channel without the tab", async () => {
		await setDetection(true);
		await job("update_subscribed").run({ automatic: null }, context());
		const previous = await podcastsOf();
		const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

		answers.set(PLAYLIST, fails("ERROR: HTTP Error 429: Too Many Requests private-diagnostic-value"));
		await job("update_subscribed").run({ automatic: null }, context());
		expect(await podcastsOf()).toEqual(previous);
		expect(await marked()).toEqual([...EPISODES].sort());
		const logged = [...warnings.mock.calls.map((args) => args.join(" ")), ...yt.logLines].join("\n");
		expect(warnings.mock.calls.map((args) => args.join(" "))).toContain("Podcast lookup failed: reason=rate_limit");
		expect(logged).not.toContain("private-diagnostic-value");

		// A tab listing that is no playlist is incomplete and keeps the marks, too.
		answers.set(PLAYLIST, ok({ _type: "playlist", id: "PLfirst", entries: [{ title: "no id" }] }));
		await job("update_subscribed").run({ automatic: null }, context());
		expect(await marked()).toEqual([...EPISODES].sort());

		// The recorded answer of yt-dlp for a channel without a Podcasts tab.
		answers.set(TAB, fixture("no-podcasts-tab.jsonl"));
		calls = [];
		await job("update_subscribed").run({ automatic: null }, context());
		expect(calls).toEqual([TAB]);
		expect(await podcastsOf()).toMatchObject({ playlists: [] });
		expect(await marked()).toEqual([]);
	});

	it("marks nothing on a channel without the tab and keeps migrated marks while lookups fail", async () => {
		// Marks as the conversion carries them over from Django: the column and the channel's last lookup.
		await database.db.update(video).set({ podcast: true }).where(eq(video.id, "episodevid1"));
		const migrated = { checked_at: 1767225600, playlists: [{ id: "PLold", title: "Old", video_ids: ["episodevid1"] }] };
		await database.db
			.update(channel)
			.set({ metadata: { channel_tabs: ["videos"], podcasts: migrated } })
			.where(eq(channel.id, CHANNEL_ID));
		await setDetection(true);
		vi.spyOn(console, "warn").mockImplementation(() => {});
		answers.set(TAB, fails("ERROR: [youtube:tab] unable to download: The read operation timed out"));
		expect(
			await refreshChannelPodcasts({ database, ytdlp }, CHANNEL_ID, { subscriptions: { podcast_detection: true } }),
		).toBe(false);
		expect(await podcastsOf()).toEqual(migrated);
		expect(await marked()).toEqual(["episodevid1"]);

		await addChannel("UCnopodcasts", true);
		await addVideo("plainvideo1", "UCnopodcasts", "videos");
		answers.set("https://www.youtube.com/channel/UCnopodcasts/podcasts", fixture("no-podcasts-tab.jsonl"));
		const config = { subscriptions: { podcast_detection: true } };
		expect(await refreshChannelPodcasts({ database, ytdlp }, "UCnopodcasts", config)).toBe(true);
		expect(await marked("UCnopodcasts")).toEqual([]);
		expect(await podcastsOf("UCnopodcasts")).toMatchObject({ playlists: [] });
	});

	it("applies nothing to a channel that is no longer subscribed", async () => {
		await database.db.update(channel).set({ subscribed: false }).where(eq(channel.id, CHANNEL_ID));
		const config = { subscriptions: { podcast_detection: true } };
		expect(await refreshChannelPodcasts({ database, ytdlp }, CHANNEL_ID, config)).toBe(false);
		expect(await marked()).toEqual([]);
		expect(await podcastsOf()).toBeUndefined();
	});
});

describe("switching podcast detection on", () => {
	const authenticate: Authenticate = async () => ({ userId: 1, isAdmin: true });

	function app() {
		return createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			// As server/src/index.ts wires the web process.
			settings: createSettingsService(database, {
				podcastDetectionEnabled: async (tx) => {
					await queue.enqueue("refresh_podcasts", {}, tx);
				},
			}),
			channels: { database, mediaDir: "/nonexistent" },
			videos: { database, mediaDir: "/nonexistent", sponsorBlock: createSponsorBlockLookup({ version: "local" }) },
		});
	}

	const post = (enabled: boolean) =>
		app().request(CONFIG, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ subscriptions: { podcast_detection: enabled } }),
		});

	it("queues one pass only when it turns on, and keeps it on when another setting is saved", async () => {
		const read = await app().request(CONFIG);
		expect(((await read.json()) as { subscriptions: Record<string, unknown> }).subscriptions.podcast_detection).toBe(
			false,
		);
		for (const enabled of [true, true, false]) {
			const response = await post(enabled);
			expect(response.status).toBe(200);
			expect(
				((await response.json()) as { subscriptions: Record<string, unknown> }).subscriptions.podcast_detection,
			).toBe(enabled);
		}
		const queued = await readJobs(database, "refresh_podcasts");
		expect(queued).toHaveLength(1);
		const runs = await database.rows(sql`SELECT status FROM task_run WHERE name = 'refresh_podcasts'`);
		expect(runs).toEqual([{ status: "PENDING" }]);
		expect(calls).toEqual([]);

		await post(true);
		const other = await app().request(CONFIG, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ subscriptions: { auto_start: true } }),
		});
		expect(((await other.json()) as { subscriptions: Record<string, unknown> }).subscriptions.podcast_detection).toBe(
			true,
		);
		expect(await readJobs(database, "refresh_podcasts")).toHaveLength(2);
	});

	it.each([false, true])("runs the pass over the subscribed channels in the worker (stopped: %s)", async (stop) => {
		await addChannel("UCunsubscribed", false);
		worker = await startWorker({
			database,
			boss,
			jobs: registry(
				[...TASK_JOBS.values()].map((definition) =>
					definition.name === "refresh_podcasts" ? job("refresh_podcasts") : definition,
				),
			),
			pollingIntervalSeconds: 0.5,
			log: () => {},
		});
		let taskId = "";
		if (stop) {
			const original = answers.get(TAB) as object;
			// A stop request while the first network call is in flight.
			answers.set(TAB, async () => {
				await queue.requestStop(taskId);
				return original;
			});
		}
		expect((await post(true)).status).toBe(200);
		const [run] = await database.rows(sql`SELECT task_id FROM task_run WHERE name = 'refresh_podcasts'`);
		taskId = String(run?.task_id);
		const done = await waitForStatus(database, taskId, stop ? "REVOKED" : "SUCCESS");
		expect(calls).toEqual(stop ? [TAB] : [TAB, PLAYLIST]);
		expect(await marked()).toEqual(stop ? [] : [...EPISODES].sort());
		if (!stop) expect(done.result).toBe("Refreshed podcast labels for 1/1 channel.");
	});

	it("filters video lists and channel tabs only while it is on", async () => {
		await setDetection(true);
		await job("update_subscribed").run({ automatic: null }, context());
		const nav = async () =>
			(await (await app().request(`/api/channel/${CHANNEL_ID}/nav/`)).json()) as Record<string, unknown>;
		const listed = async (kind?: string) => {
			const query = new URLSearchParams({ channel: CHANNEL_ID, ...(kind ? { type: kind } : {}) });
			return app().request(`/api/video/?${query}`);
		};
		const rows = async (kind?: string) =>
			((await (await listed(kind)).json()) as { data: { youtube_id: string; vid_type: string }[] }).data;

		expect(await nav()).toMatchObject({ has_podcasts: true, has_videos: false, has_streams: false, has_shorts: false });
		for (const kind of KINDS) expect(await rows(kind)).toEqual([]);
		expect(new Set((await rows("podcasts")).map((row) => row.vid_type))).toEqual(new Set(KINDS));
		expect(await rows()).toHaveLength(3);

		await setDetection(false);
		expect(await nav()).toMatchObject({ has_podcasts: false, has_videos: true, has_streams: true, has_shorts: true });
		for (const [index, kind] of KINDS.entries()) {
			expect((await rows(kind)).map((row) => row.youtube_id)).toEqual([EPISODES[index]]);
		}
		expect((await listed("podcasts")).status).toBe(400);
		expect((await listed("unknown")).status).toBe(400);
	});

	it("ends the pass once detection is switched off again", async () => {
		await addChannel("UCzzzsecond", true);
		await setDetection(true);
		const task = context("refresh_podcasts");
		const result = await jobs({
			refreshPodcasts: async () => {
				await setDetection(false);
				return true;
			},
		})
			.find((definition) => definition.name === "refresh_podcasts")
			?.run({}, task);
		expect(result).toBe("Refreshed podcast labels for 1/2 channels.");
		expect(task.lines).toEqual([["Checking channel 1/2 for podcasts."]]);
	});
});

describe("podcastSummary", () => {
	it.each([
		[0, 0, "Refreshed podcast labels for 0/0 channels."],
		[1, 1, "Refreshed podcast labels for 1/1 channel."],
		[0, 1, "Refreshed podcast labels for 0/1 channel."],
		[2, 3, "Refreshed podcast labels for 2/3 channels."],
	])("%d of %d channels read %s", (refreshed, total, text) => {
		expect(podcastSummary(refreshed, total)).toBe(text);
	});
});
