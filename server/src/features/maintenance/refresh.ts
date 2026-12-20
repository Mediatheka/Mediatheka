import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { deleteMessage, getText, setText } from "../../shared/runtime/messages.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { STORED_ID } from "../../shared/sources/ids.ts";
import { catalogOf, sourceOfId, youtube } from "../../shared/sources/index.ts";
import { filmsId, playlistId } from "../../shared/sources/youtube/library.ts";
import { tryWriteLibrary } from "../../shared/storage/library.ts";
import type { YtDlp, YtDlpFailure } from "../../shared/ytdlp/index.ts";
import { type ChannelArt, lookupChannel, saveChannel, storedChannel } from "../channels/index-channel.ts";
import { ChannelListingError, lastChannelVideos } from "../channels/remote.ts";
import { type PlaylistArt, refreshPlaylist } from "../playlists/index.ts";
import { getSettings } from "../settings/index.ts";
import { randSleep } from "../subscriptions/scan.ts";
import { isConfirmedGone } from "./gone.ts";

// django:appsettings/src/reindex.py ReindexPopulate, ReindexManual, Reindex, ChannelFullScan and ReindexProgress:
// channels and playlists queue in runtime_queue_entry and are refreshed one by one from their source. Videos are never
// refreshed; their availability is check_video_availability's (availability.ts).

export const REINDEX_KINDS = ["channel", "playlist"] as const;
export type ReindexKind = (typeof REINDEX_KINDS)[number];

/** REINDEX_CONFIG: the queue of each kind; "<queue>:active" in runtime_value names the item being refreshed. */
export const REINDEX_QUEUES: Record<ReindexKind, string> = { channel: "reindex:channel", playlist: "reindex:playlist" };

const TABLES: Record<ReindexKind, ReturnType<typeof sql.identifier>> = {
	channel: sql.identifier("channel"),
	playlist: sql.identifier("playlist"),
};

const INTERVAL_DEFAULT = 90;
const MULTIPLY = 1.2;
const ACTIVE_SECONDS = 300;

export type RefreshDeps = Readonly<{
	storage?: import("../../shared/storage/storage.ts").Storage;
	database: Database;
	ytdlp: Pick<YtDlp, "extractInfo" | "listEntries">;
	/** youtube_cookie_is_valid: true unless cookie import is on and the session check fails. */
	cookieValid: () => Promise<boolean>;
	/** ThumbManager(id, "channel").download(urls): keeps existing art when nothing new could be fetched. */
	channelArt: ChannelArt;
	/** ThumbManager(id, "playlist").download(url) after update_playlist; playlist art rendering is archive maintenance's. */
	playlistArt: PlaylistArt;
	/** YoutubeChannel.build_json(upload=True) of a playlist's owner. */
	indexChannel: (channelId: string) => Promise<void>;
	/** Queues index_playlists for a refreshed, subscribed channel, so its Playlists tab keeps up by itself. */
	indexPlaylists?: (channelId: string) => Promise<void>;
	/** Epoch seconds. */
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
}>;

function nowOf(deps: Pick<RefreshDeps, "now">): number {
	return deps.now ? deps.now() : Math.trunc(Date.now() / 1000);
}

/** ReindexBase.populate and ReindexManual.extract_data: queues IDs per kind; an unknown kind is an error. */
export async function queueRefresh(database: Executor | Database, data: Record<string, readonly string[]>) {
	for (const [kind, ids] of Object.entries(data)) {
		if (!(REINDEX_KINDS as readonly string[]).includes(kind)) throw new Error(`unknown reindex kind: ${kind}`);
		await runtimeQueue(database, REINDEX_QUEUES[kind as ReindexKind]).addList(ids);
	}
}

/** ReindexPopulate.get_interval: the check_reindex schedule's "days", else 90. */
async function reindexInterval(database: Database): Promise<number> {
	const [row] = await database.rows(
		sql`SELECT task_config -> 'days' AS days FROM task_schedule WHERE name = 'check_reindex'`,
	);
	const days = row?.days;
	return typeof days === "number" && days ? days : INTERVAL_DEFAULT;
}

/**
 * ReindexPopulate.add_outdated: per kind, the active items not refreshed for the interval, oldest first, at most a
 * daily share of all active items with 20% headroom.
 */
export async function queueOutdated(database: Database, now: number): Promise<void> {
	const interval = await reindexInterval(database);
	for (const kind of REINDEX_KINDS) {
		const table = TABLES[kind];
		const [counted] = await database.rows(sql`SELECT count(*)::int AS n FROM ${table} WHERE active`);
		const total = Number(counted?.n ?? 0);
		const dailyShould = Math.min(Math.trunc((Math.floor(total / interval) + 1) * MULTIPLY), 9999);
		const cutoff = now - interval * 24 * 60 * 60;
		const rows = await database.rows(sql`
			SELECT id FROM ${table} WHERE active AND last_refresh <= ${cutoff} ORDER BY last_refresh, id LIMIT ${dailyShould}
		`);
		await runtimeQueue(database, REINDEX_QUEUES[kind]).addList(rows.map((row) => String(row.id)));
	}
}

