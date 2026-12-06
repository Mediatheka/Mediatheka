import { describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";

const build = { version: "v2026.12.06.2042", revision: "b".repeat(40) };

describe("system routes", () => {
	it("answers health without credentials", async () => {
		const response = await createApp({ build, start: "s1" }).request("/api/health/");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(response.headers.get("x-start-timestamp")).toBe("s1");
		expect(await response.json()).toBe("OK");
	});

	it("refuses ping without credentials like Django", async () => {
		const response = await createApp({ build, start: "s1" }).request("/api/ping/");
		expect(response.status).toBe(403);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(response.headers.get("x-start-timestamp")).toBe("s1");
		expect(await response.json()).toEqual({ detail: "Authentication credentials were not provided." });
	});

	it("refuses ping with an unknown token like Django", async () => {
		const response = await createApp({ build, start: "s1" }).request("/api/ping/", {
			headers: { Authorization: "Token 0123456789abcdef" },
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ detail: "Invalid token." });
	});

	it("reports the user and build identity on ping", async () => {
		const app = createApp({ build, start: "s1", authenticate: async () => ({ userId: 1001, isAdmin: false }) });
		const response = await app.request("/api/ping/");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/json");
		expect(await response.text()).toBe(
			JSON.stringify({ response: "pong", user: 1001, version: build.version, revision: build.revision }),
		);
	});
});
