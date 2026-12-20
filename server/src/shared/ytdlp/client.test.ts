import { describe, expect, it } from "vitest";
import { createYtDlp, progress } from "./client.ts";
import { YtDlpAbortError, YtDlpProcessError } from "./errors.ts";
import { fails, fixture, ok, replayedYtDlp } from "./testing/harness.ts";

// Recorded on 2026-12-06 with yt-dlp 2026.08.19 through driver.py, trimmed of
// stream URLs and of YouTube's visitor cookies (fixtures/*.jsonl).

const VIDEO_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const CHANNEL_URL = "https://www.youtube.com/channel/UC4QobU6STFB0P71PMvOGN5A/videos";
const JAR = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsynthetic-session\n";

describe("recorded yt-dlp output", () => {
	it("returns single-video metadata", async () => {
		const { ytdlp, driver } = replayedYtDlp();
		driver.answer(fixture("video.jsonl"));
		const result = await ytdlp.extractInfo(VIDEO_URL);
		expect(result.ok && result.value).toMatchObject({ id: "jNQXAC9IVRw", title: "Me at the zoo" });
		const [request] = driver.requests();
		expect(request).toMatchObject({
			action: "extract",
			url: VIDEO_URL,
			params: {
				skip_download: true,
				noplaylist: true,
				quiet: true,
				extractor_args: { "youtubepot-bgutilhttp": { disable: ["True"] } },
			},
			cookie: "# Netscape HTTP Cookie File\n",
		});
	});

	it("returns a flat channel listing with typed entries", async () => {
		const { ytdlp, driver } = replayedYtDlp();
		driver.answer(fixture("channel-videos.jsonl"));
		const result = await ytdlp.listEntries(CHANNEL_URL, { playlistItems: ":3:1" });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.id).toBe("UC4QobU6STFB0P71PMvOGN5A");
		expect(result.value.entries.map((entry) => entry.id)).toEqual(["jNQXAC9IVRw"]);
		expect(driver.requests()[0]?.params).toMatchObject({
			skip_download: true,
			extract_flat: true,
			playlist_items: ":3:1",
		});
	});

	it("rejects a listing whose entries lack IDs", async () => {
		const { ytdlp, driver } = replayedYtDlp();
		driver.answer([ok({ _type: "playlist", id: "PL", entries: [{ title: "no id" }] })]);
		const result = await ytdlp.listEntries(CHANNEL_URL);
		expect(result).toMatchObject({ ok: false, failure: { kind: "other", reason: "incomplete" } });
	});

	it("classifies an unavailable video and logs only its category", async () => {
		const { ytdlp, driver, logLines } = replayedYtDlp();
		driver.answer(fixture("unavailable.jsonl"));
		const result = await ytdlp.extractInfo("https://www.youtube.com/watch?v=aaaaaaaaaaa");
		expect(result).toEqual({
			ok: false,
			failure: {
				kind: "unavailable",
				reason: "unavailable",
				message: "ERROR: [youtube] aaaaaaaaaaa: This video is unavailable",
			},
		});
		expect(logLines.join("\n")).not.toContain("aaaaaaaaaaa");
		expect(logLines).toContain("yt-dlp metadata fetch failed: reason=unavailable");
	});

	it("identifies failed channel and playlist metadata requests without logging arbitrary URL data", async () => {
		const { ytdlp, driver, logLines } = replayedYtDlp();
		for (const url of [CHANNEL_URL, "https://www.youtube.com/playlist?list=LL", `${CHANNEL_URL}?token=private`]) {
			driver.answer([fails("unknown failure")]);
			await ytdlp.listEntries(url);
		}
		expect(logLines).toContain("yt-dlp metadata fetch failed: reason=unknown channel_id=UC4QobU6STFB0P71PMvOGN5A");
		expect(logLines).toContain("yt-dlp metadata fetch failed: reason=unknown playlist_id=LL");
		expect(logLines.join("\n")).not.toContain("private");
	});

	it("reports a missing podcasts tab without logging a failure", async () => {
		const { ytdlp, driver, logLines } = replayedYtDlp();
		driver.answer(fixture("no-podcasts-tab.jsonl"));
		const result = await ytdlp.listEntries("https://www.youtube.com/channel/UC4QobU6STFB0P71PMvOGN5A/podcasts");
		expect(result).toEqual({
			ok: false,
			failure: { kind: "other", reason: "no_tab", message: "This channel does not have a podcasts tab" },
		});
		expect(logLines).toEqual([]);
	});
});

describe("options from the application settings", () => {
	it("pass the PO token provider URL and every download option", async () => {
		const { ytdlp, driver } = replayedYtDlp({
			pot_provider_url: "http://pot.example.com:4416",
			format: "bv*+ba/b",
			format_sort: "res:720,codec",
			limit_speed: 500,
			throttledratelimit: 50,
		});
		driver.answer([ok({ id: "jNQXAC9IVRw", title: "Me at the zoo" })]);
		const result = await ytdlp.download("jNQXAC9IVRw", { format: "worst" });
		expect(result.ok).toBe(true);
		expect(driver.requests()[0]).toMatchObject({
			action: "download",
			url: "jNQXAC9IVRw",
			params: {
				format: "worst",
				format_sort: ["res:720", "codec"],
				ratelimit: 500_000,
				throttledratelimit: 50_000,
				check_formats: "selected",
				merge_output_format: "mp4",
				outtmpl: `${driver.dir}/download/%(id)s.mp4`,
				extractor_args: { "youtubepot-bgutilhttp": { base_url: ["http://pot.example.com:4416"] } },
			},
		});
	});

	it("leaves cookies and the PO token settings out of anonymous lookups", async () => {
		const { ytdlp, driver } = replayedYtDlp({ cookie_import: true, pot_provider_url: "http://pot.example.com" });
		driver.answer([ok({ _type: "playlist", id: "UC4QobU6STFB0P71PMvOGN5A", channel_id: "UC", entries: [] })]);
		await ytdlp.listEntries("https://www.youtube.com/@jawed", { playlistEnd: 0, anonymous: true });
		const [request] = driver.requests();
		expect(request?.cookie).toBeNull();
		expect(request?.params).not.toHaveProperty("extractor_args");
		expect(request?.params).toMatchObject({ playlistend: 0 });
	});
});

