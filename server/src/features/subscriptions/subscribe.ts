import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { pyStrip } from "../../shared/lib/drf-fields.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { split, truthy } from "../../shared/lib/python.ts";
import type { ResolveChannel, VideoType } from "../../shared/lib/url-parser.ts";
import {
	catalogOf,
	type ListingCursor,
	parseLinks,
	resolveKindThrough,
	storedIdFrom,
	subscriptionRefusalOf,
	videoUrl,
} from "../../shared/sources/index.ts";
import { copyOwner } from "../../shared/sources/youtube/library.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { knownKind } from "../channels/stored-kind.ts";
import { type PlaylistIndexDeps, subscribePlaylist } from "../playlists/index.ts";
import { getSettings } from "../settings/index.ts";
import {
	changeChannelSubscribe,
	ensureFollow,
	type IndexChannel,
	refuseUnsubscribable,
	SubscriptionRefusedError,
} from "./channel-state.ts";
import { applyDefault, applyPreset, type Config, configured, type Enqueue, subscriptionsOf } from "./presets.ts";
import { fulfilRequests } from "./requests.ts";

// django:download/src/subscriptions.py SubscriptionHandler, the body of the subscribe_to task.

/** A URL of the queue's extraction (ParsedURLType): limit null lists everything, a number the newest that many. */
export type QueueUrl = {
	type: "video" | "channel" | "playlist";
	url: string;
	vid_type: VideoType;
	limit?: number | null;
	/** A channel of a source with variants: only these are queued (subscribedVariants); absent queues all of them. */
	variants?: readonly string[] | null;
	/** A subscription's bounded check for new videos of a catalog's channel (ListingCheck without its pause). */
	check?: { cursor: ListingCursor | null; pages: number; episodes: number } | null;
};

/**
 * PendingList(youtube_ids, task, auto_start, restore_window_ignores).parse_url_list(): queues the videos of these URLs,
 * skipping archived, queued and ignored ones (rows a rolling window ignored come back when restoreWindowIgnores is
 * set), and answers how many rows it added. The download queue (features/downloads createPendingList) owns it.
 */
export type QueueVideos = (
	urls: QueueUrl[],
	options: { autoStart: boolean; restoreWindowIgnores?: boolean },
	task?: JobContext,
) => Promise<number>;

export type SubscribeToDeps = Readonly<{
	database: Database;
	enqueue: Enqueue;
	timeZone: string;
	ytdlp: Pick<YtDlp, "extractInfo" | "listEntries">;
	/** Handle and custom URL lookups of the URL parser. */
	resolveChannel: ResolveChannel;
	indexChannel: IndexChannel;
	queueVideos: QueueVideos;
	playlistArt: PlaylistIndexDeps["art"];
}>;

export type SubscribeToData = {
	url_str: string;
	expected_type?: string | boolean;
	preset?: string | null;
	keep_latest?: number | null;
	account_id?: number | null;
};

export async function settingsOf(database: Database): Promise<Config> {
	return (await getSettings(database)) as unknown as Config;
}

/** PlaylistSubscription.queue: every entry not archived, pending or ignored by a user or title filter. */
export async function queuePlaylists(
	deps: Pick<SubscribeToDeps, "database" | "queueVideos">,
	playlistIds: readonly string[],
	task?: JobContext,
): Promise<number> {
	if (!playlistIds.length) return 0;
	const config = await settingsOf(deps.database);
	return deps.queueVideos(
		playlistIds.map((url) => ({ type: "playlist", url, vid_type: "unknown", limit: null })),
		// Subscribing a playlist means all of it, including what a rolling window pruned.
		{ autoStart: truthy(subscriptionsOf(config).auto_start ?? false), restoreWindowIgnores: true },
		task,
	);
}

const knownRow = z.object({ subscribed: z.boolean(), overrides: z.unknown() });

