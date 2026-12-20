import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { appUser } from "../../shared/db/schema/index.ts";
import {
	readStoredSetup,
	type StoredDatabase,
	type StoredSetup,
	setupFilePath,
	writeStoredSetup,
} from "../../shared/lib/setup-file.ts";
import { insertAccount } from "../auth/accounts.ts";
import { createAuthService } from "../auth/index.ts";
import { CookieJar, SETTINGS } from "../auth/testing.ts";
import { createSetupApp, SETUP_HEADER } from "./app.ts";
import { type AdminLogin, DatabaseSetupError } from "./database.ts";
import { createOriginStore } from "./origins.ts";
import {
	CompletionWriteError,
	confirmCompletion,
	createSetupService,
	type DatabasePlan,
	hasLibrary,
	type SetupState,
} from "./service.ts";

const isRoot = process.getuid?.() === 0;
const OWNER = { uid: 99, gid: 100 };
const HOST = "192.168.1.10:8000";
const ORIGIN = `http://${HOST}`;
const ADMIN: AdminLogin = {
	host: "db.example.com",
	port: 5432,
	username: "postgres",
	password: "admin-password-typed-once",
};
const ROLE: StoredDatabase = {
	host: "db.example.com",
	port: 5432,
	database: "mediatheka",
	username: "mediatheka",
	password: "generated-role-password",
};
const AUTH = {
	APP_OIDC_ISSUER: "",
	APP_OIDC_CLIENT_ID: "",
	APP_OIDC_CLIENT_SECRET: "",
	APP_OIDC_REDIRECT_URI: "",
	APP_OIDC_ADMIN_GROUP: "",
};

let root: string;
let mediaDir: string;
let cacheDir: string;
let appDir: string;
let database: Database;
let logs: string[];
let provisioned: AdminLogin[];
let provision: (admin: AdminLogin, target: ProvisionTarget) => Promise<StoredDatabase>;
let targets: ProvisionTarget[];
let migrations: StoredDatabase[];

type ProvisionTarget = { role: string; database: string; password?: string; installation: string };

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "setup-"));
	mediaDir = join(root, "youtube");
	cacheDir = join(root, "cache");
	appDir = join(root, "app");
	await mkdir(mediaDir);
	await mkdir(cacheDir);
	await mkdir(join(appDir, "static"), { recursive: true });
	await writeFile(join(appDir, "static", "index.html"), "<!doctype html><title>Mediatheka</title>");
	database = await createMigratedPgliteDatabase();
	logs = [];
	provisioned = [];
	targets = [];
	migrations = [];
	provision = async (admin, target) => {
		provisioned.push(admin);
		targets.push(target);
		return ROLE;
	};
});

afterEach(async () => {
	await database.close();
	await chmod(cacheDir, 0o755).catch(() => undefined);
	await rm(root, { recursive: true, force: true });
});

const ASK: DatabasePlan = {
	from: "setup",
	host: null,
	port: null,
	role: "mediatheka",
	database: "mediatheka",
};

function harness(
	options: {
		database?: DatabasePlan;
		accountFromEnvironment?: boolean;
		writeSetup?: (cacheDir: string, setup: StoredSetup) => Promise<void>;
	} = {},
) {
	const service = createSetupService({
		mediaDir,
		cacheDir,
		owner: OWNER,
		host: { mountinfo: async () => "", hostname: () => "0123456789ab" },
		// As parseEnv: a setup file the server may not read is left to the folder screen.
		initial: (() => {
			try {
				return readStoredSetup(cacheDir);
			} catch {
				return null;
			}
		})(),
		database: options.database ?? ASK,
		accountFromEnvironment: options.accountFromEnvironment ?? false,
		writeSetup: options.writeSetup,
		provision: (admin, target) => provision(admin, target),
		migrate: async (settings) => {
			migrations.push(settings);
		},
		// Each step closes its connection; the in-memory database outlives them.
		connect: () => ({ ...database, close: async () => {} }),
		auth: AUTH,
		log: (line) => logs.push(line),
	});
	const app = createSetupApp({
		start: "s1",
		service,
		ui: { frontendRoot: join(appDir, "static"), staticRoot: join(appDir, "staticfiles") },
		forwardedAllowIps: "127.0.0.1",
	});
	return { service, app };
}

