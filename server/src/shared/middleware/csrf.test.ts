import { describe, expect, it } from "vitest";
import { trustedOrigins } from "./csrf.ts";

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
});
