import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, download } from "../../shared/db/schema/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import type { IgnoredSummary } from "./schema.ts";
import { PENDING_QUEUE } from "./service.ts";

// Ported from the queue_interact behaviour of django:download: status changes by hand, their queue entries
// and ignore reasons. The answers themselves are compared with Django by the parity harness.

const CH = `UC${"a".repeat(22)}`;

type Harness = {
	database: Database;
	enqueued: { name: string; data: Record<string, unknown> }[];
	request(path: string, init?: RequestInit & { as?: "admin" | "viewer" }): Promise<Response>;
};

async function createHarness(): Promise<Harness> {
	const database = await createMigratedPgliteDatabase();
	const enqueued: Harness["enqueued"] = [];
	const authenticate: Authenticate = async (c) => {
		const who = c.req.header("x-user");
		if (who === "admin") return { userId: 1, isAdmin: true };
		if (who === "viewer") return { userId: 2, isAdmin: false };
		return { failure: "missing" };
	};
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		downloads: {
			database,
			enqueue: async (name, data) => {
				enqueued.push({ name, data });
				return "task-1";
			},
		},
	});
	return {
		database,
		enqueued,
		request: (path, { as = "admin", ...init } = {}) => {
			const headers = new Headers(init.headers);
			headers.set("x-user", as);
			if (init.body !== undefined) headers.set("Content-Type", "application/json");
			return Promise.resolve(app.request(path, { ...init, headers }));
		},
	};
}

async function addRow(
	database: Database,
	id: string,
	status: string,
	metadata: Record<string, unknown> = {},
	timestamp = 1,
) {
	await database.db.insert(download).values({
		id,
		channelId: CH,
		title: `Title ${id}`,
		status,
		videoType: "videos",
		timestamp,
		metadata: {
			channel_name: "Alpha",
			channel_indexed: true,
			duration: "1:00",
			published: "2025-01-01",
			vid_thumb_url: null,
			...metadata,
		},
	});
}

async function row(database: Database, id: string) {
	const [found] = await database.rows(sql`SELECT status, metadata FROM download WHERE id = ${id}`);
	return found;
}

type List = { data: Record<string, unknown>[]; paginate: { total_hits: number } };

let h: Harness;
beforeAll(async () => {
	h = await createHarness();
});
beforeEach(async () => {
	await h.database.rows(sql`DELETE FROM download`);
	await h.database.rows(sql`DELETE FROM runtime_queue_entry`);
	h.enqueued.length = 0;
});

