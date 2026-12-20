import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../app.ts";
import { insertAccount } from "../../../features/auth/accounts.ts";
import { type ChannelIndexDeps, indexDescribedChannel } from "../../../features/channels/index-channel.ts";
import { createPendingList, type PendingDeps } from "../../../features/downloads/pending.ts";
import { checkAvailability, OUTAGE_FAILURES } from "../../../features/maintenance/availability.ts";
import { createReindex } from "../../../features/maintenance/refresh.ts";
import { applyStartupDefaults, createSettingsService } from "../../../features/settings/index.ts";
import { type DueDeps, EXPIRY_LEAD_SECONDS, findDue } from "../../../features/subscriptions/due.ts";
import { applyRetention, previewRetention } from "../../../features/subscriptions/retention.ts";
import { CHECK_EPISODES, CHECK_PAGES, FULL_PASS_PAGES } from "../../../features/subscriptions/scan.ts";
import { subscriptionHandler } from "../../../features/subscriptions/subscribe.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import type { Authenticate } from "../../middleware/auth.ts";
import type { ListingCheck, ListingCursor } from "../source.ts";
import { createZdfCatalog } from "./catalog.ts";
import { createZdfClient, type Fetch, TOKEN_URL } from "./client.ts";

// Subscriptions to ZDF shows against answers recorded from ZDF's GraphQL API on 2026-12-20 on a fixed clock: the
// heute-show (33 episodes in its one season, fixtures/answers.json) and logo!, a daily show with 327 episodes in
// 2026, 8 in 2025 and 12 in 2024, read in pages of up to 100 (fixtures/check-answers.json). The scheduled check, its
// bounds and cursor, Keep latest, the plan around expiring episodes and the availability check that marks episodes
// ZDF no longer offers. Nothing here calls the network.

const HEUTE = "zdf.heute-show-104";
const LOGO = "zdf.logo-154";
const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_VIDEO = "aaaaaaaaaaa";
// When the answers were recorded: the recorded token is valid then, whatever the wall clock says.
const RECORDED_AT = Date.parse("2026-12-20T03:00:05Z");
// The day after the newest recorded episodes.
const NOW = new Date("2026-12-20T12:00:00Z");

type Answer = { status: number; body: unknown };
const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8"));
const answers: Record<string, Answer> = { ...fixture("answers.json"), ...fixture("check-answers.json") };
type Listed = { canonical: string; title: string; editorialDate: string; availability: { vod: { visibleTo: string } } };
type Body = Record<string, unknown>;
const pageKey = (canonical: string, seasonIndex: number, first: number, offset: number) =>
	`SeasonPage ${JSON.stringify({ canonical, seasonIndex, first, offset })}`;
const collectionKey = (canonical: string) => `Collection ${JSON.stringify({ canonical })}`;
const episodeKey = (canonical: string) => `Episode ${JSON.stringify({ canonical })}`;
const show = (body: unknown) =>
	(body as { data: { smartCollectionByCanonical: Body } }).data.smartCollectionByCanonical;
const pageOf = (body: unknown) =>
	(show(body).seasons as { nodes: { number: number; countEpisodes: number; episodes: { nodes: Listed[] } }[] })
		.nodes[0];
const listed = (key: string) => (pageOf(answers[key]?.body)?.episodes.nodes ?? []) as Listed[];
const HEUTE_PAGE = pageKey("heute-show-104", 0, 33, 0);
/** The 33 heute-show episodes, oldest first as ZDF lists them. */
const HEUTE_EPISODES = listed(HEUTE_PAGE);
const z = (episode: Listed) => `zdf.${episode.canonical}`;
const byDate = (episodes: readonly Listed[]) =>
	[...episodes].sort((a, b) => Date.parse(b.editorialDate) - Date.parse(a.editorialDate));
const LOGO_PAGES = [
	pageKey("logo-154", 0, 100, 227),
	pageKey("logo-154", 0, 100, 127),
	pageKey("logo-154", 0, 100, 27),
	pageKey("logo-154", 0, 27, 0),
	pageKey("logo-154", 1, 8, 0),
	pageKey("logo-154", 2, 12, 0),
];
const LOGO_EPISODES = LOGO_PAGES.flatMap(listed);
const LOGO_2026 = LOGO_PAGES.slice(0, 4).flatMap(listed);

