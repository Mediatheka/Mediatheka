import { describe, expect, it } from "vitest";
import { parseChannelInput } from "./requests.ts";

// The address forms of backend/channel/tests/test_requests.py; parsing needs no network and no database.

const CH = `UC${"a".repeat(22)}`;

describe("parseChannelInput", () => {
	it.each([
		[CH, `https://www.youtube.com/channel/${CH}`, CH],
		[`https://www.youtube.com/channel/${CH}/videos`, null, CH],
		[`youtube.com/channel/${CH}`, null, CH],
		["https://www.youtube.com/@Some.Handle", null, null],
		["@Some.Handle", "https://www.youtube.com/@Some.Handle", null],
		["https://m.youtube.com/@handle/shorts", null, null],
		["https://www.youtube.com/c/SomeName", null, null],
		["https://www.youtube.com/user/some_name", null, null],
	])("accepts the channel form %s", (raw, url, channelId) => {
		const parsed = parseChannelInput(raw);
		expect(parsed.channelId).toBe(channelId);
		expect(parsed.url.startsWith("https://www.youtube.com/")).toBe(true);
		if (url) expect(parsed.url).toBe(url);
	});

	it.each([
		"",
		"   ",
		"dQw4w9WgXcQ",
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ",
		"https://youtu.be/dQw4w9WgXcQ",
		`https://www.youtube.com/playlist?list=PL${"a".repeat(16)}`,
		"https://www.youtube.com/channel/UCshort",
		`https://evil.example.com/channel/${CH}`,
		"https://www.youtube.com.evil.example.com/@handle",
		"https://user:pw@www.youtube.com/@handle",
		"ftp://www.youtube.com/@handle",
		"javascript:alert(1)",
		"https://www.youtube.com/@handle/extra/path",
		"https://www.youtube.com/@ha",
		"@handle two",
		`https://www.youtube.com/@${"a".repeat(400)}`,
		`UC${"a".repeat(23)}`,
	])("rejects %s", (raw) => {
		expect(() => parseChannelInput(raw)).toThrow();
	});

	it("reports urllib's port errors as the address error", () => {
		expect(() => parseChannelInput("https://www.youtube.com:abc/@handle")).toThrow(
			"Port could not be cast to integer value as 'abc'",
		);
		expect(() => parseChannelInput("https://www.youtube.com:70000/@handle")).toThrow("Port out of range 0-65535");
		expect(() => parseChannelInput("https://www.youtube.com:443/@handle")).toThrow("invalid channel address");
	});

	it("accepts handles in any script, as Python's \\w does", () => {
		expect(parseChannelInput("@Käse.Fan")).toEqual({ url: "https://www.youtube.com/@Käse.Fan", channelId: null });
	});
});
