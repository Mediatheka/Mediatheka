import { describe, expect, it } from "vitest";
import { parseLinks as parseYoutubeUrls } from "../sources/index.ts";
import { type ResolveChannel, UrlParseError } from "./url-parser.ts";

const CHANNEL = `UC${"x".repeat(22)}`;
const lookups: string[] = [];
const resolve: ResolveChannel = async (url) => {
	lookups.push(url);
	if (url.includes("missing")) throw new UrlParseError("failed to retrieve URL");
	return CHANNEL;
};

describe("YouTube URL parser", () => {
	it("identifies IDs and links like Django's Parser", async () => {
		expect(
			await parseYoutubeUrls(
				`${CHANNEL} https://youtu.be/dQw4w9WgXcQ https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${"P".repeat(34)} ` +
					`https://m.youtube.com/playlist?list=${"P".repeat(34)} https://www.youtube.com/shorts/dQw4w9WgXcQ ` +
					`https://www.youtube.com/channel/${CHANNEL}/streams LL`,
				resolve,
			),
		).toEqual([
			{ type: "channel", url: CHANNEL, vid_type: "unknown" },
			{ type: "video", url: "dQw4w9WgXcQ", vid_type: "unknown" },
			{ type: "video", url: "dQw4w9WgXcQ", vid_type: "unknown" },
			{ type: "playlist", url: "P".repeat(34), vid_type: "unknown" },
			{ type: "video", url: "dQw4w9WgXcQ", vid_type: "shorts" },
			{ type: "channel", url: CHANNEL, vid_type: "streams" },
			{ type: "playlist", url: "LL", vid_type: "unknown" },
		]);
	});

	it("resolves handles and custom URLs through the lookup", async () => {
		lookups.length = 0;
		const parsed = await parseYoutubeUrls("@someone https://WWW.youtube.com/c/Name;x?a=1#top", resolve);
		expect(parsed.map((item) => item.url)).toEqual([CHANNEL, CHANNEL]);
		expect(lookups).toEqual(["https://www.youtube.com/@someone", "https://WWW.youtube.com/c/Name;x?a=1#top"]);
	});

	it("fails the whole string on one invalid word", async () => {
		for (const input of [
			`${CHANNEL} nonsense`,
			"https://example.com/watch?v=dQw4w9WgXcQ",
			"https://www.youtube.com/channel/",
			"https://www.youtube.com/watch?v=short",
			"@missing",
			"https://[www.youtube.com/channel/x",
		]) {
			await expect(parseYoutubeUrls(input, resolve), input).rejects.toBeInstanceOf(UrlParseError);
		}
	});
});