describe("aborting errors", () => {
	it("stops the job on a bot check after the configured random sleep", async () => {
		const { ytdlp, driver, sleeps } = replayedYtDlp({ sleep_interval: 10 });
		driver.answer([fails("ERROR: [youtube] jNQXAC9IVRw: Sign in to confirm you're not a bot")]);
		await expect(ytdlp.extractInfo(VIDEO_URL)).rejects.toMatchObject({ name: "YtDlpAbortError", reason: "bot" });
		expect(sleeps).toEqual([5000]);
	});

	it("stops the job when the network is gone", async () => {
		const { ytdlp, driver } = replayedYtDlp();
		driver.answer([fails("ERROR: [youtube] jNQXAC9IVRw: Temporary failure in name resolution")]);
		await expect(ytdlp.download("jNQXAC9IVRw")).rejects.toBeInstanceOf(YtDlpAbortError);
	});

	it("reports a Python that cannot start", async () => {
		const { state } = replayedYtDlp();
		const ytdlp = createYtDlp({
			python: ["/nonexistent/python"],
			cacheDir: "/nonexistent",
			settings: state.settings,
			store: state.store,
		});
		await expect(ytdlp.version()).rejects.toBeInstanceOf(YtDlpProcessError);
	});

	it("reports a driver that ends without a result", async () => {
		const { ytdlp, driver } = replayedYtDlp();
		driver.answer("");
		await expect(ytdlp.extractInfo(VIDEO_URL)).rejects.toBeInstanceOf(YtDlpProcessError);
	});
});

describe("cookie jar", () => {
	it("sends the imported cookie through stdin and stores the jar yt-dlp saved", async () => {
		const { ytdlp, driver, state } = replayedYtDlp({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", JAR, null));
		const rotated = JAR.replace("synthetic-session", "synthetic-rotated");
		driver.answer([ok({ id: "jNQXAC9IVRw" }, rotated)]);
		await ytdlp.extractInfo(VIDEO_URL);
		expect(driver.requests()[0]?.cookie).toBe(JAR);
		expect(state.get("cookie")).toBe(rotated);
		expect(state.rows.get("cookie")?.expiresAt).toBeNull();
	});

	it("keeps the anonymous jar for 30 minutes while no cookie is imported", async () => {
		const { ytdlp, driver, state } = replayedYtDlp();
		driver.answer(fixture("video.jsonl"));
		const before = Date.now();
		await ytdlp.extractInfo(VIDEO_URL);
		expect(state.get("cookie_temp")).toContain("synthetic-visitor");
		const expiresAt = state.rows.get("cookie_temp")?.expiresAt ?? 0;
		expect(expiresAt - before).toBeGreaterThanOrEqual(30 * 60 * 1000);
		expect(state.get("cookie")).toBeNull();
	});
});

describe("download progress", () => {
	it("turns yt-dlp's progress into the task line in decimal SI units", async () => {
		const { ytdlp, driver } = replayedYtDlp();
		const progress = {
			event: "progress",
			status: "downloading",
			id: "jNQXAC9IVRw",
			title: "Me at the zoo",
			downloaded_bytes: 1024,
			total_bytes: null,
			total_bytes_estimate: 4096,
			speed: 1024,
			_percent_str: " 25.0%",
			_eta_str: "00:03",
		};
		driver.answer([progress, ok({ id: "jNQXAC9IVRw" })]);
		const seen: unknown[] = [];
		await ytdlp.download("jNQXAC9IVRw", { onProgress: (update) => seen.push(update) });
		expect(seen).toMatchObject([
			{
				videoId: "jNQXAC9IVRw",
				title: "Me at the zoo",
				fraction: 0.25,
				message: "25.0% of ~4.1 kB at 1.0 kB/s - time left: 00:03",
			},
		]);
	});

	it("reads exact sizes, unknown parts as N/A, and nothing but processing without a percentage", () => {
		const raw = {
			event: "progress",
			status: "downloading",
			id: "a",
			title: "A",
			downloaded_bytes: 54_586_500,
			total_bytes: 120_500_000,
			total_bytes_estimate: null,
			speed: 3_200_000,
			_percent_str: "45.3%",
			_eta_str: "00:30",
		} as const;
		expect(progress(raw).message).toBe("45.3% of 120.5 MB at 3.2 MB/s - time left: 00:30");
		expect(progress({ ...raw, total_bytes: 2_500_000_000, speed: 950 }).message).toBe(
			"45.3% of 2.5 GB at 950 B/s - time left: 00:30",
		);
		expect(progress({ ...raw, total_bytes: null, speed: null }).message).toBe("45.3% of N/A at N/A - time left: 00:30");
		expect(progress({ ...raw, _eta_str: null })).toMatchObject({ message: "processing", fraction: null });
		expect(progress({ ...raw, _percent_str: null }).message).toBe("processing");
	});
});
