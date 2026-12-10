import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { appUser } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { readStoredSetup, type StoredDatabase, setupFilePath } from "../../shared/lib/setup-file.ts";
import { createAuthService } from "../auth/index.ts";
import { CookieJar, SETTINGS } from "../auth/testing.ts";
import { createSetupApp, SETUP_HEADER } from "./app.ts";
import { type AdminLogin, DatabaseSetupError } from "./database.ts";
import { createOriginStore } from "./origins.ts";
import { createSetupService, type DatabasePlan, hasLibrary, type SetupState } from "./service.ts";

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
	database: "youtube_archivar",
	username: "youtube_archivar",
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

type ProvisionTarget = { role: string; database: string; password?: string };

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "setup-"));
	mediaDir = join(root, "youtube");
	cacheDir = join(root, "cache");
	appDir = join(root, "app");
	await mkdir(mediaDir);
	await mkdir(cacheDir);
	await mkdir(join(appDir, "static"), { recursive: true });
	await writeFile(join(appDir, "static", "index.html"), "<!doctype html><title>YouTube Archivar</title>");
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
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
	role: "youtube_archivar",
	database: "youtube_archivar",
};

function harness(options: { database?: DatabasePlan; accountFromEnvironment?: boolean } = {}) {
	const service = createSetupService({
		mediaDir,
		cacheDir,
		owner: OWNER,
		host: { mountinfo: async () => "", hostname: () => "0123456789ab" },
		initial: readStoredSetup(cacheDir),
		database: options.database ?? ASK,
		accountFromEnvironment: options.accountFromEnvironment ?? false,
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
			expect(await page.text()).toContain("<title>YouTube Archivar</title>");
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
		provision = async () => {
			throw new DatabaseSetupError("PostgreSQL refused the administrator name or password.", "password");
		};
		const { app } = harness();
		const response = await post(app, "/api/setup/database/", ADMIN);
		expect(response.status).toBe(400);
		const text = await response.text();
		expect(text).toContain("refused the administrator");
		expect(text).not.toContain(ADMIN.password);
		expect(readStoredSetup(cacheDir)).toBeNull();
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
		expect(JSON.parse(raw)).toEqual({ version: 1, complete: false, database: ROLE, origins: [ORIGIN] });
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
		await mkdir(join(mediaDir, "UCabcdefghijklmnopqrstuv"));
		await writeFile(join(mediaDir, "UCabcdefghijklmnopqrstuv", "dQw4w9WgXcQ.mp4"), "");
		expect((await post(harness().app, "/api/setup/database/", ADMIN)).status).toBe(200);
		// A new process reads what the first one stored.
		const { app } = harness();
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state.database).toMatchObject({ username: "youtube_archivar" });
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

	it("keeps origins read-only when the environment configures the server", async () => {
		const store = createOriginStore({ appHost: "https://yt.example.com", cacheDir, setup: null });
		expect(store.editable).toBe(false);
		expect(store.environment).toEqual(["https://yt.example.com"]);
		expect(store.stored()).toEqual([]);
	});
});

describe("hasLibrary", () => {
	it("finds only the <channel_id>/<video_id>.mp4 layout", async () => {
		expect(await hasLibrary(mediaDir)).toBe(false);
		await mkdir(join(mediaDir, "not-a-channel"));
		await writeFile(join(mediaDir, "not-a-channel", "dQw4w9WgXcQ.mp4"), "");
		await mkdir(join(mediaDir, "UCabcdefghijklmnopqrstuv"));
		await writeFile(join(mediaDir, "UCabcdefghijklmnopqrstuv", "notes.txt"), "");
		expect(await hasLibrary(mediaDir)).toBe(false);
		await writeFile(join(mediaDir, "UCabcdefghijklmnopqrstuv", "dQw4w9WgXcQ.mp4"), "");
		expect(await hasLibrary(mediaDir)).toBe(true);
		expect(await hasLibrary(join(root, "missing"))).toBe(false);
	});
});

describe("values from the environment", () => {
	const ENVIRONMENT: StoredDatabase = {
		host: "postgres18.example.com",
		port: 5433,
		database: "archive",
		username: "archivar",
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
			databaseStep: { mode: "environment", host: ENVIRONMENT.host, port: 5433, role: "archivar", database: "archive" },
			accountStep: false,
		});
		// Host and port of the request do not matter: the environment names the server.
		const response = await post(app, "/api/setup/database/", { ...ADMIN, host: "elsewhere.example.com" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ complete: true, database: { host: ENVIRONMENT.host } });
		expect(provisioned).toEqual([{ ...ADMIN, host: ENVIRONMENT.host, port: 5433 }]);
		// The role gets the password of the environment, not a generated one.
		expect(targets).toEqual([{ role: "archivar", database: "archive", password: ENVIRONMENT.password }]);
		await service.completed;
		const raw = await readFile(setupFilePath(cacheDir), "utf8");
		expect(JSON.parse(raw)).toEqual({ version: 1, complete: true, database: null, origins: [ORIGIN] });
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
		expect(readStoredSetup(cacheDir)).toEqual({ version: 1, complete: true, database: null, origins: [ORIGIN] });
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
			database: { from: "setup", host: "postgres18.example.com", port: 5433, role: "archivar", database: "archive" },
			accountFromEnvironment: true,
		});
		const state = (await (await app.request("/api/setup/")).json()) as SetupState;
		expect(state.databaseStep).toEqual({
			mode: "ask",
			host: "postgres18.example.com",
			port: 5433,
			role: "archivar",
			database: "archive",
		});
		const response = await post(app, "/api/setup/database/", ADMIN);
		expect(await response.json()).toMatchObject({ complete: true });
		// Without a password in the environment setup generates one and stores the connection.
		expect(targets).toEqual([{ role: "archivar", database: "archive" }]);
		expect(readStoredSetup(cacheDir)).toMatchObject({ complete: true, database: ROLE });
	});
});