describe("download queue api", () => {
	it("is for administrators only", async () => {
		const response = await h.request("/api/download/", { as: "viewer" });
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "You do not have permission to perform this action." });
	});

	it("lists rows in queue order with Django's item shape", async () => {
		await addRow(h.database, "bbbbbbbbbbb", "pending", { auto_start: false }, 2);
		await addRow(h.database, "aaaaaaaaaaa", "ignore", { ignore_reason: "rolling_window", stray: 1 }, 2);
		const body = (await (await h.request("/api/download/")).json()) as List;
		expect(body.data.map((item) => item.youtube_id)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
		expect(Object.keys(body.data[0] ?? {})).toEqual([
			"channel_id",
			"channel_indexed",
			"channel_name",
			"duration",
			"ignore_reason",
			"published",
			"status",
			"timestamp",
			"title",
			"vid_thumb_url",
			"vid_type",
			"youtube_id",
			"kind",
		]);
		expect(body.paginate.total_hits).toBe(2);
	});

	it("filters by failure, title prefix and rejects unknown parameters", async () => {
		await addRow(h.database, "aaaaaaaaaaa", "pending", { message: "boom" });
		await addRow(h.database, "bbbbbbbbbbb", "pending");
		const failed = (await (await h.request("/api/download/?error=true")).json()) as List;
		expect(failed.data.map((item) => item.youtube_id)).toEqual(["aaaaaaaaaaa"]);
		expect(failed.data[0]?.message).toBe("boom");
		const prefix = (await (await h.request("/api/download/?q=title%20b")).json()) as List;
		expect(prefix.data).toHaveLength(1);
		const unknown = await h.request("/api/download/?nope=1");
		expect(unknown.status).toBe(400);
		expect(await unknown.json()).toEqual({ error: "Unknown fields: nope" });
	});

	it("ignoring by hand drops the ignore reason and the queue entry", async () => {
		await addRow(h.database, "aaaaaaaaaaa", "pending");
		await runtimeQueue(h.database, PENDING_QUEUE).add("aaaaaaaaaaa");
		const response = await h.request("/api/download/aaaaaaaaaaa/", {
			method: "POST",
			body: JSON.stringify({ status: "ignore" }),
		});
		expect(await response.json()).toEqual({ status: "ignore" });
		expect((await row(h.database, "aaaaaaaaaaa"))?.status).toBe("ignore");
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual([]);

		await h.database.rows(sql`
			UPDATE download SET metadata = metadata || '{"ignore_reason": "title_filter"}' WHERE id = 'aaaaaaaaaaa'
		`);
		await h.request("/api/download/aaaaaaaaaaa/", { method: "POST", body: JSON.stringify({ status: "pending" }) });
		const restored = await row(h.database, "aaaaaaaaaaa");
		expect(restored?.status).toBe("pending");
		expect(restored?.metadata).not.toHaveProperty("ignore_reason");
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual(["aaaaaaaaaaa"]);
	});

	it("priority clears a failure, marks auto start and starts the download task", async () => {
		await addRow(h.database, "aaaaaaaaaaa", "pending", { message: "boom", first_failed_at: 1, last_failed_at: 2 });
		await h.request("/api/download/aaaaaaaaaaa/", { method: "POST", body: JSON.stringify({ status: "priority" }) });
		const updated = await row(h.database, "aaaaaaaaaaa");
		expect(updated?.metadata).toMatchObject({ auto_start: true });
		expect(updated?.metadata).not.toHaveProperty("message");
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual(["aaaaaaaaaaa"]);
		expect(h.enqueued).toEqual([{ name: "download_pending", data: { auto_only: true } }]);
	});

	it("a pending row with a failure stays out of the queue until the error is cleared", async () => {
		await addRow(h.database, "aaaaaaaaaaa", "ignore", { message: "boom" });
		await h.request("/api/download/?filter=ignore", { method: "PATCH", body: JSON.stringify({ status: "pending" }) });
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual([]);
		await h.request("/api/download/?filter=pending&error=true", {
			method: "PATCH",
			body: JSON.stringify({ status: "clear_error" }),
		});
		expect((await row(h.database, "aaaaaaaaaaa"))?.metadata).not.toHaveProperty("message");
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual(["aaaaaaaaaaa"]);
	});

	it("ignore-force queues an ignore extraction instead of changing a row", async () => {
		const response = await h.request("/api/download/ccccccccccc/", {
			method: "POST",
			body: JSON.stringify({ status: "ignore-force" }),
		});
		expect(await response.json()).toEqual({ status: "ignore-force" });
		expect(h.enqueued).toEqual([{ name: "extract_download", data: { youtube_ids: "ccccccccccc", status: "ignore" } }]);
	});

	it("passes library choices to extraction only for a matching single link", async () => {
		const post = (data: unknown[]) => h.request("/api/download/", { method: "POST", body: JSON.stringify({ data }) });
		const film = {
			youtube_id: "https://youtu.be/abcdefghijk",
			status: "pending",
			library: { kind: "film", title: "Example", year: 2020 },
		};
		const series = {
			youtube_id: "https://www.youtube.com/playlist?list=PL1234567890123456",
			status: "pending",
			library: { kind: "series", season: 2 },
		};
		for (const youtube_id of [
			"yt_series_PL1234567890123456",
			"yt_film_abcdefghijk",
			"yt_episode_PL1234567890123456_abcdefghijk",
			"yt_films_holder",
		]) {
			const response = await post([{ youtube_id, status: "pending" }]);
			expect(response.status).toBe(400);
			expect(await response.text()).toContain("original YouTube link");
		}
		expect((await post([film, series])).status).toBe(400);
		expect((await post([{ ...film, library: series.library }])).status).toBe(400);
		expect((await post([{ ...film, library: { kind: "film", year: -1 } }])).status).toBe(400);
		for (const item of [film, series]) expect((await post([item])).status).toBe(200);
		expect(h.enqueued).toMatchObject(
			[film, series].map((item) => ({
				name: "extract_download",
				data: { youtube_ids: item.youtube_id, library: item.library },
			})),
		);
	});
	it("reports the stored library names on re-add", async () => {
		await addRow(h.database, "yt_film_abcdefghijk", "pending");
		await h.database.rows(
			sql`INSERT INTO channel(id,source,kind,name,active,subscribed,last_refresh,overrides,metadata,subscription_schedule,check_generation,check_policy) VALUES ('yt_series_PLabc','youtube','series','Original',true,false,0,'{}','{}','{}',0,'inherit')`,
		);
		for (const [kind, youtube_id, expected] of [
			["series", "https://www.youtube.com/playlist?list=PLabc", "Original”. The name and season were kept"],
			["film", "https://youtu.be/abcdefghijk", "Title yt_film_abcdefghijk”. The name and year were kept"],
		] as const) {
			const response = await h.request("/api/download/", {
				method: "POST",
				body: JSON.stringify({ data: [{ youtube_id, status: "pending", library: { kind, title: "Changed" } }] }),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ library_message: expect.stringContaining(expected) });
		}
	});
	it("adds pending IDs as one extraction task with the query flags", async () => {
		const response = await h.request("/api/download/?autostart=true&flat=1", {
			method: "POST",
			body: JSON.stringify({
				data: [
					{ youtube_id: "aaaaaaaaaaa", status: "pending" },
					{ youtube_id: "bbbbbbbbbbb", status: "ignore-force" },
					{ youtube_id: "ccccccccccc", status: "pending" },
				],
			}),
		});
		expect(await response.json()).toEqual({
			message: "add to queue task started",
			task_id: "task-1",
			status: "PENDING",
		});
		expect(h.enqueued).toEqual([
			{
				name: "extract_download",
				data: { youtube_ids: "aaaaaaaaaaa ccccccccccc", auto_start: true, flat: true, force: false },
			},
		]);
	});

	it("deletes rows with their queue entries", async () => {
		await addRow(h.database, "aaaaaaaaaaa", "pending");
		await addRow(h.database, "bbbbbbbbbbb", "ignore");
		await runtimeQueue(h.database, PENDING_QUEUE).add("aaaaaaaaaaa");
		expect((await h.request("/api/download/?filter=pending", { method: "DELETE" })).status).toBe(204);
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual([]);
		expect((await h.request("/api/download/bbbbbbbbbbb/", { method: "DELETE" })).status).toBe(204);
		expect((await h.request("/api/download/bbbbbbbbbbb/")).status).toBe(404);
	});

	it("lists a channel's ignored rows of one reason, none being a person's decision", async () => {
		await addRow(h.database, "aaaaaaaaaaa", "ignore", { ignore_reason: "rolling_window" });
		await addRow(h.database, "bbbbbbbbbbb", "ignore", { ignore_reason: "title_filter" });
		await addRow(h.database, "ccccccccccc", "ignore");
		await addRow(h.database, "ddddddddddd", "pending");
		const ids = async (query: string) =>
			((await (await h.request(`/api/download/?${query}`)).json()) as List).data.map((item) => item.youtube_id);
		expect(await ids(`filter=ignore&channel=${CH}&ignore_reason=rolling_window`)).toEqual(["aaaaaaaaaaa"]);
		expect(await ids(`filter=ignore&channel=${CH}&ignore_reason=none`)).toEqual(["ccccccccccc"]);
		expect(await ids("filter=ignore&ignore_reason=members_only")).toEqual([]);
		const wrong = await h.request("/api/download/?ignore_reason=mystery");
		expect(wrong.status).toBe(400);
		expect(await wrong.json()).toEqual({ ignore_reason: ['"mystery" is not a valid choice.'] });
	});

	it("ignores a pending video of a channel that is not indexed, lists it and brings it back", async () => {
		// The harness indexes no channel: CH has no channel row, as for a video queued by URL.
		await addRow(h.database, "aaaaaaaaaaa", "pending");
		await runtimeQueue(h.database, PENDING_QUEUE).add("aaaaaaaaaaa");
		const ignore = await h.request("/api/download/aaaaaaaaaaa/", {
			method: "POST",
			body: JSON.stringify({ status: "ignore" }),
		});
		expect(ignore.status).toBe(200);
		expect(await (await h.request("/api/download/ignored/")).json()).toEqual({
			total: 1,
			reasons: { rolling_window: 0, members_only: 0, title_filter: 0, global_title_filter: 0, none: 1 },
		});
		const listed = (await (
			await h.request(`/api/download/?filter=ignore&channel=${CH}&ignore_reason=none`)
		).json()) as List;
		expect(listed.data.map((item) => item.youtube_id)).toEqual(["aaaaaaaaaaa"]);
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual([]);

		const back = await h.request("/api/download/aaaaaaaaaaa/", {
			method: "POST",
			body: JSON.stringify({ status: "pending" }),
		});
		expect(back.status).toBe(200);
		expect((await row(h.database, "aaaaaaaaaaa"))?.status).toBe("pending");
		expect(await runtimeQueue(h.database, PENDING_QUEUE).getAll()).toEqual(["aaaaaaaaaaa"]);
		expect(((await (await h.request("/api/download/ignored/")).json()) as { total: number }).total).toBe(0);
	});

	it("selects rows without a channel ID only when asked for the unknown channel", async () => {
		// A members-only lookup without channel metadata stores an empty channel ID.
		await h.database.db.insert(download).values({
			id: "uuuuuuuuuuu",
			channelId: "",
			title: "Unknown",
			status: "ignore",
			videoType: "videos",
			timestamp: 1,
			metadata: {
				channel_name: "",
				channel_indexed: false,
				duration: "0:00",
				published: null,
				vid_thumb_url: null,
				ignore_reason: "members_only",
			},
		});
		await addRow(h.database, "aaaaaaaaaaa", "ignore");
		const ids = async (query: string) =>
			((await (await h.request(`/api/download/?${query}`)).json()) as List).data.map((item) => item.youtube_id);
		expect(await ids("filter=ignore&channel_unknown=true")).toEqual(["uuuuuuuuuuu"]);
		// An empty channel parameter reads as absent, as in Django.
		expect(await ids("filter=ignore&channel=")).toEqual(["aaaaaaaaaaa", "uuuuuuuuuuu"]);
		// A channel ID and channel_unknown contradict each other: both endpoints refuse instead of reading them differently.
		for (const path of ["/api/download/?filter=ignore&", "/api/download/ignored/?"])
			expect((await h.request(`${path}channel=UCa&channel_unknown=true`)).status).toBe(400);
		expect(await (await h.request("/api/download/ignored/?channel_unknown=true")).json()).toEqual({
			total: 1,
			reasons: { rolling_window: 0, members_only: 1, title_filter: 0, global_title_filter: 0, none: 0 },
		});
	});

	it("counts ignored rows by reason, of all channels or of one, for administrators only", async () => {
		const other = `UC${"b".repeat(22)}`;
		await h.database.db.insert(channel).values({
			id: CH,
			name: "Alpha renamed",
			description: "",
			active: true,
			subscribed: false,
			lastRefresh: 0,
			overrides: {},
			metadata: {},
			subscriptionSchedule: {},
			checkGeneration: 0,
			checkPolicy: "inherit",
		});
		try {
			await addRow(h.database, "aaaaaaaaaaa", "ignore", { ignore_reason: "rolling_window" });
			await addRow(h.database, "bbbbbbbbbbb", "ignore", { ignore_reason: "members_only" });
			await addRow(h.database, "ccccccccccc", "ignore");
			await addRow(h.database, "ddddddddddd", "pending");
			// A channel that is not indexed: its name comes from what the row stored.
			await h.database.db.insert(download).values({
				id: "eeeeeeeeeee",
				channelId: other,
				title: "Other",
				status: "ignore",
				videoType: "videos",
				timestamp: 1,
				metadata: { channel_name: "Bravo", ignore_reason: "title_filter" },
			});
			expect(await (await h.request("/api/download/ignored/")).json()).toEqual({
				total: 4,
				reasons: { rolling_window: 1, members_only: 1, title_filter: 1, global_title_filter: 0, none: 1 },
			});
			expect(await (await h.request(`/api/download/ignored/?channel=${other}`)).json()).toEqual({
				total: 1,
				reasons: { rolling_window: 0, members_only: 0, title_filter: 1, global_title_filter: 0, none: 0 },
			});
			expect((await h.request("/api/download/ignored/?filter=ignore")).status).toBe(400);
			expect((await h.request("/api/download/ignored/", { as: "viewer" })).status).toBe(403);
			expect((await h.request("/api/download/ignored/", { method: "POST" })).status).toBe(405);
		} finally {
			await h.database.db.delete(channel);
		}
	});

	it("pages a reason's group past the result window to its last row, and keeps the window elsewhere", async () => {
		await h.database.rows(sql`
			INSERT INTO download (id, channel_id, title, status, video_type, timestamp, metadata)
			SELECT 'w' || lpad(i::text, 5, '0'), ${CH}, 'Window ' || i, 'ignore', 'videos', i,
				'{"channel_name":"Alpha","channel_indexed":true,"duration":"1:00","published":null,"vid_thumb_url":null,"ignore_reason":"rolling_window"}'::jsonb
			FROM generate_series(1, 10001) AS i
		`);
		const group = "/api/download/?filter=ignore&ignore_reason=rolling_window";
		const first = (await (await h.request(group)).json()) as List & {
			paginate: { page_size: number; last_page: number; max_hits: boolean };
		};
		expect(first.paginate).toMatchObject({ total_hits: 10001, max_hits: false });
		const size = first.paginate.page_size;
		expect(size).toBeLessThanOrEqual(100);
		const pages = Math.ceil(10001 / size);
		expect(first.paginate.last_page).toBe(pages);
		const last = (await (await h.request(`${group}&page=${pages}`)).json()) as List;
		expect(last.data.at(-1)?.youtube_id).toBe("w10001");
		expect(last.data).toHaveLength(10001 - (pages - 1) * size);
		expect((await h.request(`${group}&page=${pages + 1}`)).status).toBe(200);
		// Django's lists still end at 10000 results.
		const whole = (await (await h.request("/api/download/?filter=ignore")).json()) as typeof first;
		expect(whole.paginate).toMatchObject({ total_hits: 10000, max_hits: true });
		expect((await h.request(`/api/download/?filter=ignore&page=${Math.floor(10000 / size) + 1}`)).status).toBe(400);
		// A reason on another status is no reason's group: the pending queue keeps the window as well.
		await h.database.rows(sql`UPDATE download SET status = 'pending', metadata = metadata - 'ignore_reason'`);
		const pending = "/api/download/?filter=pending&ignore_reason=none";
		expect(((await (await h.request(pending)).json()) as typeof first).paginate).toMatchObject({
			total_hits: 10000,
			max_hits: true,
		});
		expect((await h.request(`${pending}&page=${Math.floor(10000 / size) + 1}`)).status).toBe(400);
		expect((await h.request(`/api/download/?ignore_reason=none&page=${Math.floor(10000 / size) + 1}`)).status).toBe(
			400,
		);
	});

	it("names and links a listed row by its channel as it is now, not as the row stored it", async () => {
		// Ignored while the channel was not indexed, under the name of that time.
		await addRow(h.database, "aaaaaaaaaaa", "ignore", { channel_indexed: false, channel_name: "Old name" });
		const listed = async () =>
			((await (await h.request("/api/download/?filter=ignore")).json()) as List).data.map((item) => [
				item.channel_name,
				item.channel_indexed,
			]);
		expect(await listed()).toEqual([["Old name", false]]);
		await h.database.db.insert(channel).values({
			id: CH,
			name: "Indexed since",
			description: "",
			active: true,
			subscribed: false,
			lastRefresh: 0,
			overrides: {},
			metadata: {},
			subscriptionSchedule: {},
			checkGeneration: 0,
			checkPolicy: "inherit",
		});
		try {
			expect(await listed()).toEqual([["Indexed since", true]]);
			// The stored row is left as it was.
			expect((await row(h.database, "aaaaaaaaaaa"))?.metadata).toMatchObject({
				channel_indexed: false,
				channel_name: "Old name",
			});
		} finally {
			await h.database.db.delete(channel);
		}
		// A row that says indexed while its channel is gone has no page to link to.
		await h.database.rows(
			sql`UPDATE download SET metadata = metadata || '{"channel_indexed": true}' WHERE id = 'aaaaaaaaaaa'`,
		);
		expect(await listed()).toEqual([["Old name", false]]);
	});

	it("searches ignored rows by title, and across channels by channel name, in the list and the counts alike", async () => {
		const other = `UC${"b".repeat(22)}`;
		await h.database.db.insert(channel).values({
			id: CH,
			name: "Indexed 100% name",
			description: "",
			active: true,
			subscribed: false,
			lastRefresh: 0,
			overrides: {},
			metadata: {},
			subscriptionSchedule: {},
			checkGeneration: 0,
			checkPolicy: "inherit",
		});
		try {
			await addRow(h.database, "aaaaaaaaaaa", "ignore", { ignore_reason: "global_title_filter" });
			await addRow(h.database, "bbbbbbbbbbb", "ignore", { ignore_reason: "title_filter" });
			await addRow(h.database, "ccccccccccc", "pending");
			await h.database.db.insert(download).values({
				id: "eeeeeeeeeee",
				channelId: other,
				title: "LIVE: 100_ percent",
				status: "ignore",
				videoType: "videos",
				timestamp: 1,
				metadata: {
					channel_name: "Bravo",
					channel_indexed: false,
					duration: "1:00",
					published: null,
					vid_thumb_url: null,
					ignore_reason: "global_title_filter",
				},
			});
			const ids = async (query: string) =>
				((await (await h.request(`/api/download/?filter=ignore&${query}`)).json()) as List).data.map(
					(item) => item.youtube_id,
				);
			const counts = async (query: string) => {
				const summary = (await (await h.request(`/api/download/ignored/?${query}`)).json()) as IgnoredSummary;
				return [summary.total, summary.reasons.global_title_filter, summary.reasons.title_filter];
			};
			expect(await ids("ignore_reason=global_title_filter")).toEqual(["aaaaaaaaaaa", "eeeeeeeeeee"]);
			expect(await counts("")).toEqual([3, 2, 1]);
			// A title anywhere, case-insensitive.
			expect(await ids("search=live")).toEqual(["eeeeeeeeeee"]);
			expect(await ids("search=TITLE%20B")).toEqual(["bbbbbbbbbbb"]);
			expect(await counts("search=live")).toEqual([1, 1, 0]);
			// A channel's name: the indexed one, or the one the row stored.
			expect(await ids("search=indexed")).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
			expect(await ids("search=bravo&ignore_reason=global_title_filter")).toEqual(["eeeeeeeeeee"]);
			expect(await counts("search=indexed")).toEqual([2, 1, 1]);
			// The rows of the indexed channel stored "Alpha", its name before a rename: the list shows the current
			// name, so the old one finds nothing, in the list and in the counts.
			expect(await ids("search=alpha")).toEqual([]);
			expect(await counts("search=alpha")).toEqual([0, 0, 0]);
			await h.database.rows(sql`UPDATE channel SET name = 'Renamed 100% again' WHERE id = ${CH}`);
			expect(await ids("search=indexed")).toEqual([]);
			expect(await counts("search=indexed")).toEqual([0, 0, 0]);
			expect(await ids("search=renamed")).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
			expect(await counts("search=renamed")).toEqual([2, 1, 1]);
			const shown = ((await (await h.request("/api/download/?filter=ignore&search=renamed")).json()) as List).data;
			expect(shown.map((item) => item.channel_name)).toEqual(["Renamed 100% again", "Renamed 100% again"]);
			await h.database.rows(sql`UPDATE channel SET name = 'Indexed 100% name' WHERE id = ${CH}`);
			// Within one channel only titles count, so its name does not find all of it.
			expect(await ids(`search=indexed&channel=${CH}`)).toEqual([]);
			expect(await ids(`search=aaa&channel=${CH}`)).toEqual(["aaaaaaaaaaa"]);
			expect(await counts(`search=indexed&channel=${CH}`)).toEqual([0, 0, 0]);
			expect(await counts(`search=aaa&channel=${CH}`)).toEqual([1, 1, 0]);
			// LIKE wildcards are literal.
			expect(await ids("search=100%25")).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
			expect(await ids("search=100_")).toEqual(["eeeeeeeeeee"]);
			expect((await h.request("/api/download/?search=")).status).toBe(200);
			expect((await h.request("/api/download/?search=%20")).status).toBe(400);
		} finally {
			await h.database.db.delete(channel);
		}
	});
});