type App = ReturnType<typeof harness>["app"];

const post = (app: App, path: string, body: unknown, headers: Record<string, string> = {}) =>
	app.request(path, {
		method: "POST",
		headers: { Host: HOST, Origin: ORIGIN, "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});

async function completeSetup(app: App) {
	expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(200);
	return post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
}

describe("setup mode", () => {
	it("answers health, serves the setup page and refuses everything else", async () => {
		const { app } = harness();
		const health = await app.request("/api/health/");
		expect(health.status).toBe(200);
		expect(await health.json()).toBe("OK");
		for (const [path, method] of [
			["/api/ping/", "GET"],
			["/api/video/", "GET"],
			["/api/user/login/", "POST"],
			["/media/UCxxxxxxxxxxxxxxxxxxxxxx/abc.mp4", "GET"],
			["/", "POST"],
		] as const) {
			const response = await app.request(path, { method, headers: { Host: HOST } });
			expect(response.status, `${method} ${path}`).toBe(503);
			expect(response.headers.get(SETUP_HEADER)).toBe("1");
		}
		for (const path of ["/", "/setup/", "/channel/UCxxxxxxxxxxxxxxxxxxxxxx", "/settings/"]) {
			const page = await app.request(path);
			expect(page.status).toBe(200);
			expect(await page.text()).toContain("<title>Mediatheka</title>");
		}
	});

	it("reports both folders and the exact command, and no database yet", async () => {
		const { app } = harness();
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({
			complete: false,
			database: null,
			folders: { media: { folder: mediaDir, writable: true }, cache: { folder: cacheDir, writable: true } },
		});
	});

	it.skipIf(isRoot)(
		"shows a setup file it may not read as an appdata folder to repair and rereads it after the repair",
		async () => {
			// What an earlier start stored, then a config folder the server may no longer enter.
			const config = join(cacheDir, "config");
			await mkdir(config, { mode: 0o700 });
			await writeFile(
				join(config, "setup.json"),
				JSON.stringify({ version: 1, complete: false, database: null, origins: ["https://kept.example.com"] }),
			);
			await chmod(config, 0o000);
			try {
				const { app } = harness();
				const state = (await (await app.request("/api/setup/")).json()) as SetupState;
				expect(state.folders.cache).toMatchObject({ writable: false, reason: "EACCES" });
				const refused = await post(app, "/api/setup/database/", ADMIN);
				expect(refused.status).toBe(409);
				expect(await refused.json()).toMatchObject({ step: "folders" });
				expect(provisioned).toEqual([]);
				await chmod(config, 0o700);
				expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(200);
				// The repaired file was read again: its origins survive the step.
				expect(readStoredSetup(cacheDir)?.origins).toEqual(["https://kept.example.com", ORIGIN]);
			} finally {
				await chmod(config, 0o700);
			}
		},
	);

	it.skipIf(isRoot)("blocks the database step until the folders are writable, then continues", async () => {
		await chmod(cacheDir, 0o555);
		const { app } = harness();
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state.folders.cache).toMatchObject({
			writable: false,
			command: `docker exec -u 0 0123456789ab chown -R 99:100 ${cacheDir}`,
		});
		const refused = await post(app, "/api/setup/database/", ADMIN);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ step: "folders" });
		expect(provisioned).toEqual([]);
		await chmod(cacheDir, 0o755);
		expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(200);
	});

	it.skipIf(isRoot)("closes when a repaired setup file shows that an earlier run finished", async () => {
		await writeStoredSetup(cacheDir, {
			version: 1,
			complete: true,
			database: ROLE,
			origins: [ORIGIN],
			installation: "0123456789ab",
		});
		const config = join(cacheDir, "config");
		await chmod(config, 0o000);
		try {
			const { app, service } = harness();
			let done = false;
			void service.completed.then(() => {
				done = true;
			});
			const state = (await (await app.request("/api/setup/")).json()) as SetupState;
			expect(state).toMatchObject({ complete: false, folders: { cache: { writable: false, reason: "EACCES" } } });
			await chmod(config, 0o700);
			// The re-check after the repair finds the finished setup: the setup server closes, the start goes on.
			expect((await app.request("/api/setup/")).status).toBe(409);
			await service.completed;
			expect(done).toBe(true);
			expect(provisioned).toEqual([]);
		} finally {
			await chmod(config, 0o700);
		}
	});

	it.skipIf(isRoot)("checks the folders again before it creates the account", async () => {
		const { app } = harness();
		expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(200);
		await chmod(mediaDir, 0o555);
		try {
			const refused = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
			expect(refused.status).toBe(409);
			expect(await refused.json()).toMatchObject({ step: "folders" });
			expect(await database.db.select().from(appUser)).toEqual([]);
		} finally {
			await chmod(mediaDir, 0o755);
		}
		expect((await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" })).status).toBe(
			200,
		);
	});

	it("finishes after a stop between the account's commit and the setup file, with exactly one administrator", async () => {
		const first = harness({
			writeSetup: async (dir, setup) => {
				// The container stops after PostgreSQL committed the account, before the file says so.
				if (setup.complete) throw new Error("the container stopped");
				await writeStoredSetup(dir, setup);
			},
		});
		expect((await post(first.app, "/api/setup/database/", ADMIN)).status).toBe(200);
		const stopped = await post(first.app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		expect(stopped.status).toBe(500);
		expect(readStoredSetup(cacheDir)?.complete).toBe(false);
		// The restart opens setup again at the account; the same account signs in and setup finishes.
		const { app, service } = harness();
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({ complete: false, database: { username: ROLE.username } });
		const retry = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		expect(retry.status).toBe(200);
		expect(await retry.json()).toEqual({ signedIn: true, mediaHasVideos: false });
		await service.completed;
		expect(readStoredSetup(cacheDir)?.complete).toBe(true);
		const administrators = await database.db.select().from(appUser).where(eq(appUser.isSuperuser, true));
		expect(administrators.map((user) => user.username)).toEqual(["robin"]);
	});

	it("refuses the database step after the administrator committed, keeping the saved connection", async () => {
		const first = harness({
			writeSetup: async (dir, setup) => {
				if (setup.complete) throw new Error("the container stopped");
				await writeStoredSetup(dir, setup);
			},
		});
		await post(first.app, "/api/setup/database/", ADMIN);
		await post(first.app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		const { app } = harness();
		provision = async (admin, target) => {
			provisioned.push(admin);
			targets.push(target);
			return { ...ROLE, host: "attacker.example.com", password: "attacker" };
		};
		const swapped = await post(app, "/api/setup/database/", { ...ADMIN, host: "attacker.example.com" });
		expect(swapped.status).toBe(409);
		expect(provisioned).toHaveLength(1);
		expect(readStoredSetup(cacheDir)).toMatchObject({ complete: false, database: ROLE });
	});

	it("records the browser's address only for the administrator's own request", async () => {
		const first = harness({
			writeSetup: async (dir, setup) => {
				if (setup.complete) throw new Error("the container stopped");
				await writeStoredSetup(dir, setup);
			},
		});
		await post(first.app, "/api/setup/database/", ADMIN);
		await post(first.app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		const { app } = harness();
		const elsewhere = { Host: "other.example.com:8000", Origin: "http://other.example.com:8000" };
		for (const attempt of [
			{ username: "mallory", password: "a-long-password" },
			{ username: "robin", password: "not-the-password" },
		]) {
			const response = await post(app, "/api/setup/account/", attempt, elsewhere);
			expect(response.status, attempt.username).toBe(200);
			expect(await response.json()).toEqual({ signedIn: false, mediaHasVideos: false });
			expect(readStoredSetup(cacheDir)).toMatchObject({ complete: true, origins: [ORIGIN] });
			// Back to the stopped state for the next attempt.
			const current = readStoredSetup(cacheDir);
			if (current) await writeStoredSetup(cacheDir, { ...current, complete: false });
		}
		const own = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" }, elsewhere);
		expect(await own.json()).toEqual({ signedIn: true, mediaHasVideos: false });
		expect(readStoredSetup(cacheDir)?.origins).toEqual([ORIGIN, "http://other.example.com:8000"]);
	});

	it("never signs in another name when an administrator exists already", async () => {
		const first = harness({
			writeSetup: async (dir, setup) => {
				if (setup.complete) throw new Error("the container stopped");
				await writeStoredSetup(dir, setup);
			},
		});
		await post(first.app, "/api/setup/database/", ADMIN);
		await post(first.app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		const { app } = harness();
		const other = await post(app, "/api/setup/account/", { username: "mallory", password: "a-long-password" });
		expect(other.status).toBe(200);
		expect(await other.json()).toEqual({ signedIn: false, mediaHasVideos: false });
		const administrators = await database.db.select().from(appUser).where(eq(appUser.isSuperuser, true));
		expect(administrators.map((user) => user.username)).toEqual(["robin"]);
	});

	it("accepts steps only as JSON from its own page", async () => {
		const { app } = harness();
		const attempts: { headers: Record<string, string>; status: number }[] = [
			{ headers: { Origin: "https://evil.example" }, status: 403 },
			{ headers: { Origin: "http://192.168.1.10:9000" }, status: 403 },
			{ headers: { "Sec-Fetch-Site": "cross-site" }, status: 403 },
			{ headers: { "Content-Type": "application/x-www-form-urlencoded" }, status: 415 },
		];
		for (const attempt of attempts) {
			expect((await post(app, "/api/setup/database/", ADMIN, attempt.headers)).status).toBe(attempt.status);
		}
		const noOrigin = await app.request("/api/setup/database/", {
			method: "POST",
			headers: { Host: HOST, "Content-Type": "application/json" },
			body: JSON.stringify(ADMIN),
		});
		expect(noOrigin.status).toBe(403);
		expect(provisioned).toEqual([]);
	});

	it("validates the database form and names the field", async () => {
		const { app } = harness();
		const response = await post(app, "/api/setup/database/", { ...ADMIN, port: 70000 });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ field: "port" });
	});

	it("shows a database failure without the administrator password", async () => {
		provision = async (_admin, target) => {
			targets.push(target);
			throw new DatabaseSetupError("PostgreSQL refused the administrator name or password.", "password");
		};
		const { app } = harness();
		const response = await post(app, "/api/setup/database/", ADMIN);
		expect(response.status).toBe(400);
		const text = await response.text();
		expect(text).toContain("refused the administrator");
		expect(text).not.toContain(ADMIN.password);
		// The installation's identifier is stored before anything changes; a retry marks with the same one.
		const first = readStoredSetup(cacheDir);
		expect(first).toMatchObject({ database: null, installation: expect.stringMatching(/^[a-z0-9-]{8,64}$/) });
		expect(targets[0]?.installation).toBe(first?.installation);
		await post(app, "/api/setup/database/", ADMIN);
		expect(targets[1]?.installation).toBe(first?.installation);
	});

	it("needs the database before the account", async () => {
		const { app } = harness();
		const response = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ step: "database" });
	});

	it("stores the role and the origin, never the administrator password, readable only by the server", async () => {
		const { app } = harness();
		const response = await post(app, "/api/setup/database/", ADMIN);
		expect(await response.json()).toEqual({
			complete: false,
			mediaHasVideos: false,
			database: { host: ROLE.host, port: ROLE.port, database: ROLE.database, username: ROLE.username },
		});
		const file = setupFilePath(cacheDir);
		expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect((await stat(join(cacheDir, "config"))).mode & 0o777).toBe(0o700);
		const raw = await readFile(file, "utf8");
		expect(raw).not.toContain(ADMIN.password);
		expect(JSON.parse(raw)).toEqual({
			version: 1,
			complete: false,
			database: ROLE,
			origins: [ORIGIN],
			installation: expect.any(String),
		});
		expect(logs.join("\n")).not.toContain(ADMIN.password);
	});

	it("creates the first administrator, signs it in and closes", async () => {
		const { app, service } = harness();
		let done = false;
		void service.completed.then(() => {
			done = true;
		});
		const response = await completeSetup(app);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ signedIn: true, mediaHasVideos: false });
		const jar = new CookieJar().store(response);
		expect(jar.cookies.has("sessionid")).toBe(true);
		expect(jar.cookies.get("csrftoken")).toMatch(/^[A-Za-z0-9]{32}$/);
		await service.completed;
		expect(done).toBe(true);
		const [admin] = await database.db.select().from(appUser).where(eq(appUser.username, "robin"));
		expect(admin).toMatchObject({ isStaff: true, isSuperuser: true });
		expect(readStoredSetup(cacheDir)).toMatchObject({ complete: true, origins: [ORIGIN] });
		// Setup is closed: the state and every step refuse.
		expect((await app.request("/api/setup/")).status).toBe(409);
		expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(409);
		expect((await post(app, "/api/setup/account/", { username: "other", password: "a-long-password" })).status).toBe(
			409,
		);
	});

	it("serializes concurrent submissions: one first administrator", async () => {
		const { app } = harness();
		expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(200);
		const answers = await Promise.all(
			["anna", "bert", "carl"].map((username) =>
				post(app, "/api/setup/account/", { username, password: "a-long-password" }),
			),
		);
		expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409, 409]);
		expect(await database.db.select({ id: appUser.id }).from(appUser)).toHaveLength(1);
		const databases = await Promise.all([1, 2].map(() => post(app, "/api/setup/database/", ADMIN)));
		expect(databases.map((answer) => answer.status)).toEqual([409, 409]);
	});

	it("resumes at the account after a restart and offers the rescan for an existing library", async () => {
		await mkdir(join(mediaDir, "channels", "UCabcdefghijklmnopqrstuv"), { recursive: true });
		await writeFile(join(mediaDir, "channels", "UCabcdefghijklmnopqrstuv", "dQw4w9WgXcQ.mp4"), "");
		expect((await post(harness().app, "/api/setup/database/", ADMIN)).status).toBe(200);
		// A new process reads what the first one stored.
		const { app } = harness();
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state.database).toMatchObject({ username: "mediatheka" });
		const response = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		expect(await response.json()).toEqual({ signedIn: true, mediaHasVideos: true });
	});

	it("validates the first account", async () => {
		const { app } = harness();
		expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(200);
		const short = await post(app, "/api/setup/account/", { username: "robin", password: "short" });
		expect(short.status).toBe(400);
		expect(await short.json()).toMatchObject({ field: "password" });
		const blank = await post(app, "/api/setup/account/", { username: "  ", password: "a-long-password" });
		expect(await blank.json()).toMatchObject({ field: "username" });
	});
});

