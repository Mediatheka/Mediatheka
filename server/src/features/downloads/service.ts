import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { channelKinds, videoKinds } from "../../shared/kinds.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { pyStr } from "../../shared/lib/drf-fields.ts";
import type { PageWindow } from "../../shared/lib/pagination.ts";
import { type RuntimeQueue, runtimeQueue } from "../../shared/runtime/queue.ts";
import {
	type DownloadRefusal,
	REFUSALS,
	requireSameSource,
	sourceName,
	videoUrl,
	youtube,
} from "../../shared/sources/index.ts";
import { copyOwner } from "../../shared/sources/youtube/library.ts";
import type { WindowType } from "../subscriptions/presets.ts";
import { lockedDownloadIds, releaseFinished, runScope } from "./runs.ts";
import {
	type DownloadAggs,
	type DownloadWire,
	IGNORE_REASONS,
	IGNORE_ROLLING_WINDOW,
	type IgnoredSummary,
	type IgnoreReasonKey,
	type ListQuery,
	representItem,
	type VideoType,
} from "./schema.ts";

// The download table and the "download:pending" work list: django:download/src/queue_interact.py,
// common/src/domain.py (download_data, save_download) and the queries of download/views.py.

export const PENDING_QUEUE = "download:pending";

/** A queue row as Django's download_data returns it: the metadata with the columns on top. */
export type DownloadData = Record<string, Json> & {
	youtube_id: string;
	channel_id: string;
	title: string;
	status: string;
	vid_type: string;
	timestamp: number;
};

const rowSchema = z.object({
	id: z.string(),
	channel_id: z.string(),
	title: z.string(),
	status: z.string(),
	video_type: z.string(),
	timestamp: z.coerce.number(),
	metadata: z.unknown(),
	source: z.string(),
	owner_kind: z.enum(channelKinds),
});
type Row = z.infer<typeof rowSchema>;

function metadataOf(row: Row): Record<string, Json> {
	const value = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? { ...(value as Record<string, Json>) }
		: {};
}

// Keys retired from the metadata (RETIRED_DOWNLOAD_METADATA); they never reach the domain.
const RETIRED = new Set(["channel_subs", "stats", "view_count", "like_count", "dislike_count", "average_rating"]);

/** download_data: a row in its domain shape. */
export function downloadData(row: Row): DownloadData {
	const metadata = Object.fromEntries(Object.entries(metadataOf(row)).filter(([key]) => !RETIRED.has(key)));
	return {
		...metadata,
		youtube_id: row.id,
		channel_id: row.channel_id,
		title: row.title,
		status: row.status,
		vid_type: row.video_type,
		timestamp: row.timestamp,
	};
}

/** The API answer of a row: download_data without the search envelope, through DownloadItemSerializer. */
export function downloadWire(row: Row): DownloadWire {
	const data: Record<string, Json> = downloadData(row);
	delete data._index;
	delete data._score;
	return { ...representItem(data), ...downloadSource(row, data), kind: videoKinds[row.owner_kind] };
}

/**
 * What a queue row of any source but YouTube says beyond YouTube's fields: its source (the row's column), and
 * from the metadata its source stored with it the variant, season, episode, until when it is offered (epoch
 * seconds) and why it refused the download, plus its page there. YouTube rows have none of these keys, whatever
 * their metadata holds, so their answers keep the shape they always had.
 */
function downloadSource(row: Row, data: Record<string, Json>): DownloadWire {
	if (row.source === youtube.name && !copyOwner(row.id)) return {};
	const number = (value: Json | undefined) => (typeof value === "number" ? Math.trunc(value) : null);
	return {
		source: row.source,
		variant: typeof data.variant === "string" ? data.variant : null,
		season: number(data.season),
		episode: number(data.episode),
		available_until: number(data.available_until),
		video_url: videoUrl(row.id),
		...(typeof data.failure_reason === "string" && (REFUSALS as readonly string[]).includes(data.failure_reason)
			? { failure_reason: data.failure_reason }
			: {}),
	};
}

const OWNER_KIND = sql`coalesce((SELECT c.kind FROM channel c WHERE c.id = download.channel_id), 'channel')`;
const COLUMNS = sql`id, channel_id, title, status, video_type, timestamp, metadata, source, ${OWNER_KIND} AS owner_kind`;

async function selectRows(executor: Executor, query: SQL): Promise<Row[]> {
	return (await executor.rows(query)).map((row) => rowSchema.parse(row));
}

