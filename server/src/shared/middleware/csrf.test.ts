import { describe, expect, it } from "vitest";
import { allowedHosts, trustedOrigins, trustedProxies } from "./csrf.ts";

describe("trusted origins", () => {
	it("parses APP_HOST like Django's parse_app_hosts", () => {
		expect(trustedOrigins("yt.example.com https://yt.example.org:8443 http://10.0.0.2:8000")).toEqual([
			"http://localhost",
			"http://youtube-archivar",
			"http://yt.example.com",
			"https://yt.example.org:8443",
			"http://10.0.0.2:8000",
		]);
		expect(trustedOrigins("")).toEqual(["http://localhost", "http://youtube-archivar"]);
	});

	it("derives ALLOWED_HOSTS from APP_HOST like parse_app_hosts", () => {
		expect(allowedHosts("YT.example.com https://yt.example.org:8443 http://[::1]:8000")).toEqual([
			"localhost",
			"youtube-archivar",
			"yt.example.com",
			"yt.example.org",
			"::1",
		]);
	});
});

describe("trusted proxies", () => {
	it("trusts only the loopback address by default, as uvicorn's forwarded_allow_ips", () => {
		const trusts = trustedProxies("127.0.0.1");
		expect(trusts("127.0.0.1")).toBe(true);
		expect(trusts("::ffff:127.0.0.1")).toBe(true);
		expect(trusts("172.17.0.1")).toBe(false);
		expect(trusts(undefined)).toBe(false);
	});

	it("accepts addresses, networks and *", () => {
		const trusts = trustedProxies("10.0.0.0/8, 172.17.0.1, fd00::/8");
		expect(trusts("10.1.2.3")).toBe(true);
		expect(trusts("172.17.0.1")).toBe(true);
		expect(trusts("fd00::5")).toBe(true);
		expect(trusts("172.17.0.2")).toBe(false);
		expect(trustedProxies("*")("203.0.113.9")).toBe(true);
	});
});
