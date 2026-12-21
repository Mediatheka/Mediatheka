import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../app.ts";
import { insertAccount } from "../../../features/auth/accounts.ts";
import {
	type ChannelIndexDeps,
	indexChannel,
	indexDescribedChannel,
} from "../../../features/channels/index-channel.ts";
import { expiringFirst } from "../../../features/downloads/downloader.ts";
import { createPendingList, type PendingDeps } from "../../../features/downloads/pending.ts";
import { PENDING_QUEUE } from "../../../features/downloads/service.ts";
import { checkAvailability, OUTAGE_FAILURES } from "../../../features/maintenance/availability.ts";
import { createReindex } from "../../../features/maintenance/refresh.ts";
import { applyStartupDefaults, createSettingsService } from "../../../features/settings/index.ts";
import { SubscriptionRefusedError } from "../../../features/subscriptions/channel-state.ts";
import { type DueDeps, EXPIRY_LEAD_SECONDS, findDue } from "../../../features/subscriptions/due.ts";
import { refreshChannelPodcasts } from "../../../features/subscriptions/podcasts.ts";
import { applyRetention, previewRetention } from "../../../features/subscriptions/retention.ts";
import { reconcileWindow } from "../../../features/subscriptions/rolling-window.ts";
import { settingsOf, subscriptionHandler } from "../../../features/subscriptions/subscribe.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import type { Authenticate } from "../../middleware/auth.ts";
import { runtimeQueue } from "../../runtime/queue.ts";
import { createStorage } from "../../storage/index.ts";
import { createArdCatalog } from "./catalog.ts";
import { API, createArdClient, type Fetch } from "./client.ts";

// Subscriptions to ARD shows against the answers recorded from ARD's API (fixtures/answers.json) on a fixed clock:
// the scheduled check, its variants and window, its plan around expiring episodes, the download order and the
// availability check that marks episodes ARD no longer offers. Nothing here calls the network.

const RESCHKE_ID = "Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3";
const SMILLA_ID = "Y3JpZDovL2Rhc2Vyc3RlLmRlL3NtaWxsYXMtZ2VzcHVlci1mdWVyLXNjaG5lZQ";
const RESCHKE = `ard.${RESCHKE_ID}`;
const SMILLA = `ard.${SMILLA_ID}`;
const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_VIDEO = "aaaaaaaaaaa";
// Two days after the newest recorded Reschke episode.
const NOW = new Date("2026-12-19T12:00:00Z");

type Answer = { status: number; body: unknown };
type Teaser = { id: string; longTitle: string; broadcastedOn: string; availableTo: string | null };
const answers: Record<string, Answer> = JSON.parse(
	readFileSync(join(import.meta.dirname, "fixtures", "answers.json"), "utf8"),
);
const groupingUrl = (id: string) => `${API}/pages/ard/grouping/${id}?seasoned=true&embedded=true`;
const itemUrl = (id: string) => `${API}/pages/ard/item/${id}?embedded=true&mcV6=true`;
const listingOf = (id: string, flags: string) =>
	Object.keys(answers).find(
		(url) => url.includes(`/widgets/ard/asset/${id}?`) && url.includes("pageSize=48") && url.includes(flags),
	) as string;
const RESCHKE_LISTING = listingOf(RESCHKE_ID, "seasoned=false");
const SMILLA_ALL = listingOf(SMILLA_ID, "seasoned=false");
function teasersOf(url: string): Teaser[] {
	const body = answers[url]?.body as { teasers: Teaser[] } | undefined;
	if (!body) throw new Error(`no recorded listing ${url}`);
	return body.teasers;
}
/** The 22 Reschke episodes, newest first as ARD lists them. */
const RESCHKE_EPISODES = teasersOf(RESCHKE_LISTING);

type Routes = Record<string, () => Response>;

/** The recorded API: every request is logged, one without a recording fails the test. */
function recorded(routes: Routes = {}): Fetch & { calls: string[] } {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		const route = routes[url];
		if (route) return route();
		const answer = answers[url];
		if (!answer) throw new Error(`no recorded ARD answer for ${url}`);
		return new Response(answer.body === null ? "" : JSON.stringify(answer.body), { status: answer.status });
	};
	return Object.assign(fetch, { calls });
}

/** A recorded answer with its body changed. */
function edited(url: string, change: (body: Record<string, unknown>) => unknown): () => Response {
	const body = structuredClone(answers[url]?.body) as Record<string, unknown>;
	return () => Response.json(change(body));
}

/** The Reschke listing without its newest episode, as ARD listed it before that one was published. */
const beforeNewest = edited(RESCHKE_LISTING, (body) => ({
	...body,
	teasers: (body.teasers as unknown[]).slice(1),
	pagination: { ...(body.pagination as object), totalElements: 21 },
}));

const noYtDlp = {
	extractInfo: async (url: string): Promise<never> => {
		throw new Error(`yt-dlp asked for ${url}`);
	},
	listEntries: async (url: string): Promise<never> => {
		throw new Error(`yt-dlp asked for ${url}`);
	},
};

const SIZES = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };
const epoch = (iso: string) => Math.trunc(Date.parse(iso) / 1000);
const api = (calls: readonly string[], kind: "grouping" | "widgets" | "item") =>
	calls.filter((url) => url.includes(kind === "widgets" ? "/widgets/" : `/pages/ard/${kind}/`));

let database: Database;
let clock: Date;
let fetch: ReturnType<typeof recorded>;
let sleeps: number;
let enqueued: [string, unknown][];
let sleepInterval: number | null;
let pageSize: number;

beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
	await applyStartupDefaults(database);
});
afterAll(async () => {
	await database.close();
});
beforeEach(async () => {
	for (const table of ["video_watch", "task_run_video", "download", "video", "channel", "runtime_queue_entry"]) {
		await database.rows(sql.raw(`DELETE FROM ${table}`));
	}
	await createSettingsService(database).update({ subscriptions: { auto_start: false } } as never);
	clock = NOW;
	fetch = recorded();
	sleeps = 0;
	enqueued = [];
	sleepInterval = null;
	pageSize = 48;
	// The registered ARD source reads the global fetch; no test may reach the network through it.
	vi.stubGlobal("fetch", async (url: string) => {
		throw new Error(`network request to ${url}`);
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
});

function catalog() {
	const catalogs = createArdCatalog(createArdClient({ fetch, pageSize }), () => clock.getTime());
	return (id: string) => (id.startsWith("ard.") ? catalogs : null);
}

/** The pending list as the worker builds it, without artwork. */
function pendingDeps(): PendingDeps {
	const channelDeps: ChannelIndexDeps = {
		database,
		ytdlp: noYtDlp,
		sizes: async () => SIZES,
		channelArt: async () => {},
		catalog: catalog(),
	};
	return {
		database,
		ytdlp: noYtDlp,
		settings: async () => ({ sleepInterval, sizes: SIZES }),
		videoThumb: async () => {},
		channel: async () => {
			throw new Error("an ARD show is described by its catalog");
		},
		playlist: async () => null,
		isShorts: async () => false,
		timeZone: "UTC",
		catalog: catalog(),
		describedChannel: (data) => indexDescribedChannel(channelDeps, data),
		sleep: async () => {
			sleeps += 1;
		},
		random: () => 0,
	};
}

function dueDeps(): DueDeps {
	return {
		database,
		timeZone: "UTC",
		clock: () => clock,
		queueVideos: (urls, options, task) => createPendingList(pendingDeps(), options, task).parseUrlList(urls),
		observeChannel: async (urls, options, task) => {
			const pending = createPendingList(pendingDeps(), { ...options, observeChannel: true }, task);
			return pending.observation(await pending.parseUrlList(urls));
		},
		channelTabs: async () => {
			throw new Error("the stored tabs are used");
		},
		enqueue: (async (name: string, data: unknown) => {
			enqueued.push([name, data]);
			return "task";
		}) as never,
		sleep: async () => {},
	};
}

/** A subscribed ARD show, due now, as subscribing stores it. */
async function subscribe(id: string, fields: { overrides?: Record<string, unknown>; policy?: string } = {}) {
	await database.rows(sql`
		INSERT INTO channel (id, source, kind, name, description, active, subscribed, last_refresh, overrides, metadata,
			subscription_schedule, check_generation, check_policy, next_subscription_check)
		VALUES (${id}, 'ard', 'series', ${id}, '', true, true, 0, ${JSON.stringify(fields.overrides ?? {})}::jsonb,
			'{"channel_tabs": ["videos"]}'::jsonb, '{}', 0, ${fields.policy ?? "auto"},
			${clock.toISOString()}::timestamptz)
	`);
}

async function queued(): Promise<{ id: string; variant: unknown; until: unknown; auto_start: unknown }[]> {
	return (await database.rows(sql`
		SELECT id, metadata -> 'variant' AS variant, metadata -> 'available_until' AS until,
			metadata -> 'auto_start' AS auto_start
		FROM download ORDER BY id
	`)) as never;
}

async function plan(id: string) {
	const [row] = await database.rows(sql`
		SELECT to_char(next_subscription_check AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS next,
			subscription_schedule AS state
		FROM channel WHERE id = ${id}
	`);
	return row as { next: string | null; state: Record<string, unknown> };
}

describe("scheduled checks of ARD shows", () => {
	it("queues a new episode once, reads only its page and a second check queues nothing", async () => {
		await subscribe(RESCHKE);
		sleepInterval = 10;
		fetch = recorded({ [RESCHKE_LISTING]: beforeNewest });
		expect(await findDue(dueDeps())).toBe(21);
		expect(api(fetch.calls, "item")).toHaveLength(21);
		// One pause between page reads, one after the listing.
		expect(sleeps).toBe(21);
		expect((await plan(RESCHKE)).state).toMatchObject({ last_check: { outcome: "success" } });

		// ARD publishes the newest episode; the next check reads the show, one listing page and that episode's page.
		clock = new Date((await plan(RESCHKE)).next as string);
		fetch = recorded();
		expect(await findDue(dueDeps())).toBe(1);
		const newest = `ard.${RESCHKE_EPISODES[0]?.id}`;
		expect(fetch.calls).toEqual([groupingUrl(RESCHKE_ID), RESCHKE_LISTING, itemUrl(RESCHKE_EPISODES[0]?.id as string)]);
		expect((await queued()).map((row) => row.id)).toContain(newest);
		expect(await queued()).toHaveLength(22);

		clock = new Date((await plan(RESCHKE)).next as string);
		fetch = recorded();
		expect(await findDue(dueDeps())).toBe(0);
		expect(fetch.calls).toEqual([groupingUrl(RESCHKE_ID), RESCHKE_LISTING]);
	});

	it("reads no page for episodes in the library, ignored or refused as expired", async () => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 3 } });
		const [first, second, third] = RESCHKE_EPISODES.map((teaser) => `ard.${teaser.id}`);
		await database.rows(sql`
			INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata) VALUES
				(${first}, 'ard', ${RESCHKE}, 'a', 'ignore', 'videos', 1, '{"ignore_reason": "user"}'),
				(${second}, 'ard', ${RESCHKE}, 'b', 'pending', 'videos', 1,
					'{"message": "gone", "failure_reason": "expired", "variant": "standard"}')
		`);
		await archive(third as string, { until: RESCHKE_EPISODES[2]?.availableTo ?? null });
		expect(await findDue(dueDeps())).toBe(0);
		expect(fetch.calls).toEqual([groupingUrl(RESCHKE_ID), RESCHKE_LISTING]);
		const rows = await queued();
		expect(rows.map((row) => row.id).sort()).toEqual([first, second].sort());
	});

	it("queues exactly the 3 newest standard episodes of a show of 22 with Keep latest 3", async () => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 3 } });
		expect(await findDue(dueDeps())).toBe(3);
		const newest = RESCHKE_EPISODES.slice(0, 3).map((teaser) => `ard.${teaser.id}`);
		expect((await queued()).map((row) => row.id).sort()).toEqual([...newest].sort());
		expect((await queued()).every((row) => row.variant === "standard")).toBe(true);
		expect(api(fetch.calls, "widgets")).toEqual([RESCHKE_LISTING]);
	});

	it("reads the newest page of a long listing, then older pages behind it, a few per check", async () => {
		const catalogs = createArdCatalog(createArdClient({ fetch, pageSize: 10 }), () => clock.getTime());
		const ids = RESCHKE_EPISODES.map((teaser) => `ard.${teaser.id}`);
		const pageOf = (url: string) => new URL(url).searchParams.get("pageNumber");
		const check = (cursor: { listing: number; page: number } | null, pages = 4) => ({
			cursor,
			pages,
			episodes: 24,
			pause: async () => {
				sleeps += 1;
			},
		});
		// A window of 3 needs only the newest page.
		const window = await catalogs.listing(RESCHKE, {
			limit: 3,
			variants: ["standard"],
			known: new Set(),
			check: check(null),
		});
		expect(window.videos.map((video) => video.id)).toEqual(ids.slice(0, 3));
		// The deeper pass reads the two older pages too, with a pause before each page after the first.
		expect(api(fetch.calls, "widgets").map(pageOf)).toEqual(["0", "1", "2"]);
		expect(sleeps).toBe(2);
		expect(window.cursor).toBeNull();

		// An older episode republished behind a page of known ones is found by the deeper pass.
		const republished = ids[14] as string;
		const known = new Set(ids.filter((id) => id !== republished));
		fetch.calls.length = 0;
		const first = await catalogs.listing(RESCHKE, { variants: ["standard"], known, check: check(null, 2) });
		expect(first.videos.filter((video) => !known.has(video.id)).map((video) => video.id)).toEqual([republished]);
		expect(api(fetch.calls, "widgets").map(pageOf)).toEqual(["0", "1"]);
		expect(first.cursor).toEqual({ listing: 0, page: 2 });
		// The next check goes on where this one stopped and reaches the end of the listing.
		fetch.calls.length = 0;
		const next = await catalogs.listing(RESCHKE, {
			variants: ["standard"],
			known: new Set(ids),
			check: check(first.cursor ?? null, 2),
		});
		expect(api(fetch.calls, "widgets").map(pageOf)).toEqual(["0", "2"]);
		expect(next.cursor).toBeNull();
	});

	it("reaches a newer later page across checks with a small window and 48 unfamiliar episodes", async () => {
		const [latest, ...older] = RESCHKE_EPISODES;
		const first = Array.from({ length: 48 }, (_, index) => ({ ...older[index % older.length], id: `older${index}` }));
		fetch = recorded({
			[RESCHKE_LISTING]: () =>
				Response.json({
					teasers: first,
					pagination: { pageNumber: 0, pageSize: 48, totalElements: 49 },
				}),
			[RESCHKE_LISTING.replace("pageNumber=0", "pageNumber=1")]: () =>
				Response.json({
					teasers: [latest],
					pagination: { pageNumber: 1, pageSize: 48, totalElements: 49 },
				}),
		});
		const source = createArdCatalog(createArdClient({ fetch }), () => clock.getTime());
		const known = new Set<string>();
		let cursor: { listing: number; page: number } | null = null;
		for (let run = 0; run < 3; run++) {
			const result = await source.listing(RESCHKE, {
				limit: 3,
				variants: ["standard"],
				known,
				check: { cursor, pages: 4, episodes: 24, pause: async () => {} },
			});
			for (const video of result.videos) known.add(video.id);
			cursor = result.cursor ?? null;
		}
		expect(known.has(`ard.${latest?.id}`)).toBe(true);
	});

	it("limits episode requests after ranking the listing", async () => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 5 } });
		const deps = dueDeps();
		const added = await findDue({
			...deps,
			observeChannel: (urls, options, task) =>
				deps.observeChannel(
					urls.map((url) => ({ ...url, check: url.check && { ...url.check, episodes: 2 } })),
					options,
					task,
				),
		});
		expect(added).toBe(2);
		expect(api(fetch.calls, "item")).toHaveLength(2);
	});

	it("counts an empty continuation against the four listing requests", async () => {
		const listing = RESCHKE_LISTING.replace("seasoned=false", "seasoned=true");
		const routes: Routes = {
			[groupingUrl(RESCHKE_ID)]: edited(groupingUrl(RESCHKE_ID), (body) => ({
				...body,
				widgets: Array.from({ length: 4 }, (_, n) => ({
					links: { self: { href: `${listing}&widget=${n}` } },
				})),
			})),
		};
		for (let n = 0; n < 4; n++)
			routes[`${listing}&widget=${n}`] = edited(RESCHKE_LISTING, (body) => ({
				...body,
				pagination: { pageNumber: 0, pageSize: 22, totalElements: n ? 22 : 44 },
			}));
		routes[`${listing.replace("pageNumber=0", "pageNumber=3")}&widget=0`] = () =>
			Response.json({ teasers: [], pagination: { pageNumber: 3, pageSize: 22, totalElements: 44 } });
		fetch = recorded(routes);
		const source = createArdCatalog(createArdClient({ fetch }), () => clock.getTime());
		const result = await source.listing(RESCHKE, {
			limit: 3,
			variants: ["standard"],
			check: { cursor: { listing: 0, page: 3 }, pages: 4, episodes: 24, pause: async () => {} },
		});
		expect(api(fetch.calls, "widgets")).toHaveLength(4);
		expect(result.cursor).toEqual({ listing: 3, page: 0 });
	});

	it("bounds the check of a show without the wanted variant and of a listing out of order", async () => {
		const catalogs = createArdCatalog(createArdClient({ fetch, pageSize: 10 }), () => clock.getTime());
		const ids = RESCHKE_EPISODES.map((teaser) => `ard.${teaser.id}`);
		const check = { cursor: null, pages: 2, episodes: 24, pause: async () => {} };
		// Reschke has no audio description: no page holds a wanted episode, and still only two pages are read.
		const none = await catalogs.listing(RESCHKE, { variants: ["audio_description"], known: new Set(), check });
		expect(none.videos).toEqual([]);
		expect(api(fetch.calls, "widgets")).toHaveLength(2);
		expect(none.cursor).toEqual({ listing: 0, page: 2 });
		// A newer episode ARD lists on the last page is still among the newest three, without a complete read.
		const pageUrl = (page: number) =>
			RESCHKE_LISTING.replace("pageNumber=0", `pageNumber=${page}`).replace("pageSize=48", "pageSize=10");
		const late = edited(pageUrl(2), (body) => {
			const teasers = body.teasers as Teaser[];
			(teasers[0] as Teaser).broadcastedOn = "2026-12-18T21:50:00Z";
			return body;
		});
		fetch = recorded({ [pageUrl(2)]: late });
		const outOfOrder = createArdCatalog(createArdClient({ fetch, pageSize: 10 }), () => clock.getTime());
		const newest = await outOfOrder.listing(RESCHKE, {
			limit: 3,
			variants: ["standard"],
			known: new Set(),
			check: { ...check, pages: 4 },
		});
		expect(newest.videos.map((video) => video.id)).toEqual([ids[20], ids[0], ids[1]]);
		expect(api(fetch.calls, "widgets")).toHaveLength(3);
		expect(api(fetch.calls, "grouping")).toHaveLength(1);
	});

	it("paces and bounds a scheduled check's listing pages and runs a full pass after the variants change", async () => {
		pageSize = 10;
		sleepInterval = 10;
		await subscribe(RESCHKE, { overrides: { subscriptions_variants: ["audio_description"] } });
		expect(await findDue(dueDeps())).toBe(0);
		// The first check after subscribing is a full pass: every page, paced, then the pass is done.
		expect(api(fetch.calls, "widgets")).toHaveLength(3);
		expect(sleeps).toBe(3);
		expect((await plan(RESCHKE)).state).toMatchObject({
			catalog_pass: { cursor: null, full: false, variants: ["audio_description"] },
		});
		// The ten newest standard episodes are in the library; switching to standard reads the older pages too.
		for (const teaser of RESCHKE_EPISODES.slice(0, 10)) await archive(`ard.${teaser.id}`);
		await database.rows(sql`
			UPDATE channel SET overrides = '{"subscriptions_variants": ["standard"]}'::jsonb,
				next_subscription_check = ${clock.toISOString()}::timestamptz
			WHERE id = ${RESCHKE}
		`);
		fetch = recorded();
		expect(await findDue(dueDeps())).toBe(12);
		expect(api(fetch.calls, "widgets")).toHaveLength(3);
		expect(api(fetch.calls, "item")).toHaveLength(12);
		expect((await plan(RESCHKE)).state).toMatchObject({
			catalog_pass: { cursor: null, full: false, variants: ["standard"] },
		});
	});

	it("skips variants unless the show switches them on", async () => {
		await subscribe(SMILLA);
		expect(await findDue(dueDeps())).toBe(6);
		expect(new Set((await queued()).map((row) => row.variant))).toEqual(new Set(["standard"]));
		expect(api(fetch.calls, "widgets")).toEqual([SMILLA_ALL]);

		await database.rows(sql`
			UPDATE channel SET overrides = '{"subscriptions_variants": ["standard", "audio_description"]}'::jsonb,
				next_subscription_check = ${clock.toISOString()}::timestamptz
			WHERE id = ${SMILLA}
		`);
		expect(await findDue(dueDeps())).toBe(6);
		const variants = (await queued()).map((row) => row.variant);
		expect(variants.filter((variant) => variant === "audio_description")).toHaveLength(6);
		expect(variants).not.toContain("original_version");
	});

	it("keeps the window to standard episodes: Keep latest 3 of Smilla takes no audio description", async () => {
		await subscribe(SMILLA, { overrides: { rolling_window_size: 3 } });
		expect(await findDue(dueDeps())).toBe(3);
		const rows = await queued();
		expect(rows.every((row) => row.variant === "standard")).toBe(true);
	});

	it("fails the check of a show ARD cannot list without touching its rows, and checks the others", async () => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 3 } });
		await subscribe(SMILLA, { overrides: { rolling_window_size: 3 } });
		await database.rows(sql`
			INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
			VALUES ('ard.kept', 'ard', ${RESCHKE}, 'kept', 'pending', 'videos', 1, '{"variant": "standard"}')
		`);
		fetch = recorded({ [groupingUrl(RESCHKE_ID)]: () => new Response("", { status: 503 }) });
		expect(await findDue(dueDeps())).toBe(3);
		expect((await plan(RESCHKE)).state).toMatchObject({
			last_check: { outcome: "failed", stage: "listing", reason: "http" },
			reason: "error_retry",
		});
		expect((await plan(SMILLA)).state).toMatchObject({ last_check: { outcome: "success" } });
		const rows = await queued();
		expect(rows.filter((row) => row.id.startsWith("ard.kept"))).toHaveLength(1);
		expect(rows).toHaveLength(4);
	});

	it("plans the next check before an undownloaded episode expires and moves it into a download run", async () => {
		// Smilla's episodes are offered until 2027-03-14T04:30Z; the weekly check would come on Monday 06:00.
		clock = new Date("2027-03-12T10:00:00Z");
		await subscribe(SMILLA, { overrides: { rolling_window_size: 1 }, policy: "0 6 1" });
		expect(await findDue(dueDeps())).toBe(1);
		const until = epoch("2027-03-14T04:30:00Z");
		expect((await plan(SMILLA)).next).toBe("2027-03-13T16:30:00Z");
		expect(epoch("2027-03-13T16:30:00Z")).toBe(until - EXPIRY_LEAD_SECONDS);
		expect(await queued()).toEqual([expect.objectContaining({ until, auto_start: true })]);
		expect(enqueued).toEqual([["download_pending", { auto_only: true }]]);
	});

	it("moves an automatic plan before the expiry and says why", async () => {
		clock = new Date("2027-03-13T14:00:00Z");
		await subscribe(SMILLA, { overrides: { rolling_window_size: 1 } });
		expect(await findDue(dueDeps())).toBe(1);
		// Without a cadence the plan falls back to the show's six-hour slot at 19:58; the episode ends at 04:30.
		expect(await plan(SMILLA)).toMatchObject({ next: "2027-03-13T16:30:00Z", state: { reason: "expiry" } });
	});

	it("leaves the plan as it is when every queued episode is offered past the next check", async () => {
		await subscribe(SMILLA, { overrides: { rolling_window_size: 1 }, policy: "0 6 1" });
		expect(await findDue(dueDeps())).toBe(1);
		expect((await plan(SMILLA)).next).toBe("2026-12-21T06:00:00Z");
		expect(enqueued).toEqual([]);
		expect((await queued())[0]?.auto_start).toBe(false);
	});
});

