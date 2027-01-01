import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { PgliteDatabase } from "../../shared/db/pglite.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, video } from "../../shared/db/schema/index.ts";
import { dispatchSchedules, type JobContext } from "../../shared/jobs/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { listMessages } from "../../shared/runtime/messages.ts";
import { failure } from "../../shared/ytdlp/errors.ts";
import { YtDlpAbortError } from "../../shared/ytdlp/index.ts";
import { ok, replayedYtDlp } from "../../shared/ytdlp/testing/harness.ts";
import { channelTabs } from "../channels/remote.ts";
import { createPendingList, type PendingDeps } from "../downloads/pending.ts";
import { applyStartupDefaults, createSettingsService } from "../settings/index.ts";
import { savePolicy } from "./check-policy.ts";
import { type DueDeps, findDue, OBSERVATION_PREFIX } from "./due.ts";
import { reconcileWindow } from "./rolling-window.ts";
import { scanSubscriptions } from "./scan.ts";

// Ported from django:download/tests/test_src/test_scheduled_subscriptions.py: the due-channel pass with the real
// PendingList, plan and routes on PostgreSQL (PGlite). yt-dlp is the only double, answering like Django's YtWrap mock:
// one entry per channel tab, "broken" channels fail.

const NOW = new Date("2026-01-05T11:15:00Z");
const HOUR = 3_600_000;
const SIZES = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };

type Answer = { ok: true; value: unknown } | { ok: false; failure: ReturnType<typeof failure> };

let database: PgliteDatabase;
let mediaDir: string;
let clock: Date;
let listed: string[];
let extracted: string[];
let listing: (url: string) => Answer;
let extract: (url: string) => Answer;
let channelFailure: Error | null;

function defaultListing(url: string): Answer {
	const id = url.split("/").at(-2) ?? "";
	if (id === "broken") return { ok: false, failure: failure("unavailable") };
	return {
		ok: true,
		value: {
			_type: "playlist",
			id,
			entries: [{ id: `${id}00000001`, title: id, duration: 60, upload_date: "20260105" }],
		},
	};
}

function defaultExtract(url: string): Answer {
	const id = new URL(url).searchParams.get("v") ?? "";
	const owner = id.replace(/00000001$/, "");
	return { ok: true, value: { id, title: id, channel: owner, channel_id: owner, duration: 60 } };
}

const fakeYtdlp = {
	listEntries: async (url: string) => {
		listed.push(url);
		return listing(url);
	},
	extractInfo: async (url: string) => {
		extracted.push(url);
		return extract(url);
	},
} as unknown as PendingDeps["ytdlp"];

/** The client the checks use: the double above, or the real client on a replayed driver. */
let ytdlp: PendingDeps["ytdlp"];

function pendingDeps(): PendingDeps {
	return {
		database,
		ytdlp,
		settings: async () => ({ sleepInterval: null, sizes: SIZES }),
		videoThumb: async () => {},
		channel: async (channelId) => {
			if (channelFailure) throw channelFailure;
			return { channel_id: channelId, channel_name: channelId };
		},
		playlist: async () => null,
		isShorts: async () => false,
		timeZone: "UTC",
	};
}

function deps(): DueDeps {
	return {
		database,
		timeZone: "UTC",
		clock: () => clock,
		queueVideos: (urls, options, task) => createPendingList(pendingDeps(), options, task).parseUrlList(urls),
		observeChannel: async (urls, options, task) => {
			const pending = createPendingList(pendingDeps(), { ...options, observeChannel: true }, task);
			return pending.observation(await pending.parseUrlList(urls));
		},
		channelTabs: (channelId) => channelTabs(ytdlp, channelId, SIZES),
		sleep: async () => {},
	};
}

const task: JobContext = {
	taskId: "task",
	name: "update_subscribed",
	retryCount: 0,
	progress: async () => {},
	checkpoint: async () => false,
};

/** The listed channels, as Django's tests read them from the YtWrap mock. */
function listedChannels(): Set<string> {
	return new Set(listed.map((url) => url.split("/").at(-2) ?? url));
}

