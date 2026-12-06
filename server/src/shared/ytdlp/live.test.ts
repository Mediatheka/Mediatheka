import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createYtDlp } from "./client.ts";
import { captureLog, tempDir } from "./testing/harness.ts";
import { memoryCookieStore } from "./testing/memory-store.ts";

// Opt-in: YTDLP_LIVE=1 YTDLP_PYTHON=<python with yt-dlp> bun run test src/shared/ytdlp/live.test.ts
// Downloads YouTube's first video (19 s) in a small format from the network; the
// fallbacks keep it working without Deno, where YouTube offers fewer formats.

const live = process.env.YTDLP_LIVE === "1";

describe.runIf(live)("live yt-dlp", () => {
	it("downloads a short public video with progress", async () => {
		const cacheDir = tempDir("live");
		const state = memoryCookieStore({ format: "18/worst/wv*+wa", sleep_interval: null });
		const { log } = captureLog();
		const ytdlp = createYtDlp({
			python: [process.env.YTDLP_PYTHON ?? "python"],
			cacheDir,
			settings: state.settings,
			store: state.store,
			log,
		});
		const info = await ytdlp.extractInfo("https://www.youtube.com/watch?v=jNQXAC9IVRw");
		expect(info.ok && info.value.id).toBe("jNQXAC9IVRw");
		let updates = 0;
		const result = await ytdlp.download("jNQXAC9IVRw", { onProgress: () => updates++ });
		expect(result.ok && result.value.id).toBe("jNQXAC9IVRw");
		expect(statSync(join(cacheDir, "download", "jNQXAC9IVRw.mp4")).size).toBeGreaterThan(10_000);
		expect(updates).toBeGreaterThan(0);
	}, 180_000);
});
