import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { connectPostgres } from "./shared/db/client.ts";
import { migrateAtStartup } from "./shared/db/startup.ts";
import { writeStoredSetup } from "./shared/lib/setup-file.ts";

// The entry must run unchanged on Bun and Node; both runtimes come from PATH (mise locally, CI's setup).
const ENTRY = join(import.meta.dirname, "index.ts");
const RUNTIMES = ["bun", "node"] as const;
// No identity file there: the entry runs as a source build.
const appDir = join(tmpdir(), `server-app-${randomUUID()}`);

// Configured by the environment, as production: the web setup never runs.
const BASE_ENV = {
	PATH: process.env.PATH ?? "",
	APP_HOST: "http://localhost",
	APP_USERNAME: "admin",
	APP_PASSWORD: "test-only",
	POSTGRES_HOST: "127.0.0.1",
	// Nothing listens there: the setup step finds no database to judge and leaves it to the startup step.
	POSTGRES_PORT: "1",
	POSTGRES_PASSWORD: "test-only",
	APP_APP_DIR: appDir,
};

async function freePort(): Promise<number> {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	server.close();
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

function run(runtime: string, env: Record<string, string>, args = ["web"]): ChildProcess {
	return spawn(runtime, [ENTRY, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
}

async function exited(child: ChildProcess): Promise<{ code: number | null; stderr: string }> {
	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr += chunk;
	});
	const [code] = await once(child, "exit");
	return { code, stderr };
}

async function waitForHealth(url: string, child: ChildProcess): Promise<Response> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
		try {
			return await fetch(url);
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	throw new Error("server did not start");
}

describe.each(RUNTIMES)("entry on %s", (runtime) => {
	it("is the named runtime", () => {
		const probe = spawnSync(runtime, ["-e", "console.log(process.versions.bun ? 'bun' : 'node')"], {
			encoding: "utf8",
		});
		expect(probe.stdout.trim()).toBe(runtime);
	});

	it("serves health and ping", { timeout: 20_000 }, async () => {
		const port = await freePort();
		const child = run(runtime, { ...BASE_ENV, APP_PORT: String(port), APP_START: "start-1" });
		try {
			const health = await waitForHealth(`http://127.0.0.1:${port}/api/health/`, child);
			expect(health.status).toBe(200);
			expect(health.headers.get("x-start-timestamp")).toBe("start-1");
			expect(await health.json()).toBe("OK");
			const ping = await fetch(`http://127.0.0.1:${port}/api/ping/`);
			expect(ping.status).toBe(403);
			expect(await ping.json()).toEqual({ detail: "Authentication credentials were not provided." });
		} finally {
			child.kill("SIGTERM");
			await once(child, "exit");
		}
	});

	it("stops at startup naming a missing variable", { timeout: 20_000 }, async () => {
		const { APP_HOST: _, ...env } = BASE_ENV;
		const { code, stderr } = await exited(run(runtime, env));
		expect(code).toBe(1);
		expect(stderr).toContain("APP_HOST: expected to be set");
	});

	it("stops at startup naming a retired variable", { timeout: 20_000 }, async () => {
		const { code, stderr } = await exited(run(runtime, { ...BASE_ENV, APP_ENABLE_AUTH_PROXY: "1" }));
		expect(code).toBe(1);
		expect(stderr).toContain("APP_ENABLE_AUTH_PROXY: LDAP and forward-auth sign-in were removed");
	});

	it("warns about leftover LDAP settings and starts", { timeout: 20_000 }, async () => {
		const port = await freePort();
		const child = run(runtime, { ...BASE_ENV, APP_PORT: String(port), APP_LDAP_SERVER_URI: "ldap://ldap.example.com" });
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		try {
			expect((await waitForHealth(`http://127.0.0.1:${port}/api/health/`, child)).status).toBe(200);
			expect(stderr).toContain("APP_LDAP_SERVER_URI: ignored, LDAP and forward-auth sign-in were removed");
		} finally {
			child.kill("SIGTERM");
			await once(child, "exit");
		}
	});

	it("never runs the setup when the environment configures the server", { timeout: 20_000 }, async () => {
		const child = run(runtime, BASE_ENV, ["setup"]);
		let stdout = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		const { code } = await exited(child);
		expect(code).toBe(0);
		expect(stdout).toContain("setup: configured by the environment");
	});

	it("refuses an unknown role", { timeout: 20_000 }, async () => {
		const { code, stderr } = await exited(run(runtime, BASE_ENV, ["scheduler"]));
		expect(code).toBe(1);
		expect(stderr).toContain('unknown role "scheduler"');
	});
});

// A fresh container: only the two folders, no database variables and nothing stored.
describe.each(RUNTIMES)("a fresh install on %s", (runtime) => {
	let root: string;
	let env: Record<string, string>;
	const isRoot = process.getuid?.() === 0;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "fresh-install-"));
		await mkdir(join(root, "app", "static"), { recursive: true });
		await writeFile(join(root, "app", "static", "index.html"), "<!doctype html><title>Setup page</title>");
		await mkdir(join(root, "youtube"));
		await mkdir(join(root, "cache"));
		env = {
			PATH: process.env.PATH ?? "",
			APP_APP_DIR: join(root, "app"),
			APP_MEDIA_DIR: join(root, "youtube"),
			APP_CACHE_DIR: join(root, "cache"),
		};
		// Runs once after all tests of this block.
		return async () => {
			await chmod(join(root, "cache"), 0o755).catch(() => undefined);
			await rm(root, { recursive: true, force: true });
		};
	});

	it("serves health and the setup page, refuses the API with 503", { timeout: 20_000 }, async () => {
		const port = await freePort();
		const child = run(runtime, { ...env, APP_PORT: String(port) }, ["setup"]);
		try {
			const base = `http://127.0.0.1:${port}`;
			expect((await waitForHealth(`${base}/api/health/`, child)).status).toBe(200);
			const ping = await fetch(`${base}/api/ping/`);
			expect(ping.status).toBe(503);
			expect(ping.headers.get("x-setup-required")).toBe("1");
			const page = await fetch(`${base}/`);
			expect(page.status).toBe(200);
			expect(await page.text()).toContain("Setup page");
			const state = (await (await fetch(`${base}/api/setup/`)).json()) as { database: unknown };
			expect(state.database).toBeNull();
		} finally {
			child.kill("SIGTERM");
			await once(child, "exit");
		}
	});

	it.skipIf(isRoot)(
		"starts with a cache folder it cannot write and shows it in setup",
		{ timeout: 20_000 },
		async () => {
			await chmod(join(root, "cache"), 0o555);
			const port = await freePort();
			const child = run(runtime, { ...env, APP_PORT: String(port) }, ["setup"]);
			let stderr = "";
			child.stderr?.on("data", (chunk) => {
				stderr += chunk;
			});
			try {
				const base = `http://127.0.0.1:${port}`;
				expect((await waitForHealth(`${base}/api/health/`, child)).status).toBe(200);
				const state = (await (await fetch(`${base}/api/setup/`)).json()) as {
					folders: { cache: { writable: boolean } };
				};
				expect(state.folders.cache.writable).toBe(false);
				expect(stderr).toContain(`cache folder ${join(root, "cache")} is not writable by the server`);
			} finally {
				child.kill("SIGTERM");
				await once(child, "exit");
				await chmod(join(root, "cache"), 0o755);
			}
		},
	);

	it.skipIf(isRoot)(
		"starts with a setup file it may not read and shows the appdata folder to repair",
		{ timeout: 20_000 },
		async () => {
			const config = join(root, "cache", "config");
			await mkdir(config, { recursive: true });
			await writeFile(join(config, "setup.json"), "{}");
			await chmod(config, 0o000);
			const port = await freePort();
			const child = run(runtime, { ...env, APP_PORT: String(port) }, ["setup"]);
			try {
				const base = `http://127.0.0.1:${port}`;
				expect((await waitForHealth(`${base}/api/health/`, child)).status).toBe(200);
				const state = (await (await fetch(`${base}/api/setup/`)).json()) as {
					folders: { cache: { writable: boolean; reason: string } };
				};
				expect(state.folders.cache).toMatchObject({ writable: false, reason: "EACCES" });
			} finally {
				child.kill("SIGTERM");
				await once(child, "exit");
				await chmod(config, 0o700);
				await rm(config, { recursive: true, force: true });
			}
		},
	);

	it.each(["web", "worker", "migrate"])("does not start %s before setup", { timeout: 20_000 }, async (name) => {
		const { code, stderr } = await exited(run(runtime, env, [name]));
		expect(code).toBe(1);
		expect(stderr).toContain("YouTube Archivar is not set up yet");
	});
});