describe("the download order of expiring episodes", () => {
	it("downloads what expires within a week first, soonest first, and keeps the queue order otherwise", async () => {
		const now = epoch("2026-12-19T12:00:00Z");
		const rows: [string, number | null][] = [
			[YT_VIDEO, null],
			["ard.later", now + 30 * 24 * 3600],
			["ard.soon", now + 2 * 24 * 3600],
			["bbbbbbbbbbb", null],
			["ard.sooner", now + 3600],
		];
		const queue = runtimeQueue(database, PENDING_QUEUE);
		for (const [id, until] of rows) {
			const metadata = until === null ? {} : { available_until: until };
			await database.rows(sql`
				INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
				VALUES (${id}, ${id.startsWith("ard.") ? "ard" : "youtube"}, '', ${id}, 'pending', 'videos', 1,
					${JSON.stringify(metadata)}::jsonb)
			`);
			await queue.add(id);
		}
		const order: string[] = [];
		for (;;) {
			const next = await queue.getNext(undefined, expiringFirst(now));
			if (!next) break;
			order.push(next.value);
		}
		expect(order).toEqual(["ard.sooner", "ard.soon", YT_VIDEO, "ard.later", "bbbbbbbbbbb"]);
		await queue.clear();
		await database.rows(sql`DELETE FROM download`);
		// An offer that has ended, or ends right now, cannot be saved by going first; the end of the week still is.
		const edges: [string, number | null][] = [
			["ard.ended", now - 24 * 3600],
			["ard.now", now],
			[YT_VIDEO, null],
			["ard.week", now + 7 * 24 * 3600],
			["ard.past.week", now + 7 * 24 * 3600 + 1],
			["ard.minutes", now + 600],
		];
		for (const [id, until] of edges) {
			await database.rows(sql`
				INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
				VALUES (${id}, ${id.startsWith("ard.") ? "ard" : "youtube"}, '', ${id}, 'pending', 'videos', 1,
					${JSON.stringify(until === null ? {} : { available_until: until })}::jsonb)
			`);
			await queue.add(id);
		}
		const edgeOrder: string[] = [];
		for (let next = await queue.getNext(undefined, expiringFirst(now)); next; ) {
			edgeOrder.push(next.value);
			next = await queue.getNext(undefined, expiringFirst(now));
		}
		expect(edgeOrder).toEqual(["ard.minutes", "ard.week", "ard.ended", "ard.now", YT_VIDEO, "ard.past.week"]);
		await queue.clear();
		// Without any end date the queue's order is unchanged.
		for (const id of ["ccccccccccc", "ddddddddddd"]) await queue.add(id);
		const plain: string[] = [];
		for (let next = await queue.getNext(undefined, expiringFirst(now)); next; ) {
			plain.push(next.value);
			next = await queue.getNext(undefined, expiringFirst(now));
		}
		expect(plain).toEqual(["ccccccccccc", "ddddddddddd"]);
	});
});