/** One run of subscribe_to: subscribes every channel and playlist of url_str. */
export function subscriptionHandler(deps: SubscribeToDeps, data: SubscribeToData, task?: JobContext) {
	const expected = data.expected_type ?? false;
	const accountId = data.account_id ?? null;
	const playlists: string[] = [];
	/** The channels of catalog episodes in the input, read before anything is subscribed. */
	const owners = new Map<string, string>();
	const playlistDeps: PlaylistIndexDeps = {
		database: deps.database,
		ytdlp: deps.ytdlp,
		indexChannel: deps.indexChannel,
		art: deps.playlistArt,
	};

	function wrongType(type: string): Error {
		return new TypeError(`expected ${String(expected)} url but got ${type}`);
	}

	/** _follow_owner: admins see playlists of followed channels only, so the subscriber follows an indexed owner. */
	async function followOwner(ownerId: string): Promise<void> {
		if (!accountId || !ownerId) return;
		const [owner] = await deps.database.rows(sql`SELECT 1 FROM channel WHERE id = ${ownerId}`);
		if (owner) await ensureFollow(deps.database, accountId, ownerId);
	}

	/** _subscribe: subscribes, follows a new subscription for the subscriber, settles requests and the preset. */
	async function subscribeChannel(channelId: string): Promise<void> {
		const [found] = await deps.database.rows(sql`SELECT subscribed, overrides FROM channel WHERE id = ${channelId}`);
		const known = found ? knownRow.parse(found) : null;
		const fresh = !(known && (known.subscribed || configured(known.overrides)));
		await changeChannelSubscribe(deps, channelId, true);
		if (accountId && !known?.subscribed) await ensureFollow(deps.database, accountId, channelId);
		// Approved user requests: their followers and the approval's preset apply once the channel exists.
		const decided = await fulfilRequests(deps, channelId, pyStrip(data.url_str));
		const context = { executor: deps.database, enqueue: deps.enqueue, config: await settingsOf(deps.database) };
		if (data.preset) await applyPreset(context, channelId, data.preset, data.keep_latest ?? null);
		// Never clobber a configured channel on resubscribe.
		else if (fresh && !decided) await applyDefault(context, channelId);
	}

	async function videoChannel(videoId: string): Promise<string> {
		const owner = copyOwner(videoId);
		if (owner) return owner;
		const catalog = catalogOf(videoId);
		if (catalog) return (await catalog.video(videoId)).channel.channel_id;
		const info = await deps.ytdlp.extractInfo(videoUrl(videoId));
		if (!info.ok) throw new Error(`${videoId}: failed to get video metadata`);
		const channelId = (info.value as Record<string, unknown>).channel_id;
		if (typeof channelId !== "string" || !channelId) throw new Error(`${videoId}: video metadata has no channel_id`);
		return storedIdFrom(videoId, channelId);
	}

	async function subscribeItem(item: { type: string; url: string }): Promise<void> {
		if (item.type === "playlist") {
			if (expected && expected !== "playlist") throw wrongType(item.type);
			const playlist = await subscribePlaylist(playlistDeps, item.url, true);
			playlists.push(item.url);
			await followOwner(playlist.channelId);
			return;
		}
		let channelId: string;
		if (item.type === "video") channelId = owners.get(item.url) ?? (await videoChannel(item.url));
		else if (item.type === "channel") channelId = item.url;
		else throw new Error(`failed to subscribe to: ${item.url}`);
		if (expected && expected !== "channel") throw wrongType(item.type);
		await subscribeChannel(channelId);
	}

	/** _queue_playlists: a new playlist subscription queues all of it at once instead of at the next scan. */
	async function queueNewPlaylists(): Promise<string | null> {
		if (!playlists.length) return null;
		const added = await queuePlaylists(deps, playlists, task);
		if (added && truthy(subscriptionsOf(await settingsOf(deps.database)).auto_start)) {
			await deps.enqueue("download_pending", { auto_only: true });
		}
		const count = playlists.length;
		const message = `Subscribed to ${countOf(count, "playlist", "playlists")}, queued ${countOf(added, "video", "videos")}.`;
		await task?.progress([message], { progress: 1 });
		return message;
	}

	return {
		/** subscribe: returns the task's result message. */
		async subscribe(): Promise<string | null> {
			await task?.progress(["Processing form content."]);
			// Refused before any word is looked up or subscribed, so a mixed request changes nothing.
			for (const word of split(data.url_str)) {
				const refusal = await subscriptionRefusalOf(word, knownKind(deps.database));
				if (refusal) throw new SubscriptionRefusedError(refusal);
			}
			// A stored ID no row knows yet is a show or an episode as its catalog says.
			const items = await parseLinks(data.url_str, deps.resolveChannel, resolveKindThrough(knownKind(deps.database)));
			// An episode of a source with a catalog subscribes the channel its page names, which may be one that
			// cannot be subscribed (an ARD broadcaster): those pages are read before anything is subscribed.
			for (const item of items) {
				if (item.type !== "video" || !catalogOf(item.url) || owners.has(item.url)) continue;
				const owner = await videoChannel(item.url);
				refuseUnsubscribable(owner);
				owners.set(item.url, owner);
			}
			const total = items.length;
			for (const [idx, item] of items.entries()) {
				const type = item.type.charAt(0).toUpperCase() + item.type.slice(1);
				await task?.progress([`Subscribe to ${type}`, `Progress: ${idx + 1}/${total}`], {
					progress: (idx + 1) / total,
				});
				await subscribeItem(item);
			}
			return queueNewPlaylists();
		},
	};
}
