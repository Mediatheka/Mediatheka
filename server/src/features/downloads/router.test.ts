import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { download } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { PENDING_QUEUE } from "./service.ts";

// Ported from the queue_interact behaviour of backend/download: status changes by hand, their queue entries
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
});