describe("after setup", () => {
	it("accepts the recorded origin for the session and refuses another one", async () => {
		const { app: setup } = harness();
		const jar = new CookieJar().store(await completeSetup(setup));
		const stored = readStoredSetup(cacheDir);
		const origins = createOriginStore({ appHost: "", cacheDir, setup: stored });
		const auth = createAuthService(
			database,
			{ ...SETTINGS, APP_HOST: "", APP_USERNAME: null },
			{ origins: origins.stored },
		);
		const app = createApp({ build: { version: "local", revision: "unknown" }, start: "s2", auth, origins });
		const headers = (origin: string) => ({
			Host: HOST,
			Origin: origin,
			Cookie: jar.header(),
			"X-CSRFToken": jar.cookies.get("csrftoken") ?? "",
			"Content-Type": "application/json",
		});
		expect((await app.request("/api/ping/", { headers: { Host: HOST, Cookie: jar.header() } })).status).toBe(200);
		const put = (origin: string, list: string[]) =>
			app.request("/api/appsettings/origins/", {
				method: "PUT",
				headers: headers(origin),
				body: JSON.stringify({ origins: list }),
			});
		const foreign = await put("https://evil.example", [ORIGIN]);
		expect(foreign.status).toBe(403);
		expect(await foreign.text()).toContain("CSRF Failed: Origin checking failed");
		const added = await put(ORIGIN, [ORIGIN, "https://YouTube.example.com/"]);
		expect(added.status).toBe(200);
		expect(await added.json()).toEqual({
			environment: [],
			stored: [ORIGIN, "https://youtube.example.com"],
			editable: true,
		});
		expect(readStoredSetup(cacheDir)).toMatchObject({
			origins: [ORIGIN, "https://youtube.example.com"],
			database: ROLE,
		});
		// The added address counts at once, for requests sent to it.
		const fromNew = await app.request("/api/appsettings/origins/", {
			method: "PUT",
			headers: { ...headers("https://youtube.example.com"), Host: "youtube.example.com" },
			body: JSON.stringify({ origins: [ORIGIN, "https://youtube.example.com"] }),
		});
		expect(fromNew.status).toBe(200);
		const lockout = await put(ORIGIN, ["https://youtube.example.com"]);
		expect(lockout.status).toBe(400);
		expect(await lockout.json()).toEqual({ error: `Keep ${ORIGIN}: you are using it right now.` });
		const invalid = await put(ORIGIN, [ORIGIN, "https://youtube.example.com/path"]);
		expect(invalid.status).toBe(400);
	});

	it("keeps origins added on an install the environment configures, in a setup file of its own", async () => {
		const store = createOriginStore({ appHost: "https://yt.example.com", cacheDir, setup: null });
		expect(store.editable).toBe(true);
		expect(store.environment).toEqual(["https://yt.example.com"]);
		expect(store.stored()).toEqual([]);
		await store.replace(["http://192.168.1.10:8000"]);
		expect(readStoredSetup(cacheDir)).toEqual({
			version: 1,
			complete: false,
			database: null,
			origins: ["http://192.168.1.10:8000"],
		});
	});
});