/** An archived episode (or YouTube video) with its file, metadata and a watch. */
async function archive(id: string, { until = null as string | null, active = true, channel = RESCHKE } = {}) {
	const source = id.startsWith("ard.") ? "ard" : "youtube";
	await database.rows(sql`
		INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
			subscription_schedule, check_generation, check_policy)
		VALUES (${channel}, ${source}, ${channel}, '', true, false, 0, '{}', '{}', '{}', 0, 'inherit')
		ON CONFLICT (id) DO NOTHING
	`);
	await database.rows(sql`
		INSERT INTO video (id, source, title, description, published, last_refresh, video_type, active, duration, media_url,
			media_size, tags, metadata, channel_id, podcast, variant, available_until)
		VALUES (${id}, ${source}, ${id}, 'about', '2026-12-01T00:00:00Z', 0, 'videos', ${active}, 60,
			${`${channel}/${id}.mp4`}, 123, '[]', '{"kept": true}', ${channel}, false,
			${source === "ard" ? "standard" : null}, ${until}::timestamptz)
	`);
}

describe("ARD episodes that left the Mediathek", () => {
	const gone = RESCHKE_EPISODES[3] as Teaser;
	const served = RESCHKE_EPISODES[4] as Teaser;
	const back = RESCHKE_EPISODES[5] as Teaser;
	const goneId = `ard.${gone.id}`;
	const servedId = `ard.${served.id}`;
	const backId = `ard.${back.id}`;

	async function rows() {
		return database.rows(sql`
			SELECT id, active, title, description, media_url, media_size, metadata, availability_checked_at IS NOT NULL AS checked
			FROM video ORDER BY id
		`);
	}

	function deps(cookieValid = true) {
		const looked: string[] = [];
		return {
			looked,
			deps: {
				database,
				ytdlp: {
					extractInfo: async (url: string) => {
						looked.push(url);
						return { ok: true, value: { id: YT_VIDEO, _type: "video" } } as never;
					},
				},
				cookieValid: async () => cookieValid,
				now: () => clock,
				sleep: async () => {},
				catalog: catalog(),
			},
		};
	}

	it("marks an episode ARD reports gone, keeps its file, metadata and watch, and unmarks one ARD serves again", async () => {
		// The announced end of the served episode has passed; ARD still serves its page.
		await archive(goneId, { until: "2026-12-01T00:00:00Z" });
		await archive(servedId, { until: "2026-12-01T00:00:00Z" });
		await archive(backId, { active: false });
		const userId = await insertAccount(database.db, {
			username: "viewer",
			isStaff: false,
			isSuperuser: false,
			passwordHash: null,
		});
		await database.rows(sql`INSERT INTO video_watch (watched_at, user_id, video_id) VALUES (1, ${userId}, ${goneId})`);
		const before = await rows();
		fetch = recorded({ [itemUrl(gone.id)]: () => new Response("", { status: 404 }) });
		const { deps: availability } = deps();
		expect(await checkAvailability(availability)).toBe(3);
		const after = await rows();
		const strip = (list: typeof before) => list.map(({ active: _a, checked: _c, ...rest }) => rest);
		expect(strip(after)).toEqual(strip(before));
		expect(Object.fromEntries(after.map((row) => [row.id, row.active]))).toEqual({
			[goneId]: false,
			[servedId]: true,
			[backId]: true,
		});
		expect(await database.rows(sql`SELECT video_id FROM video_watch`)).toEqual([{ video_id: goneId }]);
	});

	it("marks an episode whose page says its offer ended, and nothing on errors or outages", async () => {
		await archive(goneId, { until: "2026-12-01T00:00:00Z" });
		await archive(servedId, { until: "2026-12-01T00:00:00Z" });
		fetch = recorded({
			[itemUrl(gone.id)]: edited(itemUrl(gone.id), (body) => {
				const player = (body.widgets as Record<string, unknown>[])[0] as Record<string, unknown>;
				player.availableTo = "2026-12-01T00:00:00Z";
				return body;
			}),
			[itemUrl(served.id)]: () => new Response("", { status: 410 }),
		});
		expect(await checkAvailability(deps().deps)).toBe(2);
		expect((await rows()).map((row) => row.active)).toEqual([false, false]);
	});

	it("never marks on an outage and goes on with YouTube's checks, also when YouTube's session is invalid", async () => {
		const episodes = RESCHKE_EPISODES.slice(3, 3 + OUTAGE_FAILURES + 1);
		for (const teaser of episodes) await archive(`ard.${teaser.id}`, { until: "2026-12-01T00:00:00Z" });
		await archive(YT_VIDEO, { channel: YT_CHANNEL });
		fetch = recorded(
			Object.fromEntries(episodes.map((teaser) => [itemUrl(teaser.id), () => new Response("", { status: 503 })])),
		);
		const { deps: availability, looked } = deps();
		await checkAvailability(availability);
		// Unanswered lookups in a row end ARD's batch for this run; only the first of them is recorded as tried.
		expect(api(fetch.calls, "item")).toHaveLength(OUTAGE_FAILURES);
		const ard = (await rows()).filter((row) => String(row.id).startsWith("ard."));
		expect(ard.every((row) => row.active === true)).toBe(true);
		const first = episodes.find((teaser) => api(fetch.calls, "item")[0] === itemUrl(teaser.id));
		expect(ard.filter((row) => row.checked).map((row) => row.id)).toEqual([`ard.${first?.id}`]);
		expect(looked).toHaveLength(1);
		// An invalid YouTube session stops YouTube's checks only.
		fetch = recorded();
		const invalid = deps(false);
		expect(await checkAvailability(invalid.deps)).toBe(episodes.length - 1);
		expect(invalid.looked).toEqual([]);
	});

	it("rotates past a failed one-episode batch", async () => {
		await archive("ard.a");
		await archive("ard.b");
		fetch = recorded({
			[itemUrl("a")]: () => new Response("", { status: 503 }),
			[itemUrl("b")]: () => new Response("", { status: 404 }),
		});
		for (let run = 0; run < 2; run++) expect(await checkAvailability(deps().deps)).toBe(1);
		expect(api(fetch.calls, "item")).toEqual([itemUrl("a"), itemUrl("b")]);
		expect((await rows()).map((row) => row.active)).toEqual([true, false]);
	});

	it("goes on past an episode whose lookup keeps failing and records the attempt", async () => {
		await archive(goneId, { until: "2026-12-01T00:00:00Z" });
		await archive(servedId, { until: "2026-12-01T00:00:00Z" });
		await archive(backId, { until: "2026-12-01T00:00:00Z" });
		// The first episode in line keeps failing; ARD answers for the others.
		fetch = recorded({
			[itemUrl(gone.id)]: () => new Response("", { status: 503 }),
			[itemUrl(served.id)]: () => new Response("", { status: 404 }),
		});
		expect(await checkAvailability(deps().deps)).toBe(3);
		expect(api(fetch.calls, "item")).toHaveLength(3);
		expect(Object.fromEntries((await rows()).map((row) => [row.id, [row.active, row.checked]]))).toEqual({
			[goneId]: [true, true],
			[servedId]: [false, true],
			[backId]: [true, true],
		});
	});

	it("decides nothing on a malformed or incomplete end date, for active and inactive episodes", async () => {
		await archive(goneId, { until: "2026-12-01T00:00:00Z" });
		await archive(servedId, { active: false });
		const withEnd = (id: string, availableTo: string) =>
			edited(itemUrl(id), (body) => {
				const player = (body.widgets as Record<string, unknown>[])[0] as Record<string, unknown>;
				player.availableTo = availableTo;
				return body;
			});
		// February 30 would roll over into March 2, a date that has passed; "next week" is no time at all.
		fetch = recorded({
			[itemUrl(gone.id)]: withEnd(gone.id, "2026-02-30T12:00:00Z"),
			[itemUrl(served.id)]: withEnd(served.id, "next week"),
		});
		expect(await checkAvailability(deps().deps)).toBe(2);
		expect(Object.fromEntries((await rows()).map((row) => [row.id, row.active]))).toEqual({
			[goneId]: true,
			[servedId]: false,
		});
	});

	it("keeps the episode through a metadata refresh of its show after ARD dropped it from the listing", async () => {
		await subscribe(RESCHKE);
		await archive(goneId, { until: "2026-12-01T00:00:00Z" });
		fetch = recorded({
			[RESCHKE_LISTING]: edited(RESCHKE_LISTING, (body) => ({
				...body,
				teasers: (body.teasers as Teaser[]).filter((teaser) => teaser.id !== gone.id),
				pagination: { ...(body.pagination as object), totalElements: 21 },
			})),
		});
		// The refresh reads the show through the registered source.
		vi.stubGlobal("fetch", fetch);
		const reindex = createReindex({
			database,
			ytdlp: noYtDlp as never,
			cookieValid: async () => true,
			channelArt: async () => {},
			playlistArt: async () => {},
			indexChannel: async () => {},
		});
		await reindex.refreshChannel(RESCHKE);
		expect(api(fetch.calls, "grouping").length).toBeGreaterThan(0);
		expect(api(fetch.calls, "widgets")).toContain(RESCHKE_LISTING);
		expect(await rows()).toEqual([
			expect.objectContaining({ id: goneId, active: true, media_url: `${RESCHKE}/${goneId}.mp4` }),
		]);
	});
});

