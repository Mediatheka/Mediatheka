import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { truthy } from "../../shared/lib/python.ts";
import type { VideoType } from "../../shared/lib/url-parser.ts";
import { catalogOf, type ListingCursor, subscribedVariants } from "../../shared/sources/index.ts";
import type { Config } from "./presets.ts";
import { subscriptionsOf } from "./presets.ts";
import { type QueueUrl, type QueueVideos, queuePlaylists, settingsOf } from "./subscribe.ts";

// django:download/src/subscriptions.py ChannelSubscription.find_missing, PlaylistSubscription and
// SubscriptionScanner: the body of the update_subscribed task for manual and scheduled playlist scans.

export type ScanDeps = Readonly<{
	database: Database;
	queueVideos: QueueVideos;
	/**
	 * YoutubeChannel.get_channel_tabs: the known tabs (videos, streams, shorts) that list at least one video. Throws
	 * when the lookup fails. features/channels (remote.ts lastChannelVideos) implements it.
	 */
	channelTabs: (channelId: string) => Promise<string[]>;
	/** rolling_window.reconcile_windows after a manual scan; the rolling window is metadata refresh's. */
	reconcileWindows?: (config: Config, task?: JobContext) => Promise<void>;
	/** podcasts.refresh_podcasts of one channel when podcast detection is on (podcasts.ts); true when applied. */
	refreshPodcasts?: (channelId: string, config: Config, task?: JobContext) => Promise<boolean>;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
}>;

// VideoQueryBuilder.MAPPING: the subscription page size of each video type, per channel and globally.
const SIZE_KEYS: Partial<Record<VideoType, { config: string; overwrite: string }>> = {
	videos: { config: "channel_size", overwrite: "subscriptions_channel_size" },
	shorts: { config: "shorts_channel_size", overwrite: "subscriptions_shorts_channel_size" },
	streams: { config: "live_channel_size", overwrite: "subscriptions_live_channel_size" },
};
const TAB_TYPES = new Set(["videos", "streams", "shorts", "unknown"]);

/** Python's x == 0, which False also satisfies. */
function isZero(value: unknown): boolean {
	return value === 0 || value === false;
}

/**
 * VideoQueryBuilder.build_queries with limit True: per video type the channel override, else the setting, as the
 * page size; 0 in either skips the type, nothing set lists everything.
 */
export function buildQueries(
	config: Config,
	overwrites: Record<string, unknown>,
	tabs: readonly VideoType[],
): [VideoType, unknown][] {
	const queries: [VideoType, unknown][] = [];
	for (const tab of tabs) {
		const keys = SIZE_KEYS[tab];
		if (!keys) continue;
		const overwrite = overwrites[keys.overwrite];
		if (isZero(overwrite)) continue;
		if (truthy(overwrite)) {
			queries.push([tab, overwrite]);
			continue;
		}
		const configured = subscriptionsOf(config)[keys.config];
		if (isZero(configured)) continue;
		queries.push([tab, truthy(configured) ? configured : null]);
	}
	return queries;
}

/** rolling_window.window_size: a stored window is an integer from 1 to 2147483647 or nothing. */
export function windowSize(overwrites: Record<string, unknown>): number | null {
	const value = overwrites.rolling_window_size ?? null;
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647) {
		// RangeError stands for ValueError: reconcile_windows refuses that channel's cleanup and goes on.
		throw new RangeError("rolling_window_size must be 1–2147483647 (integer) or null");
	}
	return value;
}

export const channelRow = z.object({
	id: z.string(),
	overrides: z.unknown(),
	tabs: z.unknown(),
	state: z.unknown().optional(),
});

/**
 * The bounds of one scheduled check of a catalog's channel (ListingCheck): listing pages, and pages of new
 * episodes. A full pass, after subscribing or after the channel's variants changed, reads more listing pages per
 * check until it has covered the whole listing. At 48 episodes a page a show of 2,000 episodes (42 pages) takes 6
 * checks for a full pass (7 with the usual page size of 50, whose newest pages take two), and the deeper pass of
 * ordinary checks covers it again every 14 checks (20 with that page size).
 */
export const CHECK_PAGES = 4;
export const FULL_PASS_PAGES = 8;
export const CHECK_EPISODES = 24;

/** Where a catalog channel's checks stand in its listing, kept in its check state (subscription_schedule). */
export type CatalogPass = { cursor: ListingCursor | null; full: boolean; variants: string[] | null };
const PASS_KEY = "catalog_pass";
const cursorShape = z.object({ listing: z.number().int().min(0), page: z.number().int().min(0) });
const passShape = z.object({
	cursor: cursorShape.nullable(),
	full: z.boolean(),
	variants: z.array(z.string()).nullable(),
});

export function sameVariants(a: readonly string[] | null, b: readonly string[] | null): boolean {
	return JSON.stringify(a === null ? null : [...a].sort()) === JSON.stringify(b === null ? null : [...b].sort());
}

/**
 * The pass a check of this channel continues: the stored one, or a new full pass when there is none (the first
 * check after subscribing) or the variants it was read for changed. Null for a channel without a catalog.
 */
export function catalogPass(channelId: string, state: unknown, overrides: Record<string, unknown>): CatalogPass | null {
	if (!catalogOf(channelId)) return null;
	const variants = subscribedVariants(channelId, overrides);
	const parsed = passShape.safeParse(isRecord(state) ? state[PASS_KEY] : undefined);
	if (!parsed.success || !sameVariants(parsed.data.variants, variants)) return { cursor: null, full: true, variants };
	return parsed.data;
}

/** The pass after a check that ended at cursor: a full pass ends at the end of the listing. */
export function nextPass(pass: CatalogPass, cursor: ListingCursor | null): Record<string, CatalogPass> {
	return { [PASS_KEY]: { ...pass, cursor, full: pass.full && cursor !== null } };
}