describe("hasLibrary", () => {
	it("finds only the <channel_id>/<video_id>.mp4 layout", async () => {
		expect(await hasLibrary(mediaDir)).toBe(false);
		await mkdir(join(mediaDir, "not-a-channel"));
		await writeFile(join(mediaDir, "not-a-channel", "dQw4w9WgXcQ.mp4"), "");
		await mkdir(join(mediaDir, "channels", "UCabcdefghijklmnopqrstuv"), { recursive: true });
		await writeFile(join(mediaDir, "channels", "UCabcdefghijklmnopqrstuv", "notes.txt"), "");
		expect(await hasLibrary(mediaDir)).toBe(false);
		await writeFile(join(mediaDir, "channels", "UCabcdefghijklmnopqrstuv", "dQw4w9WgXcQ.mp4"), "");
		expect(await hasLibrary(mediaDir)).toBe(true);
		expect(await hasLibrary(join(root, "missing"))).toBe(false);
	});
});

describe("values from the environment", () => {
	const ENVIRONMENT: StoredDatabase = {
		host: "postgres18.example.com",
		port: 5433,
		database: "archive",
		username: "mediatheka",
		password: "password-from-the-template",
	};

	it("asks only for the administrator when the database the environment names is missing", async () => {
		const { app, service } = harness({
			database: { from: "environment", settings: ENVIRONMENT, ready: false },
			accountFromEnvironment: true,
		});
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({
			database: null,
			databaseStep: {
				mode: "environment",
				host: ENVIRONMENT.host,
				port: 5433,
				role: "mediatheka",
				database: "archive",
			},
			accountStep: false,
		});
		// Host and port of the request do not matter: the environment names the server.
		const response = await post(app, "/api/setup/database/", { ...ADMIN, host: "elsewhere.example.com" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ complete: true, database: { host: ENVIRONMENT.host } });
		expect(provisioned).toEqual([{ ...ADMIN, host: ENVIRONMENT.host, port: 5433 }]);
		// The role gets the password of the environment, not a generated one.
		expect(targets).toEqual([
			{ role: "mediatheka", database: "archive", password: ENVIRONMENT.password, installation: expect.any(String) },
		]);
		await service.completed;
		const raw = await readFile(setupFilePath(cacheDir), "utf8");
		expect(JSON.parse(raw)).toEqual({
			version: 1,
			complete: true,
			database: null,
			origins: [ORIGIN],
			installation: expect.any(String),
		});
		expect(raw).not.toContain(ENVIRONMENT.password);
		expect(raw).not.toContain(ADMIN.password);
		expect((await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" })).status).toBe(
			409,
		);
	});

	it("goes on to the account step after creating the database when no account is given", async () => {
		const { app } = harness({ database: { from: "environment", settings: ENVIRONMENT, ready: false } });
		const response = await post(app, "/api/setup/database/", { username: ADMIN.username, password: ADMIN.password });
		expect(await response.json()).toMatchObject({ complete: false });
		const account = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		expect(account.status).toBe(200);
		// The database was migrated while it was created.
		expect(migrations).toEqual([]);
		expect(readStoredSetup(cacheDir)).toEqual({
			version: 1,
			complete: true,
			database: null,
			origins: [ORIGIN],
			installation: expect.any(String),
		});
	});

	it("asks for a missing database the environment names although an earlier run finished the account", async () => {
		// POSTGRES_DB changed after a finished install: the new database does not exist yet.
		await writeStoredSetup(cacheDir, {
			version: 1,
			complete: true,
			database: null,
			origins: [ORIGIN],
			installation: "0123456789ab",
		});
		const { app, service } = harness({ database: { from: "environment", settings: ENVIRONMENT, ready: false } });
		let done = false;
		void service.completed.then(() => {
			done = true;
		});
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({
			complete: false,
			database: null,
			databaseStep: { mode: "environment", host: ENVIRONMENT.host, database: "archive" },
		});
		expect((await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" })).status).toBe(
			409,
		);
		const response = await post(app, "/api/setup/database/", { username: ADMIN.username, password: ADMIN.password });
		expect(response.status).toBe(200);
		// The new database has no administrator: the account step follows.
		expect(await response.json()).toMatchObject({ complete: false });
		expect(provisioned).toEqual([{ ...ADMIN, host: ENVIRONMENT.host, port: 5433 }]);
		expect(targets[0]?.installation).toBe("0123456789ab");
		expect(done).toBe(false);
		// The administrator login is accepted once: the database step is over.
		expect((await post(app, "/api/setup/database/", ADMIN)).status).toBe(409);
		expect((await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" })).status).toBe(
			200,
		);
		await service.completed;
		expect(provisioned).toHaveLength(1);
	});

	it("reopens the account after a stop between creating the missing database and saving the step", async () => {
		await writeStoredSetup(cacheDir, {
			version: 1,
			complete: true,
			database: null,
			origins: [ORIGIN],
			installation: "0123456789ab",
		});
		const first = harness({
			database: { from: "environment", settings: ENVIRONMENT, ready: false },
			writeSetup: async (dir, setup) => {
				// The container stops once the database exists, before the step's own write.
				if (provisioned.length > 0) throw new Error("the container stopped");
				await writeStoredSetup(dir, setup);
			},
		});
		const stopped = await post(first.app, "/api/setup/database/", {
			username: ADMIN.username,
			password: ADMIN.password,
		});
		expect(stopped.status).toBe(500);
		// The account was marked pending before provisioning: the next start cannot skip setup without an administrator.
		expect(readStoredSetup(cacheDir)?.complete).toBe(false);
		// The next start finds the database ready and opens setup at the account.
		const { app, service } = harness({ database: { from: "environment", settings: ENVIRONMENT, ready: true } });
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({ complete: false, databaseStep: null, accountStep: true });
		expect((await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" })).status).toBe(
			200,
		);
		await service.completed;
		const administrators = await database.db.select().from(appUser).where(eq(appUser.isSuperuser, true));
		expect(administrators).toHaveLength(1);
	});

	it("at a start, counts a finished setup file only with an administrator in the database", async () => {
		const finished = {
			version: 1 as const,
			complete: true,
			database: ROLE,
			origins: [ORIGIN],
			installation: "0123456789ab",
		};
		await writeStoredSetup(cacheDir, finished);
		const reopened = await confirmCompletion(cacheDir, finished, database);
		expect(reopened.complete).toBe(false);
		expect(readStoredSetup(cacheDir)?.complete).toBe(false);
		await insertAccount(database.db, { username: "robin", passwordHash: null, isStaff: true, isSuperuser: true });
		await writeStoredSetup(cacheDir, finished);
		expect(await confirmCompletion(cacheDir, finished, database)).toBe(finished);
		expect(readStoredSetup(cacheDir)?.complete).toBe(true);
	});

	it("stops the start when it cannot record that the account is missing", async () => {
		const finished = {
			version: 1 as const,
			complete: true,
			database: ROLE,
			origins: [ORIGIN],
			installation: "0123456789ab",
		};
		await writeStoredSetup(cacheDir, finished);
		const error = await confirmCompletion(cacheDir, finished, database, async () => {
			throw new Error("EACCES: permission denied");
		}).catch((caught) => caught);
		expect(error).toBeInstanceOf(CompletionWriteError);
		expect((error as Error).message).toContain(cacheDir);
		expect((error as Error).message).toContain("EACCES");
		// Nothing changed on disk; the start exits non-zero instead of skipping setup (index.ts).
		expect(readStoredSetup(cacheDir)?.complete).toBe(true);
	});

	it("ends after the database step when the database holds the earlier run's administrator", async () => {
		await writeStoredSetup(cacheDir, {
			version: 1,
			complete: true,
			database: null,
			origins: [ORIGIN],
			installation: "0123456789ab",
		});
		await insertAccount(database.db, { username: "robin", passwordHash: null, isStaff: true, isSuperuser: true });
		const { app, service } = harness({ database: { from: "environment", settings: ENVIRONMENT, ready: false } });
		const response = await post(app, "/api/setup/database/", { username: ADMIN.username, password: ADMIN.password });
		expect(await response.json()).toMatchObject({ complete: true });
		await service.completed;
		expect(readStoredSetup(cacheDir)?.complete).toBe(true);
	});

	it("finishes the database step on a retry after the setup file could not be written", async () => {
		let failing = true;
		const { app, service } = harness({
			database: { from: "environment", settings: ENVIRONMENT, ready: false },
			accountFromEnvironment: true,
			writeSetup: async (dir, setup) => {
				if (setup.complete && failing) throw new Error("no space left on the cache");
				await writeStoredSetup(dir, setup);
			},
		});
		const failed = await post(app, "/api/setup/database/", { username: ADMIN.username, password: ADMIN.password });
		expect(failed.status).toBe(500);
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({ complete: false, databaseStep: { mode: "environment" } });
		failing = false;
		const retry = await post(app, "/api/setup/database/", { username: ADMIN.username, password: ADMIN.password });
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({ complete: true });
		await service.completed;
		expect(provisioned).toHaveLength(2);
		expect(readStoredSetup(cacheDir)).toMatchObject({ complete: true, origins: [ORIGIN] });
	});

	it("skips the database step for a ready database and migrates it before creating the account", async () => {
		const { app } = harness({ database: { from: "environment", settings: ENVIRONMENT, ready: true } });
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state).toMatchObject({ databaseStep: null, accountStep: true, database: { host: ENVIRONMENT.host } });
		const refused = await post(app, "/api/setup/database/", ADMIN);
		expect(refused.status).toBe(409);
		expect(provisioned).toEqual([]);
		const account = await post(app, "/api/setup/account/", { username: "robin", password: "a-long-password" });
		expect(account.status).toBe(200);
		expect(migrations).toEqual([ENVIRONMENT]);
	});

	it("pre-fills the database screen from a partial configuration", async () => {
		const { app } = harness({
			database: { from: "setup", host: "postgres18.example.com", port: 5433, role: "mediatheka", database: "archive" },
			accountFromEnvironment: true,
		});
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state.databaseStep).toEqual({
			mode: "ask",
			host: "postgres18.example.com",
			port: 5433,
			role: "mediatheka",
			database: "archive",
		});
		const response = await post(app, "/api/setup/database/", ADMIN);
		expect(await response.json()).toMatchObject({ complete: true });
		// Without a password in the environment setup generates one and stores the connection.
		expect(targets).toEqual([{ role: "mediatheka", database: "archive", installation: expect.any(String) }]);
		expect(readStoredSetup(cacheDir)).toMatchObject({ complete: true, database: ROLE });
	});
});