describe("ARD subscription settings", () => {
	function app() {
		const authenticate: Authenticate = async () => ({ userId: 1, isAdmin: true });
		return createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			channels: { database, mediaDir: "/nonexistent" },
			subscriptions: {
				database,
				enqueue: (async () => "task") as never,
				timeZone: "UTC",
				indexChannel: async () => {},
			},
		});
	}
	const post = (path: string, body: unknown) =>
		app().request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});

	it("stores which variants a show queues with its overrides and refuses them for a source without variants", async () => {
		await subscribe(SMILLA);
		await archive(YT_VIDEO, { channel: YT_CHANNEL });
		const variants = ["standard", "audio_description"];
		const saved = await post(`/api/channel/${SMILLA}/`, { channel_overwrites: { subscriptions_variants: variants } });
		expect(saved.status).toBe(200);
		const shown = (await (await app().request(`/api/channel/${SMILLA}/`)).json()) as Record<string, unknown>;
		expect(shown.channel_overwrites).toMatchObject({ subscriptions_variants: variants });
		const youtube = (await (await app().request(`/api/channel/${YT_CHANNEL}/`)).json()) as Record<string, unknown>;
		expect(youtube.channel_overwrites).not.toHaveProperty("subscriptions_variants");
		const refused = await post(`/api/channel/${YT_CHANNEL}/`, {
			channel_overwrites: { subscriptions_variants: ["standard"] },
		});
		expect(refused.status).toBe(400);
		expect(await refused.json()).toEqual({
			channel_overwrites: { subscriptions_variants: ["This channel's source has no variants."] },
		});
		const unknown = await post(`/api/channel/${SMILLA}/`, {
			channel_overwrites: { subscriptions_variants: ["dubbed"] },
		});
		expect(unknown.status).toBe(400);
		const empty = await post(`/api/channel/${SMILLA}/`, { channel_overwrites: { subscriptions_variants: [] } });
		expect(empty.status).toBe(400);
		// null goes back to the standard episodes only.
		expect(
			(await post(`/api/channel/${SMILLA}/`, { channel_overwrites: { subscriptions_variants: null } })).status,
		).toBe(200);
		const [row] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${SMILLA}`);
		expect(row?.overrides).toEqual({});
	});

	it("leaves podcast data of a channel whose source is not available as it is", async () => {
		await database.rows(sql`
			INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
			VALUES ('gone.channel', 'gone', 'gone', '', true, true, 0, '{}', '{"podcasts": {"checked_at": 1}}', '{}', 0, 'inherit')
		`);
		const refreshed = await refreshChannelPodcasts({ database, ytdlp: noYtDlp as never }, "gone.channel", {
			subscriptions: { podcast_detection: true },
		});
		expect(refreshed).toBe(false);
		const [row] = await database.rows(sql`SELECT metadata FROM channel WHERE id = 'gone.channel'`);
		expect(row?.metadata).toEqual({ podcasts: { checked_at: 1 } });
	});
});

describe("fixes to ARD subscriptions", () => {
	let mediaDir: string;
	beforeEach(async () => {
		mediaDir = await mkdtemp(join(tmpdir(), "ard-window-"));
	});
	afterEach(async () => {
		await rm(mediaDir, { recursive: true, force: true });
	});

	/** An archived episode with its media file, published when ARD broadcast it. */
	async function archived(channel: string, teaser: Teaser, { variant = "standard", active = true } = {}) {
		const id = `ard.${teaser.id}`;
		await database.rows(sql`
			INSERT INTO video (id, source, title, description, published, last_refresh, video_type, active, duration,
				media_url, media_size, tags, metadata, channel_id, podcast, variant, available_until)
			VALUES (${id}, 'ard', ${teaser.longTitle}, '', ${teaser.broadcastedOn}::timestamptz, 0, 'videos', ${active}, 60,
				${`${channel}/${id}.mp4`}, 5, '[]', '{}', ${channel}, false, ${variant}, ${teaser.availableTo}::timestamptz)
		`);
		await mkdir(join(mediaDir, channel), { recursive: true });
		await writeFile(join(mediaDir, channel, `${id}.mp4`), "media");
		return id;
	}
	async function files(channel: string): Promise<string[]> {
		return (await readdir(join(mediaDir, channel))).map((name) => name.replace(/\.mp4$/, "")).sort();
	}
	const windowDeps = () => ({
		database,
		ytdlp: noYtDlp,
		mediaDir,
		enqueue: (async () => "task") as never,
		now: () => clock.getTime(),
	});
	const smilla = (title: string) => teasersOf(SMILLA_ALL).find((teaser) => teaser.longTitle === title) as Teaser;

	it.each(["scheduled", "manual"])("skips %s cleanup after a variant switch", async (mode) => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 3 } });
		for (const teaser of RESCHKE_EPISODES.slice(0, 3)) await archived(RESCHKE, teaser);
		for (const teaser of RESCHKE_EPISODES.slice(3, 6))
			await archived(RESCHKE, teaser, { variant: "audio_description" });
		const before = await files(RESCHKE);
		const change = () =>
			database.rows(sql`UPDATE channel SET overrides = overrides ||
			'{"subscriptions_variants":["audio_description"]}'::jsonb WHERE id = ${RESCHKE}`);
		if (mode === "manual") {
			vi.stubGlobal("fetch", async (...args: Parameters<Fetch>) => {
				await change();
				return fetch(...args);
			});
			await reconcileWindow(windowDeps(), RESCHKE, await settingsOf(database));
		} else {
			await findDue({
				...dueDeps(),
				reconcileWindow: async (id, entries, fetchedLimit, config, task, variants) => {
					await change();
					await reconcileWindow(windowDeps(), id, config, task, { entries, fetchedLimit, variants });
				},
			});
			expect(api(fetch.calls, "widgets")).toHaveLength(1);
		}
		expect(await files(RESCHKE)).toEqual(before);
	});

	it.each(["variants", "size"])("rejects retention apply after a concurrent change to %s", async (field) => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 5 } });
		for (const teaser of RESCHKE_EPISODES.slice(0, 4)) await archived(RESCHKE, teaser);
		vi.stubGlobal("fetch", fetch);
		const preview = await previewRetention(windowDeps(), RESCHKE, 3);
		const change =
			field === "size" ? { rolling_window_size: 6 } : { subscriptions_variants: ["standard", "audio_description"] };
		vi.stubGlobal("fetch", async (...args: Parameters<Fetch>) => {
			await database.rows(sql`UPDATE channel SET overrides = overrides || ${JSON.stringify(change)}::jsonb`);
			return fetch(...args);
		});
		await expect(applyRetention(windowDeps(), RESCHKE, 3, preview?.confirmation ?? null)).rejects.toMatchObject({
			status: 409,
		});
		expect(await files(RESCHKE)).toHaveLength(4);
	});

	it("keeps episodes of other variants and ones ARD no longer lists through Keep latest's cleanup", async () => {
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 3 } });
		const five = [];
		for (const teaser of RESCHKE_EPISODES.slice(0, 5)) five.push(await archived(RESCHKE, teaser));
		// ARD stopped listing the second newest, and the availability check marked it gone.
		const dropped = RESCHKE_EPISODES[1] as Teaser;
		await database.rows(sql`UPDATE video SET active = false WHERE id = ${five[1]}`);
		vi.stubGlobal(
			"fetch",
			recorded({
				[RESCHKE_LISTING]: edited(RESCHKE_LISTING, (body) => ({
					...body,
					teasers: (body.teasers as Teaser[]).filter((teaser) => teaser.id !== dropped.id),
					pagination: { ...(body.pagination as object), totalElements: 21 },
				})),
			}),
		);
		await reconcileWindow(windowDeps(), RESCHKE, await settingsOf(database));
		// Ranked by broadcast time with the library, the three newest stay, the dropped one among them.
		expect(await files(RESCHKE)).toEqual([...five.slice(0, 3)].sort());

		// Smilla's audio description episodes were added by hand; the subscription takes the standard ones.
		await subscribe(SMILLA, { overrides: { rolling_window_size: 3 } });
		const standard = [];
		for (const n of [6, 5, 4, 3]) standard.push(await archived(SMILLA, smilla(`Folge ${n} (S01/E0${n})`)));
		const described = [];
		for (const n of [6, 5, 4, 3]) {
			described.push(
				await archived(SMILLA, smilla(`Folge ${n} (S01/E0${n}) (Audiodeskription)`), { variant: "audio_description" }),
			);
		}
		vi.stubGlobal("fetch", recorded());
		await reconcileWindow(windowDeps(), SMILLA, await settingsOf(database));
		expect(await files(SMILLA)).toEqual([...standard.slice(0, 3), ...described].sort());
	});

	it("previews and applies Keep latest on an ARD show without touching other variants", async () => {
		await subscribe(SMILLA);
		const standard = [];
		for (const n of [6, 5, 4, 3]) standard.push(await archived(SMILLA, smilla(`Folge ${n} (S01/E0${n})`)));
		const described = await archived(SMILLA, smilla("Folge 1 (S01/E01) (Audiodeskription)"), {
			variant: "audio_description",
		});
		vi.stubGlobal("fetch", recorded());
		const preview = await previewRetention(windowDeps(), SMILLA, 3);
		expect(preview).toMatchObject({ delete_count: 1, missing_count: 0 });
		const applied = await applyRetention(windowDeps(), SMILLA, 3, preview?.confirmation ?? null);
		expect(applied).toMatchObject({ deleted: 1, removed: 1 });
		expect(await files(SMILLA)).toEqual([...standard.slice(0, 3), described].sort());
	});

	async function mixedRequest() {
		await database.rows(sql`
			INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
			VALUES (${YT_CHANNEL}, 'youtube', 'yt', '', true, true, 0, '{}', '{}', '{}', 0, 'inherit')
		`);
		return (word: string) =>
			postChannels([
				{ channel_id: YT_CHANNEL, channel_subscribed: false },
				{ channel_id: word, channel_subscribed: true },
			]);
	}

	function postChannels(data: { channel_id: string; channel_subscribed: boolean }[]) {
		return postBulk("/api/channel/", data);
	}

	function postBulk(path: string, data: unknown[]) {
		const enqueue = (async (name: string, data: unknown) => {
			enqueued.push([name, data]);
			return "task";
		}) as never;
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate: async () => ({ userId: 1, isAdmin: true }),
			channels: { database, mediaDir },
			playlists: { database, storage: createStorage({ mediaDir, cacheDir: mediaDir }), queue: { enqueue } },
			subscriptions: {
				database,
				enqueue,
				timeZone: "UTC",
				indexChannel: async () => {},
			},
		});
		return app.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ data }),
		});
	}

	it.each(["503", "SINGLE"])("refuses a mixed request for an unresolved show (%s)", async (failure) => {
		const request = await mixedRequest();
		const url = groupingUrl(RESCHKE_ID);
		vi.stubGlobal(
			"fetch",
			recorded({
				[url]:
					failure === "503"
						? () => new Response("", { status: 503 })
						: edited(url, (body) => ({ ...body, coreAssetType: "SINGLE" })),
			}),
		);
		const response = await request(`https://www.ardmediathek.de/sendung/reschke-fernsehen/${RESCHKE_ID}`);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: expect.stringContaining("Nothing was changed") });
		expect(enqueued).toEqual([]);
		expect(await database.rows(sql`SELECT id, subscribed FROM channel`)).toEqual([
			{ id: YT_CHANNEL, subscribed: true },
		]);
	});

	it("refuses a mixed request with an ARD film by its stored ID or an unreadable page before changing anything", async () => {
		const request = await mixedRequest();
		const film = "Y3JpZDovL3dkci5kZS9CZWl0cmFnLXNvcGhvcmEtN2ZhZDJhYTctNDE3Mi00N2E3LWI2OGEtZDZjMDExOGFhZjcy";
		const filmLink = `https://www.ardmediathek.de/video/geheime-verbindungen-hells-angels-afd-und-neonazis/hells-angels-afd-und-neonazis/wdr/${film}`;
		vi.stubGlobal("fetch", recorded());
		const stored = await request(`ard.${film}`);
		expect(stored.status).toBe(400);
		expect(((await stored.json()) as { error: string }).error).toMatch(/^An ARD broadcaster channel only collects/);
		vi.stubGlobal("fetch", recorded({ [itemUrl(film)]: () => new Response("", { status: 503 }) }));
		const unreadable = await request(filmLink);
		expect(unreadable.status).toBe(400);
		expect(((await unreadable.json()) as { error: string }).error).toMatch(
			/cannot be subscribed now: .*Nothing was changed\.$/,
		);
		expect(enqueued).toEqual([]);
		expect(await database.rows(sql`SELECT id, subscribed FROM channel`)).toEqual([
			{ id: YT_CHANNEL, subscribed: true },
		]);
	});

	async function subscribeLink(url: string) {
		vi.stubGlobal("fetch", fetch);
		await subscriptionHandler(
			{
				database,
				enqueue: (async (name: string, data: unknown) => {
					enqueued.push([name, data]);
					return "task";
				}) as never,
				timeZone: "UTC",
				ytdlp: noYtDlp,
				resolveChannel: async () => {
					throw new Error("no lookups");
				},
				indexChannel: async (id: string) => {
					await indexChannel({ database, ytdlp: noYtDlp, sizes: async () => SIZES, channelArt: async () => {} }, id);
				},
				queueVideos: async () => 0,
				playlistArt: async () => {},
			},
			{ url_str: url, expected_type: "channel" },
		).subscribe();
	}

	const season = "https://www.ardmediathek.de/serie/smilla/staffel-1";
	const original = `${season}-originalversion/${SMILLA_ID}/1/OV`;

	const plain = `${season}/${SMILLA_ID}/1`;
	const show = `https://www.ardmediathek.de/sendung/${SMILLA_ID}`;
	const refusal = new SubscriptionRefusedError(
		`This link names one variant of one season. Subscribe to the show or use a plain season link, then choose the variants in the show's settings. ${original}`,
	);

	const plainSubscription = [{ id: SMILLA, subscribed: true, overrides: { rolling_window_size: 30 } }];

	async function subscriptions() {
		return database.rows(sql`SELECT id, subscribed, overrides FROM channel`);
	}

	const malformed = "https://[bad";
	const requests = [
		[malformed, original],
		[original, malformed],
		[original],
		[plain, original],
		[original, plain],
		[YT_CHANNEL, original],
		[original, YT_CHANNEL],
	];
	function postSubscriptions(links: string[]) {
		return postChannels(links.map((channel_id) => ({ channel_id, channel_subscribed: true })));
	}

	describe.each(["available", "unreachable"])("with the ARD catalog %s", (status) => {
		it.each(requests.map((links) => ({ links })))("refuses the whole POST for $links", async ({ links }) => {
			if (status === "unreachable") {
				fetch = recorded({ [groupingUrl(SMILLA_ID)]: () => new Response("", { status: 503 }) });
			}
			vi.stubGlobal("fetch", fetch);
			const response = await postSubscriptions(links);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: refusal.message });
			expect(fetch.calls).toEqual([]);
			expect(enqueued).toEqual([]);
			expect(await subscriptions()).toEqual([]);
		});
	});

	it.each(requests.map((links) => links.join(" ")))("refuses the whole playlist POST for %s", async (playlist_id) => {
		vi.stubGlobal("fetch", fetch);
		const response = await postBulk("/api/playlist/", [{ playlist_id, playlist_subscribed: true }]);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: refusal.message });
		expect(fetch.calls).toEqual([]);
		expect(enqueued).toEqual([]);
	});

	it("keeps the first channel preflight refusal before a malformed word without a variant", async () => {
		const response = await postSubscriptions(["yt_films_holder", malformed]);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: expect.stringContaining("internal archive ID") });
		expect(enqueued).toEqual([]);
	});

	it("leaves a malformed playlist input without a variant to the worker", async () => {
		const response = await postBulk("/api/playlist/", [{ playlist_id: malformed, playlist_subscribed: true }]);
		expect(response.status).toBe(200);
		expect(enqueued).toEqual([["subscribe_to", expect.objectContaining({ url_str: malformed })]]);
	});

	it("queues a subscription POST without a variant link", async () => {
		vi.stubGlobal("fetch", fetch);
		const response = await postSubscriptions([YT_CHANNEL, plain]);
		expect(response.status).toBe(200);
		expect(enqueued).toEqual([["subscribe_to", expect.objectContaining({ url_str: `${YT_CHANNEL} ${plain}` })]]);
	});

	it.each(requests.map((links) => links.join(" ")))("refuses the whole worker input %s", async (links) => {
		await expect(subscribeLink(links)).rejects.toThrow(refusal);
		expect(fetch.calls).toEqual([]);
		expect(await subscriptions()).toEqual([]);
		expect(enqueued).toEqual([]);
	});

	it("leaves an existing subscription and its selection untouched on refusal", async () => {
		await subscribe(SMILLA, { overrides: { subscriptions_variants: ["audio_description"] } });
		const before = await subscriptions();
		await expect(subscribeLink(original)).rejects.toThrow(refusal);
		expect(await subscriptions()).toEqual(before);
		expect(enqueued).toEqual([]);
	});

	it.each([plain, show])("subscribes without a variant override for %s", async (link) => {
		await subscribeLink(link);
		expect(await subscriptions()).toEqual(plainSubscription);
	});

	it("subscribes a show by a stored ID no row knows yet, as its catalog says", async () => {
		fetch = recorded({ [itemUrl(RESCHKE_ID)]: () => new Response("", { status: 404 }) });
		await subscribeLink(RESCHKE);
		expect(await database.rows(sql`SELECT id, subscribed FROM channel`)).toEqual([{ id: RESCHKE, subscribed: true }]);
	});

	it.each(["explicit", "default"])("queues the requested variants with %s Archive all", async (mode) => {
		const variants = [mode === "default" ? "original_version" : "audio_description"];
		await subscribe(SMILLA);
		if (mode === "default") {
			await database.rows(sql`UPDATE channel SET subscribed = false`);
			await createSettingsService(database).update({ subscriptions: { default_preset: "archive_all" } } as never);
		}
		const userId = await insertAccount(database.db, {
			username: `subscriber-${mode}`,
			isStaff: true,
			isSuperuser: true,
			passwordHash: null,
		});
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate: async () => ({ userId, isAdmin: true }),
			channels: { database, mediaDir },
			subscriptions: {
				database,
				enqueue: (async (name: string, data: unknown) => {
					enqueued.push([name, data]);
					return "task";
				}) as never,
				timeZone: "UTC",
				indexChannel: async () => {},
			},
		});
		const saved = await app.request(`/api/channel/${SMILLA}/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				...(mode === "default" ? { channel_subscribed: true } : { preset: "archive_all" }),
				channel_overwrites: { subscriptions_variants: variants },
			}),
		});
		expect(saved.status).toBe(200);
		const [show] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${SMILLA}`);
		expect(show?.overrides).toMatchObject({ subscriptions_variants: variants });
		expect(enqueued).toEqual([
			[
				"extract_download",
				expect.objectContaining({
					youtube_ids: [expect.objectContaining({ url: SMILLA, variants })],
				}),
			],
		]);
	});

	/** A queued episode of a show, waiting for a download by hand, that ARD offers until the given time. */
	async function queuedEpisode(id: string, channel: string, until: string) {
		await database.rows(sql`
			INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
			VALUES (${id}, 'ard', ${channel}, ${id}, 'pending', 'videos', 1,
				${JSON.stringify({ variant: "standard", available_until: epoch(until), auto_start: false })}::jsonb)
		`);
	}

	it("leaves an episode that expired during the check out of automatic runs", async () => {
		clock = new Date("2027-03-13T14:00:00Z");
		await subscribe(RESCHKE, { overrides: { rolling_window_size: 1 }, policy: "0 6 1" });
		await archive(`ard.${RESCHKE_EPISODES[0]?.id}`);
		await queuedEpisode("ard.expiring", RESCHKE, "2027-03-13T14:01:00Z");
		const deps = dueDeps();
		const added = await findDue({
			...deps,
			observeChannel: async (...args) => {
				const result = await deps.observeChannel(...args);
				clock = new Date("2027-03-13T14:03:00Z");
				return result;
			},
		});
		expect(added).toBe(0);
		expect(clock.toISOString()).toBe("2027-03-13T14:03:00.000Z");
		expect(await queued()).toContainEqual(expect.objectContaining({ id: "ard.expiring", auto_start: false }));
		expect(enqueued).toEqual([]);
	});

	it("changes no queue row and starts nothing when the check of a show fails", async () => {
		clock = new Date("2027-03-13T14:00:00Z");
		await subscribe(SMILLA);
		await queuedEpisode("ard.expiring", SMILLA, "2027-03-13T16:00:00Z");
		const before = await queued();
		fetch = recorded({ [groupingUrl(SMILLA_ID)]: () => new Response("", { status: 503 }) });
		expect(await findDue(dueDeps())).toBe(0);
		expect((await plan(SMILLA)).state).toMatchObject({ last_check: { outcome: "failed" } });
		expect(await queued()).toEqual(before);
		expect(enqueued).toEqual([]);
	});

	it("never moves an episode into a download run that was ignored or refused since the check read it", async () => {
		clock = new Date("2027-03-13T14:00:00Z");
		await subscribe(SMILLA, { overrides: { rolling_window_size: 1 }, policy: "0 6 1" });
		await queuedEpisode("ard.ignored", SMILLA, "2027-03-13T20:00:00Z");
		await queuedEpisode("ard.refused", SMILLA, "2027-03-13T20:00:00Z");
		// Between reading the queue and moving its episodes, a user ignores one and the downloader refuses the other.
		let raced = false;
		const racing: Database = Object.create(database);
		racing.rows = async (query) => {
			const text = (query as unknown as { queryChunks: { value?: string[] }[] }).queryChunks
				.map((chunk) => chunk.value?.join("") ?? "")
				.join("");
			if (!raced && text.includes("UPDATE channel SET next_subscription_check")) {
				raced = true;
				await database.rows(sql`UPDATE download SET status = 'ignore' WHERE id = 'ard.ignored'`);
				await database.rows(sql`
					UPDATE download SET metadata = metadata || '{"message": "ended", "failure_reason": "expired"}'::jsonb
					WHERE id = 'ard.refused'
				`);
			}
			return database.rows(query);
		};
		expect(await findDue({ ...dueDeps(), database: racing })).toBe(1);
		expect(raced).toBe(true);
		const rows = Object.fromEntries(
			(await database.rows(sql`SELECT id, status, metadata FROM download`)).map((row) => [row.id, row]),
		);
		expect(rows["ard.ignored"]).toMatchObject({ status: "ignore", metadata: { auto_start: false } });
		expect(rows["ard.refused"]).toMatchObject({
			status: "pending",
			metadata: { auto_start: false, failure_reason: "expired", message: "ended" },
		});
	});

	it("checks at most once an hour for episodes ending close together and starts one run for them", async () => {
		clock = new Date("2027-03-13T16:00:00Z");
		await subscribe(SMILLA, { overrides: { rolling_window_size: 1 } });
		await queuedEpisode("ard.a", SMILLA, "2027-03-14T04:40:00Z");
		await queuedEpisode("ard.b", SMILLA, "2027-03-14T04:50:00Z");
		const checks: string[] = [];
		for (let check = 0; check < 3; check += 1) {
			fetch = recorded();
			await findDue(dueDeps());
			const next = (await plan(SMILLA)).next as string;
			checks.push(next);
			clock = new Date(next);
		}
		expect(checks).toEqual(["2027-03-13T17:00:00Z", "2027-03-13T18:00:00Z", "2027-03-13T19:00:00Z"]);
		expect(enqueued.filter(([name]) => name === "download_pending")).toHaveLength(1);
		expect((await queued()).every((row) => row.auto_start === true)).toBe(true);
	});
});