// Deployed servers name their database in the environment. CI gives both an application database and the
// bootstrap administrator (image.yml).
const applicationUrl = process.env.SERVER_TEST_POSTGRES_URL;
const adminUrl = process.env.SERVER_TEST_POSTGRES_ADMIN_URL;

function databaseEnv(url: string): Record<string, string> {
	const parsed = new URL(url);
	return {
		POSTGRES_HOST: parsed.hostname,
		POSTGRES_PORT: parsed.port || "5432",
		POSTGRES_DB: parsed.pathname.slice(1),
		POSTGRES_USER: decodeURIComponent(parsed.username),
		POSTGRES_PASSWORD: decodeURIComponent(parsed.password),
	};
}

describe.skipIf(!applicationUrl || !adminUrl)("a database the environment names", () => {
	const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
	const name = `disposable_setup_entry_${suffix}`;
	const admin = new URL(adminUrl ?? "postgres://x@localhost/postgres");
	const sql = postgres(adminUrl ?? "", { max: 1, onnotice: () => {} });
	let root: string;
	let env: Record<string, string>;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "environment-database-"));
		await mkdir(join(root, "app", "static"), { recursive: true });
		await writeFile(join(root, "app", "static", "index.html"), "<!doctype html><title>Setup page</title>");
		await mkdir(join(root, "youtube"));
		await mkdir(join(root, "cache"));
		env = {
			PATH: process.env.PATH ?? "",
			APP_APP_DIR: join(root, "app"),
			APP_MEDIA_DIR: join(root, "youtube"),
			APP_CACHE_DIR: join(root, "cache"),
			APP_HOST: "http://localhost",
			APP_USERNAME: "admin",
			APP_PASSWORD: "test-only",
		};
		// Runs once after all tests of this block.
		return async () => {
			await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
			await sql.unsafe(`DROP ROLE IF EXISTS "${name}"`);
			await sql.end();
			await rm(root, { recursive: true, force: true });
		};
	});

	it("keeps setup closed when PostgreSQL refuses the role of an install that ran before", {
		timeout: 30_000,
	}, async () => {
		// A cache folder an earlier start wrote to, and a password that no longer signs in.
		const cache = join(root, "used-cache");
		await mkdir(join(cache, "backup"), { recursive: true });
		const child = run(
			"bun",
			{ ...env, APP_CACHE_DIR: cache, ...databaseEnv(applicationUrl ?? ""), POSTGRES_PASSWORD: "rotated" },
			["setup"],
		);
		let stdout = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		const { code, stderr } = await exited(child);
		expect(code).toBe(0);
		expect(stderr).toContain("the cache folder shows an earlier start, so setup stays closed");
		expect(stdout).toContain("setup: configured by the environment");
	});

	it("keeps setup closed when PostgreSQL refuses the role and the cache folder holds only a hidden entry", {
		timeout: 30_000,
	}, async () => {
		// Only an empty cache folder, or one with nothing but config/, is a first start.
		const cache = join(root, "hidden-cache");
		await mkdir(join(cache, "config"), { recursive: true });
		await writeFile(join(cache, ".earlier-start"), "");
		const child = run(
			"bun",
			{ ...env, APP_CACHE_DIR: cache, ...databaseEnv(applicationUrl ?? ""), POSTGRES_PASSWORD: "rotated" },
			["setup"],
		);
		let stdout = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		const { code, stderr } = await exited(child);
		expect(code).toBe(0);
		expect(stderr).toContain("the cache folder shows an earlier start, so setup stays closed");
		expect(stdout).toContain("setup: configured by the environment");
	});

	// macOS lets the owner lock a folder against every change (chflags uchg); Linux needs root for that (chattr).
	it.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)(
		"stops the start when a finished setup file without an administrator cannot be reopened",
		{ timeout: 60_000 },
		async () => {
			// A setup the web setup managed, a file that says it finished, a migrated database without an administrator,
			// and a config folder the server may read but not change.
			const application = new URL(applicationUrl ?? "");
			const owner = decodeURIComponent(application.username);
			const database = `${name}_no_admin`;
			await sql.unsafe(`CREATE DATABASE "${database}" OWNER "${owner}"`);
			try {
				const target = postgres(adminUrl ?? "", { database, max: 1, onnotice: () => {} });
				try {
					await target.unsafe("CREATE EXTENSION pg_trgm");
				} finally {
					await target.end();
				}
				const stored = {
					host: application.hostname,
					port: Number(application.port || 5432),
					database,
					username: owner,
					password: decodeURIComponent(application.password),
				};
				const app = connectPostgres(
					{
						POSTGRES_HOST: stored.host,
						POSTGRES_PORT: stored.port,
						POSTGRES_DB: database,
						POSTGRES_USER: owner,
						POSTGRES_PASSWORD: stored.password,
					},
					{ max: 1 },
				);
				try {
					await migrateAtStartup(app);
				} finally {
					await app.close();
				}
				const cache = join(root, "locked-cache");
				await writeStoredSetup(cache, {
					version: 1,
					complete: true,
					database: stored,
					origins: ["http://localhost"],
					installation: "0123456789ab",
				});
				spawnSync("chflags", ["uchg", join(cache, "config")]);
				try {
					const { APP_USERNAME: _user, APP_PASSWORD: _password, ...setupManaged } = env;
					const { code, stderr } = await exited(run("bun", { ...setupManaged, APP_CACHE_DIR: cache }, ["setup"]));
					expect(code).toBe(1);
					expect(stderr).toContain("the database has no initial administrator");
					expect(stderr).toContain(cache);
				} finally {
					spawnSync("chflags", ["nouchg", join(cache, "config")]);
				}
			} finally {
				await sql.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
			}
		},
	);

	it("skips setup entirely for a usable database", { timeout: 30_000 }, async () => {
		const child = run("bun", { ...env, ...databaseEnv(applicationUrl ?? "") }, ["setup"]);
		let stdout = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		const { code } = await exited(child);
		expect(code).toBe(0);
		expect(stdout).toContain("setup: configured by the environment");
	});

	it("asks only for the administrator when the database is missing, then creates it with the environment's password", {
		timeout: 120_000,
	}, async () => {
		const port = await freePort();
		const database = {
			POSTGRES_HOST: admin.hostname,
			POSTGRES_PORT: admin.port || "5432",
			POSTGRES_DB: name,
			POSTGRES_USER: name,
			POSTGRES_PASSWORD: `template-${suffix}`,
		};
		// No APP_HOST: setup records the address it is opened at.
		const child = run("bun", { ...env, ...database, APP_HOST: "", APP_PORT: String(port) }, ["setup"]);
		const result = exited(child);
		try {
			const base = `http://127.0.0.1:${port}`;
			expect((await waitForHealth(`${base}/api/health/`, child)).status).toBe(200);
			const state = (await (await fetch(`${base}/api/setup/`)).json()) as Record<string, unknown>;
			expect(state).toMatchObject({
				databaseStep: { mode: "environment", host: admin.hostname, role: name, database: name },
				accountStep: false,
			});
			const response = await fetch(`${base}/api/setup/database/`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: base },
				body: JSON.stringify({
					username: decodeURIComponent(admin.username),
					password: decodeURIComponent(admin.password) || "unused",
				}),
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ complete: true });
			const { code } = await result;
			expect(code).toBe(0);
		} finally {
			child.kill("SIGTERM");
		}
		const role = postgres({
			host: database.POSTGRES_HOST,
			port: Number(database.POSTGRES_PORT),
			database: name,
			username: name,
			password: database.POSTGRES_PASSWORD,
			max: 1,
			onnotice: () => {},
		});
		try {
			const [row] = await role`SELECT count(*)::int AS count FROM pg_tables WHERE tablename = 'app_user'`;
			expect(row?.count).toBe(1);
		} finally {
			await role.end();
		}
		// The environment supplies the database, so the setup file holds none of it.
		const stored = await readFile(join(root, "cache", "config", "setup.json"), "utf8");
		expect(JSON.parse(stored)).toMatchObject({ complete: true, database: null, origins: [`http://127.0.0.1:${port}`] });
		expect(stored).not.toContain(database.POSTGRES_PASSWORD);
	});
});