type Routes = Record<string, () => Response>;

/** The recording key of a request: the token, or a query's operation and variables. */
function keyOf(url: string): string {
	if (url === TOKEN_URL) return "token";
	const params = new URL(url).searchParams;
	return `${params.get("operationName")} ${params.get("variables")}`;
}

/** The recorded API: every request is logged by its key, one without a recording fails the test. */
function recorded(routes: Routes = {}): Fetch & { calls: string[] } {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		const key = keyOf(url);
		calls.push(key);
		const route = routes[key];
		if (route) return route();
		const answer = answers[key];
		if (!answer) throw new Error(`no recorded ZDF answer for ${key}`);
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	};
	return Object.assign(fetch, { calls });
}
/** Every request of a check but the token's, in order: the budget a check is held to. */
const sequence = (calls: readonly string[]) => calls.filter((key) => key !== "token");
const requests = (calls: readonly string[], operation: string) =>
	calls.filter((key) => key.startsWith(`${operation} `));
const NOT_FOUND = () => Response.json(answers[episodeKey("no-such-episode-100")]?.body);

/** The heute-show as ZDF listed it before its newest episode was published. */
function beforeNewest(): Routes {
	const collection = structuredClone(answers[collectionKey("heute-show-104")]?.body);
	const node = (show(collection).seasons as { nodes: { countEpisodes: number }[] }).nodes[0];
	if (node) node.countEpisodes = 32;
	const page = structuredClone(answers[HEUTE_PAGE]?.body);
	const season = pageOf(page);
	if (season) {
		season.countEpisodes = 32;
		season.episodes.nodes = season.episodes.nodes.slice(0, -1);
	}
	return {
		[collectionKey("heute-show-104")]: () => Response.json(collection),
		[pageKey("heute-show-104", 0, 32, 0)]: () => Response.json(page),
	};
}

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

let database: Database;
let clock: Date;
let fetch: ReturnType<typeof recorded>;
let sleeps: number;
let enqueued: [string, unknown][];

beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
	await applyStartupDefaults(database);
});
afterAll(async () => {
	await database.close();
});
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: RECORDED_AT });
	for (const table of ["video_watch", "task_run_video", "download", "video", "channel", "runtime_queue_entry"]) {
		await database.rows(sql.raw(`DELETE FROM ${table}`));
	}
	await createSettingsService(database).update({ subscriptions: { auto_start: false } } as never);
	clock = NOW;
	fetch = recorded();
	sleeps = 0;
	enqueued = [];
	// The registered ZDF source reads the global fetch; no test may reach the network through it.
	vi.stubGlobal("fetch", async (url: string) => {
		throw new Error(`network request to ${url}`);
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function catalog() {
	const catalogs = createZdfCatalog(
		createZdfClient({ fetch: (url, init) => fetch(url, init), now: () => RECORDED_AT }),
		() => clock.getTime(),
	);
	return (id: string) => (id.startsWith("zdf.") ? catalogs : null);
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
		settings: async () => ({ sleepInterval: 10, sizes: SIZES }),
		videoThumb: async () => {},
		channel: async () => {
			throw new Error("a ZDF show is described by its catalog");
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

/** A subscribed ZDF show, due now, as subscribing stores it. */
async function subscribe(id: string, fields: { overrides?: Record<string, unknown>; policy?: string } = {}) {
	await database.rows(sql`
		INSERT INTO channel (id, source, kind, name, description, active, subscribed, last_refresh, overrides, metadata,
			subscription_schedule, check_generation, check_policy, next_subscription_check)
		VALUES (${id}, 'zdf', 'series', ${id}, '', true, true, 0, ${JSON.stringify(fields.overrides ?? {})}::jsonb,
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

/** An episode in the library, without its file. */
async function archive(id: string, { until = null as string | null, active = true, channel = HEUTE } = {}) {
	const source = id.startsWith("zdf.") ? "zdf" : "youtube";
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
			${source === "zdf" ? "standard" : null}, ${until}::timestamptz)
	`);
}

/** A check's bounds as the scheduled check passes them. */
const check = (cursor: ListingCursor | null, pages = CHECK_PAGES): ListingCheck => ({
	cursor,
	pages,
	episodes: CHECK_EPISODES,
	pause: async () => {
		sleeps += 1;
	},
});

describe("scheduled checks of ZDF shows", () => {
	it("keeps the subscribed show and matches its archived episode during a metadata refresh", async () => {
		const overrides = { rolling_window_size: 5 };
		await subscribe(HEUTE, { overrides });
		const id = z(HEUTE_EPISODES[0] as Listed);
		await archive(id);
		const episode = () => database.rows(sql`SELECT * FROM video WHERE id = ${id}`);
		const before = await episode();
		expect(before).toHaveLength(1);
		await database.rows(sql`UPDATE video SET video_type = 'shorts' WHERE id = ${id}`);
		vi.stubGlobal("fetch", fetch);
		const reindex = createReindex({
			database,
			ytdlp: noYtDlp,
			cookieValid: async () => true,
			channelArt: async () => {},
			playlistArt: async () => {},
			indexChannel: async () => {},
		});
		await reindex.refreshChannel(HEUTE);
		expect(fetch.calls).toContain(collectionKey("heute-show-104"));
		expect(fetch.calls).toContain('Season {"canonical":"heute-show-104","seasonIndex":0,"first":100}');
		expect(
			await database.rows(sql`SELECT name, kind, subscribed, overrides, metadata -> 'channel_tabs' AS tabs
			FROM channel WHERE id = ${HEUTE}`),
		).toEqual([{ name: "heute-show", kind: "series", subscribed: true, overrides, tabs: ["videos"] }]);
		expect(await episode()).toEqual(before);
	});

	it("queues a new episode once, reads only its answer and a second check queues nothing", async () => {
		await subscribe(HEUTE, { overrides: { rolling_window_size: 5 } });
		fetch = recorded(beforeNewest());
		expect(await findDue(dueDeps())).toBe(5);
		// The heute-show's only season in one page; one request for each queued episode.
		expect(fetch.calls.filter((key) => key !== "token")).toEqual([
			collectionKey("heute-show-104"),
			pageKey("heute-show-104", 0, 32, 0),
			...byDate(HEUTE_EPISODES.slice(0, -1))
				.slice(0, 5)
				.map((episode) => episodeKey(episode.canonical)),
		]);
		expect((await plan(HEUTE)).state).toMatchObject({ last_check: { outcome: "success" } });

		// ZDF publishes the newest episode; the next check reads the show, its page and that episode.
		clock = new Date((await plan(HEUTE)).next as string);
		fetch = recorded();
		expect(await findDue(dueDeps())).toBe(1);
		const newest = HEUTE_EPISODES.at(-1) as Listed;
		expect(fetch.calls.filter((key) => key !== "token")).toEqual([
			collectionKey("heute-show-104"),
			HEUTE_PAGE,
			episodeKey(newest.canonical),
		]);
		expect((await queued()).filter((row) => row.id === z(newest))).toHaveLength(1);

		clock = new Date((await plan(HEUTE)).next as string);
		fetch = recorded();
		expect(await findDue(dueDeps())).toBe(0);
		expect(fetch.calls.filter((key) => key !== "token")).toEqual([collectionKey("heute-show-104"), HEUTE_PAGE]);
	});

	it("queues exactly the 3 newest episodes by broadcast date with Keep latest 3", async () => {
		await subscribe(HEUTE, { overrides: { rolling_window_size: 3 } });
		expect(await findDue(dueDeps())).toBe(3);
		const newest = byDate(HEUTE_EPISODES).slice(0, 3).map(z);
		expect(newest).toEqual([
			"zdf.heute-show-vom-18-dezember-2026-100",
			"zdf.heute-show-vom-11-dezember-2026-100",
			"zdf.heute-show-vom-4-dezember-2026-100",
		]);
		expect((await queued()).map((row) => row.id).sort()).toEqual([...newest].sort());
		expect((await queued()).every((row) => row.variant === "standard")).toBe(true);
		expect(requests(fetch.calls, "SeasonPage")).toEqual([HEUTE_PAGE]);
		expect(requests(fetch.calls, "Episode")).toHaveLength(3);
	});

	it("queues each episode once with audio description switched on, as ZDF has no such variant", async () => {
		await subscribe(HEUTE, {
			overrides: { rolling_window_size: 3, subscriptions_variants: ["standard", "audio_description"] },
		});
		expect(await findDue(dueDeps())).toBe(3);
		const rows = await queued();
		expect(rows.map((row) => row.variant)).toEqual(["standard", "standard", "standard"]);
		expect(new Set(rows.map((row) => row.id)).size).toBe(3);
		expect(requests(fetch.calls, "Episode")).toHaveLength(3);
	});

	it("bounds the full pass after subscribing to its listing pages and its episode requests", async () => {
		await subscribe(HEUTE);
		expect(await findDue(dueDeps())).toBe(CHECK_EPISODES);
		// One show request, one season page and at most 24 episode requests.
		expect(sequence(fetch.calls)).toEqual([
			collectionKey("heute-show-104"),
			HEUTE_PAGE,
			...byDate(HEUTE_EPISODES)
				.slice(0, CHECK_EPISODES)
				.map((episode) => episodeKey(episode.canonical)),
		]);
		// The pass ended at the end of the listing; the next check queues the rest.
		expect((await plan(HEUTE)).state).toMatchObject({ catalog_pass: { cursor: null, full: false } });
		clock = new Date((await plan(HEUTE)).next as string);
		fetch = recorded();
		expect(await findDue(dueDeps())).toBe(33 - CHECK_EPISODES);
		expect(await queued()).toHaveLength(33);
	});

	it("reads a daily show's newest page, then older pages and seasons behind it, a few per check", async () => {
		const source = catalog()(LOGO);
		if (!source) throw new Error("no ZDF catalog");
		const options = (cursor: ListingCursor | null, known: ReadonlySet<string>, pages = CHECK_PAGES) => ({
			variants: ["standard"],
			known,
			check: check(cursor, pages),
		});
		// Keep latest 3: the newest page has them; the deeper pass reads the next three pages of 2026 behind it.
		const window = await source.listing(LOGO, { limit: 3, ...options(null, new Set()) });
		expect(window.videos.map((video) => video.id)).toEqual(byDate(LOGO_2026).slice(0, 3).map(z));
		// One show request and at most 4 season pages: the budget of a check.
		expect(sequence(fetch.calls)).toEqual([collectionKey("logo-154"), ...LOGO_PAGES.slice(0, CHECK_PAGES)]);
		expect(sleeps).toBe(3);
		expect(window.cursor).toEqual({ listing: 2025, page: 0 });

		// The next check finds nothing new on the newest page and goes on where the last one stopped, into 2024.
		const known = new Set(LOGO_2026.map(z));
		fetch = recorded();
		const next = await source.listing(LOGO, options(window.cursor ?? null, known));
		expect(sequence(fetch.calls)).toEqual([collectionKey("logo-154"), LOGO_PAGES[0], LOGO_PAGES[4], LOGO_PAGES[5]]);
		expect(next.videos.filter((video) => !known.has(video.id))).toHaveLength(20);
		expect(next.cursor).toBeNull();

		// Without a window the newest pages are read while they hold new episodes, one request kept for the cursor.
		fetch = recorded();
		const unknown = await source.listing(LOGO, options(null, new Set()));
		expect(sequence(fetch.calls)).toEqual([collectionKey("logo-154"), ...LOGO_PAGES.slice(0, CHECK_PAGES)]);
		expect(unknown.videos).toHaveLength(327);
		expect(unknown.videos.map((video) => video.info.timestamp)).toEqual(
			byDate(LOGO_2026).map((episode) => epoch(episode.editorialDate)),
		);
		expect(unknown.cursor).toEqual({ listing: 2025, page: 0 });

		// A full pass reads the whole listing, all six pages of three seasons.
		fetch = recorded();
		const full = await source.listing(LOGO, options(null, new Set(), FULL_PASS_PAGES));
		// A full pass: one show request and at most 8 season pages.
		expect(sequence(fetch.calls)).toEqual([collectionKey("logo-154"), ...LOGO_PAGES]);
		expect(LOGO_PAGES.length).toBeLessThanOrEqual(FULL_PASS_PAGES);
		expect(full.videos.map((video) => video.id).sort()).toEqual(LOGO_EPISODES.map(z).sort());
		expect(full.cursor).toBeNull();
	});

	it("keeps the cursor on its season and page when ZDF opens a new season", async () => {
		const collection = structuredClone(answers[collectionKey("logo-154")]?.body);
		const seasons = show(collection).seasons as { nodes: { number: number; countEpisodes: number }[] };
		// ZDF lists the new year last here; the check reads seasons by their number, not their place.
		seasons.nodes.push({ number: 2027, countEpisodes: 1 });
		const page = structuredClone(answers[LOGO_PAGES[0] as string]?.body);
		const season = pageOf(page);
		if (!season) throw new Error("no recorded page");
		const [newest] = season.episodes.nodes.slice(-1).map((episode) => ({
			...episode,
			canonical: "logo-vom-montag-4-januar-2027-100",
			editorialDate: "2027-01-04T18:50:00.000000+00:00",
			episodeInfo: { seasonNumber: 2027, episodeNumber: 1 },
		}));
		Object.assign(season, {
			number: 2027,
			countEpisodes: 1,
			episodes: { nodes: [newest], pageInfo: { hasNextPage: false } },
		});
		fetch = recorded({
			[collectionKey("logo-154")]: () => Response.json(collection),
			[pageKey("logo-154", 3, 1, 0)]: () => Response.json(page),
		});
		clock = new Date("2027-01-05T12:00:00Z");
		const source = catalog()(LOGO);
		const known = new Set(LOGO_2026.map(z));
		const result = await source?.listing(LOGO, {
			variants: ["standard"],
			known,
			check: check({ listing: 2025, page: 0 }),
		});
		expect(sequence(fetch.calls)).toEqual([
			collectionKey("logo-154"),
			pageKey("logo-154", 3, 1, 0),
			LOGO_PAGES[0],
			LOGO_PAGES[4],
			LOGO_PAGES[5],
		]);
		expect(result?.videos[0]?.id).toBe("zdf.logo-vom-montag-4-januar-2027-100");
		expect(result?.cursor).toBeNull();
	});

	it("fails a check whose season changed between its requests, which the next check reads anew", async () => {
		const page = structuredClone(answers[HEUTE_PAGE]?.body);
		const season = pageOf(page);
		if (season) season.countEpisodes = 34;
		fetch = recorded({ [HEUTE_PAGE]: () => Response.json(page) });
		await expect(
			catalog()(HEUTE)?.listing(HEUTE, { variants: ["standard"], known: new Set(), check: check(null) }),
		).rejects.toMatchObject({ reason: "incomplete" });
	});

	it("changes no queue row and starts nothing when the check of a show fails", async () => {
		await subscribe(HEUTE);
		await archive(z(HEUTE_EPISODES[0] as Listed));
		const before = await queued();
		for (const failing of [collectionKey("heute-show-104"), HEUTE_PAGE, "token"]) {
			fetch = recorded({ [failing]: () => new Response("", { status: 503 }) });
			expect(await findDue(dueDeps())).toBe(0);
			expect((await plan(HEUTE)).state).toMatchObject({ last_check: { outcome: "failed" } });
			expect(await queued()).toEqual(before);
			expect(enqueued).toEqual([]);
			await database.rows(sql`UPDATE channel SET next_subscription_check = ${clock.toISOString()}::timestamptz`);
		}
	});

	it("plans the next check before an undownloaded episode expires and moves it into a download run", async () => {
		// The newest heute-show episode is offered until 2027-12-18T22:00Z; the weekly check would come on Monday.
		const newest = HEUTE_EPISODES.at(-1) as Listed;
		const until = epoch(newest.availability.vod.visibleTo);
		clock = new Date("2027-12-16T10:00:00Z");
		await subscribe(HEUTE, { overrides: { rolling_window_size: 1 }, policy: "0 6 1" });
		expect(await findDue(dueDeps())).toBe(1);
		expect(epoch(`${(await plan(HEUTE)).next}`)).toBe(until - EXPIRY_LEAD_SECONDS);
		expect(await queued()).toEqual([expect.objectContaining({ id: z(newest), until, auto_start: true })]);
		expect(enqueued).toEqual([["download_pending", { auto_only: true }]]);
	});

	it("subscribes a ZDF show by its link, as its catalog says", async () => {
		vi.stubGlobal("fetch", recorded());
		await subscriptionHandler(
			{
				database,
				enqueue: (async () => "task") as never,
				timeZone: "UTC",
				ytdlp: noYtDlp,
				resolveChannel: async () => {
					throw new Error("no lookups");
				},
				indexChannel: async (id: string) => {
					await database.rows(sql`
						INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
							subscription_schedule, check_generation, check_policy)
						VALUES (${id}, 'zdf', ${id}, '', true, false, 0, '{}', '{}', '{}', 0, 'inherit')
						ON CONFLICT (id) DO NOTHING
					`);
				},
				queueVideos: async () => 0,
				playlistArt: async () => {},
			},
			{ url_str: "https://www.zdf.de/shows/heute-show-104", expected_type: "channel" },
		).subscribe();
		expect(await database.rows(sql`SELECT id, subscribed FROM channel`)).toEqual([{ id: HEUTE, subscribed: true }]);
	});
});

describe("ZDF episodes that left the Mediathek", () => {
	const [gone, served, back] = HEUTE_EPISODES as [Listed, Listed, Listed];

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

	it("marks an episode ZDF reports gone, keeps its file, metadata and watch, and unmarks one ZDF serves again", async () => {
		await archive(z(gone), { until: "2026-12-01T00:00:00Z" });
		await archive(z(served), { until: "2026-12-01T00:00:00Z" });
		await archive(z(back), { active: false });
		const userId = await insertAccount(database.db, {
			username: "viewer",
			isStaff: false,
			isSuperuser: false,
			passwordHash: null,
		});
		await database.rows(sql`INSERT INTO video_watch (watched_at, user_id, video_id) VALUES (1, ${userId}, ${z(gone)})`);
		const before = await rows();
		fetch = recorded({ [episodeKey(gone.canonical)]: NOT_FOUND });
		const { deps: availability } = deps();
		expect(await checkAvailability(availability)).toBe(3);
		const after = await rows();
		const strip = (list: typeof before) => list.map(({ active: _a, checked: _c, ...rest }) => rest);
		expect(strip(after)).toEqual(strip(before));
		expect(Object.fromEntries(after.map((row) => [row.id, row.active]))).toEqual({
			[z(gone)]: false,
			[z(served)]: true,
			[z(back)]: true,
		});
		expect(await database.rows(sql`SELECT video_id FROM video_watch`)).toEqual([{ video_id: z(gone) }]);
	});

	it("marks an episode whose offer ended by ZDF's answer and the catalog's clock", async () => {
		await archive(z(gone));
		clock = new Date(Date.parse(gone.availability.vod.visibleTo) + 1000);
		const { deps: availability } = deps();
		await checkAvailability(availability);
		expect((await rows()).map((row) => row.active)).toEqual([false]);
	});

	it("never marks on an outage and goes on with YouTube's checks", async () => {
		const episodes = HEUTE_EPISODES.slice(3, 3 + OUTAGE_FAILURES + 1);
		for (const episode of episodes) await archive(z(episode), { until: "2026-12-01T00:00:00Z" });
		await archive(YT_VIDEO, { channel: YT_CHANNEL });
		fetch = recorded(
			Object.fromEntries(
				episodes.map((episode) => [episodeKey(episode.canonical), () => new Response("", { status: 503 })]),
			),
		);
		const { deps: availability, looked } = deps();
		await checkAvailability(availability);
		// Unanswered lookups in a row end ZDF's batch for this run; only the first of them is recorded as tried.
		expect(requests(fetch.calls, "Episode")).toHaveLength(OUTAGE_FAILURES);
		const zdf = (await rows()).filter((row) => String(row.id).startsWith("zdf."));
		expect(zdf.every((row) => row.active === true)).toBe(true);
		expect(zdf.filter((row) => row.checked)).toHaveLength(1);
		expect(looked).toHaveLength(1);
	});

	it("goes on past one failing lookup and decides nothing on a malformed answer", async () => {
		const [failing, malformed, offered] = HEUTE_EPISODES.slice(6, 9) as [Listed, Listed, Listed];
		for (const episode of [failing, malformed]) await archive(z(episode));
		await archive(z(offered), { active: false });
		fetch = recorded({
			[episodeKey(failing.canonical)]: () => new Response("", { status: 502 }),
			[episodeKey(malformed.canonical)]: () =>
				Response.json({ data: { videoByCanonical: { canonical: malformed.canonical, title: 1 } } }),
		});
		const { deps: availability } = deps();
		// A batch checks a share of the active episodes: the failing one now, the malformed one in the next run.
		expect(await checkAvailability(availability)).toBe(2);
		expect(await checkAvailability(availability)).toBe(1);
		expect(requests(fetch.calls, "Episode")).toEqual(
			[failing, offered, malformed].map((episode) => episodeKey(episode.canonical)),
		);
		// Both lookups are recorded: neither comes first again before its regular recheck.
		expect((await rows()).every((row) => row.checked)).toBe(true);
		expect(Object.fromEntries((await rows()).map((row) => [row.id, row.active]))).toEqual({
			[z(failing)]: true,
			[z(malformed)]: true,
			[z(offered)]: true,
		});
	});
});

describe("Keep latest on a ZDF show", () => {
	let mediaDir: string;
	beforeEach(async () => {
		mediaDir = await mkdtemp(join(tmpdir(), "zdf-window-"));
	});
	afterEach(async () => {
		await rm(mediaDir, { recursive: true, force: true });
	});

	/** An archived episode with its media file, published when ZDF broadcast it. */
	async function archived(channel: string, episode: Listed, variant = "standard") {
		const id = z(episode);
		await database.rows(sql`
			INSERT INTO video (id, source, title, description, published, last_refresh, video_type, active, duration,
				media_url, media_size, tags, metadata, channel_id, podcast, variant, available_until)
			VALUES (${id}, 'zdf', ${episode.title}, '', ${episode.editorialDate}::timestamptz, 0, 'videos', true, 60,
				${`${channel}/${id}.mp4`}, 5, '[]', '{}', ${channel}, false, ${variant},
				${episode.availability.vod.visibleTo}::timestamptz)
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

	it("previews and applies Keep latest 3 by broadcast date", async () => {
		await subscribe(HEUTE);
		const kept = [];
		for (const episode of byDate(HEUTE_EPISODES).slice(0, 4)) kept.push(await archived(HEUTE, episode));
		vi.stubGlobal("fetch", recorded());
		const preview = await previewRetention(windowDeps(), HEUTE, 3);
		expect(preview).toMatchObject({ delete_count: 1, missing_count: 0 });
		const applied = await applyRetention(windowDeps(), HEUTE, 3, preview?.confirmation ?? null);
		expect(applied).toMatchObject({ deleted: 1, removed: 1 });
		expect(await files(HEUTE)).toEqual(kept.slice(0, 3).sort());
	});

	it("counts episodes downloaded with the described sound as the episodes they are", async () => {
		await subscribe(HEUTE);
		const newest = byDate(HEUTE_EPISODES).slice(0, 4);
		const kept = [];
		for (const [index, episode] of newest.entries()) {
			kept.push(await archived(HEUTE, episode, index % 3 === 0 ? "audio_description" : "standard"));
		}
		vi.stubGlobal("fetch", recorded());
		const preview = await previewRetention(windowDeps(), HEUTE, 3);
		expect(preview).toMatchObject({ delete_count: 1, missing_count: 0 });
		const applied = await applyRetention(windowDeps(), HEUTE, 3, preview?.confirmation ?? null);
		expect(applied).toMatchObject({ deleted: 1, removed: 1 });
		// The oldest of the four, downloaded with audio description, goes; the newest, also with it, stays.
		expect(await files(HEUTE)).toEqual(kept.slice(0, 3).sort());
	});

	it("deletes nothing when ZDF's listing cannot be read", async () => {
		await subscribe(HEUTE);
		for (const episode of byDate(HEUTE_EPISODES).slice(0, 4)) await archived(HEUTE, episode);
		const before = await files(HEUTE);
		vi.stubGlobal("fetch", recorded());
		const preview = await previewRetention(windowDeps(), HEUTE, 3);
		expect(preview).toMatchObject({ delete_count: 1 });
		vi.stubGlobal("fetch", recorded({ [collectionKey("heute-show-104")]: () => new Response("", { status: 503 }) }));
		await expect(applyRetention(windowDeps(), HEUTE, 3, preview?.confirmation ?? null)).rejects.toThrow();
		expect(await files(HEUTE)).toEqual(before);
		expect(await database.rows(sql`SELECT count(*)::int AS n FROM video`)).toEqual([{ n: 4 }]);
	});
});

describe("the audio description switch of a ZDF show", () => {
	const ARD_SHOW = "ard.Y3JpZDovL2Rhc2Vyc3RlLmRlL3NtaWxsYXMtZ2VzcHVlci1mdWVyLXNjaG5lZQ";
	let userId: number;
	beforeAll(async () => {
		userId = await insertAccount(database.db, {
			username: "admin",
			isStaff: true,
			isSuperuser: true,
			passwordHash: null,
		});
	});
	function app() {
		const authenticate: Authenticate = async () => ({ userId, isAdmin: true });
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
	const overwrites = async (id: string) =>
		((await (await app().request(`/api/channel/${id}/`)).json()) as { channel_overwrites: Record<string, unknown> })
			.channel_overwrites;

	it.each([true, false])(
		"applies Keep latest after saving audio description as %s before subscribing",
		async (enabled) => {
			await createSettingsService(database).update({
				subscriptions: { default_preset: "keep_latest", default_keep_latest: 3 },
			} as never);
			await subscribe(HEUTE);
			await database.rows(sql`UPDATE channel SET subscribed = false WHERE id = ${HEUTE}`);
			const path = `/api/channel/${HEUTE}/`;
			expect((await post(path, { channel_overwrites: { download_audio_description: enabled } })).status).toBe(200);
			expect((await post(path, { channel_subscribed: true })).status).toBe(200);
			const [row] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${HEUTE}`);
			expect(row?.overrides).toEqual({ download_audio_description: enabled, rolling_window_size: 3 });
			clock = new Date((await plan(HEUTE)).next as string);
			expect(await findDue(dueDeps())).toBe(3);
		},
	);

	it("is stored with a ZDF show's overrides, off by default, and refused for any other source", async () => {
		await subscribe(HEUTE);
		await archive(YT_VIDEO, { channel: YT_CHANNEL });
		await database.rows(sql`
			INSERT INTO channel (id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
				subscription_schedule, check_generation, check_policy)
			VALUES (${ARD_SHOW}, 'ard', 'Smilla', '', true, false, 0, '{}', '{}', '{}', 0, 'inherit')
		`);
		expect(await overwrites(HEUTE)).toMatchObject({ download_audio_description: null });
		// YouTube and ARD answers keep their shape.
		expect(await overwrites(YT_CHANNEL)).not.toHaveProperty("download_audio_description");
		expect(await overwrites(ARD_SHOW)).not.toHaveProperty("download_audio_description");

		const saved = await post(`/api/channel/${HEUTE}/`, { channel_overwrites: { download_audio_description: true } });
		expect(saved.status).toBe(200);
		expect(await overwrites(HEUTE)).toMatchObject({ download_audio_description: true });
		const [row] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${HEUTE}`);
		expect(row?.overrides).toEqual({ download_audio_description: true });

		for (const id of [YT_CHANNEL, ARD_SHOW]) {
			const refused = await post(`/api/channel/${id}/`, { channel_overwrites: { download_audio_description: true } });
			expect(refused.status).toBe(400);
			expect(await refused.json()).toEqual({
				channel_overwrites: { download_audio_description: ["This channel's source has no such setting."] },
			});
		}
		const [ard] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${ARD_SHOW}`);
		expect(ard?.overrides).toEqual({});
		const wrong = await post(`/api/channel/${HEUTE}/`, { channel_overwrites: { download_audio_description: "maybe" } });
		expect(wrong.status).toBe(400);
		// null switches it off again.
		expect(
			(await post(`/api/channel/${HEUTE}/`, { channel_overwrites: { download_audio_description: null } })).status,
		).toBe(200);
		const [off] = await database.rows(sql`SELECT overrides FROM channel WHERE id = ${HEUTE}`);
		expect(off?.overrides).toEqual({});
	});

	it("changes nothing a check queues", async () => {
		await subscribe(HEUTE, { overrides: { download_audio_description: true } });
		expect(await findDue(dueDeps())).toBe(CHECK_EPISODES);
		expect((await queued()).every((row) => row.variant === "standard")).toBe(true);
		expect((await plan(HEUTE)).state).toMatchObject({ catalog_pass: { variants: ["standard"] } });
	});
});
