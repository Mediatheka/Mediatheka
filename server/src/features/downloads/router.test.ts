import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, download } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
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
	const database = await createPgliteDatabase();
	await migrateAtStartup(database);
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
			reasons: { rolling_window: 0, members_only: 0, title_filter: 0, none: 1 },
			channels: [{ channel_id: CH, channel_name: "Alpha", channel_indexed: false, count: 1 }],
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
			reasons: { rolling_window: 0, members_only: 1, title_filter: 0, none: 0 },
			channels: [{ channel_id: "", channel_name: "", channel_indexed: false, count: 1 }],
		});
	});

	it("names a channel that is not indexed by any name its rows stored", async () => {
		const other = `UC${"c".repeat(22)}`;
		const values = (id: string, metadata: Record<string, unknown>) => ({
			id,
			channelId: other,
			title: id,
			status: "ignore",
			videoType: "videos",
			timestamp: 1,
			metadata,
		});
		// The unnamed row's reason group sorts first; the name of the other row still wins.
		await h.database.db
			.insert(download)
			.values([
				values("aaaaaaaaaaa", { ignore_reason: "members_only" }),
				values("bbbbbbbbbbb", { ignore_reason: "title_filter", channel_name: "Charlie" }),
			]);
		const summary = async () => ((await (await h.request("/api/download/ignored/")).json()) as IgnoredSummary).channels;
		expect(await summary()).toEqual([{ channel_id: other, channel_name: "Charlie", channel_indexed: false, count: 2 }]);
		await h.database.rows(sql`DELETE FROM download WHERE id = 'bbbbbbbbbbb'`);
		expect(await summary()).toEqual([{ channel_id: other, channel_name: other, channel_indexed: false, count: 1 }]);
	});

	it("counts ignored rows by reason and by channel, for administrators only", async () => {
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
				reasons: { rolling_window: 1, members_only: 1, title_filter: 1, none: 1 },
				channels: [
					{ channel_id: CH, channel_name: "Alpha renamed", channel_indexed: true, count: 3 },
					{ channel_id: other, channel_name: "Bravo", channel_indexed: false, count: 1 },
				],
			});
			expect(await (await h.request(`/api/download/ignored/?channel=${other}`)).json()).toEqual({
				total: 1,
				reasons: { rolling_window: 0, members_only: 0, title_filter: 1, none: 0 },
				channels: [{ channel_id: other, channel_name: "Bravo", channel_indexed: false, count: 1 }],
			});
			expect((await h.request("/api/download/ignored/?filter=ignore")).status).toBe(400);
			expect((await h.request("/api/download/ignored/", { as: "viewer" })).status).toBe(403);
			expect((await h.request("/api/download/ignored/", { method: "POST" })).status).toBe(405);
		} finally {
			await h.database.db.delete(channel);
		}
	});
});
