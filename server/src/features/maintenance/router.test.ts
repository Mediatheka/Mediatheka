import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import { createPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { createBoss, createTaskQueue, ensureQueues, type TaskQueue } from "../../shared/jobs/index.ts";
import { readJobs } from "../../shared/jobs/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { setText } from "../../shared/runtime/messages.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import { queueRefresh, REINDEX_QUEUES } from "./refresh.ts";
import { CH, VID } from "./testing.ts";

// /api/refresh/ (common/views.py RefreshView) and test_refresh_api_only_queues_channels_and_playlists.

const PL = `PL${"a".repeat(20)}`;
const URL_ = "/api/refresh/";

let database: PgliteDatabase;
let boss: PgBoss;
let queue: TaskQueue;

const users = new Map([
	["admin", { userId: 1, isAdmin: true }],
	["viewer", { userId: 2, isAdmin: false }],
]);

function request(method: string, path: string, init: { user?: string; body?: unknown; form?: string } = {}) {
	const authenticate: Authenticate = async (c) => users.get(c.req.header("x-user") ?? "") ?? { failure: "missing" };
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		refresh: { database, enqueue: queue.enqueue },
	});
	const headers: Record<string, string> = { "x-user": init.user ?? "admin" };
	let body: string | undefined;
	if (init.form !== undefined) {
		headers["Content-Type"] = "application/x-www-form-urlencoded";
		body = init.form;
	} else if (init.body !== undefined) {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(init.body);
	}
	return app.request(path, { method, headers, body });
}

async function json(response: Response, status = 200) {
	const text = await response.text();
	expect(response.status, text).toBe(status);
	return JSON.parse(text);
}

const queuedData = async () =>
	(await readJobs(database, "check_reindex")).map((job) => (job.data as { data: unknown }).data);

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	boss = createBoss({ db: fromPglite(database.client), backend: "pglite" }, { role: "web" });
	await boss.start();
	await ensureQueues(boss, TASK_JOBS.keys());
	queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
});

afterEach(async () => {
	await boss.stop({ graceful: false });
	await database.close();
});

describe("GET", () => {
	it("reports an empty queue in Django's field order", async () => {
		const response = await request("GET", URL_);
		expect(await response.clone().text()).toBe(
			'{"id":null,"state":"empty","total_queued":0,"queue_type":"all","queue_position":null}',
		);
		await json(response);
	});

	it("reports the queues and the position of one item", async () => {
		await queueRefresh(database, { channel: [CH, `UC${"b".repeat(22)}`], playlist: [PL] });
		expect(await json(await request("GET", URL_))).toEqual({
			id: null,
			state: "running",
			total_queued: 3,
			queue_type: "all",
			queue_position: null,
		});
		expect(await json(await request("GET", `${URL_}?type=channel`))).toMatchObject({
			total_queued: 2,
			queue_type: "channel",
			state: "running",
		});
		expect(await json(await request("GET", `${URL_}?type=channel&id=UC${"b".repeat(22)}`))).toEqual({
			id: `UC${"b".repeat(22)}`,
			state: "in_queue",
			total_queued: 2,
			queue_type: "channel",
			queue_position: 1,
		});
		expect(await json(await request("GET", `${URL_}?type=playlist&id=PLnone`))).toMatchObject({
			state: "not_in_queue",
			queue_position: null,
		});
		await runtimeQueue(database, REINDEX_QUEUES.channel).getNext();
		await setText(database, `${REINDEX_QUEUES.channel}:active`, CH, 300);
		expect(await json(await request("GET", `${URL_}?type=channel&id=${CH}`))).toMatchObject({
			state: "processing",
			queue_position: null,
		});
	});

	it("rejects an ID without a kind and unknown kinds", async () => {
		expect(await json(await request("GET", `${URL_}?id=${CH}`), 400)).toEqual({
			error: "specified id also needs type",
		});
		expect(await json(await request("GET", `${URL_}?type=video`), 400)).toEqual({
			type: ['"video" is not a valid choice.'],
		});
	});

	it("is for administrators only", async () => {
		expect(await json(await request("GET", URL_, { user: "viewer" }), 403)).toEqual({
			detail: "You do not have permission to perform this action.",
		});
		expect(await json(await request("POST", URL_, { user: "viewer", body: { video: [VID] } }), 403)).toEqual({
			detail: "You do not have permission to perform this action.",
		});
	});
});

describe("POST", () => {
	it("only queues channels and playlists", async () => {
		expect(await json(await request("POST", URL_, { body: { video: [VID] } }), 400)).toEqual({
			video: ["Video refresh was retired."],
		});
		expect(await json(await request("POST", `${URL_}?extract_videos=true`, { body: { channel: [CH] } }), 400)).toEqual({
			error: "Video refresh was retired.",
		});
		expect(await json(await request("POST", URL_, { body: { nonsense: [VID] } }), 400)).toEqual({
			non_field_errors: ["Supply channel or playlist IDs."],
		});
		expect(await queuedData()).toEqual([]);

		const started = await json(await request("POST", URL_, { body: { channel: [CH], playlist: [PL] } }));
		expect(started).toMatchObject({ message: "refresh task started", status: "PENDING" });
		expect(typeof started.task_id).toBe("string");
		expect(await queuedData()).toEqual([{ data: { channel: [CH], playlist: [PL] } }]);
	});

	it("validates the ID lists as DRF does", async () => {
		expect(await json(await request("POST", URL_, { body: { channel: [] } }), 400)).toEqual({
			channel: ["This list may not be empty."],
		});
		expect(await json(await request("POST", URL_, { body: { channel: CH, playlist: null } }), 400)).toEqual({
			channel: ['Expected a list of items but got type "str".'],
			playlist: ["This field may not be null."],
		});
		expect(await json(await request("POST", URL_, { body: { channel: [CH, " ", null, {}] } }), 400)).toEqual({
			channel: {
				1: ["This field may not be blank."],
				2: ["This field may not be null."],
				3: ["Not a valid string."],
			},
		});
		expect(await json(await request("POST", URL_, { body: [CH] }), 400)).toEqual({
			non_field_errors: ["Invalid data. Expected a dictionary, but got list."],
		});
	});

	it("reads repeated form fields as lists", async () => {
		await json(await request("POST", URL_, { form: `channel=${CH}&channel=UCother&playlist=${PL}` }));
		expect(await queuedData()).toEqual([{ data: { channel: [CH, "UCother"], playlist: [PL] } }]);
	});

	it("answers other methods with 405", async () => {
		const response = await request("DELETE", URL_);
		expect(await json(response, 405)).toEqual({ detail: 'Method "DELETE" not allowed.' });
		expect(response.headers.get("Allow")).toBe("GET, POST, HEAD, OPTIONS");
	});
});
