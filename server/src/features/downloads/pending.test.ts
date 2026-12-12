import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { parseYoutubeUrls, UrlParseError } from "../../shared/lib/url-parser.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { buildChannel } from "../channels/index-channel.ts";
import { addedLines, bulkAddLines, createPendingList, extractPublished, type PendingDeps } from "./pending.ts";
import { PENDING_QUEUE } from "./service.ts";
import { FIXTURES, recordedYtDlp } from "./testing.ts";

// The extract task against Django: Django's PendingList (v2026.12.07.1) ran on the same recorded yt-dlp
// answers and scenarios and wrote expected-rows.json; every scenario must leave the same rows and queue here.

type Scenario = {
	name: string;
	setup?: string;
	ids: string;
	auto_start: boolean;
	flat: boolean;
	force: boolean;
	status: string;
};

const scenarios: Scenario[] = JSON.parse(readFileSync(join(FIXTURES, "scenarios.json"), "utf8"));
const expected: Record<string, unknown> = JSON.parse(readFileSync(join(FIXTURES, "expected-rows.json"), "utf8"));

let database: Database;
beforeAll(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
});

function deps(ytdlp = recordedYtDlp()): PendingDeps & { thumbs: string[] } {
	const thumbs: string[] = [];
	const channelDeps = {
		database,
		ytdlp,
		sizes: async () => ({ channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 }),
		channelArt: async () => {},
	};
	return {
		database,
		ytdlp,
		settings: async () => ({
			sleepInterval: null,
			sizes: { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 },
		}),
		videoThumb: async (videoId) => {
			thumbs.push(videoId);
		},
		channel: async (channelId) => (await buildChannel(channelDeps, channelId)).data,
		playlist: async () => null,
		isShorts: async (videoId) => videoId === "shortsvid01",
		timeZone: "UTC",
		thumbs,
	};
}

async function run(scenario: Scenario) {
	const entries = await parseYoutubeUrls(scenario.ids, async () => {
		throw new UrlParseError("no channel lookups in these scenarios");
	});
	return createPendingList(deps(), {
		autoStart: scenario.auto_start,
		flat: scenario.flat,
		force: scenario.force,
	}).parseUrlList(entries, scenario.status);
}

async function snapshot() {
	const rows = await database.rows(sql`
		SELECT id, channel_id, title, status, video_type, metadata FROM download ORDER BY id
	`);
	return {
		rows: rows.map((row) => {
			const metadata = { ...(row.metadata as Record<string, unknown>) };
			if ("members_checked_at" in metadata) metadata.members_checked_at = "<time>";
			return { ...row, metadata };
		}),
		queue: await runtimeQueue(database, PENDING_QUEUE).getAll(),
	};
}

describe("extract download against django", () => {
	const byName = new Map(scenarios.map((item) => [item.name, item]));
	for (const scenario of scenarios) {
		it(`${scenario.name} queues django's rows`, async () => {
			await database.rows(sql`DELETE FROM download`);
			await database.rows(sql`DELETE FROM runtime_queue_entry`);
			const setup = scenario.setup && byName.get(scenario.setup);
			if (setup) await run(setup);
			await run(scenario);
			expect(await snapshot()).toEqual(expected[scenario.name]);
		});
	}
});

describe("pending list", () => {
	it("skips indexed videos and fetches thumbnails of full extractions only", async () => {
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		const ytdlp = recordedYtDlp();
		const pendingDeps = deps(ytdlp);
		const entries = await parseYoutubeUrls("jNQXAC9IVRw", async () => "");
		expect(await createPendingList(pendingDeps).parseUrlList(entries)).toBe(1);
		expect(pendingDeps.thumbs).toEqual(["jNQXAC9IVRw"]);
		expect(await createPendingList(pendingDeps).parseUrlList(entries)).toBe(0);
		expect(ytdlp.calls).toEqual(["https://www.youtube.com/watch?v=jNQXAC9IVRw"]);
	});

	it("stops between URLs when the task is stopped", async () => {
		await database.rows(sql`DELETE FROM download`);
		const lines: string[][] = [];
		const task = {
			taskId: "t",
			name: "extract_download" as const,
			retryCount: 0,
			progress: async (message: readonly string[]) => {
				lines.push([...message]);
			},
			checkpoint: async () => true,
		};
		const entries = await parseYoutubeUrls("jNQXAC9IVRw abcdefghijk", async () => "");
		expect(await createPendingList(deps(), {}, task).parseUrlList(entries)).toBe(1);
		expect(lines[0]).toEqual(["Extracting URL 1/2"]);
	});

	it("reads published dates like _extract_published", () => {
		expect(extractPublished({ timestamp: 1.5135732e9 }, "UTC")).toBe(1513573200);
		expect(extractPublished({ timestamp: "1.5135732e9" }, "UTC")).toBe(1513573200);
		expect(extractPublished({ timestamp: 1508457600 }, "UTC")).toBe(1508457600);
		expect(extractPublished({ upload_date: "20171020" }, "UTC")).toBe(Date.UTC(2017, 9, 20) / 1000);
		expect(extractPublished({ upload_date: "20171020" }, "Europe/Berlin")).toBe(Date.UTC(2017, 9, 19, 22) / 1000);
		expect(extractPublished({ id: "x", upload_date: "2017-10-20" }, "UTC")).toBeNull();
		expect(extractPublished({}, "UTC")).toBeNull();
	});
});

describe("queue task lines", () => {
	it("says when nothing was found, and counts what it adds in the right form", () => {
		expect(bulkAddLines(0)).toEqual(["Extracting videos completed.", "No new videos found to add."]);
		expect(bulkAddLines(1)).toEqual(["Adding new videos to download queue.", "Bulk adding 1 video"]);
		expect(bulkAddLines(4)).toEqual(["Adding new videos to download queue.", "Bulk adding 4 videos"]);
		expect([0, 1, 4].map((count) => addedLines(count)[1])).toEqual([
			"Added 0 videos.",
			"Added 1 video.",
			"Added 4 videos.",
		]);
	});
});