/** The stored pass of a check state, to keep it unchanged through a failed check. */
export function storedPass(state: unknown): Record<string, unknown> {
	return isRecord(state) && PASS_KEY in state ? { [PASS_KEY]: state[PASS_KEY] } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** rand_sleep: a random pause around downloads.sleep_interval seconds. */
export async function randSleep(deps: Pick<ScanDeps, "sleep" | "random">, config: Config): Promise<void> {
	const downloads = config.downloads;
	const interval = isRecord(downloads) ? downloads.sleep_interval : undefined;
	if (typeof interval !== "number" || !interval) return;
	const low = Math.trunc(interval * 0.5);
	const high = Math.trunc(interval * 1.5);
	if (high <= low) return;
	const random = deps.random ?? Math.random;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	await sleep((low + Math.floor(random() * (high - low))) * 1000);
}

/** restore_tabs: looks up and stores the tabs of a channel that has none; a failed lookup stores nothing. */
async function restoreTabs(deps: ScanDeps, config: Config, channelId: string): Promise<string[]> {
	let tabs: string[];
	try {
		tabs = await deps.channelTabs(channelId);
	} catch (error) {
		console.log(`${channelId}: tab lookup failed: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
	if (tabs.length) {
		await deps.database.rows(sql`
			UPDATE channel SET metadata = metadata || jsonb_build_object('channel_tabs', ${JSON.stringify(tabs)}::jsonb)
			WHERE id = ${channelId}
		`);
	}
	await randSleep(deps, config);
	return tabs;
}

/**
 * _process_channel_urls: one query per enabled video type of each channel; a channel window replaces the regular
 * video page size and moves that query last.
 */
export async function channelUrls(
	deps: ScanDeps,
	config: Config,
	channels: z.infer<typeof channelRow>[],
): Promise<QueueUrl[]> {
	const urls: QueueUrl[] = [];
	for (const channel of channels) {
		const stored = Array.isArray(channel.tabs) ? (channel.tabs as string[]) : [];
		const tabs = stored.length ? stored : await restoreTabs(deps, config, channel.id);
		if (!tabs.length) continue;
		for (const tab of tabs) if (!TAB_TYPES.has(tab)) throw new Error(`unknown channel tab: ${tab}`);
		const overwrites = isRecord(channel.overrides) ? channel.overrides : {};
		let queries = buildQueries(config, overwrites, tabs as VideoType[]);
		const size = windowSize(overwrites);
		if (size && queries.some(([tab]) => tab === "videos")) {
			queries = [...queries.filter(([tab]) => tab !== "videos"), ["videos", size]];
		}
		const variants = subscribedVariants(channel.id, overwrites);
		const pass = catalogPass(channel.id, channel.state, overwrites);
		const check = pass && {
			cursor: pass.cursor,
			pages: pass.full ? FULL_PASS_PAGES : CHECK_PAGES,
			episodes: CHECK_EPISODES,
		};
		for (const [vid_type, limit] of queries) {
			urls.push({
				type: "channel",
				url: channel.id,
				vid_type,
				limit: limit as number | null,
				...(variants ? { variants } : {}),
				...(check ? { check } : {}),
			});
		}
	}
	return urls;
}

/** ChannelSubscription.find_missing: queues new uploads of every subscribed channel. */
async function findMissingChannels(deps: ScanDeps, config: Config, task?: JobContext): Promise<number> {
	await task?.progress(["Looking up channels."]);
	const channels = (
		await deps.database.rows(sql`
			SELECT id, overrides, metadata -> 'channel_tabs' AS tabs FROM channel WHERE subscribed ORDER BY name, id
		`)
	).map((row) => channelRow.parse(row));
	if (!channels.length) return 0;
	const urls = await channelUrls(deps, config, channels);
	await task?.progress([`Checking ${countOf(channels.length, "channel", "channels")}`]);
	const added = await deps.queueVideos(urls, { autoStart: truthy(subscriptionsOf(config).auto_start ?? false) }, task);
	if (!task || !(await task.checkpoint())) await deps.reconcileWindows?.(config, task);
	if (truthy(subscriptionsOf(config).podcast_detection ?? false)) {
		for (const channel of channels) {
			if (task && (await task.checkpoint())) break;
			await deps.refreshPodcasts?.(channel.id, config, task);
		}
	}
	return added;
}

/** PlaylistSubscription.find_missing: queues new entries of every active subscribed playlist. */
async function findMissingPlaylists(deps: ScanDeps, task?: JobContext): Promise<number> {
	const rows = await deps.database.rows(sql`
		SELECT id FROM playlist WHERE active AND subscribed ORDER BY channel_name, id
	`);
	return queuePlaylists(
		deps,
		rows.map((row) => String(row.id)),
		task,
	);
}

/**
 * SubscriptionScanner.scan: a manual scan (automatic null) checks channels and then playlists; a scheduled playlist
 * scan only playlists. The due-channel pass (automatic "channels") is due.ts' findDue, which the update_subscribed job
 * calls instead. Returns how many videos it queued.
 */
export async function scanSubscriptions(
	deps: ScanDeps,
	automatic: string | null | undefined,
	task?: JobContext,
): Promise<number> {
	if (automatic === "channels") throw new Error("due channels are checked by findDue, not by a subscription scan");
	await task?.progress(["Checking channels and playlists."]);
	const config = await settingsOf(deps.database);
	let added = 0;
	if (automatic === null || automatic === undefined) added += await findMissingChannels(deps, config, task);
	// As in Django, playlists are only scanned inside a task.
	if (task && !(await task.checkpoint())) added += await findMissingPlaylists(deps, task);
	return added;
}
