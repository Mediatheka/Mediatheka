import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { truthy } from "../../shared/lib/python.ts";
import type { VideoType } from "../../shared/lib/url-parser.ts";
import type { Config } from "./presets.ts";
import { subscriptionsOf } from "./presets.ts";
import { type QueueUrl, type QueueVideos, queuePlaylists, settingsOf } from "./subscribe.ts";

// backend/download/src/subscriptions.py ChannelSubscription.find_missing, PlaylistSubscription and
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
		throw new Error("rolling_window_size must be 1–2147483647 (integer) or null");
	}
	return value;
}

const channelRow = z.object({ id: z.string(), overrides: z.unknown(), tabs: z.unknown() });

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
async function channelUrls(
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
		for (const [vid_type, limit] of queries) {
			urls.push({ type: "channel", url: channel.id, vid_type, limit: limit as number | null });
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
	await task?.progress([`Scanning ${channels.length} channels`]);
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

/** The check of due channels needs the adaptive plan of channel_schedule.py, which channel scheduling ports. */
export class DueChannelsNotPortedError extends Error {
	constructor() {
		super("checking due channels needs the adaptive check schedule, which is not ported yet (#123)");
		this.name = "DueChannelsNotPortedError";
	}
}

/**
 * SubscriptionScanner.scan: a manual scan (automatic null) checks channels and then playlists; a scheduled playlist
 * scan only playlists; the due-channel pass belongs to the check schedule. Returns how many videos it queued.
 */
export async function scanSubscriptions(
	deps: ScanDeps,
	automatic: string | null | undefined,
	task?: JobContext,
): Promise<number> {
	await task?.progress(["Rescanning channels and playlists."]);
	if (automatic === "channels") throw new DueChannelsNotPortedError();
	const config = await settingsOf(deps.database);
	let added = 0;
	if (automatic === null || automatic === undefined) added += await findMissingChannels(deps, config, task);
	// As in Django, playlists are only scanned inside a task.
	if (task && !(await task.checkpoint())) added += await findMissingPlaylists(deps, task);
	return added;
}
