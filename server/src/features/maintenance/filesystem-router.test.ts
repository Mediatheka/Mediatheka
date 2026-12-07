import { describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { TaskName } from "../../shared/jobs/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";

// appsettings/views.py RescanFileSystem and ManualImportView; contract/cases/60-mutations.json checks the refusals
// against Django.

function app(started: [TaskName, unknown][]) {
	const authenticate: Authenticate = async (c) => {
		const user = c.req.header("x-test-user");
		if (user === "admin") return { userId: 1, isAdmin: true };
		if (user === "viewer") return { userId: 2, isAdmin: false };
		return { failure: "missing" };
	};
	return createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		filesystem: {
			queue: {
				enqueue: async (name, data) => {
					started.push([name, data]);
					return "task-1";
				},
			},
		},
	});
}

function post(started: [TaskName, unknown][], path: string, user: string, body?: string, type = "application/json") {
	return app(started).request(path, {
		method: "POST",
		headers: { "x-test-user": user, ...(body === undefined ? {} : { "Content-Type": type }) },
		body,
	});
}

describe.each([
	["/api/appsettings/rescan-filesystem/", "rescan_filesystem"],
	["/api/appsettings/manual-import/", "manual_import"],
])("%s", (path, task) => {
	it("starts the task with ignore_error and answers its ID", async () => {
		const started: [TaskName, unknown][] = [];
		const response = await post(started, path, "admin", JSON.stringify({ ignore_error: "true" }));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ task_id: "task-1", status: "PENDING" });
		expect(started).toEqual([[task, { ignore_error: true }]]);
	});

	it("validates the body as DRF does", async () => {
		const started: [TaskName, unknown][] = [];
		const missing = await post(started, path, "admin");
		expect([missing.status, await missing.json()]).toEqual([400, { ignore_error: ["This field is required."] }]);
		const invalid = await post(started, path, "admin", JSON.stringify({ ignore_error: "maybe" }));
		expect([invalid.status, await invalid.json()]).toEqual([400, { ignore_error: ["Must be a valid boolean."] }]);
		const list = await post(started, path, "admin", "[]");
		expect([list.status, await list.json()]).toEqual([
			400,
			{ non_field_errors: ["Invalid data. Expected a dictionary, but got list."] },
		]);
		const form = await post(started, path, "admin", "other=1", "application/x-www-form-urlencoded");
		expect(form.status).toBe(200);
		expect(started).toEqual([[task, { ignore_error: false }]]);
	});

	it("is for admins only and answers other methods with 405", async () => {
		const started: [TaskName, unknown][] = [];
		const viewer = await post(started, path, "viewer", "{}");
		expect([viewer.status, await viewer.json()]).toEqual([
			403,
			{ detail: "You do not have permission to perform this action." },
		]);
		const anonymous = await post(started, path, "nobody", "{}");
		expect([anonymous.status, await anonymous.json()]).toEqual([
			403,
			{ detail: "Authentication credentials were not provided." },
		]);
		const get = await app(started).request(path, { headers: { "x-test-user": "admin" } });
		expect([get.status, get.headers.get("Allow")]).toEqual([405, "POST, OPTIONS"]);
		expect(started).toEqual([]);
	});
});