const localVideo = z.object({ id: z.string(), video_type: z.string() });

/** ChannelFullScan: every tab of the channel, to correct the video type of archived videos YouTube lists otherwise. */
async function fullScan(deps: RefreshDeps, channelId: string): Promise<void> {
	console.log(`${channelId}: start full scan`);
	const local = z
		.array(localVideo)
		.parse(await deps.database.rows(sql`SELECT id, video_type FROM video WHERE channel_id = ${channelId}`));
	const sizes = (await getSettings(deps.database)).subscriptions;
	let remote: Awaited<ReturnType<typeof lastChannelVideos>>;
	try {
		remote = await lastChannelVideos(deps.ytdlp, channelId, { limit: null, sizes, strict: !!catalogOf(channelId) });
	} catch (error) {
		if (!(error instanceof ChannelListingError)) throw error;
		console.warn(`[reindex] channel_id=${channelId} listing failed: reason=${error.reason}`);
		return;
	}
	const toUpdate: { id: string; type: string }[] = [];
	for (const video of local) {
		const match = remote.find((entry) => entry.id === video.id);
		if (!match) {
			console.log(`${video.id}: no remote match found`);
			continue;
		}
		if (video.video_type !== match.vid_type) toUpdate.push({ id: video.id, type: match.vid_type });
	}
	if (!toUpdate.length) {
		console.log(`${channelId}: nothing to update`);
		return;
	}
	console.log(`${channelId}: fixing ${toUpdate.length} videos`);
	for (const { id, type } of toUpdate) {
		await deps.database.rows(sql`UPDATE video SET video_type = ${type} WHERE id = ${id}`);
	}
}