async function addChannel(
	id: string,
	fields: {
		subscribed?: boolean;
		next?: Date | null;
		policy?: string;
		tabs?: string[];
		overrides?: Record<string, unknown>;
		state?: Record<string, unknown>;
	} = {},
) {
	await database.db.insert(channel).values({
		id,
		name: id,
		description: "",
		active: true,
		subscribed: fields.subscribed ?? true,
		lastRefresh: 0,
		overrides: fields.overrides ?? {},
		metadata: { channel_tabs: fields.tabs ?? ["videos"] },
		nextSubscriptionCheck: fields.next ?? null,
		subscriptionSchedule: fields.state ?? {},
		checkGeneration: 0,
		checkPolicy: fields.policy ?? "inherit",
	});
}

async function plan(id: string) {
	const [row] = await database.rows(sql`
		SELECT next_subscription_check AS next, subscription_schedule AS state FROM channel WHERE id = ${id}
	`);
	return {
		next: row?.next === null ? null : new Date(String(row?.next)),
		state: row?.state as Record<string, unknown>,
	};
}

async function observations() {
	return (await listMessages(database, OBSERVATION_PREFIX)) as Record<string, unknown>[];
}

function app() {
	const authenticate: Authenticate = async () => ({ userId: 1, isAdmin: true });
	return createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		subscriptions: {
			database,
			enqueue: (async () => {
				throw new Error("unexpected enqueue");
			}) as never,
			timeZone: "UTC",
			now: () => clock,
		},
	});
}

