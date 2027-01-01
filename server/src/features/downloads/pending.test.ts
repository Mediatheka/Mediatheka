import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { UrlParseError } from "../../shared/lib/url-parser.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { parseLinks as parseYoutubeUrls } from "../../shared/sources/index.ts";
import { buildChannel } from "../channels/index-channel.ts";
import { knownKind } from "../channels/stored-kind.ts";
import { setWindow } from "../subscriptions/presets.ts";
import { addedLines, bulkAddLines, createPendingList, extractPublished, type PendingDeps } from "./pending.ts";
import { PENDING_QUEUE } from "./service.ts";
import { answers, FIXTURES, recordedYtDlp } from "./testing.ts";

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
	database = await createMigratedPgliteDatabase();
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

describe("a window saved during a full channel read", () => {
	const owner = "UC4QobU6STFB0P71PMvOGN5A";
	const newest = "jNQXAC9IVRw";
	const older = "abcdefghijk";
	const entry = { type: "channel", url: owner, vid_type: "videos", limit: null } as const;

	async function start(ytdlp = recordedYtDlp()) {
		await database.rows(sql`DELETE FROM download`);
		await database.rows(sql`DELETE FROM runtime_queue_entry`);
		await database.rows(sql`INSERT INTO channel(id,name,active,subscribed,last_refresh,overrides,metadata,subscription_schedule,check_generation,check_policy)
			VALUES (${owner},'Example',true,true,0,'{}','{}','{}',0,'inherit') ON CONFLICT (id) DO UPDATE SET overrides='{}'`);
		return { ...deps(ytdlp), ytdlp };
	}

	it("continues through streams and Shorts after passing N on an all-tabs read", async () => {
		const channel = `https://www.youtube.com/channel/${owner}`;
		const d = await start(
			recordedYtDlp({
				...answers(),
				[`${channel}/streams`]: { entries: [{ id: "streamvid01", title: "Stream" }] },
				[`${channel}/shorts`]: { entries: [{ id: "shortsvid01", title: "Short" }] },
			}),
		);
		await setWindow(database, owner, 1);
		expect(await createPendingList(d, { flat: true }).parseUrlList([{ ...entry, vid_type: "unknown" }])).toBe(3);
		expect(await database.rows(sql`SELECT id, video_type FROM download ORDER BY id`)).toEqual([
			{ id: newest, video_type: "videos" },
			{ id: "shortsvid01", video_type: "shorts" },
			{ id: "streamvid01", video_type: "streams" },
		]);
	});

	it.each([true, false])("tracks each tab independently on all-tabs reads (flat %s)", async (flat) => {
		const channel = `https://www.youtube.com/channel/${owner}`;
		const recorded = answers();
		for (const [tab, ids] of [
			["shorts", ["shortsvid01", "shortsvid02", "shortsvid03"]],
			["streams", ["streamvid01"]],
		] as const) {
			recorded[`${channel}/${tab}`] = { entries: ids.map((id) => ({ id, title: id })) };
			for (const id of ids)
				recorded[`https://www.youtube.com/watch?v=${id}`] = {
					id,
					title: id,
					channel: "Example",
					channel_id: owner,
					live_status: tab === "streams" ? "was_live" : "not_live",
				};
		}
		const d = await start(recordedYtDlp(recorded));
		await setWindow(database, owner, 1);
		await setWindow(database, owner, 2, "shorts");
		expect(await createPendingList(d, { flat }).parseUrlList([{ ...entry, vid_type: "unknown" }])).toBe(4);
		expect(await database.rows(sql`SELECT id,video_type FROM download ORDER BY id`)).toEqual([
			{ id: newest, video_type: "videos" },
			{ id: "shortsvid01", video_type: "shorts" },
			{ id: "shortsvid02", video_type: "shorts" },
			{ id: "streamvid01", video_type: "streams" },
		]);
		expect(d.ytdlp.calls.filter((url) => url.includes("watch?v="))).toHaveLength(flat ? 0 : 4);
	});

	it.each(["videos", "shorts"] as const)(
		"rechecks a new %s limit at queue time without losing the other tab",
		async (type) => {
			const channel = `https://www.youtube.com/channel/${owner}`;
			const d = await start(
				recordedYtDlp({
					...answers(),
					[`${channel}/shorts`]: { entries: ["shortsvid01", "shortsvid02"].map((id) => ({ id, title: id })) },
				}),
			);
			const task = {
				name: "extract_download" as const,
				taskId: "read",
				retryCount: 0,
				checkpoint: async () => false,
				progress: async (lines: readonly string[]) => {
					if (lines[0] === bulkAddLines(4)[0]) await setWindow(database, owner, 1, type);
				},
			};
			expect(await createPendingList(d, { flat: true }, task).parseUrlList([{ ...entry, vid_type: "unknown" }])).toBe(
				3,
			);
			expect((await snapshot()).queue).toEqual(
				type === "videos" ? [newest, "shortsvid01", "shortsvid02"] : [newest, older, "shortsvid01"],
			);
		},
	);

	it("warns once and reads the full channel when the stored window is invalid", async () => {
		const d = await start();
		await database.rows(sql`UPDATE channel SET overrides = '{"rolling_window_size":"1"}' WHERE id = ${owner}`);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(await createPendingList(d).parseUrlList([entry])).toBe(2);
		expect((await snapshot()).queue).toEqual([newest, older]);
		expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("rolling_window_size"));
	});

	it("stops extracting past N and discards older results already read", async () => {
		const d = await start();
		d.videoThumb = async (id) => {
			if (id === older) await setWindow(database, owner, 1);
		};
		expect(await createPendingList(d).parseUrlList([entry])).toBe(1);
		expect(d.ytdlp.calls.filter((url) => url.includes("watch?v="))).toEqual(
			[newest, older].map((id) => `https://www.youtube.com/watch?v=${id}`),
		);
		expect((await snapshot()).queue).toEqual([newest]);
	});

	it("counts skipped positions and rechecks at write time without trimming video and playlist URLs", async () => {
		const d = await start();
		await createPendingList(d).parseUrlList([{ type: "video", url: newest, vid_type: "videos" }]);
		d.isShorts = async () => false;
		const task = {
			name: "extract_download" as const,
			taskId: "read",
			retryCount: 0,
			checkpoint: async () => false,
			progress: async (lines: readonly string[]) => {
				if (lines[0] === bulkAddLines(1)[0]) await setWindow(database, owner, 1);
			},
		};
		d.playlist = async () => ({
			name: "Example",
			channel: "Example",
			channel_id: owner,
			entries: [{ id: "shortsvid01" }],
		});
		expect(
			await createPendingList(d, {}, task).parseUrlList([
				entry,
				{ type: "video", url: older, vid_type: "videos" },
				{ type: "playlist", url: "PLexample", vid_type: "videos" },
			]),
		).toBe(2);
		expect((await snapshot()).queue).toEqual([newest, older, "shortsvid01"]);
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

it("numbers a playlist once and keeps the channel and film copies separate", async () => {
	await database.rows(sql`DELETE FROM download`);
	const list = "PL1234567890123456";
	const a = "jNQXAC9IVRw",
		b = "abcdefghijk",
		c = "shortsvid01";
	const playlist = { id: list, title: "Original", entries: [{ id: a }, { id: b }] };
	const d = deps(recordedYtDlp({ ...answers(), [`https://www.youtube.com/playlist?list=${list}`]: playlist }));
	const parse = (word: string) => parseYoutubeUrls(word, async () => "", knownKind(database));
	expect(await createPendingList(d).parseUrlList(await parse(a))).toBe(1);
	expect(
		await createPendingList(d, { library: { kind: "film", title: "Film", year: 1998 } }).parseUrlList(await parse(a)),
	).toBe(1);
	expect(
		await createPendingList(d, { library: { kind: "series", title: "Series" } }).parseUrlList(await parse(list)),
	).toBe(2);
	playlist.entries = [{ id: c }, { id: a }];
	expect(await createPendingList(d, { observeChannel: true }).parseUrlList(await parse(`yt_series_${list}`))).toBe(1);
	const rows = await database.rows(sql`SELECT id,channel_id,title,metadata FROM download ORDER BY id`);
	expect(rows.find((r) => r.id === a)).toMatchObject({
		title: "Me at the zoo",
		channel_id: "UC4QobU6STFB0P71PMvOGN5A",
	});
	expect(rows.find((r) => r.id === `yt_film_${a}`)).toMatchObject({ title: "Film", metadata: { film_year: 1998 } });
	for (const [i, id] of [a, b, c].entries())
		expect(rows.find((r) => r.id === `yt_episode_${list}_${id}`)).toMatchObject({
			channel_id: `yt_series_${list}`,
			metadata: { season: 2005, episode: i + 1, channel_name: "Series" },
		});
});

it("queues an old Archive all episode even when the archive exceeds the listing size", async () => {
	const owner = "yt_series_PLarchive";
	const id = "jNQXAC9IVRw";
	const d = deps(
		recordedYtDlp({
			...answers(),
			"https://www.youtube.com/playlist?list=PLarchive": { id: "PLarchive", entries: [{ id }] },
		}),
	);
	await database.rows(sql`INSERT INTO channel(id,source,kind,name,active,subscribed,last_refresh,overrides,metadata,subscription_schedule,check_generation,check_policy,playlist_order)
		VALUES (${owner},'youtube','series','Series',true,true,0,'{}','{}','{}',0,'inherit',
			'{"season":2025,"numbers":{"yt_episode_PLarchive_aaaaaaaaaaa":1,"yt_episode_PLarchive_bbbbbbbbbbb":2}}')`);
	await database.rows(sql`INSERT INTO video(id,title,published,last_refresh,video_type,active,duration,media_url,media_size,tags,metadata,channel_id,podcast,season,episode)
		SELECT id,id,'2025-01-01',0,'videos',true,1,id,1,'[]','{}',${owner},false,2025,n
		FROM (VALUES ('yt_episode_PLarchive_aaaaaaaaaaa',1),('yt_episode_PLarchive_bbbbbbbbbbb',2)) AS episodes(id,n)`);
	expect(
		await createPendingList(d, { observeChannel: true }).parseUrlList([
			{ type: "channel", url: owner, vid_type: "videos", limit: 1 },
		]),
	).toBe(1);
	expect(await database.rows(sql`SELECT id FROM download WHERE channel_id=${owner}`)).toEqual([
		{ id: `yt_episode_PLarchive_${id}` },
	]);
});

it.each(["newest", "oldest"])("queues only the latest two episodes with %s first", async (direction) => {
	const list = `PL${direction}`;
	const owner = `yt_series_${list}`;
	const ids = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"];
	const recorded = answers();
	const playlist = { id: list, title: "Series", entries: ids.map((id) => ({ id })) };
	recorded[`https://www.youtube.com/playlist?list=${list}`] = playlist;
	for (const [i, id] of ids.entries())
		recorded[`https://www.youtube.com/watch?v=${id}`] = {
			id,
			title: id,
			channel: "Uploader",
			channel_id: "UC4QobU6STFB0P71PMvOGN5A",
			timestamp: direction === "newest" ? 400 - i : 100 + i,
		};
	const ytdlp = recordedYtDlp(recorded);
	const d = deps(ytdlp);
	await database.rows(sql`INSERT INTO channel(id,source,kind,name,active,subscribed,last_refresh,overrides,metadata,subscription_schedule,check_generation,check_policy,playlist_order)
 VALUES (${owner},'youtube','series','Series',true,true,0,'{"rolling_window_size":2}','{}','{}',0,'inherit','{"season":2025,"numbers":{}}')`);
	const scan = async () => {
		ytdlp.calls.length = 0;
		const pending = createPendingList(d, { observeChannel: true });
		const added = await pending.parseUrlList([{ type: "channel", url: owner, vid_type: "videos", limit: 2 }]);
		return {
			added,
			discovered: [...pending.observation(added).discovered],
			extracted: ytdlp.calls.filter((url) => url.includes("watch?v=")),
		};
	};
	expect((await scan()).added).toBe(2);
	expect(await scan()).toEqual({ added: 0, discovered: [], extracted: [] });
	const queued = async () =>
		database.rows(sql`SELECT id,metadata->'episode' AS episode FROM download WHERE channel_id=${owner} ORDER BY id`);
	const expected = direction === "newest" ? [1, 2] : [3, 4];
	expect(await queued()).toEqual(expected.map((n) => ({ id: `yt_episode_${list}_${ids[n - 1]}`, episode: n })));
	const id = "eeeeeeeeeee";
	playlist.entries.unshift({ id });
	recorded[`https://www.youtube.com/watch?v=${id}`] = {
		id,
		title: id,
		channel: "Uploader",
		channel_id: "UC4QobU6STFB0P71PMvOGN5A",
		timestamp: direction === "newest" ? 400 : 103,
	};
	expect(await scan()).toEqual({
		added: 1,
		discovered: [`yt_episode_${list}_${id}`],
		extracted: [`https://www.youtube.com/watch?v=${id}`],
	});
	const old = "fffffffffff";
	playlist.entries.push({ id: old });
	const url = `https://www.youtube.com/watch?v=${old}`;
	recorded[url] = { ...recorded[`https://www.youtube.com/watch?v=${id}`], id: old, timestamp: 1 };
	const oldId = `yt_episode_${list}_${old}`;
	expect(await scan()).toEqual({ added: 0, discovered: [oldId], extracted: [url] });
	expect(await scan()).toEqual({ added: 0, discovered: [], extracted: [] });
	expect(
		await database.rows(
			sql`SELECT playlist_order->'numbers'->${oldId}::text AS episode FROM channel WHERE id=${owner}`,
		),
	).toEqual([{ episode: 6 }]);
	expect((await queued()).at(-1)).toMatchObject({ episode: 5 });
	await database.rows(sql`UPDATE channel SET overrides='{}' WHERE id=${owner}`);
	expect(await scan()).toEqual({ added: 3, discovered: [], extracted: [] });
	expect((await queued()).at(-1)).toEqual({ id: oldId, episode: 6 });
	expect(await database.rows(sql`SELECT id FROM video WHERE channel_id=${owner}`)).toEqual([]);
});

it("leaves no empty series on failed extraction and refuses unstorable default titles", async () => {
	const list = "PLbad";
	const id = "badbadbad01";
	const playlist = { id: list, title: "Test", entries: [{ id }] };
	const recorded = answers();
	recorded[`https://www.youtube.com/playlist?list=${list}`] = playlist;
	const d = deps(recordedYtDlp(recorded));
	const add = () =>
		createPendingList(d, { library: { kind: "series", season: 2 } }).parseUrlList([
			{ type: "playlist", url: list, vid_type: "videos" },
		]);
	await expect(add()).rejects.toThrow("No episodes could be queued");
	playlist.title = "Bad\0title";
	await expect(add()).rejects.toThrow("cannot store");
	expect(await database.rows(sql`SELECT id FROM channel WHERE id='yt_series_PLbad'`)).toEqual([]);
	recorded[`https://www.youtube.com/watch?v=${id}`] = {
		id,
		title: "Film\u0001",
		channel: "Uploader",
		channel_id: "UC4QobU6STFB0P71PMvOGN5A",
	};
	await expect(
		createPendingList(d, { library: { kind: "film" } }).parseUrlList([{ type: "video", url: id, vid_type: "videos" }]),
	).rejects.toThrow("cannot store");
});
