import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Executor } from "../../shared/db/client.ts";
import type { TaskName } from "../../shared/jobs/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { createBackups } from "./service.ts";

// Ported from django:appsettings/tests/test_backup_api_safety.py plus the views of appsettings/views.py; the
// contract cases in contract/cases/20-admin-reads.json and 60-mutations.json check the same answers against Django.

const NAME = "backup-20261026T120000Z-manual.dump";
const BODY = Buffer.concat([Buffer.from("PGDMP-native"), Buffer.alloc(600_000, 7)]);
// Django's 404 page for a path no URL pattern matches (contract case backup-download-traversal).
const NOT_FOUND_PAGE = "5547992afdadb59737c5c0feb1a35dff294cd27145bf290c031737ecf8a2577d";

let root: string;
let backupDir: string;
let started: [TaskName, unknown][];

const noDatabase: Executor = {
	get db(): never {
		throw new Error("the routes never query the database");
	},
	rows: async () => {
		throw new Error("the routes never query the database");
	},
};

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "backup-routes-"));
	backupDir = join(root, "backup");
	await mkdir(backupDir);
	await writeFile(join(backupDir, NAME), BODY);
	started = [];
});

afterEach(() => rm(root, { recursive: true, force: true }));

function request(user: string, method: string, path: string) {
	const authenticate: Authenticate = async () =>
		user === "admin"
			? { userId: 1, isAdmin: true }
			: user === "viewer"
				? { userId: 2, isAdmin: false }
				: { failure: "missing" };
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		backups: {
			backups: createBackups({
				cacheDir: root,
				database: noDatabase,
				postgres: {
					POSTGRES_HOST: "localhost",
					POSTGRES_PORT: 5432,
					POSTGRES_DB: "youtube_archivar",
					POSTGRES_USER: "app",
					POSTGRES_PASSWORD: "unused",
				},
				subprocessEnv: {},
			}),
			queue: {
				enqueue: async (name, data) => {
					started.push([name, data]);
					return "4f0c2f8e-0d55-4c43-9d84-4a8f0e3f8d11";
				},
			},
		},
	});
	return app.request(path, { method });
}

const FORBIDDEN = { detail: "You do not have permission to perform this action." };
const LIST = "/api/appsettings/backup/";
const DETAIL = `${LIST}${NAME}/`;
const DOWNLOAD = `${DETAIL}download/`;

describe("access", () => {
	it.each([
		["GET", LIST],
		["POST", LIST],
		["GET", DETAIL],
		["POST", DETAIL],
		["DELETE", DETAIL],
		["GET", DOWNLOAD],
	])("refuses %s %s to accounts that are no administrators", async (method, path) => {
		const viewer = await request("viewer", method, path);
		expect(viewer.status).toBe(403);
		expect(await viewer.json()).toEqual(FORBIDDEN);
		const anonymous = await request("anonymous", method, path);
		expect(anonymous.status).toBe(403);
		expect(await anonymous.json()).toEqual({ detail: "Authentication credentials were not provided." });
		expect(started).toEqual([]);
		expect(await readdir(backupDir)).toEqual([NAME]);
	});

	it("refuses HEAD of a download before looking for the file", async () => {
		const response = await request("viewer", "HEAD", `${LIST}missing.dump/download/`);
		expect(response.status).toBe(403);
		expect(response.headers.get("content-type")).toMatch(/^application\/json/);
		expect(await response.text()).toBe("");
	});
});