/** Django's istartswith: the pattern's LIKE wildcards are literal. */
function startsWith(text: string): string {
	return `${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** A row's ignore reason as IgnoreReasonKey; an unknown stored value counts as none. */
const IGNORE_REASON = sql`CASE WHEN metadata ->> 'ignore_reason' IN (${sql.join(
	IGNORE_REASONS.map((reason) => sql`${reason}`),
	sql`, `,
)}) THEN metadata ->> 'ignore_reason' ELSE 'none' END`;

/** Text anywhere in a value, case-insensitive; the pattern's LIKE wildcards are literal. */
export function contains(text: string): string {
	return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** A row's channel name as the channel table has it now; NULL without a channel row or without a name. */
const LIVE_NAME = sql`(SELECT nullif(c.name, '') FROM channel c WHERE c.id = download.channel_id)`;

/**
 * The search of the ignored lists: the title, and across channels also the channel's name as the list shows
 * it, the channel's current one or else the one the row stored; a name the channel no longer has finds
 * nothing. Within one channel only titles count, so a search never finds the whole channel.
 */
function searchFilter(search: string, oneChannel: boolean): SQL {
	const like = contains(search);
	if (oneChannel) return sql`title ILIKE ${like}`;
	return sql`(title ILIKE ${like} OR coalesce(${LIVE_NAME}, metadata ->> 'channel_name', '') ILIKE ${like})`;
}

function listFilter(query: ListQuery): SQL {
	const parts: SQL[] = [sql`TRUE`];
	if (query.filter) parts.push(sql`status = ${query.filter}`);
	if (query.channel) parts.push(sql`channel_id = ${query.channel}`);
	if (query.kind) {
		const owners = channelKinds.filter((kind) => query.kind?.includes(videoKinds[kind]));
		parts.push(
			sql`${OWNER_KIND} IN (${sql.join(
				owners.map((kind) => sql`${kind}`),
				sql`, `,
			)})`,
		);
	}
	if (query.source)
		parts.push(
			sql`source IN (${sql.join(
				query.source.map((name) => sql`${name}`),
				sql`, `,
			)})`,
		);
	if (query.vid_type) parts.push(sql`video_type = ${query.vid_type}`);
	if (query.q) parts.push(sql`upper(title) LIKE upper(${startsWith(query.q)})`);
	if (query.error === true) parts.push(sql`metadata ? 'message'`);
	if (query.error === false) parts.push(sql`NOT (metadata ? 'message')`);
	if (query.ignore_reason) parts.push(sql`${IGNORE_REASON} = ${query.ignore_reason}`);
	if (query.channel_unknown) parts.push(sql`channel_id = ''`);
	if (query.search) parts.push(searchFilter(query.search, Boolean(query.channel) || query.channel_unknown));
	return sql.join(parts, sql` AND `);
}

/**
 * GET /api/download/: the filtered queue in queue order, one page of it. A row stores its channel's name and
 * whether it was indexed when the row was written; the answer reads both from the channel table as it is now,
 * so a row ignored before its channel was indexed links to it. The stored name stays for channels without a row.
 */
export async function listDownloads(
	executor: Executor,
	query: ListQuery,
	/** Without a window the answer holds every row, as a download run's video list does. */
	window?: PageWindow,
): Promise<{ rows: DownloadWire[]; count: number }> {
	const where = await withRun(executor, listFilter(query), query.task);
	const [counted] = await executor.rows(sql`SELECT count(*)::int AS n FROM download WHERE ${where}`);
	const rows = await executor.rows(sql`
		SELECT ${COLUMNS}, ${LIVE_NAME} AS live_name,
			EXISTS (SELECT 1 FROM channel c WHERE c.id = download.channel_id) AS live
		FROM download WHERE ${where} ORDER BY timestamp, id
		${window ? sql`LIMIT ${window.limit} OFFSET ${window.offset}` : sql``}
	`);
	return {
		rows: rows.map((raw) => {
			const live = typeof raw.live_name === "string" ? raw.live_name : null;
			const row = rowSchema.parse(raw);
			const metadata = metadataOf(row);
			return downloadWire({
				...row,
				metadata: {
					...metadata,
					channel_indexed: raw.live === true,
					channel_name: live ?? metadata.channel_name ?? "",
				},
			});
		}),
		count: Number(counted?.n ?? 0),
	};
}

export async function findDownload(executor: Executor, videoId: string): Promise<Row | undefined> {
	const [row] = await selectRows(executor, sql`SELECT ${COLUMNS} FROM download WHERE id = ${videoId}`);
	return row;
}

/** GET /api/download/aggs/: the 30 channels with the most rows of a status. */
export async function downloadAggs(executor: Executor, status: string): Promise<DownloadAggs> {
	const rows = await executor.rows(sql`
		SELECT channel_id, (metadata -> 'channel_name')::text AS channel_name, count(id)::int AS n
		FROM download WHERE channel_id <> '' AND status = ${status}
		GROUP BY channel_id, metadata -> 'channel_name'
		ORDER BY n DESC, channel_id LIMIT 30
	`);
	return {
		doc_count_error_upper_bound: 0,
		sum_other_doc_count: 0,
		buckets: rows.map((row) => {
			// JSON text, so every driver returns the stored value the same way; SQL NULL for a missing key.
			const raw = (typeof row.channel_name === "string" ? JSON.parse(row.channel_name) : null) as Json;
			// `row["metadata__channel_name"] or ""`, then str() of the key parts.
			const name = raw === null || raw === "" || raw === false || raw === 0 ? "" : pyStr(raw);
			const channelId = String(row.channel_id);
			return { key: [name, channelId], key_as_string: `${name}|${channelId}`, doc_count: Number(row.n) };
		}),
	};
}

const summaryRow = z.object({ reason: z.enum([...IGNORE_REASONS, "none"]), n: z.coerce.number() });

/**
 * GET /api/download/ignored/: the ignored rows counted by reason, optionally of one channel; an empty channel
 * ID selects the rows without one. A search counts only the rows it finds, as the list does.
 */
export async function ignoredSummary(executor: Executor, channelId?: string, search?: string): Promise<IgnoredSummary> {
	const rows = await executor.rows(sql`
		SELECT d.reason, count(*)::int AS n FROM (
			SELECT ${IGNORE_REASON} AS reason FROM download
			WHERE status = 'ignore' ${channelId === undefined ? sql`` : sql`AND channel_id = ${channelId}`}
				${search ? sql`AND ${searchFilter(search, channelId !== undefined)}` : sql``}
		) d GROUP BY d.reason
	`);
	const reasons: Record<IgnoreReasonKey, number> = {
		rolling_window: 0,
		members_only: 0,
		title_filter: 0,
		global_title_filter: 0,
		none: 0,
	};
	for (const row of rows.map((raw) => summaryRow.parse(raw))) reasons[row.reason] = row.n;
	return { total: Object.values(reasons).reduce((sum, n) => sum + n, 0), reasons };
}

/** clear_failure: forget a failed download; a retry by hand starts over. */
function clearFailure(metadata: Record<string, Json>): void {
	for (const key of ["message", "retry_task_id", "first_failed_at", "last_failed_at", "failure_reason"]) {
		delete metadata[key];
	}
}

/** The new status and metadata of a row after a status change by hand (update_status, update_bulk). */
function applyStatus(row: Row, newStatus: string): { status: string; metadata: Record<string, Json> } {
	const metadata = metadataOf(row);
	if (newStatus === "priority") {
		metadata.auto_start = true;
		clearFailure(metadata);
		return { status: "pending", metadata };
	}
	if (newStatus === "clear_error") {
		clearFailure(metadata);
		return { status: row.status, metadata };
	}
	// A status set by hand is the user's decision.
	delete metadata.ignore_reason;
	return { status: newStatus, metadata };
}

async function saveStatus(tx: Executor, row: Row, newStatus: string): Promise<void> {
	const { status, metadata } = applyStatus(row, newStatus);
	if (newStatus === "priority") await releaseFinished(tx, row.id);
	await tx.rows(sql`
		UPDATE download SET status = ${status}, metadata = ${JSON.stringify(metadata)}::jsonb WHERE id = ${row.id}
	`);
	const queue = runtimeQueue(tx, PENDING_QUEUE);
	if (status === "pending" && !("message" in metadata)) await queue.add(row.id, tx);
	else if (status === "ignore") await queue.discard(row.id, tx);
}

/** PendingInteract.update_status: pending, ignore or priority on one row; nothing when it is gone. */
export async function updateStatus(database: Database, videoId: string, newStatus: string): Promise<void> {
	await database.transaction(async (tx) => {
		const [row] = await selectRows(tx, sql`SELECT ${COLUMNS} FROM download WHERE id = ${videoId} FOR UPDATE`);
		if (row) await saveStatus(tx, row, newStatus);
	});
}

export type BulkFilter = {
	status: string;
	channel?: string;
	vid_type?: VideoType;
	error?: boolean | null;
};

/** A filter narrowed to the pending videos of one download run (runs.ts). */
async function withRun(executor: Executor, where: SQL, task: string | undefined): Promise<SQL> {
	if (task === undefined) return where;
	return sql`${where} AND ${await runScope(executor, task, Math.trunc(Date.now() / 1000))}`;
}

function bulkFilter({ status, channel, vid_type, error }: BulkFilter): SQL {
	const parts: SQL[] = [sql`status = ${status}`];
	if (channel) parts.push(sql`channel_id = ${channel}`);
	if (vid_type) parts.push(sql`video_type = ${vid_type}`);
	if (error === true) parts.push(sql`metadata ? 'message'`);
	if (error === false) parts.push(sql`NOT (metadata ? 'message')`);
	return sql.join(parts, sql` AND `);
}

/** PendingInteract.update_bulk: the same change on every row of a status, in queue order. */
export async function updateBulk(database: Database, filter: BulkFilter, newStatus: string): Promise<void> {
	await database.transaction(async (tx) => {
		const rows = await selectRows(
			tx,
			sql`SELECT ${COLUMNS} FROM download WHERE ${bulkFilter(filter)} ORDER BY timestamp, id FOR UPDATE`,
		);
		for (const row of rows) await saveStatus(tx, row, newStatus);
	});
}

/**
 * record_download_failure: a retryable failure on a pending row, which keeps it until it is handled; a retry by
 * the same task keeps its ID so that task tries it again. Nothing when the row is not pending.
 */
export async function recordDownloadFailure(
	executor: Executor,
	videoId: string,
	message: string,
	{
		taskId = null,
		now = Math.trunc(Date.now() / 1000),
		reason = null,
	}: { taskId?: string | null; now?: number; reason?: DownloadRefusal["refused"] | null } = {},
): Promise<void> {
	// failure_reason: the refusal of the video's source, kept until the next failure or a reset by hand.
	await executor.rows(sql`
		UPDATE download SET metadata = (metadata - 'retry_task_id' - 'failure_reason')
			|| jsonb_build_object('message', ${message}::text,
				'first_failed_at', coalesce(metadata -> 'first_failed_at', to_jsonb(${now}::bigint)),
				'last_failed_at', ${now}::bigint)
			|| CASE WHEN ${taskId}::text IS NULL THEN '{}'::jsonb
				ELSE jsonb_build_object('retry_task_id', ${taskId}::text) END
			|| CASE WHEN ${reason}::text IS NULL THEN '{}'::jsonb
				ELSE jsonb_build_object('failure_reason', ${reason}::text) END
		WHERE id = ${videoId} AND status = 'pending'
	`);
}

/** The save locks unleased entries first. A worker can only dequeue its own claim. */
export async function dequeuePending(
	tx: Executor,
	channelId: string,
	ids: readonly string[],
	type: WindowType,
	worker?: RuntimeQueue,
): Promise<number> {
	if (!ids.length) return 0;
	const removed = await tx.rows(sql`
		DELETE FROM download WHERE channel_id = ${channelId} AND status = 'pending' AND video_type = ${type}
			AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) RETURNING id
	`);
	const deleted = sql`SELECT jsonb_array_elements_text(${JSON.stringify(removed.map((row) => row.id))}::jsonb)`;
	await tx.rows(sql`DELETE FROM task_run_video WHERE video_id IN (${deleted})`);
	if (worker) {
		for (const row of removed) {
			if (!(await worker.ack(String(row.id), tx))) throw new Error("Download queue lease expired");
		}
	} else {
		await tx.rows(sql`DELETE FROM runtime_queue_entry WHERE queue = ${PENDING_QUEUE} AND value IN (${deleted})`);
	}
	return removed.length;
}

/** PendingInteract.delete_item: forget a row and its queue entry; nothing when it is gone. */
export async function deleteDownload(database: Database, videoId: string): Promise<void> {
	await database.transaction(async (tx) => {
		await tx.rows(sql`DELETE FROM download WHERE id = ${videoId}`);
		await runtimeQueue(tx, PENDING_QUEUE).discard(videoId, tx);
	});
}

/** PendingInteract.delete_bulk: every row of a status, optionally of one channel and video type. */
export async function deleteBulk(
	database: Database,
	filter: { status: string; channel?: string; vid_type?: VideoType },
): Promise<void> {
	await database.transaction(async (tx) => {
		const ids = lockedDownloadIds(bulkFilter(filter));
		const deleted = await tx.rows(sql`DELETE FROM download WHERE id IN (${ids}) RETURNING id`);
		const queue = runtimeQueue(tx, PENDING_QUEUE);
		for (const row of deleted) await queue.discard(String(row.id), tx);
	});
}

// --- rows written by the queue jobs ----------------------------------------------------------------------------

/** The download columns of an entry; the rest of it becomes the metadata (_download_values). */
const COLUMN_KEYS = new Set(["youtube_id", "channel_id", "title", "status", "vid_type", "timestamp"]);

function values(data: Record<string, Json>) {
	const metadata = Object.fromEntries(
		Object.entries(data).filter(([key]) => !COLUMN_KEYS.has(key) && !RETIRED.has(key)),
	);
	return {
		channelId: typeof data.channel_id === "string" ? data.channel_id : "",
		title: typeof data.title === "string" ? data.title : "",
		status: typeof data.status === "string" ? data.status : "pending",
		videoType: typeof data.vid_type === "string" ? data.vid_type : "videos",
		timestamp: typeof data.timestamp === "number" ? data.timestamp : 0,
		metadata,
	};
}

async function writeValues(tx: Executor, id: string, entry: ReturnType<typeof values>): Promise<void> {
	await tx.rows(sql`
		UPDATE download SET channel_id = ${entry.channelId}, title = ${entry.title}, status = ${entry.status},
			video_type = ${entry.videoType}, timestamp = ${entry.timestamp}, metadata = ${JSON.stringify(entry.metadata)}::jsonb
		WHERE id = ${id}
	`);
}

/**
 * save_download: inserts the entry or overwrites the row, but never undoes an ignore: only a subscribed
 * playlist (restoreWindowIgnore) may bring back a row the rolling window ignored. Returns the stored status.
 */
export async function saveDownload(
	tx: Executor,
	data: Record<string, Json> & { youtube_id: string },
	{ restoreWindowIgnore = false } = {},
): Promise<string> {
	const entry = values(data);
	requireSameSource(data.youtube_id, entry.channelId);
	await tx.rows(sql`
		INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
		VALUES (${data.youtube_id}, ${sourceName(data.youtube_id)}, ${entry.channelId}, ${entry.title}, ${entry.status},
			${entry.videoType}, ${entry.timestamp}, ${JSON.stringify(entry.metadata)}::jsonb)
		ON CONFLICT (id) DO NOTHING
	`);
	const [row] = await selectRows(tx, sql`SELECT ${COLUMNS} FROM download WHERE id = ${data.youtube_id} FOR UPDATE`);
	if (!row) throw new Error(`download ${data.youtube_id} vanished while saving`);
	const reason = metadataOf(row).ignore_reason;
	if (
		row.status === "ignore" &&
		entry.status !== "ignore" &&
		!(restoreWindowIgnore && reason === IGNORE_ROLLING_WINDOW)
	) {
		return row.status;
	}
	await writeValues(tx, data.youtube_id, entry);
	return entry.status;
}

/** restore_members_only_download: replaces a members-only ignore only while it still exists. */
export async function restoreMembersOnlyDownload(
	tx: Executor,
	data: Record<string, Json> & { youtube_id: string },
): Promise<boolean> {
	const entry = values(data);
	requireSameSource(data.youtube_id, entry.channelId);
	const updated = await tx.rows(sql`
		UPDATE download SET channel_id = ${entry.channelId}, title = ${entry.title}, status = ${entry.status},
			video_type = ${entry.videoType}, timestamp = ${entry.timestamp}, metadata = ${JSON.stringify(entry.metadata)}::jsonb
		WHERE id = ${data.youtube_id} AND status = 'ignore' AND metadata ->> 'ignore_reason' = 'members_only'
		RETURNING id
	`);
	return updated.length > 0;
}

/** Every row in queue order, in its domain shape (PendingIndex.get_download). */
export async function allDownloads(executor: Executor): Promise<DownloadData[]> {
	return (await selectRows(executor, sql`SELECT ${COLUMNS} FROM download ORDER BY timestamp, id`)).map(downloadData);
}

export { COLUMNS, metadataOf, type Row as DownloadRow, selectRows };
