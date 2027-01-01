import { unlink } from "node:fs/promises";
import { and, asc, desc, eq, exists, inArray, ne, not, or, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { AppDatabase, Database, Executor } from "../../shared/db/client.ts";
import { videoStatus } from "../../shared/db/collection.ts";
import { channel, playlist, playlistEntry, video, videoWatch } from "../../shared/db/schema/index.ts";
import { webMatch } from "../../shared/db/search.ts";
import { channelKinds, videoKinds } from "../../shared/kinds.ts";
import { truthy } from "../../shared/lib/python.ts";
import { type ResolveChannel, UrlParseError } from "../../shared/lib/url-parser.ts";
import { deleteMessage, getMessage, listKeys, listMessages, setMessage } from "../../shared/runtime/messages.ts";
import { parseLinks } from "../../shared/sources/index.ts";
import { companions, readable, removeEmptyFilm } from "../../shared/storage/library.ts";
import { mediaFile } from "../../shared/storage/storage.ts";
import { channelWires, libraryVideoOwners, podcastDetection } from "../channels/index.ts";
import { knownKind } from "../channels/stored-kind.ts";
import {
	type ListQuery,
	type NavItem,
	type PlayerWire,
	type PlaylistNav,
	PODCASTS,
	type Sort,
	VIDEO_TYPES,
	type VideoWire,
} from "./schema.ts";
import {
	applyWatched,
	type Positions,
	serializePlayer,
	serializeVideo,
	type VideoRecord,
	videoData,
	videoDocument,
} from "./wire.ts";

// features/playlists will own playlist and playlist_entry; until it exports reads and the entry
// rewrite of a deleted video, this feature uses those tables directly, as Django's video code does.

// Python's isoformat() of the timestamp in UTC; JavaScript dates would drop the microseconds.
const publishedIso = sql<string | null>`to_char(${video.published} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

function isoformat(value: string | null): string | null {
	if (value === null) return null;
	return `${value.endsWith(".000000") ? value.slice(0, -7) : value}+00:00`;
}

/** Loads full records for the rows a query selects, in its order. */
async function loadRecords(
	db: AppDatabase,
	query: (select: ReturnType<typeof selectRecords>) => PromiseLike<RecordRow[]>,
): Promise<VideoRecord[]> {
	const rows = await query(selectRecords(db));
	const ids = rows.map((row) => row.video.id);
	const playlists = new Map<string, string[]>();
	if (ids.length) {
		// Django's .distinct() keeps duplicates here: the entry ordering joins the selected columns.
		const entries = await db
			.select({ videoId: playlistEntry.videoId, playlistId: playlistEntry.playlistId })
			.from(playlistEntry)
			.where(inArray(playlistEntry.videoId, ids))
			.orderBy(asc(playlistEntry.position), asc(playlistEntry.id));
		for (const entry of entries) {
			const list = playlists.get(entry.videoId);
			if (list) list.push(entry.playlistId);
			else playlists.set(entry.videoId, [entry.playlistId]);
		}
	}
	return rows.map((row) => ({
		row: row.video,
		channel: row.channel,
		published: isoformat(row.published),
		playlists: playlists.get(row.video.id) ?? [],
	}));
}

function selectRecords(db: AppDatabase) {
	return db
		.select({ video, channel, published: publishedIso })
		.from(video)
		.innerJoin(channel, eq(channel.id, video.channelId));
}
type RecordRow = { video: VideoRecord["row"]; channel: VideoRecord["channel"]; published: string | null };

export async function findVideoRecord(db: AppDatabase, videoId: string): Promise<VideoRecord | undefined> {
	const [found] = await loadRecords(db, (select) => select.where(eq(video.id, videoId)));
	return found;
}

/** Records of the given videos in that order; IDs without a video are skipped. */
export async function findVideoRecords(db: AppDatabase, ids: readonly string[]): Promise<VideoRecord[]> {
	if (!ids.length) return [];
	const found = await loadRecords(db, (select) => select.where(inArray(video.id, [...ids])));
	const byId = new Map(found.map((entry) => [entry.row.id, entry]));
	return ids.flatMap((id) => byId.get(id) ?? []);
}

async function exists_(db: AppDatabase, videoId: string): Promise<boolean> {
	return (await db.$count(video, eq(video.id, videoId))) > 0;
}

function progressPrefix(userId: number): string {
	return `${userId}:progress:`;
}

function progressKey(userId: number, videoId: string): string {
	return `${progressPrefix(userId)}${videoId}`;
}

/** SearchProcess.get_user_progress: unfinished playback positions of an account by video ID. */
async function positionsOf(executor: Executor, userId: number): Promise<Map<string, unknown>> {
	const positions = new Map<string, unknown>();
	for (const item of await progressItems(executor, userId)) {
		if (truthy(item.youtube_id) && "position" in item && !truthy(item.watched)) {
			positions.set(String(item.youtube_id), item.position);
		}
	}
	return positions;
}

/** The account's stored playback progress entries (RuntimeStore.list_items). */
async function progressItems(executor: Executor, userId: number): Promise<Record<string, unknown>[]> {
	return (await listMessages(executor, progressPrefix(userId))).filter(
		(item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item),
	);
}

export async function startedVideos(executor: Executor, userId: number) {
	return [...(await positionsOf(executor, userId))].filter(([, position]) => Number(position) > 0).map(([id]) => id);
}
async function watchStamps(db: AppDatabase, userId: number, ids: string[]): Promise<Map<string, number>> {
	if (!ids.length) return new Map();
	const rows = await db
		.select({ videoId: videoWatch.videoId, watchedAt: videoWatch.watchedAt })
		.from(videoWatch)
		.where(and(eq(videoWatch.userId, userId), inArray(videoWatch.videoId, ids)));
	return new Map(rows.map((row) => [row.videoId, row.watchedAt]));
}

/**
 * Processed documents with the account's watched state, as search answers them (unserialized);
 * `progress` adds the account's playback positions.
 */
export async function videoDocuments(
	executor: Executor,
	userId: number,
	records: readonly VideoRecord[],
	{ progress = false }: { progress?: boolean } = {},
): Promise<Record<string, unknown>[]> {
	const positions: Positions | undefined = progress ? await positionsOf(executor, userId) : undefined;
	const documents = records.map((entry) => videoDocument(entry, positions));
	applyWatched(
		documents,
		await watchStamps(
			executor.db,
			userId,
			records.map((entry) => entry.row.id),
		),
	);
	return documents;
}

/** Videos as the video routes answer them, with the account's watched state and channel follows. */
export async function videoWires(
	executor: Executor,
	userId: number,
	records: readonly VideoRecord[],
	options: { progress?: boolean } = {},
): Promise<VideoWire[]> {
	const documents = await videoDocuments(executor, userId, records, options);
	const channels = await channelWires(
		executor.db,
		userId,
		records.map((entry) => entry.channel),
	);
	return documents.map((document, index) => {
		const channelWire = channels[index];
		if (!channelWire) throw new Error("missing channel");
		return serializeVideo(document, channelWire);
	});
}

/** QueryBuilder's InvalidVideoType: podcasts are a list type only while podcast detection is on. */
export class InvalidVideoType extends Error {}

const SORT_COLUMNS: Record<Exclude<Sort, "width" | "height">, AnyPgColumn> = {
	published: video.published,
	downloaded: video.downloadedAt,
	duration: video.duration,
	mediasize: video.mediaSize,
};

/**
 * One page of the video list (video/src/query_building.py QueryBuilder), and how many match.
 * The general library covers followed channels and series plus all films.
 */
export async function listVideos(
	executor: Executor,
	userId: number,
	query: ListQuery,
	page: { offset: number; limit: number },
): Promise<{ records: VideoRecord[]; count: number }> {
	const { db } = executor;
	const none = { records: [], count: 0 };
	const conditions: (SQL | undefined)[] = [];
	let order: SQL[] = [desc(video.published), asc(video.id)];
	if (query.q) conditions.push(webMatch([video.title, video.description], query.q));
	if (query.status)
		conditions.push(
			videoStatus(
				db,
				userId,
				query.status !== "finished" && query.status !== "unfinished" ? await startedVideos(executor, userId) : [],
				query.status,
			),
		);
	if (query.channel) conditions.push(eq(video.channelId, query.channel));
	if (query.kind) {
		const owners = channelKinds.filter((kind) => query.kind?.includes(videoKinds[kind]));
		conditions.push(
			inArray(video.channelId, db.select({ id: channel.id }).from(channel).where(inArray(channel.kind, owners))),
		);
	}
	if (query.source) conditions.push(inArray(video.source, query.source));
	if (query.playlist) {
		const listId = query.playlist;
		if (!(await db.$count(playlist, eq(playlist.id, listId)))) return none;
		conditions.push(
			inArray(
				video.id,
				db.select({ id: playlistEntry.videoId }).from(playlistEntry).where(eq(playlistEntry.playlistId, listId)),
			),
		);
		// Playlist order: the first entry of each video.
		const position = sql`(select min(${playlistEntry.position}) from ${playlistEntry} where ${playlistEntry.playlistId} = ${listId} and ${playlistEntry.videoId} = ${video.id})`;
		order = [
			query.playlist_sort === "position" && query.order === "desc" ? desc(position) : asc(position),
			asc(video.id),
		];
	}
	if (query.watch) {
		const watched = exists(
			db
				.select({ one: sql`1` })
				.from(videoWatch)
				.where(and(eq(videoWatch.userId, userId), eq(videoWatch.videoId, video.id))),
		);
		if (query.watch === "watched") conditions.push(watched);
		else if (query.watch === "unwatched") conditions.push(not(watched));
		else {
			const ids = (await progressItems(executor, userId))
				.filter((item) => truthy(item.youtube_id) && !truthy(item.watched) && Number(item.position) > 0)
				// Older saved positions have no timestamp. Keep them after recently played videos.
				.sort((a, b) => Number(b.last_played_at ?? 0) - Number(a.last_played_at ?? 0))
				.map((item) => String(item.youtube_id));
			if (!ids.length) return none;
			conditions.push(not(watched), inArray(video.id, ids));
			if (!query.playlist) order = [asc(sql`array_position(${sql.param(ids)}::text[], ${video.id}::text)`)];
		}
	}
	if (query.type) {
		const detection = await podcastDetection(executor);
		if (query.type === PODCASTS) {
			if (!detection) throw new InvalidVideoType(`"${query.type}" is not a valid choice.`);
			conditions.push(eq(video.podcast, true));
		} else {
			if (query.type === "none" && !query.type_scope) return none;
			const selected = query.type === "none" ? [] : query.type.split(",");
			if (!selected.every((value) => VIDEO_TYPES.some((type) => type === value)))
				throw new InvalidVideoType(`"${query.type}" is not a valid choice.`);
			const matches = and(inArray(video.videoType, selected), detection ? eq(video.podcast, false) : undefined);
			// A mixed Library only filters channel uploads. Owner kind is independent of the stored video type.
			if (query.type_scope === "channel") {
				const others = db.select({ id: channel.id }).from(channel).where(ne(channel.kind, "channel"));
				conditions.push(or(matches, inArray(video.channelId, others)));
			} else conditions.push(matches);
		}
	}
	if (query.height) {
		conditions.push(sql`(${video.metadata} -> 'streams') @> ${JSON.stringify([{ height: query.height }])}::jsonb`);
	}
	// Legacy clients send the library sort on playlist requests. Only an explicit playlist sort overrides saved order.
	const sort = query.playlist ? query.playlist_sort : query.sort;
	if (sort && sort !== "position") {
		const ascending = (query.order ?? "desc") === "asc";
		if (sort === "season") {
			// Order before pagination. Unnumbered episodes follow numbered ones in publication order.
			const season = sql`coalesce(${video.season}, extract(year from ${video.published} at time zone 'UTC'))`;
			const direction = ascending ? asc : desc;
			order = [
				sql`${direction(season)} nulls last`,
				sql`${direction(video.episode)} nulls last`,
				sql`${direction(video.published)} nulls last`,
				asc(video.id),
			];
		} else if (sort === "width" || sort === "height") {
			const dimension = sort;
			const aggregate = ascending ? sql.raw("MIN") : sql.raw("MAX");
			const value = sql`(select ${aggregate}((stream ->> ${dimension})::numeric) from jsonb_array_elements(${video.metadata} -> 'streams') as stream where stream ->> ${dimension} ~ '^[0-9]+$')`;
			order = [ascending ? sql`${value} asc nulls last` : sql`${value} desc nulls last`, asc(video.id)];
		} else {
			const column = sort === "title" ? video.title : SORT_COLUMNS[sort];
			order = [ascending ? asc(column) : desc(column), asc(video.id)];
		}
	}
	// A channel or playlist page lists its own videos, followed or not.
	if (!query.channel && !query.playlist) conditions.push(inArray(video.channelId, libraryVideoOwners(db, userId)));
	const where = conditions.length ? and(...conditions) : undefined;
	const count = await db.$count(video, where);
	const records = await loadRecords(db, (select) =>
		select
			.where(where)
			.orderBy(...order)
			.offset(page.offset)
			.limit(page.limit),
	);
	return { records, count };
}

/** Up to six videos with the most similar titles (pg_trgm), any channel. */
export async function similarVideos(db: AppDatabase, videoId: string): Promise<VideoRecord[] | undefined> {
	const [source] = await db.select({ title: video.title }).from(video).where(eq(video.id, videoId));
	if (!source) return undefined;
	const similarity = sql`similarity(${video.title}, ${source.title})`;
	return loadRecords(db, (select) =>
		select
			// Django compares with a float8 parameter.
			.where(and(ne(video.id, videoId), sql`${similarity} > 0.1::float8`))
			.orderBy(desc(similarity), asc(video.id))
			.limit(6),
	);
}

/** The previous and next downloaded entries around the video in each of its playlists. */
export async function videoNav(db: AppDatabase, videoId: string): Promise<PlaylistNav[] | undefined> {
	const record = await findVideoRecord(db, videoId);
	if (!record) return undefined;
	const navs: PlaylistNav[] = [];
	for (const playlistId of record.playlists) {
		const [list] = await db.select().from(playlist).where(eq(playlist.id, playlistId));
		if (!list) throw new Error(`playlist ${playlistId} not found`);
		const entries = await db
			.select({
				youtube_id: playlistEntry.videoId,
				idx: playlistEntry.position,
				title: playlistEntry.title,
				uploader: playlistEntry.uploader,
				downloaded: sql<boolean>`exists (select 1 from ${video} where ${video.id} = ${playlistEntry.videoId})`,
			})
			.from(playlistEntry)
			.where(eq(playlistEntry.playlistId, playlistId))
			.orderBy(asc(playlistEntry.position), asc(playlistEntry.id));
		const downloaded = entries.filter((entry) => entry.downloaded);
		const current = downloaded.findIndex((entry) => entry.youtube_id === videoId);
		// stop if not found or a playlist of one
		const at = downloaded[current];
		if (!at || downloaded.length < 2) continue;
		const item = (entry: (typeof downloaded)[number] | undefined): NavItem | null =>
			entry
				? {
						youtube_id: entry.youtube_id,
						title: entry.title,
						uploader: entry.uploader,
						idx: entry.idx,
						downloaded: entry.downloaded,
						vid_thumb: `/media/thumb/video/${entry.youtube_id}.jpg`,
					}
				: null;
		navs.push({
			playlist_meta: {
				current_idx: at.idx,
				playlist_id: playlistId,
				playlist_name: list.name,
				playlist_channel: list.channelName,
			},
			playlist_previous: item(downloaded[current - 1]),
			playlist_next: item(downloaded[current + 1]),
		});
	}
	return navs;
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function removeFile(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
}

function videoThumbPath(videoId: string): string {
	return `videos/${videoId.slice(0, 1).toLowerCase()}/${videoId}.jpg`;
}

/**
 * Deletes a video with its media and subtitle files (YoutubeVideo.delete_media_file); false when it is
 * not indexed. Its playlists keep their entries, renumbered; custom playlists drop it. Watches and
 * subtitle fragments go with the row. Progress entries and the thumbnail stay, as in Django.
 */
export async function deleteVideo(
	database: Database,
	mediaDir: string,
	videoId: string,
	remove: (path: string) => Promise<void> = removeFile,
	expected?: { channelId: string; videoType: string },
): Promise<boolean> {
	const record = await findVideoRecord(database.db, videoId);
	if (!record) return false;
	const data = videoData(record);
	const related = await companions(mediaDir, record.row.mediaUrl);
	await remove(mediaFile(mediaDir, record.row.mediaUrl));
	for (const file of related) await remove(mediaFile(mediaDir, file));
	const deleted = await database.transaction(async ({ db }: Executor) => {
		for (const playlistId of record.playlists) {
			const [list] = await db.select().from(playlist).where(eq(playlist.id, playlistId));
			if (!list) throw new Error(`playlist ${playlistId} not found`);
			const custom = list.playlistType === "custom";
			const entries = (
				await db
					.select()
					.from(playlistEntry)
					.where(eq(playlistEntry.playlistId, playlistId))
					.orderBy(asc(playlistEntry.position), asc(playlistEntry.id))
			).filter((entry) => !(custom && entry.videoId === videoId));
			// save_playlist writes the entries again, numbered from 0.
			await db.delete(playlistEntry).where(eq(playlistEntry.playlistId, playlistId));
			if (entries.length) {
				await db.insert(playlistEntry).values(
					entries.map((entry, position) => ({
						playlistId,
						videoId: entry.videoId,
						position,
						title: entry.title || "",
						uploader: entry.uploader,
					})),
				);
			}
			if (custom) {
				// The cached art is not regenerated here; that needs the image tools of download processing/archive maintenance.
				const [first] = entries;
				const metadata = {
					...(list.metadata as Record<string, unknown>),
					playlist_thumbnail: first ? videoThumbPath(first.videoId) : false,
				};
				await db.update(playlist).set({ metadata }).where(eq(playlist.id, playlistId));
			}
		}
		// Watches and subtitle fragments cascade.
		const id = eq(video.id, videoId);
		if (!expected) {
			await db.delete(video).where(id);
			return true;
		}
		// Channel deletion takes videos before the channel. Never wait here while holding the channel.
		const candidate = db
			.select({ id: video.id })
			.from(video)
			.where(and(id, eq(video.channelId, expected.channelId), eq(video.videoType, expected.videoType)))
			.for("update", { skipLocked: true });
		const removed = await db.delete(video).where(inArray(video.id, candidate)).returning({ id: video.id });
		return removed.length === 1;
	});
	if (!deleted) return false;
	if (remove === removeFile) await removeEmptyFilm(mediaDir, record.row.mediaUrl);
	if (readable(record.row.mediaUrl)) return true;
	const subtitles = data.subtitles;
	if (Array.isArray(subtitles)) {
		for (const subtitle of subtitles) {
			const path = subtitle?.media_url;
			if (typeof path === "string" && path) await remove(mediaFile(mediaDir, path));
		}
	}
	return true;
}

/** WatchState's ValueError: the route answers 400 with its message. */
export class WatchTargetError extends Error {}

async function storeWatches(
	db: AppDatabase,
	userId: number,
	ids: string[],
	watched: boolean,
	stamp: number,
	refresh = false,
) {
	if (!ids.length) return;
	const rows = and(eq(videoWatch.userId, userId), inArray(videoWatch.videoId, ids));
	if (!watched || refresh) await db.delete(videoWatch).where(rows);
	if (!watched) return;
	await db
		.insert(videoWatch)
		.values(ids.map((videoId) => ({ userId, videoId, watchedAt: stamp })))
		.onConflictDoNothing();
}

/** Drops the account's playback positions of these videos (WatchState._reset_list). */
async function resetProgress(executor: Executor, userId: number, ids: string[]): Promise<void> {
	const wanted = new Set(ids);
	for (const key of await listKeys(executor, `${userId}:progress`)) {
		if (wanted.has(key.split(":").at(-1) ?? "")) await deleteMessage(executor, key);
	}
}

/**
 * Marks a video, or every video of a channel or playlist, watched or unwatched for one account
 * (common/src/watched.py WatchState). Other accounts and the videos themselves stay untouched.
 */
export async function changeWatched(
	database: Database,
	resolveChannel: ResolveChannel,
	{ youtubeId, isWatched, userId }: { youtubeId: string; isWatched: boolean; userId: number },
): Promise<void> {
	let parsed: Awaited<ReturnType<typeof parseLinks>>;
	try {
		parsed = await parseLinks(youtubeId, resolveChannel, knownKind(database));
	} catch (error) {
		// Django catches only ValueError; an IndexError of the parser stays a server error.
		if (error instanceof UrlParseError && error.message !== "list index out of range") {
			throw new WatchTargetError(error.message);
		}
		throw error;
	}
	const type = parsed[0]?.type;
	if (type === undefined) throw new Error("list index out of range");
	const stamp = Math.trunc(Date.now() / 1000);
	if (type === "video") {
		const found = await exists_(database.db, youtubeId);
		if (found) {
			await database.transaction(({ db }: Executor) => storeWatches(db, userId, [youtubeId], isWatched, stamp, true));
		}
		await deleteMessage(database, progressKey(userId, youtubeId));
		if (!found) throw new WatchTargetError("failed to mark video as watched");
		return;
	}
	await database.transaction(async (tx: Executor) => {
		const { db } = tx;
		const ids =
			type === "channel"
				? (await db.select({ id: video.id }).from(video).where(eq(video.channelId, youtubeId))).map((row) => row.id)
				: (
						await db
							.select({ id: video.id })
							.from(video)
							.where(
								inArray(
									video.id,
									db
										.select({ id: playlistEntry.videoId })
										.from(playlistEntry)
										.where(eq(playlistEntry.playlistId, youtubeId)),
								),
							)
					).map((row) => row.id);
		if (type === "channel" || type === "playlist") {
			const reset =
				type === "channel"
					? ids
					: (
							await db
								.select({ id: playlistEntry.videoId })
								.from(playlistEntry)
								.where(eq(playlistEntry.playlistId, youtubeId))
						).map((row) => row.id);
			await resetProgress(tx, userId, reset);
		}
		await storeWatches(db, userId, ids, isWatched, stamp);
	});
}

/** common/src/helper.py calc_is_watched */
export function calcIsWatched(duration: number, position: number): boolean {
	if (!duration || duration <= 0) return false;
	const threshold = duration < 60 ? 0.5 : duration > 900 ? 1 - 180 / duration : 0.9;
	return position >= duration * threshold;
}

/**
 * Stores the account's playback position (VideoProgressView.post); undefined for an unknown video.
 * Reaching the watched threshold marks the video watched and keeps the position for a minute only.
 */
export async function updateProgress(
	database: Database,
	resolveChannel: ResolveChannel,
	userId: number,
	videoId: string,
	position: number,
): Promise<PlayerWire | undefined> {
	const { db } = database;
	const record = await findVideoRecord(db, videoId);
	if (!record) return undefined;
	const key = progressKey(userId, videoId);
	const stored = await getMessage(database, key);
	let current = stored;
	if (!Object.keys(stored).length) {
		const [document] = await videoDocuments(database, userId, [record]);
		current = document?.player as Record<string, unknown>;
	}
	current.position = position;
	current.youtube_id = videoId;
	if (!("watched" in current)) throw new TypeError("KeyError: 'watched'");
	let watched = truthy(current.watched);
	if (!watched) {
		watched = calcIsWatched(Number(current.duration), Number(current.position));
		if (watched) await changeWatched(database, resolveChannel, { youtubeId: videoId, isWatched: true, userId });
	}
	current.watched = watched;
	if (position > 5) await setMessage(database, key, { ...current, last_played_at: Date.now() }, watched ? 60 : null);
	return serializePlayer(current);
}

/** Forgets the account's playback position of a video, known or not. */
export async function deleteProgress(executor: Executor, userId: number, videoId: string): Promise<void> {
	await deleteMessage(executor, progressKey(userId, videoId));
}
