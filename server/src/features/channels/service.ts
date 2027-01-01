import { lstat, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { and, asc, count, desc, eq, inArray, notInArray, type SQL, sql } from "drizzle-orm";
import type { AppDatabase, Database, Executor } from "../../shared/db/client.ts";
import { channel, channelFollow, download, playlist, userSettings, video } from "../../shared/db/schema/index.ts";
import { webMatch } from "../../shared/db/search.ts";
import { durationString } from "../../shared/lib/format.ts";
import { truthy } from "../../shared/lib/python.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { isChannelId } from "../../shared/sources/index.ts";
import { readable } from "../../shared/storage/library.ts";
import { mediaFile, StorageKeyError, VIDEO_FOLDERS, videoFolder } from "../../shared/storage/storage.ts";
import { lockedDownloadIds } from "../downloads/runs.ts";
import { PENDING_QUEUE } from "../downloads/service.ts";
import { getSettings } from "../settings/index.ts";
import { type ChannelTab, type SubscriptionSizes, tabQuery } from "./remote.ts";
import type { ChannelAggs, ChannelNav, ListQuery } from "./schema.ts";
import { type ChannelRow, channelWire } from "./wire.ts";

// Library scoping (django:common/src/visibility.py). channel_follow is the single source of truth;
// channel.subscribed stays the admin's download switch. This is not access control: any signed-in
// account opens any indexed channel by ID. Lists, feeds and stats of every account, admins included,
// cover followed channels and series. Video lists and stats also include films. The channel list
// shows every owner with the caller’s follow state and narrows to follows with ?followed=true.

/** The channel IDs an account follows, as a subquery for `inArray(column, …)` in other features' lists. */
export function followedChannels(db: AppDatabase, userId: number) {
	return db.select({ id: channelFollow.channelId }).from(channelFollow).where(eq(channelFollow.userId, userId));
}

/** Films belong to every library, even when the account has no follows. */
export function libraryVideoOwners(db: AppDatabase, userId: number) {
	return followedChannels(db, userId).unionAll(
		db.select({ id: channel.id }).from(channel).where(eq(channel.kind, "films")),
	);
}

/** The channel IDs an account follows. */
export async function followedChannelIds(db: AppDatabase, userId: number): Promise<string[]> {
	return (await followedChannels(db, userId)).map((row) => row.id);
}

/** Channels as the API shows them, in the given order, with the account's follow state (mark_followed). */
export async function channelWires(db: AppDatabase, userId: number, rows: readonly ChannelRow[]) {
	const ids = rows.map((row) => row.id);
	const followed = new Set(
		ids.length
			? (
					await db
						.select({ id: channelFollow.channelId })
						.from(channelFollow)
						.where(and(eq(channelFollow.userId, userId), inArray(channelFollow.channelId, ids)))
				).map((row) => row.id)
			: [],
	);
	return rows.map((row) => channelWire(row, followed.has(row.id)));
}

export async function findChannel(db: AppDatabase, channelId: string): Promise<ChannelRow | undefined> {
	return (await db.select().from(channel).where(eq(channel.id, channelId)))[0];
}

async function channelExists(db: AppDatabase, channelId: string): Promise<boolean> {
	return (await db.$count(channel, eq(channel.id, channelId))) > 0;
}

export type ChannelFilter = Pick<ListQuery, "sort" | "order"> & {
	userId: number;
	followed: boolean;
	q?: string;
	subscribed?: boolean;
	source?: string[];
	kind?: ListQuery["kind"];
};

function channelConditions(db: AppDatabase, filter: ChannelFilter) {
	const conditions: SQL[] = [];
	if (filter.q) conditions.push(webMatch([channel.name, channel.description], filter.q));
	if (filter.followed) conditions.push(inArray(channel.id, followedChannels(db, filter.userId)));
	if (filter.subscribed !== undefined) conditions.push(eq(channel.subscribed, filter.subscribed));
	if (filter.kind) conditions.push(inArray(channel.kind, filter.kind));
	if (filter.source) conditions.push(inArray(channel.source, filter.source));
	return and(...conditions);
}

/** One page of channels, and how many match. */
export async function listChannels(
	db: AppDatabase,
	filter: ChannelFilter,
	page: { offset: number; limit: number },
): Promise<{ rows: ChannelRow[]; count: number }> {
	const where = channelConditions(db, filter);
	const key =
		filter.sort === "videos"
			? db.$count(video, eq(video.channelId, channel.id))
			: filter.sort === "refreshed"
				? channel.lastRefresh
				: channel.name;
	const rows = await db
		.select()
		.from(channel)
		.where(where)
		.orderBy(filter.order === "desc" ? desc(key) : asc(key), asc(channel.id))
		.offset(page.offset)
		.limit(page.limit);
	return { rows, count: await db.$count(channel, where) };
}

/** Follows an indexed channel; false when it is not indexed. Following twice changes nothing. */
export async function follow(db: AppDatabase, userId: number, channelId: string): Promise<boolean> {
	if (!(await channelExists(db, channelId))) return false;
	await db.insert(channelFollow).values({ userId, channelId, createdAt: new Date() }).onConflictDoNothing();
	return true;
}

/** Unfollows; an unknown or unfollowed channel is no error. */
export async function unfollow(db: AppDatabase, userId: number, channelId: string): Promise<void> {
	await db.delete(channelFollow).where(and(eq(channelFollow.userId, userId), eq(channelFollow.channelId, channelId)));
}

function unfollowed(db: AppDatabase, filter: ChannelFilter) {
	return and(channelConditions(db, filter), notInArray(channel.id, followedChannels(db, filter.userId)));
}

/** How many indexed channels the account does not follow. */
export async function countUnfollowed(db: AppDatabase, filter: ChannelFilter): Promise<number> {
	return db.$count(channel, unfollowed(db, filter));
}

/** Follows every matching channel; answers how many follows it added. Never subscribes or downloads. */
export async function followAll(db: AppDatabase, filter: ChannelFilter): Promise<number> {
	const ids = (await db.select({ id: channel.id }).from(channel).where(unfollowed(db, filter))).map((row) => row.id);
	if (ids.length) {
		const createdAt = new Date();
		await db
			.insert(channelFollow)
			.values(ids.map((channelId) => ({ userId: filter.userId, channelId, createdAt })))
			.onConflictDoNothing();
	}
	return ids.length;
}

/** Item count, size and duration of a channel's archived videos; undefined for an unknown channel. */
export async function channelAggs(db: AppDatabase, channelId: string): Promise<ChannelAggs | undefined> {
	if (!(await channelExists(db, channelId))) return undefined;
	const [totals] = await db
		.select({
			items: count(),
			size: sql<string | null>`sum(${video.mediaSize})`,
			duration: sql<number | null>`sum(${video.duration})`,
		})
		.from(video)
		.where(eq(video.channelId, channelId));
	const duration = Number(totals?.duration ?? 0);
	return {
		total_items: { value: totals?.items ?? 0 },
		total_size: { value: Number(totals?.size ?? 0) },
		total_duration: { value: Math.trunc(duration), value_str: durationString(duration) },
	};
}

async function exists(query: PromiseLike<unknown[]>): Promise<boolean> {
	return (await query).length > 0;
}

/** Podcast detection of the application settings (subscriptions.podcast_detection, off by default). */
export async function podcastDetection(executor: Executor): Promise<boolean> {
	// Unvalidated, as AppConfig().config; Django fails on a missing subscriptions section (KeyError).
	const { subscriptions } = (await getSettings(executor)) as unknown as Record<string, unknown>;
	if (subscriptions === undefined) throw new Error("app_settings has no subscriptions section");
	return truthy((subscriptions as Record<string, unknown> | null)?.podcast_detection ?? false);
}

/**
 * Which channel page tabs have content; the download queue tabs only for admins. An upload type that checks
 * skip for this channel (its override, else the setting, is 0) has no tab, whatever is archived.
 */
export async function channelNav(
	executor: Executor,
	channelId: string,
	isAdmin: boolean,
): Promise<ChannelNav | undefined> {
	const { db } = executor;
	const [found] = await db.select({ overrides: channel.overrides }).from(channel).where(eq(channel.id, channelId));
	if (!found) return undefined;
	const detection = await podcastDetection(executor);
	const { subscriptions } = (await getSettings(executor)) as unknown as { subscriptions: SubscriptionSizes };
	const overrides = (found.overrides ?? {}) as Record<string, unknown>;
	const on = (tab: ChannelTab) => tabQuery(tab, true, subscriptions, overrides) !== null;
	const videos = (...where: SQL[]) =>
		exists(
			db
				.select({ id: video.id })
				.from(video)
				.where(and(eq(video.channelId, channelId), ...(detection ? [eq(video.podcast, false)] : []), ...where))
				.limit(1),
		);
	const queued = (status: string) =>
		exists(
			db
				.select({ id: download.id })
				.from(download)
				.where(and(eq(download.channelId, channelId), eq(download.status, status)))
				.limit(1),
		);
	const podcasts = () =>
		exists(
			db
				.select({ id: video.id })
				.from(video)
				.where(and(eq(video.channelId, channelId), eq(video.podcast, true)))
				.limit(1),
		);
	return {
		has_pending: isAdmin && (await queued("pending")),
		has_ignored: isAdmin && (await queued("ignore")),
		has_playlists: await exists(
			db.select({ id: playlist.id }).from(playlist).where(eq(playlist.channelId, channelId)).limit(1),
		),
		videos_on: on("videos"),
		has_videos: on("videos") && (await videos(eq(video.videoType, "videos"))),
		has_streams: on("streams") && (await videos(eq(video.videoType, "streams"))),
		has_shorts: on("shorts") && (await videos(eq(video.videoType, "shorts"))),
		has_podcasts: detection && (await podcasts()),
	};
}

/**
 * The page size of an account's list views (user_settings.values.page_size, default 100).
 * features/users owns user_settings; this reads the value like Django's UserConfig until it exports one.
 */
export async function pageSizeOf(db: AppDatabase, userId: number): Promise<number> {
	const [row] = await db
		.select({ values: userSettings.values })
		.from(userSettings)
		.where(eq(userSettings.userId, userId));
	const value = (row?.values as Record<string, unknown> | undefined)?.page_size;
	return typeof value === "number" ? value : 100;
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Deletes a channel with its media folder, its own playlists and its videos (ChannelDelete); false when
 * the channel is not indexed. Files go first, as in Django; a folder entry that cannot be unlinked fails
 * before the database changes. Downloads, artwork and follows of other rows stay as Django leaves them.
 */
export async function deleteChannel(database: Database, mediaDir: string, channelId: string): Promise<boolean> {
	const owner = await findChannel(database.db, channelId);
	if (!owner) return false;
	if (!isChannelId(channelId)) throw new StorageKeyError("invalid channel ID");

	// Stored paths win over the current kind. Validate every row before touching the folder.
	const folders = new Set<string>();
	const rows = await database.db.select({ path: video.mediaUrl }).from(video).where(eq(video.channelId, channelId));
	const conflict = () =>
		new StorageKeyError("invalid or inconsistent item folder. Check stored media paths before deleting this owner.");
	let prefix: string | undefined;
	for (const { path } of rows) {
		const [kind, folder, file] = path.split("/");
		if (
			!kind ||
			!folder ||
			!file ||
			!VIDEO_FOLDERS.some((name) => name === kind) ||
			(prefix && prefix !== kind) ||
			path.split("/").some((part) => !part || part === "." || part === ".." || part.includes("\\"))
		)
			throw conflict();
		prefix = kind;
		if (readable(path)) {
			if (kind !== owner.kind || (kind === "series" && folder !== owner.showFolder)) throw conflict();
		} else if (folder !== channelId || path.split("/").length !== 3) throw conflict();
		folders.add(`${kind}/${folder}`);
	}
	if (owner.showFolder) {
		if (owner.kind !== "series" || /[\\/]/.test(owner.showFolder) || [".", ".."].includes(owner.showFolder))
			throw conflict();
		folders.add(`series/${owner.showFolder}`);
	}
	if (!folders.size && owner.kind !== "films") folders.add(`${videoFolder(owner.kind)}/${channelId}`);
	for (const folder of folders) {
		const item = mediaFile(mediaDir, folder);
		try {
			if (!(await lstat(dirname(item))).isDirectory()) throw new StorageKeyError("invalid kind folder");
		} catch (error) {
			if (!isMissing(error)) throw error;
		}
		const other =
			await database.rows(sql`SELECT 1 FROM video WHERE channel_id<>${channelId} AND lower(split_part(media_url,'/',1)||'/'||split_part(media_url,'/',2))=lower(${folder})
 UNION ALL SELECT 1 FROM channel WHERE id<>${channelId} AND lower('series/'||show_folder)=lower(${folder}) LIMIT 1`);
		if (other.length) throw conflict();
	}
	for (const folder of folders) await rm(mediaFile(mediaDir, folder), { recursive: true, force: true });
	await database.transaction(async (tx: Executor) => {
		const { db } = tx;
		// Entries go with their playlist (ON DELETE CASCADE); watches and subtitles with their video.
		await db.delete(playlist).where(eq(playlist.channelId, channelId));
		await db.delete(video).where(eq(video.channelId, channelId));
		await db.delete(channel).where(eq(channel.id, channelId));
		// Queue rows have no foreign key (a pending video's channel may not be indexed yet), so they go by hand;
		// left behind, ignored ones would count for a channel nobody can open.
		const ids = lockedDownloadIds(sql`channel_id = ${channelId}`);
		const queued = await db.delete(download).where(sql`${download.id} IN (${ids})`).returning({ id: download.id });
		const queue = runtimeQueue(tx, PENDING_QUEUE);
		for (const row of queued) await queue.discard(row.id, tx);
	});
	return true;
}