async function api(method: string, path: string, body?: unknown) {
	const response = await app().request(path, {
		method,
		...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	const text = await response.text();
	return { status: response.status, text, data: JSON.parse(text) as Record<string, unknown> };
}

beforeEach(async () => {
	mediaDir = await mkdtemp(join(tmpdir(), "due-"));
	database = await createMigratedPgliteDatabase();
	await applyStartupDefaults(database);
	await createSettingsService(database).update({ subscriptions: { auto_start: true } } as never);
	clock = NOW;
	listed = [];
	extracted = [];
	listing = defaultListing;
	extract = defaultExtract;
	channelFailure = null;
	ytdlp = fakeYtdlp;
});

afterEach(async () => {
	await rm(mediaDir, { recursive: true, force: true });
	await database.close();
});

describe("due channel checks", () => {
	it("persists the plan and rediscovers without queueing twice", async () => {
		await addChannel("new");
		await addChannel("later", { next: new Date(NOW.getTime() + 2 * HOUR) });
		await addChannel("left", { subscribed: false });
		await addChannel("broken");

		expect(await findDue(deps())).toBe(1);
		expect(listedChannels()).toEqual(new Set(["new", "broken"]));
		const fresh = await plan("new");
		expect(fresh.next?.getTime()).toBeGreaterThan(NOW.getTime());
		expect(fresh.next?.getTime()).toBeLessThanOrEqual(NOW.getTime() + 6 * HOUR);
		expect(fresh.state.discovered).toEqual({ new00000001: "2026-01-05" });
		const broken = await plan("broken");
		expect(broken.state.outcome).toBe("error");
		expect(broken.next).toEqual(new Date(NOW.getTime() + HOUR));
		const rows = await observations();
		expect(new Set(rows.map((row) => row.outcome))).toEqual(new Set(["failed", "success"]));
		expect(rows.find((row) => row.outcome === "failed")?.reason).toBe("unavailable");
		const downloads = await database.rows(sql`SELECT metadata FROM download`);
		expect(downloads).toHaveLength(1);
		expect(downloads[0]?.metadata).toMatchObject({ auto_start: true });

		listed = [];
		expect(await findDue(deps())).toBe(0);
		expect(listed).toEqual([]);

		clock = fresh.next as Date;
		await database.rows(sql`UPDATE channel SET subscribed = false WHERE id IN ('broken', 'later')`);
		expect(await findDue(deps())).toBe(0);
		expect(listed).toHaveLength(1);
		expect((await plan("new")).state.discovered).toEqual({});
		expect(await database.rows(sql`SELECT 1 FROM download`)).toHaveLength(1);
	});

	const readbacks: [string, Record<string, unknown>][] = [
		["disabled", { outcome: "skipped", reason: "no_enabled_video_types" }],
		["no_tabs", { outcome: "skipped", reason: "no_enabled_video_types" }],
		["empty", { outcome: "empty" }],
		["listing", { outcome: "failed", stage: "listing", reason: "rate_limit" }],
		["channel_details", { outcome: "failed", stage: "channel_details", reason: "network" }],
		["video_details", { outcome: "failed", stage: "video_details", reason: "network" }],
	];
	for (const policy of ["auto", "0 12 *"]) {
		for (const [kind, expected] of readbacks) {
			it(`reads back the result of a check (${kind}, ${policy})`, async () => {
				await addChannel("fixture", {
					policy,
					next: NOW,
					tabs: kind === "no_tabs" ? [] : ["videos"],
					overrides: kind === "disabled" ? { subscriptions_channel_size: 0 } : {},
				});
				const secret = "connection failed https://example.com/?secret=hidden";
				if (kind === "empty" || kind === "no_tabs") {
					listing = () => ({ ok: true, value: { _type: "playlist", id: "x", entries: [] } });
				} else if (kind === "listing") {
					listing = () => ({ ok: false, failure: failure("HTTP Error 429 https://example.com/?secret=hidden") });
				} else if (kind === "channel_details") {
					channelFailure = new Error(secret);
				} else if (kind === "video_details") {
					extract = () => ({ ok: false, failure: failure(secret) });
				}

				expect(await findDue(deps())).toBe(0);
				// A channel without tabs looks up each of them once.
				expect(listed).toHaveLength(({ disabled: 0, no_tabs: 3 } as Record<string, number>)[kind] ?? 1);
				const { state } = await plan("fixture");
				expect(state.last_check).toEqual(expected);
				if (expected.outcome === "skipped" && policy === "auto") expect(state.outcome).toBe("skipped");
				const answer = await api("GET", "/api/channel/fixture/schedule/");
				expect(answer.status).toBe(200);
				expect(answer.data.last_check).toEqual(expected);
				expect(answer.text).not.toContain("secret=hidden");
			});
		}
	}

	for (const earlierRateLimit of [false, true]) {
		it(`ends the other videos and tabs on a lost connection (earlier rate limit: ${earlierRateLimit})`, async () => {
			await createSettingsService(database).update({ subscriptions: { shorts_channel_size: 5 } } as never);
			let calls = 0;
			listing = () => {
				calls += 1;
				if (earlierRateLimit && calls === 1) return { ok: false, failure: failure("HTTP Error 429") };
				return { ok: true, value: { _type: "playlist", id: "x", entries: [{ id: "first" }, { id: "second" }] } };
			};
			extract = () => {
				throw new YtDlpAbortError("bot");
			};
			await addChannel("fixture", { tabs: ["videos", "shorts"] });

			expect(await findDue(deps())).toBe(0);
			expect(extracted).toHaveLength(1);
			expect(listed).toHaveLength(earlierRateLimit ? 2 : 1);
			const expected = earlierRateLimit
				? { stage: "listing", reason: "rate_limit" }
				: { stage: "video_details", reason: "bot" };
			expect((await plan("fixture")).state.last_check).toEqual({ outcome: "failed", ...expected });
			const [observation, ...others] = await observations();
			expect(others).toEqual([]);
			expect(observation).toMatchObject(expected);
		});
	}

	for (const [kind, entries] of [
		["string", ""],
		["mapping", {}],
		["integer", 7],
		["list", []],
	] as const) {
		it(`validates the container of a strict listing (${kind})`, async () => {
			// The real client validates what the yt-dlp driver answers.
			const replayed = replayedYtDlp();
			replayed.driver.answer([ok({ _type: "playlist", id: "x", entries })]);
			ytdlp = replayed.ytdlp;
			await addChannel("fixture");
			expect(await findDue(deps())).toBe(0);
			expect((await plan("fixture")).state.last_check).toEqual(
				kind === "list" ? { outcome: "empty" } : { outcome: "failed", stage: "listing", reason: "incomplete" },
			);
		});
	}

	it("leaves channel plans alone in manual and playlist scans", async () => {
		await addChannel("later", { next: new Date(NOW.getTime() + 2 * HOUR) });
		expect(await scanSubscriptions(deps(), "playlists", task)).toBe(0);
		expect(listed).toEqual([]);
		expect(await scanSubscriptions(deps(), null, task)).toBe(1);
		expect(listed).toHaveLength(1);
		expect((await plan("later")).next).toEqual(new Date(NOW.getTime() + 2 * HOUR));
	});

	for (const [error, outcome, hours] of [
		["network timed out", "error", 1],
		["private video", "surprise", 6],
	] as const) {
		it(`tells a failed full extraction from an expected skip (${outcome})`, async () => {
			extract = () => ({ ok: false, failure: failure(error) });
			await addChannel("new");
			expect(await findDue(deps())).toBe(0);
			expect(extracted).toHaveLength(1);
			const { next, state } = await plan("new");
			expect(state.outcome).toBe(outcome);
			if (outcome === "error") expect(next).toEqual(new Date(NOW.getTime() + hours * HOUR));
			else {
				expect(next?.getTime()).toBeGreaterThan(NOW.getTime());
				expect(next?.getTime()).toBeLessThanOrEqual(NOW.getTime() + hours * HOUR);
			}
			expect(await database.rows(sql`SELECT 1 FROM download`)).toEqual([]);
		});
	}

	it("keeps the precision of archived publications in a mixed history", async () => {
		await addChannel("new", { tabs: [] });
		listing = () => ({ ok: true, value: { _type: "playlist", id: "x", entries: [] } });
		const published = [0, 1, 2, 3].map((i) => [String(i), new Date(Date.UTC(2026, 0, 5, 10) - i * 7 * 24 * HOUR)]);
		for (const [id, at] of [...published, ["date-only", new Date("2026-01-04T00:00:00Z")]] as [string, Date][]) {
			await database.db.insert(video).values({
				id,
				channelId: "new",
				title: id,
				published: at,
				lastRefresh: 0,
				videoType: "videos",
				active: true,
				duration: 1,
				mediaUrl: `new/${id}.mp4`,
				mediaSize: 1,
				tags: [],
				metadata: { streams: [] },
				podcast: false,
			});
		}
		await findDue(deps());
		const { state } = await plan("new");
		const history = state.history as Record<string, string>;
		expect(history["date-only"]).toBe("2026-01-04");
		expect(history["0"]).toBe("2026-01-05T10:00:00+00:00");
		expect(state.next_prediction).toEqual([1768208400, 1768215600, false]);
	});

	it("persists policies and checks only due channels", async () => {
		for (const id of ["global", "explicit", "disabled"]) await addChannel(id);
		const globalUrl = "/api/task/channel-checks/";
		const explicit = "/api/channel/explicit/schedule/";
		const disabled = "/api/channel/disabled/schedule/";

		expect((await api("GET", globalUrl)).data.schedule).toBe("auto");
		expect((await api("GET", explicit)).data.schedule).toBe("inherit");
		expect((await api("POST", globalUrl, { schedule: "0 12 *" })).status).toBe(200);
		expect((await api("POST", explicit, { schedule: "auto" })).status).toBe(200);
		expect((await api("POST", disabled, { schedule: "off" })).status).toBe(200);
		expect(await findDue(deps())).toBe(1);
		expect(listedChannels()).toEqual(new Set(["explicit"]));
		expect((await api("GET", explicit)).data.reason).toBe("fallback");
		expect((await api("GET", disabled)).data.next_due).toBeNull();
		expect((await api("GET", disabled)).data.source).toBe("channel");

		clock = new Date("2026-01-05T12:00:00Z");
		listed = [];
		expect(await findDue(deps())).toBe(1);
		expect(listedChannels()).toEqual(new Set(["global"]));
		listed = [];
		expect(await findDue(deps())).toBe(0);
		expect(listed).toEqual([]);

		expect((await api("POST", globalUrl, { schedule: "off" })).status).toBe(200);
		expect((await api("GET", "/api/channel/global/schedule/")).data.next_due).toBeNull();
		expect((await api("GET", explicit)).data.effective).toBe("auto");
		expect((await api("POST", explicit, { schedule: "custom:0 13/2 1" })).status).toBe(400);
		expect((await api("POST", explicit, { schedule: "0 13 1" })).status).toBe(200);
		expect((await api("GET", explicit)).data.next_due).toBe("2026-01-05T13:00:00+00:00");
		clock = new Date("2026-01-05T13:00:00Z");
		await findDue(deps());
		expect(listedChannels()).toEqual(new Set(["explicit"]));
		expect((await api("GET", explicit)).data.next_due).toBe("2026-01-12T13:00:00+00:00");
		expect((await api("POST", explicit, { schedule: "inherit" })).status).toBe(200);
		expect((await api("GET", explicit)).data.source).toBe("global");
		expect((await api("GET", explicit)).data.effective).toBe("off");
		listed = [];
		expect(await findDue(deps())).toBe(0);
		expect(listed).toEqual([]);
		await scanSubscriptions(deps(), null, task);
		expect(listedChannels()).toEqual(new Set(["global", "explicit", "disabled"]));
	});

	it("answers like Django for bad input, unknown channels and other zones", async () => {
		await addChannel("UCzone", { next: new Date("2026-01-05T13:00:00Z"), policy: "0 14 *" });
		expect(await api("POST", "/api/task/channel-checks/", { schedule: "every full moon" })).toMatchObject({
			status: 400,
			data: { error: "Invalid value for minutes. Must be an integer." },
		});
		expect(await api("POST", "/api/task/channel-checks/", ["0 12 *"])).toMatchObject({
			status: 400,
			data: { error: "Enter a valid schedule." },
		});
		expect(await api("POST", "/api/task/channel-checks/", { schedule: "inherit" })).toMatchObject({
			status: 400,
			data: { error: "expected three cron schedule fields" },
		});
		expect(await api("POST", "/api/channel/UCunknown/schedule/", { schedule: "nope" })).toMatchObject({ status: 400 });
		expect(await api("POST", "/api/channel/UCunknown/schedule/", { schedule: "off" })).toMatchObject({
			status: 404,
			data: { detail: "Not found." },
		});
		expect(await api("GET", "/api/channel/UCunknown/schedule/")).toMatchObject({ status: 404 });
		// A failed change creates no global row.
		expect(await database.rows(sql`SELECT 1 FROM task_schedule WHERE name = 'channel_checks'`)).toEqual([]);
		expect((await api("DELETE", "/api/task/channel-checks/")).status).toBe(405);
		const berlin = await createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate: async () => ({ userId: 1, isAdmin: true }),
			subscriptions: { database, enqueue: (async () => "") as never, timeZone: "Europe/Berlin" },
		}).request("/api/channel/UCzone/schedule/");
		expect(await berlin.json()).toEqual({
			schedule: "0 14 *",
			effective: "0 14 *",
			source: "channel",
			subscribed: true,
			next_due: "2026-01-05T14:00:00+01:00",
			last_check: null,
			reason: null,
			timezone: "Europe/Berlin",
		});
	});

	it("checks only the active tab and lets a channel override re-enable Shorts", async () => {
		await createSettingsService(database).update({ subscriptions: { shorts_channel_size: 0 } } as never);
		const windows = { rolling_window_size: 2, rolling_window_shorts_size: 4 };
		await addChannel("mixed", { tabs: ["videos", "shorts"], overrides: windows });
		await addChannel("override", {
			tabs: ["videos", "shorts"],
			overrides: { ...windows, subscriptions_shorts_channel_size: 3, subscriptions_channel_size: 0 },
		});
		const calls: unknown[] = [];
		await findDue({
			...deps(),
			reconcileWindow: async (id, _entries, limit, _config, _task, _variants, type) => {
				calls.push([id, type, limit]);
			},
		});
		expect(listed).toEqual([
			"https://www.youtube.com/channel/mixed/videos",
			"https://www.youtube.com/channel/override/shorts",
		]);
		expect(calls).toEqual([
			["mixed", "videos", 2],
			["override", "shorts", 4],
		]);
	});

	it("skips both cleanups when channel details fail after a successful tab", async () => {
		await addChannel("mixed", {
			tabs: ["videos", "shorts"],
			overrides: { rolling_window_size: 2, rolling_window_shorts_size: 3 },
		});
		listing = (url) => {
			if (listed.length === 2) channelFailure = new Error("unavailable");
			return defaultListing(url);
		};
		const calls: unknown[] = [];
		await findDue({
			...deps(),
			reconcileWindow: async (id) => {
				calls.push(id);
			},
		});
		expect(listed).toHaveLength(2);
		expect((await plan("mixed")).state.last_check).toMatchObject({ outcome: "failed", stage: "channel_details" });
		expect(calls).toEqual([]);
	});

	it.each(["listing", "video_details"])("skips all cleanup for an unassigned %s failure", async (stage) => {
		await addChannel("mixed", {
			tabs: ["videos", "shorts"],
			overrides: { rolling_window_size: 2, rolling_window_shorts_size: 3 },
		});
		const calls: unknown[] = [];
		await findDue({
			...deps(),
			observeChannel: async (urls, options) => {
				const { entries, added, discovered } = await deps().observeChannel(urls, options);
				expect(entries.size).toBe(2);
				return {
					entries,
					added,
					discovered,
					failure: { stage, reason: "unavailable" },
					...(stage === "listing" ? {} : { failedTabs: new Set<string>() }),
				};
			},
			reconcileWindow: async (id) => {
				calls.push(id);
			},
		});
		expect(calls).toEqual([]);
	});

	it("keeps a failed extraction out of cleanup without losing the complete listing", async () => {
		await addChannel("mixed", {
			tabs: ["videos", "shorts"],
			overrides: { rolling_window_size: 2, rolling_window_shorts_size: 3 },
		});
		listing = (url) => ({ ok: true, value: { entries: [{ id: url.endsWith("/shorts") ? "broken" : "new" }] } });
		extract = (url) => (url.endsWith("broken") ? { ok: false, failure: failure("unavailable") } : defaultExtract(url));
		const calls: unknown[] = [];
		await findDue({
			...deps(),
			reconcileWindow: async (_id, _entries, limit, _config, _task, _variants, type) => {
				calls.push([type, limit]);
			},
		});
		expect(calls).toEqual([["videos", 2]]);
		expect((await plan("mixed")).state.last_check).toMatchObject({ outcome: "failed", stage: "video_details" });
	});

	it.each(["videos", "shorts"] as const)("reuses the successful tab when the %s listing fails", async (broken) => {
		await addChannel("mixed", {
			tabs: ["videos", "shorts"],
			overrides: { rolling_window_size: 2, rolling_window_shorts_size: 3 },
		});
		await database.rows(sql`INSERT INTO video(id,title,channel_id,last_refresh,video_type,active,duration,media_url,media_size,tags,metadata,podcast)
			SELECT id,id,'mixed',0,kind,true,1,id,1,'[]','{}',false
			FROM (VALUES ('old-video','videos'),('old-short','shorts'),('current-video','videos'),('current-short','shorts')) AS uploads(id,kind)`);
		listing = (url) =>
			url.endsWith(`/${broken}`)
				? { ok: false, failure: failure("unavailable") }
				: { ok: true, value: { entries: [{ id: broken === "videos" ? "current-short" : "current-video" }] } };
		const calls: unknown[] = [];
		await findDue({
			...deps(),
			reconcileWindow: async (channelId, entries, fetchedLimit, config, task, variants, type) => {
				calls.push([type, fetchedLimit]);
				await reconcileWindow(
					{ database, ytdlp, mediaDir },
					channelId,
					config,
					task,
					{ entries, fetchedLimit, variants },
					type,
				);
			},
		});
		expect(listed).toHaveLength(2);
		expect(calls).toEqual(broken === "videos" ? [["shorts", 3]] : [["videos", 2]]);
		expect(await database.rows(sql`SELECT id FROM video WHERE id LIKE 'old-%'`)).toEqual([
			{ id: broken === "videos" ? "old-video" : "old-short" },
		]);
		expect((await plan("mixed")).state.last_check).toMatchObject({ outcome: "failed", stage: "listing" });
	});

	it.each(["videos", "shorts"] as const)(
		"an invalid %s size leaves the other tab's limit in place",
		async (invalid) => {
			await addChannel("mixed", {
				tabs: ["videos", "shorts"],
				overrides: {
					rolling_window_size: invalid === "videos" ? 0 : 2,
					rolling_window_shorts_size: invalid === "shorts" ? 0 : 3,
				},
			});
			const calls: unknown[] = [];
			await findDue({
				...deps(),
				observeChannel: async (urls, options, task) => {
					calls.push(...urls.map((url) => [url.vid_type, url.limit]));
					return deps().observeChannel(urls, options, task);
				},
			});
			expect(calls).toContainEqual(invalid === "videos" ? ["shorts", 3] : ["videos", 2]);
		},
	);
	it("refreshes podcasts and the rolling window only after a successful listing", async () => {
		await addChannel("new");
		await addChannel("broken");
		const podcasts: string[] = [];
		const windows: [string, number, unknown][] = [];
		await findDue({
			...deps(),
			refreshPodcasts: async (channelId) => {
				podcasts.push(channelId);
				return true;
			},
			reconcileWindow: async (channelId, entries, fetchedLimit) => {
				windows.push([channelId, entries.length, fetchedLimit]);
			},
		});
		expect(podcasts).toEqual(["new"]);
		expect(windows).toEqual([["new", 1, 50]]);
	});

	it("gives an imported channel its tabs with the first check and retries a failed lookup", async () => {
		const onlyVideos = (url: string): Answer =>
			url.endsWith("/videos") ? defaultListing(url) : { ok: true, value: { _type: "playlist", id: "x", entries: [] } };
		await addChannel("imported", { tabs: [] });
		listing = () => {
			throw new YtDlpAbortError("network");
		};
		await expect(findDue(deps())).resolves.toBe(0);
		const { next } = await plan("imported");
		const [row] = await database.rows(sql`SELECT metadata FROM channel WHERE id = 'imported'`);
		expect(row?.metadata).toEqual({ channel_tabs: [] });
		listing = onlyVideos;
		clock = next as Date;
		expect(await findDue(deps())).toBe(1);
		const [after] = await database.rows(sql`SELECT metadata FROM channel WHERE id = 'imported'`);
		expect(after?.metadata).toEqual({ channel_tabs: ["videos"] });
	});
});

