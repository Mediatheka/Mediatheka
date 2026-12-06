import { describe, expect, it } from "vitest";
import { diagnosticReason, failure, safeVideoId, watchVideoId } from "./errors.ts";

describe("diagnosticReason", () => {
	// The cases of test_diagnostic_categories_reach_console (test_interaction_logging.py).
	it.each([
		["Sign in to confirm you’re not a bot", "bot"],
		["Sign in to confirm your age", "auth"],
		["Join this channel to get access to members-only content", "members"],
		["Private video", "private"],
		["Video unavailable", "unavailable"],
		["HTTP Error 403: Forbidden", "http"],
		["Temporary failure in name resolution", "network"],
		["No supported JavaScript runtime could be found", "js-runtime"],
		["Signature extraction failed", "signature"],
		["Requested format is not available", "format"],
		["unexpected diagnostic", "unknown"],
	])("%s is %s", (message, reason) => {
		expect(diagnosticReason(message)).toBe(reason);
	});
});

describe("failure", () => {
	it.each([
		// Recorded from yt-dlp 2026.08.19 (fixtures/unavailable.jsonl).
		["ERROR: [youtube] aaaaaaaaaaa: This video is unavailable", "unavailable", "unavailable"],
		// YouTube's playability texts, as Django's tests record them.
		[
			"ERROR: [youtube] abcdefghijk: Private video. Sign in if you've been granted access to this video",
			"private",
			"private",
		],
		[
			"ERROR: [youtube] abcdefghijk: Join this channel to get access to members-only content like this video, and other exclusive perks.",
			"members_only",
			"members",
		],
		["ERROR: [youtube] abcdefghijk: HTTP Error 429: Too Many Requests", "rate_limited", "rate_limit"],
		["ERROR: [youtube] abcdefghijk: Sign in to confirm your age", "other", "auth"],
		["ERROR: [youtube] abcdefghijk: HTTP Error 403: Forbidden", "other", "http"],
	])("classifies %s", (message, kind, reason) => {
		expect(failure(message)).toEqual({ kind, reason, message });
	});
});

describe("video ids in diagnostics", () => {
	it("keeps only canonical ids", () => {
		expect(safeVideoId("jNQXAC9IVRw")).toBe("jNQXAC9IVRw");
		expect(safeVideoId("jNQXAC9IVRw&t=1")).toBe("unknown");
		expect(safeVideoId(null)).toBe("unknown");
	});

	it("reads an id only from a credential-free watch URL", () => {
		expect(watchVideoId("https://www.youtube.com/watch?v=jNQXAC9IVRw")).toBe("jNQXAC9IVRw");
		expect(watchVideoId("https://user:secret@www.youtube.com/watch?v=jNQXAC9IVRw")).toBe("unknown");
		expect(watchVideoId("https://www.youtube.com/watch?v=jNQXAC9IVRw&v=jNQXAC9IVRw")).toBe("unknown");
		expect(watchVideoId("https://example.com/watch?v=jNQXAC9IVRw")).toBe("unknown");
		expect(watchVideoId("not a url")).toBe("unknown");
	});
});
