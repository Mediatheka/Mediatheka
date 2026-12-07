import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createBoss, createTaskQueue, ensureQueues, type JobContext } from "../../shared/jobs/index.ts";
import { indexChannel } from "../channels/index-channel.ts";
import { createPendingList, type PendingDeps } from "../downloads/pending.ts";
import { answers, recordedYtDlp } from "../downloads/testing.ts";
import { keepPlaylistArt, playlistListing } from "../playlists/index.ts";
import { applyStartupDefaults } from "../settings/index.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import { subscriptionJobs } from "./jobs.ts";

// A subscribed playlist through the real PendingList of download processing on recorded yt-dlp answers: subscribing queues every
// entry, a later scan queues what was added since, and only rows the rolling window ignored come back.

const OWNER = "UC4QobU6STFB0P71PMvOGN5A";
const PL = `PL${"q".repeat(16)}`;
const SIZES = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };

let database: PgliteDatabase;
let boss: PgBoss;
let mediaDir: string;

function listing(ids: string[]) {
	return {
		id: PL,
		_type: "playlist",
		title: "Zoo",
		channel: "jawed",
		channel_id: OWNER,
		description: "",
		thumbnails: [],
		entries: ids.map((id) => ({ _type: "url", id, url: `https://www.youtube.com/watch?v=${id}`, title: id })),
	};
}

function jobs(entries: string[]) {
	const recorded = answers();
	recorded[`https://www.youtube.com/playlist?list=${PL}`] = listing(entries);
	const ytdlp = recordedYtDlp(recorded);
	const channelDeps = { database, ytdlp, sizes: async () => SIZES, channelArt: async () => {} };
	const index = async (channelId: string) => {
		await indexChannel(channelDeps, channelId);
	};
	const playlistDeps = { database, ytdlp, indexChannel: index, art: keepPlaylistArt };
	const pendingDeps: PendingDeps = {
		database,
		ytdlp,
		settings: async () => ({ sleepInterval: null, sizes: SIZES }),
		videoThumb: async () => {},
		channel: async (channelId) => indexChannel(channelDeps, channelId),
		playlist: (playlistId) => playlistListing(playlistDeps, playlistId),
		isShorts: async (videoId) => videoId === "shortsvid01",
		timeZone: "UTC",
	};
	const queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
	return Object.fromEntries(
		subscriptionJobs({
			database,
			enqueue: queue.enqueue,
			timeZone: "UTC",
			ytdlp,
			resolveChannel: async () => OWNER,
			indexChannel: index,
			queueVideos: (urls, options, task) => createPendingList(pendingDeps, options, task).parseUrlList(urls),
			observeChannel: async () => {
				throw new Error("no channel checks here");
			},
			channelTabs: async () => ["videos"],
			sleep: async () => {},
		}).map((job) => [job.name, job]),
	);
}

const context: JobContext = {
	taskId: "task",
	name: "subscribe_to",
	retryCount: 0,
	progress: async () => {},
	checkpoint: async () => false,
};

async function rows() {
	const found = await database.rows(
		sql`SELECT id, status, metadata ->> 'ignore_reason' AS reason FROM download ORDER BY id`,
	);
	return found.map((row) => [row.id, row.status, row.reason]);
}

async function ignored(id: string, reason: string | null) {
	await database.rows(sql`
		INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
		VALUES (${id}, ${OWNER}, ${id}, 'ignore', 'videos', 1, ${JSON.stringify(reason ? { ignore_reason: reason } : {})}::jsonb)
	`);
}

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	await applyStartupDefaults(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
	mediaDir = await mkdtemp(join(tmpdir(), "playlist-queue-"));
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
	await rm(mediaDir, { recursive: true, force: true });
});

it("queues every entry, then later additions, and restores only rolling window ignores", async () => {
	await ignored("abcdefghijk", "rolling_window");
	await ignored("upcoming001", null);
	const result = await jobs(["jNQXAC9IVRw", "abcdefghijk", "upcoming001"]).subscribe_to?.run(
		{ url_str: `https://www.youtube.com/playlist?list=${PL}`, expected_type: "playlist" },
		context,
	);
	expect(result).toBe("Subscribed to 1 playlist, queued 2 videos.");
	expect(await rows()).toEqual([
		["abcdefghijk", "pending", null],
		["jNQXAC9IVRw", "pending", null],
		["upcoming001", "ignore", null],
	]);
	const [playlist] = await database.rows(sql`SELECT subscribed FROM playlist WHERE id = ${PL}`);
	expect(playlist?.subscribed).toBe(true);

	// The scheduled playlist scan queues the entry added since and leaves the rest alone.
	await jobs(["shortsvid01", "jNQXAC9IVRw", "abcdefghijk", "upcoming001"]).update_subscribed?.run(
		{ automatic: "playlists" },
		{ ...context, name: "update_subscribed" },
	);
	expect(await rows()).toEqual([
		["abcdefghijk", "pending", null],
		["jNQXAC9IVRw", "pending", null],
		["shortsvid01", "pending", null],
		["upcoming001", "ignore", null],
	]);
});