describe("plans of converted channels", () => {
	// A channel as the Django conversion leaves it: plan columns and the adaptive state unchanged.
	const stored = new Date("2026-01-12T10:15:00Z");
	const state = {
		checked_at: 1767611700,
		prediction: [1767603600, 1767610800, false],
		discovered: {},
		outcome: "hit",
		next_at: stored.getTime() / 1000,
		next_prediction: [1768208400, 1768215600, false],
		reason: "checkpoint",
		history: {
			a: "2025-12-15T10:00:00+00:00",
			b: "2025-12-22T10:00:00+00:00",
			c: "2025-12-29T10:00:00+00:00",
			d: "2026-01-05T10:00:00+00:00",
		},
		last_check: { outcome: "success" },
	};

	async function dispatched(at: Date): Promise<string[]> {
		const queued: string[] = [];
		await dispatchSchedules({
			database,
			queue: {
				enqueue: async (name, data) => {
					queued.push(`${name}:${JSON.stringify(data)}`);
					return "id";
				},
			},
			timeZone: "UTC",
			minute: at,
		});
		return queued;
	}

	it("checks each subscribed channel at its stored next check and continues its plan", async () => {
		await addChannel("UCmigrated", { policy: "auto", next: stored, state });
		await addChannel("UCfixed", { policy: "0 12 *", next: new Date("2026-01-12T12:00:00Z") });

		clock = new Date(stored.getTime() - 60_000);
		expect(await dispatched(clock)).toEqual([]);
		expect(await findDue(deps())).toBe(0);
		expect(listed).toEqual([]);

		clock = stored;
		expect(await dispatched(clock)).toEqual(['update_subscribed:{"automatic":"channels"}']);
		listing = () => ({
			ok: true,
			value: {
				_type: "playlist",
				id: "x",
				entries: [{ id: "e", title: "e", timestamp: Date.UTC(2026, 0, 12, 10) / 1000 }],
			},
		});
		await findDue(deps());
		expect(listedChannels()).toEqual(new Set(["UCmigrated"]));
		const { state: after } = await plan("UCmigrated");
		// The stored prediction is the window this check confirms.
		expect(after.prediction).toEqual([1768208400, 1768215600, false]);
		expect(after.outcome).toBe("hit");
		expect(Object.keys(after.history as object).sort()).toEqual(["a", "b", "c", "d", "e"]);
		expect((await plan("UCfixed")).next).toEqual(new Date("2026-01-12T12:00:00Z"));

		clock = new Date("2026-01-12T12:00:00Z");
		listed = [];
		await findDue(deps());
		expect(listedChannels()).toEqual(new Set(["UCfixed"]));
		expect((await plan("UCfixed")).next).toEqual(new Date("2026-01-13T12:00:00Z"));
	});

	it("writes observations the documented query reads from runtime_value", async () => {
		await addChannel("new");
		await findDue(deps());
		// docs/channel-check-observations.md with the psql variables filled in.
		const rows = await database.rows(sql`
			WITH observations AS MATERIALIZED (
				SELECT value::jsonb AS observation
				FROM runtime_value
				WHERE key LIKE 'channel-check-observation:%' AND expires_at > now()
			)
			SELECT observation FROM observations
			WHERE (observation->>'checked_at')::bigint >= extract(epoch FROM '2026-01-01T00:00:00Z'::timestamptz)
				AND (observation->>'checked_at')::bigint < extract(epoch FROM '2026-01-08T00:00:00Z'::timestamptz)
		`);
		expect(rows.map((row) => row.observation)).toEqual([
			{
				checked_at: NOW.getTime() / 1000,
				outcome: "success",
				delay_seconds: [],
				date_only: 1,
				unknown: 0,
				unusable_exact: 0,
			},
		]);
		const [expiry] = await database.rows(sql`
			SELECT expires_at - now() > interval '7 days 23 hours' AS eight_days FROM runtime_value
			WHERE key LIKE 'channel-check-observation:%'
		`);
		expect(expiry?.eight_days).toBe(true);
	});

	it("does not restore a plan that changed during the check", async () => {
		await addChannel("UCrace");
		const base = deps();
		const racing: DueDeps = {
			...base,
			observeChannel: async (urls, options, job) => {
				const seen = await base.observeChannel(urls, options, job);
				await savePolicy(database, { policy: "0 12 *", channelId: "UCrace", timeZone: "UTC", now: NOW });
				return seen;
			},
		};
		await findDue(racing);
		const { next, state } = await plan("UCrace");
		expect(next).toEqual(new Date("2026-01-05T12:00:00Z"));
		expect(state).toEqual({});
		expect(await observations()).toEqual([]);
	});
});