describe("files", () => {
	it("lists and reads backups as BackupFileSerializer", async () => {
		const file = {
			filename: NAME,
			file_path: join(backupDir, NAME),
			file_size: BODY.length,
			timestamp: "20261026T120000Z",
			reason: "manual",
		};
		expect(await (await request("admin", "GET", LIST)).json()).toEqual([file]);
		expect(await (await request("admin", "GET", DETAIL)).json()).toEqual(file);
		const missing = await request("admin", "GET", `${LIST}missing.dump/`);
		expect(missing.status).toBe(404);
		expect(await missing.json()).toEqual({ error: "file not found" });
	});

	it("streams the download as an attachment, and HEAD answers its headers without the body", async () => {
		const head = await request("admin", "HEAD", DOWNLOAD);
		expect(head.status).toBe(200);
		expect(Object.fromEntries(head.headers)).toMatchObject({
			"content-type": "application/octet-stream",
			"content-length": String(BODY.length),
			"content-disposition": `attachment; filename="${NAME}"`,
		});
		expect(await head.text()).toBe("");
		const download = await request("admin", "GET", DOWNLOAD);
		expect(download.status).toBe(200);
		expect(download.headers.get("content-disposition")).toBe(`attachment; filename="${NAME}"`);
		expect(Buffer.from(await download.arrayBuffer()).equals(BODY)).toBe(true);
	});

	it.each(["missing.dump", "backup-20200101.zip", ".hidden.dump", "backup-20261026T120000Z-manual.dump.tmp"])(
		"answers 404 for %s",
		async (name) => {
			for (const method of ["GET", "HEAD"]) {
				const response = await request("admin", method, `${LIST}${name}/download/`);
				expect(response.status).toBe(404);
				expect(response.headers.get("content-type")).toMatch(/^application\/json/);
			}
		},
	);

	it("answers an encoded slash in the name with Django's 404 page before authentication", async () => {
		await writeFile(join(root, "secret.dump"), "PGDMP-secret");
		for (const user of ["admin", "anonymous"]) {
			for (const path of [`${LIST}..%2Fsecret.dump/download/`, `${LIST}..%2Fsecret.dump/`]) {
				const response = await request(user, "GET", path);
				expect(response.status).toBe(404);
				expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
				const page = Buffer.from(await response.arrayBuffer());
				expect(createHash("sha256").update(page).digest("hex")).toBe(NOT_FOUND_PAGE);
			}
		}
		const deleted = await request("admin", "DELETE", `${LIST}..%2Fsecret.dump/`);
		expect(deleted.status).toBe(404);
	});

	it("deletes a backup once", async () => {
		const deleted = await request("admin", "DELETE", DETAIL);
		expect(deleted.status).toBe(204);
		expect(await deleted.text()).toBe("");
		expect(await readdir(backupDir)).toEqual([]);
		const again = await request("admin", "DELETE", DETAIL);
		expect(again.status).toBe(404);
		expect(await again.json()).toEqual({ error: "file not found" });
	});
});

describe("tasks", () => {
	it("starts run_backup without arguments", async () => {
		const response = await request("admin", "POST", LIST);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			message: "backup task started",
			task_id: "4f0c2f8e-0d55-4c43-9d84-4a8f0e3f8d11",
		});
		expect(started).toEqual([["run_backup", {}]]);
	});

	it("refuses the web restore with the offline procedure and changes nothing", async () => {
		for (const name of [NAME, "missing.dump", "legacy.zip"]) {
			const response = await request("admin", "POST", `${LIST}${name}/`);
			expect(response.status).toBe(409);
			expect(((await response.json()) as { error: string }).error).toMatch(
				/^Online restore is disabled\. .*bun src\/index\.ts restore .*--quiesced/,
			);
		}
		expect(started).toEqual([]);
		expect(await readdir(backupDir)).toEqual([NAME]);
	});

	it.each([
		["PUT", LIST, "GET, POST, HEAD, OPTIONS"],
		["PATCH", DETAIL, "GET, POST, DELETE, HEAD, OPTIONS"],
		["POST", DOWNLOAD, "GET, HEAD, OPTIONS"],
	])("answers %s %s with 405 after the permission check", async (method, path, allow) => {
		const response = await request("admin", method, path);
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe(allow);
		expect(await response.json()).toEqual({ detail: `Method "${method}" not allowed.` });
		expect((await request("viewer", method, path)).status).toBe(403);
	});
});