/** Reindex.reindex_all and its helpers; processed counts what build_message reports. */
export function createReindex(deps: RefreshDeps, task?: JobContext) {
	const now = nowOf(deps);
	const processed = { channels: 0, playlists: 0 };

	/** _failed_lookup: only YouTube's word deactivates; otherwise last_refresh moves so the queue keeps going. */
	async function failedLookup(kind: ReindexKind, itemId: string, failure: YtDlpFailure | null): Promise<void> {
		const table = TABLES[kind];
		if (sourceOfId(itemId) === youtube && isConfirmedGone(playlistId(itemId) ?? itemId, failure?.message)) {
			console.log(`${itemId}: deactivate document`);
			await deps.database.rows(sql`UPDATE ${table} SET active = false WHERE id = ${itemId}`);
			return;
		}
		await deps.database.rows(sql`UPDATE ${table} SET last_refresh = ${now} WHERE id = ${itemId}`);
	}

	/**
	 * _reindex_single_channel: new metadata and art, the stored subscription and overrides kept, then a full scan.
	 * A subscribed YouTube channel's playlists are indexed after it, as Django did for channels with index_playlists on.
	 */
	async function refreshChannel(channelId: string): Promise<void> {
		const saved = await storedChannel(deps.database, channelId);
		if (!saved) return;
		if (channelId === filmsId) {
			await deps.database.rows(sql`UPDATE channel SET last_refresh=${now} WHERE id=${channelId}`);
			return;
		}
		const found = await lookupChannel(
			{ ytdlp: deps.ytdlp, sizes: async () => (await getSettings(deps.database)).subscriptions, now: deps.now },
			channelId,
		);
		if (!found.ok) {
			if (catalogOf(channelId)) {
				console.warn(`[reindex] channel_id=${channelId} lookup failed: reason=${found.failure.reason}`);
			}
			await failedLookup("channel", channelId, found.failure);
			return;
		}
		const data = found.data;
		if (playlistId(channelId)) {
			data.channel_name = saved.channel_name;
			data.kind = "series";
		}
		await deps.channelArt(channelId, {
			thumb: data.channel_thumb_url as string | undefined,
			banner: data.channel_banner_url as string | undefined,
			tvart: data.channel_tvart_url as string | undefined,
		});
		data.channel_subscribed = saved.channel_subscribed;
		const overwrites = saved.channel_overwrites;
		if (overwrites && typeof overwrites === "object" && Object.keys(overwrites).length) {
			data.channel_overwrites = overwrites;
		}
		await saveChannel(deps.database, data);
		if (deps.storage)
			for (const row of await deps.database.rows(
				sql`SELECT id FROM video WHERE channel_id=${channelId} AND media_url NOT LIKE 'channels/%'`,
			))
				await tryWriteLibrary(deps.database, deps.storage, String(row.id));
		// sync_to_videos re-saves each video's channel relation, which changes nothing in PostgreSQL.
		await fullScan(deps, channelId);
		processed.channels += 1;
		if (playlistId(channelId) || sourceOfId(channelId) !== youtube) return;
		// Read now, not before the lookup: an unsubscribe during the scan stops the indexing too.
		const [current] = await deps.database.rows(sql`SELECT subscribed FROM channel WHERE id = ${channelId}`);
		if (current?.subscribed === true) await deps.indexPlaylists?.(channelId);
	}

	/** _reindex_single_playlist: update_playlist of a regular playlist; custom playlists are not on YouTube. */
	async function refreshOnePlaylist(playlistId: string): Promise<void> {
		const [row] = await deps.database.rows(sql`SELECT playlist_type FROM playlist WHERE id = ${playlistId}`);
		if (!row || row.playlist_type === "custom") return;
		let failure: YtDlpFailure | null = null;
		const refreshed = await refreshPlaylist(
			{
				database: deps.database,
				ytdlp: deps.ytdlp,
				indexChannel: deps.indexChannel,
				art: deps.playlistArt,
				now: deps.now,
			},
			playlistId,
			{
				onFailure: (reason) => {
					failure = reason;
				},
			},
		);
		if (!refreshed) {
			await failedLookup("playlist", playlistId, failure);
			return;
		}
		processed.playlists += 1;
	}

	async function refreshKind(kind: ReindexKind, sessionValid: boolean | undefined): Promise<boolean | undefined> {
		const queue = runtimeQueue(deps.database, REINDEX_QUEUES[kind]);
		const activeKey = `${queue.name}:active`;
		for (;;) {
			const total = await queue.maxPosition();
			if (sessionValid === false && kind === "playlist") break;
			const next = await queue.getNext(
				sessionValid === false
					? sql`SELECT q.value FROM runtime_queue_entry q LEFT JOIN channel c ON c.id = q.value
					WHERE q.queue = ${queue.name} AND c.source IS DISTINCT FROM ${youtube.name}`
					: undefined,
			);
			if (!next?.position || !total) break;
			const { value: itemId, position: idx } = next;
			const source = sourceOfId(itemId);
			if (kind === "channel") {
				const [row] = await deps.database.rows(sql`SELECT source FROM channel WHERE id = ${itemId}`);
				const validId = STORED_ID.test(itemId);
				if (!row || !source || source.name !== row.source || !validId) {
					const reason = !row ? "missing channel" : !validId ? "invalid ID" : "unregistered source";
					console.warn(`[reindex] channel_id=${validId ? itemId : "invalid"} skipped: ${reason}`);
					await queue.ack(itemId);
					continue;
				}
			}
			// Cookie validation itself calls yt-dlp. Leave YouTube work queued if its session fails.
			if (kind === "playlist" || source === youtube) {
				sessionValid ??= await deps.cookieValid();
				if (!sessionValid) {
					console.log("[reindex] cookie invalid, leaving YouTube items queued");
					await queue.release(itemId);
					continue;
				}
			}
			await task?.progress([`Refreshing ${kind}s ${idx}/${total}`], { progress: idx / total });
			await queue.keepalive(itemId, async () => {
				await setText(deps.database, activeKey, itemId, ACTIVE_SECONDS);
				if (kind === "channel") await refreshChannel(itemId);
				else await refreshOnePlaylist(itemId);
			});
			await queue.ack(itemId);
			await deleteMessage(deps.database, activeKey);
			await randSleep(deps, await getSettings(deps.database));
		}
		return sessionValid;
	}

	return {
		now,
		processed,
		refreshChannel,
		refreshPlaylist: refreshOnePlaylist,

		/** A YouTube session check applies only to YouTube work, once per run. */
		async reindexAll(): Promise<void> {
			let sessionValid: boolean | undefined;
			for (const kind of REINDEX_KINDS) {
				sessionValid = await refreshKind(kind, sessionValid);
			}
		},

		/** build_message: "refreshed 2 channels, 1 playlists", or "" when nothing was refreshed. */
		message(): string {
			const parts = Object.entries(processed)
				.filter(([, count]) => count)
				.map(([key, count]) => `${count} ${key}`);
			return parts.length ? `refreshed ${parts.join(", ")}` : "";
		},
	};
}

export type ReindexState = "in_queue" | "not_in_queue" | "running" | "empty" | "processing";

export type ReindexProgress = {
	id: string | null;
	state: ReindexState;
	total_queued: number;
	queue_type: ReindexKind | "all";
	queue_position: number | null;
};

/** ReindexProgress.get_progress: the state of one queue, or of both without a kind; a given ID needs a kind. */
export async function reindexProgress(
	database: Database,
	kind: ReindexKind | null,
	requestId: string | null,
): Promise<ReindexProgress> {
	const queues = kind ? [REINDEX_QUEUES[kind]] : Object.values(REINDEX_QUEUES);
	let total = 0;
	for (const name of queues) total += (await runtimeQueue(database, name).getAll()).length;
	let position: number | null = null;
	let state: ReindexState;
	if (!requestId || !kind) {
		state = total ? "running" : "empty";
	} else {
		const name = REINDEX_QUEUES[kind];
		const rank = await runtimeQueue(database, name).rank(requestId);
		if ((await getText(database, `${name}:active`)) === requestId) state = "processing";
		else if (rank !== null) {
			position = rank;
			state = "in_queue";
		} else state = "not_in_queue";
	}
	return { id: requestId || null, state, total_queued: total, queue_type: kind ?? "all", queue_position: position };
}
