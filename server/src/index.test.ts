import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The entry must run unchanged on Bun and Node; both runtimes come from PATH (mise locally, CI's setup).
const ENTRY = join(import.meta.dirname, "index.ts");
const RUNTIMES = ["bun", "node"] as const;
// No identity file there: the entry runs as a source build.
const appDir = join(tmpdir(), `server-app-${randomUUID()}`);

const BASE_ENV = {
	PATH: process.env.PATH ?? "",
	APP_HOST: "http://localhost",
	APP_USERNAME: "admin",
	APP_PASSWORD: "test-only",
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
		const { POSTGRES_PASSWORD: _, ...env } = BASE_ENV;
		const { code, stderr } = await exited(run(runtime, env));
		expect(code).toBe(1);
		expect(stderr).toContain("POSTGRES_PASSWORD: expected POSTGRES_PASSWORD or POSTGRES_PASSWORD_FILE to be set");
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

	it("refuses an unknown role", { timeout: 20_000 }, async () => {
		const { code, stderr } = await exited(run(runtime, BASE_ENV, ["scheduler"]));
		expect(code).toBe(1);
		expect(stderr).toContain('unknown role "scheduler"');
	});
});
