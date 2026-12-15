import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import type { Status } from "../../shared/db/collection.ts";
import { progressStates } from "../../shared/db/collection.ts";
import {
	audiobook,
	audiobookLibrary,
	audiobookPart,
	audiobookProgress,
	audiobookRemovedVideo,
} from "../../shared/db/schema/index.ts";
import { icontains, searchRank, webMatch } from "../../shared/db/search.ts";
import { countOf, plural } from "../../shared/lib/plural.ts";
import {
	type AudioTools,
	assertLibrary,
	changeBook,
	createLibrary,
	FolderTakenError,
	fileNameOf,
	foldersOverlap,
	journalChanges,
	type LayoutBook,
	type LayoutPart,
	type LibraryUpdate,
	locationOf,
	readLibraryMarker,
	settleBook,
	UnavailableError,
	workArea,
} from "./files.ts";
import type { BookDetail, BookStatus, BookSummary, Chapter, PartWire, ProgressWire } from "./schema.ts";

// The audiobook records: books, their parts and each account's listening state.

export type BookRow = typeof audiobook.$inferSelect;
export type PartRow = typeof audiobookPart.$inferSelect;
type ProgressRow = typeof audiobookProgress.$inferSelect;

// Keys of the two-key advisory lock form, whose space is apart from the one-key locks of the job runner.
const LOCK_CLASS = 167;

/**
 * Runs work in a transaction that holds the book's lock: edits, deletes and a download that publishes a part never
 * touch the same book folder at once.
 */
export function withBookLock<T>(database: Database, bookId: number, work: (tx: Executor) => Promise<T>): Promise<T> {
	return database.transaction(async (tx) => {
		await tx.rows(sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, ${bookId}::int)`);
		return work(tx);
	});
}

/**
 * Holds the folder reservation for the rest of the transaction: creating a book and moving one check every other
 * book's folder for overlaps one at a time. Key 0 is no book's (IDs start at 1). Taken after a book's lock, never
 * before it.
 */
export async function lockFolders(executor: Executor): Promise<void> {
	await executor.rows(sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, 0)`);
}

/** Throws when another book's folder is the given one or lies inside or around it; call with lockFolders held. */
export async function assertFolderFree(executor: Executor, folder: string, exceptId: number | null): Promise<void> {
	const rows = await executor.db.select({ id: audiobook.id, folder: audiobook.folder }).from(audiobook);
	if (rows.some((row) => row.id !== exceptId && foldersOverlap(row.folder, folder))) throw new FolderTakenError(folder);
}

/** Settles every unsettled journal of this book; call under its lock. */
/** The library ID the database knows, or null before the first book. */
export async function libraryId(executor: Executor): Promise<string | null> {
	const [row] = await executor.db.select().from(audiobookLibrary);
	return row?.libraryId ?? null;
}

/** The folder carries the marker of this database's library; throws UnavailableError otherwise. */
export async function requireLibrary(executor: Executor, root: string): Promise<void> {
	const id = await libraryId(executor);
	if (!id) throw new UnavailableError(root, "no audiobook was ever added to it");
	await assertLibrary(root, id);
}

/**
 * Before a book is created: the library's identity, made on the first call only (an existing marker without a
 * database row, as after a database restore, is adopted); later calls require the marker to match.
 */
export async function initLibrary(database: Database, root: string): Promise<void> {
	await database.transaction(async (tx) => {
		await lockFolders(tx);
		const known = await libraryId(tx);
		if (known) return assertLibrary(root, known);
		const marked = await readLibraryMarker(root);
		const id = marked ?? randomUUID();
		if (!marked) await createLibrary(root, id);
		await tx.db.insert(audiobookLibrary).values({ libraryId: id });
	});
	await workArea(root);
}

/** Settles every unsettled journal of this book, in the verified library; call under its lock. */
export async function settleLocked(executor: Executor, root: string, bookId: number): Promise<void> {
	await requireLibrary(executor, root);
	const book = await loadBook(executor, bookId);
	await settleBook(root, bookId, book ? { diskOp: book.diskOp } : null);
}

/** Tells Audiobookshelf what changed in the library; never throws (see audiobookshelf.ts). */
export type Notify = (reason: string, change: { updates: LibraryUpdate[]; scan: boolean }) => Promise<void>;

export type OperationContext = Readonly<{ database: Database; root: string; notify?: Notify | undefined }>;

/**
 * One operation on a book's files: under the book's lock it first settles what earlier operations left, then runs
 * work with a fresh operation ID, which work stores as disk_op when it changed files. Whether the transaction
 * committed or not, the operation's journal is settled under the lock afterwards, so no cleanup of one operation
 * ever races another's. A committed operation's library changes, read from its journal, go to Audiobookshelf.
 */
export async function bookOperation<T>(
	ctx: OperationContext,
	bookId: number,
	work: (tx: Executor, opId: string) => Promise<T>,
): Promise<T> {
	const { database, root } = ctx;
	const opId = randomUUID();
	let committed = false;
	const captured: { changes: Awaited<ReturnType<typeof journalChanges>> | null } = { changes: null };
	try {
		const result = await withBookLock(database, bookId, async (tx) => {
			await settleLocked(tx, root, bookId);
			const value = await work(tx, opId);
			// Read under the lock: once it is released, the next operation on the book may settle this journal first.
			if (ctx.notify) captured.changes = await journalChanges(root, bookId, opId).catch(() => null);
			return value;
		});
		committed = true;
		return result;
	} finally {
		const changes = committed ? captured.changes : null;
		await withBookLock(database, bookId, (tx) => settleLocked(tx, root, bookId)).catch((error: unknown) => {
			// The next operation on the book, or the sweep at start, settles it.
			console.warn(`audiobook ${bookId}: settling its files failed (${error instanceof Error ? error.name : "error"})`);
		});
		if (changes && ctx.notify && (changes.updates.length > 0 || changes.scan)) {
			// In the background: Audiobookshelf being slow or away never holds up or fails the operation.
			void ctx.notify(`a change of audiobook ${bookId}`, changes).catch(() => {});
		}
	}
}

/**
 * After new parts were added to a book in this transaction: tags never carry the part count, but past 99 or 999
 * parts the number width of every file name grows, which this renames in the same operation.
 */
export async function appendedParts(
	tx: Executor,
	root: string,
	tools: AudioTools,
	opId: string,
	book: BookRow,
	before: Awaited<ReturnType<typeof bookState>>,
): Promise<void> {
	const after = await bookState(tx, book);
	// New parts wait for their download, whose finish step publishes the book.
	const { folder, published } = await changeBook(root, tools, opId, {
		bookId: book.id,
		before,
		after,
		mayPublish: false,
	});
	await tx.db
		.update(audiobook)
		.set({ folder, published, diskOp: opId, updatedAt: new Date() })
		.where(eq(audiobook.id, book.id));
}

export async function loadBook(executor: Executor, id: number): Promise<BookRow | undefined> {
	const [row] = await executor.db.select().from(audiobook).where(eq(audiobook.id, id));
	return row;
}

export async function loadParts(executor: Executor, bookId: number): Promise<PartRow[]> {
	return executor.db
		.select()
		.from(audiobookPart)
		.where(eq(audiobookPart.bookId, bookId))
		.orderBy(asc(audiobookPart.position));
}

export function layoutBook(row: BookRow): LayoutBook {
	return {
		title: row.title,
		author: row.author,
		narrator: row.narrator,
		series: row.series,
		volume: row.volume,
		year: row.year,
		sourceKind: row.sourceKind as LayoutBook["sourceKind"],
		folder: row.folder,
		published: row.published,
		playlistId: row.playlistId,
		description: row.description,
		language: row.language,
	};
}

export function layoutParts(rows: readonly PartRow[]): LayoutPart[] {
	return rows.map((row) => ({
		youtubeId: row.youtubeId,
		position: row.position,
		title: row.title,
		status: row.status,
	}));
}

/** The book and its parts as committed, which is what its files on disk show once its journals are settled. */
export async function bookState(executor: Executor, book: BookRow) {
	return { book: layoutBook(book), parts: layoutParts(await loadParts(executor, book.id)) };
}

/** The status once a download run is over: an author is what a finished book still needs. */
export function settledStatus(author: string | null, parts: readonly Pick<PartRow, "status">[]): BookStatus {
	// Parts a playlist check appended meanwhile wait for the download it queued.
	if (parts.some((part) => part.status === "pending")) return "queued";
	if (parts.some((part) => part.status === "error")) return "error";
	if (parts.every((part) => part.status === "skipped_unavailable")) return "error";
	return author ? "ready" : "needs_details";
}

/** The book's error once a download run is over, for what its parts ended as. */
export function settledError(parts: readonly Pick<PartRow, "status" | "error">[]): string | null {
	const failed = parts.filter((part) => part.status === "error");
	if (failed.length > 0)
		return `${failed.length} of ${countOf(parts.length, "part", "parts")} failed to download; download again to retry ${plural(failed.length, "it", "them")}.`;
	if (parts.every((part) => part.status === "skipped_unavailable"))
		return "None of the videos is available on YouTube.";
	const kept = parts.filter((part) => part.status === "ready" && part.error);
	if (kept.length > 0)
		return `${kept.length} of ${countOf(parts.length, "part", "parts")} could not be downloaded again; ${plural(kept.length, "its earlier download stays", "their earlier downloads stay")}.`;
	return null;
}

/** The videos removed from a book, which its playlist check leaves out. */
export async function removedVideos(executor: Executor, bookId: number): Promise<string[]> {
	const rows = await executor.db
		.select({ youtubeId: audiobookRemovedVideo.youtubeId })
		.from(audiobookRemovedVideo)
		.where(eq(audiobookRemovedVideo.bookId, bookId));
	return rows.map((row) => row.youtubeId);
}

/** A book keeps at least one part; deleting the book is the way to remove its last. */
export class LastPartError extends Error {}

/**
 * Removes one part from a book, in an operation under its lock (bookOperation): its file goes (journalled), the
 * later parts move up a place and only the files whose name or tags change are renamed or retagged, listeners on it
 * move to the start of the next part (else the previous), and its video is remembered so a followed playlist never
 * adds it again. Its unfinished download is the caller's to remove once this commits. False: no such part.
 */
export async function removePart(
	tx: Executor,
	root: string,
	tools: AudioTools,
	opId: string,
	book: BookRow,
	youtubeId: string,
): Promise<boolean> {
	const rows = await loadParts(tx, book.id);
	const index = rows.findIndex((part) => part.youtubeId === youtubeId);
	const removed = rows[index];
	if (!removed) return false;
	if (rows.length === 1) throw new LastPartError();
	const before = { book: layoutBook(book), parts: layoutParts(rows) };
	const ofPart = (id: string) => and(eq(audiobookPart.bookId, book.id), eq(audiobookPart.youtubeId, id));
	await tx.db.delete(audiobookPart).where(ofPart(youtubeId));
	// One place up each, in reading order: the place each one takes was just freed, so the unique place holds.
	const later = rows.slice(index + 1);
	for (const part of later) {
		await tx.db
			.update(audiobookPart)
			.set({ position: part.position - 1 })
			.where(ofPart(part.youtubeId));
	}
	const rest = rows.filter((part) => part !== removed);
	const after = {
		book: before.book,
		parts: before.parts
			.filter((part) => part.youtubeId !== youtubeId)
			.map((part) => (part.position > removed.position ? { ...part, position: part.position - 1 } : part)),
	};
	// While a download run is queued or going, its finish step settles the book; a book whose remaining parts still
	// wait for a download (it was stopped or turned off) keeps its status until Download again.
	const running = book.status === "queued" || book.status === "downloading";
	const status = running ? null : settledStatus(book.author, rest);
	const settled = status !== null && status !== "queued";
	const change = await changeBook(root, tools, opId, { bookId: book.id, before, after, mayPublish: settled });
	const successor = rows[index + 1] ?? rows[index - 1];
	if (successor) {
		await tx.db
			.update(audiobookProgress)
			.set({ youtubeId: successor.youtubeId, position: 0 })
			.where(and(eq(audiobookProgress.bookId, book.id), eq(audiobookProgress.youtubeId, youtubeId)));
	}
	await tx.db.insert(audiobookRemovedVideo).values({ bookId: book.id, youtubeId }).onConflictDoNothing();
	await tx.db
		.update(audiobook)
		.set({
			folder: change.folder,
			published: change.published,
			diskOp: opId,
			...(settled ? { status, error: settledError(rest) } : {}),
			updatedAt: new Date(),
		})
		.where(eq(audiobook.id, book.id));
	return true;
}

const chapters = z.array(z.object({ start: z.number(), end: z.number(), title: z.string().nullable() }));

function chaptersOf(row: PartRow): Chapter[] {
	const parsed = chapters.safeParse(row.chapters);
	return parsed.success ? parsed.data : [];
}

const taskStatus = z.object({ task_id: z.string(), status: z.string() });

/**
 * The job runner's outcome of the books' last download runs. A run ends the book's download itself; one that ended
 * without (its worker was lost) leaves the book queued or downloading, which the run's FAILURE corrects here.
 */
async function taskStatuses(executor: Executor, taskIds: string[]): Promise<Map<string, string>> {
	if (taskIds.length === 0) return new Map();
	// task_run belongs to the job runner (shared/jobs); this reads only the outcome of runs this feature started.
	const rows = z.array(taskStatus).parse(
		await executor.rows(sql`
			SELECT task_id, status FROM task_run
			WHERE task_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(taskIds)}::jsonb))
		`),
	);
	return new Map(rows.map((row) => [row.task_id, row.status]));
}

function effectiveStatus(book: BookRow, runs: Map<string, string>): { status: BookStatus; error: string | null } {
	const status = book.status as BookStatus;
	if ((status === "queued" || status === "downloading") && book.taskId) {
		const run = runs.get(book.taskId);
		if (run === "FAILURE" || run === "REVOKED" || run === "SUCCESS") {
			return { status: "error", error: book.error ?? "The download ended before the book was done; download again." };
		}
	}
	return { status, error: book.error };
}

function progressWire(row: ProgressRow, parts: readonly PartRow[]): ProgressWire {
	// A part since gone is the first playable part.
	const current = parts.find((part) => part.youtubeId === row.youtubeId) ?? firstPlayable(parts);
	const at = current?.position ?? 1;
	const before = parts
		.filter((part) => part.position < at && part.status !== "skipped_unavailable")
		.reduce((sum, part) => sum + (part.duration ?? 0), 0);
	return {
		youtube_id: current?.youtubeId ?? null,
		part: at,
		position: row.position,
		finished: row.finished,
		listened: before + row.position,
		updated_at: row.updatedAt.toISOString(),
	};
}

function summary(
	book: BookRow,
	parts: readonly PartRow[],
	progress: ProgressRow | undefined,
	runs: Map<string, string>,
): BookSummary {
	const playable = parts.filter((part) => part.status !== "skipped_unavailable");
	return {
		id: book.id,
		title: book.title,
		author: book.author,
		narrator: book.narrator,
		series: book.series,
		volume: book.volume,
		year: book.year,
		language: book.language,
		source_kind: book.sourceKind as BookSummary["source_kind"],
		playlist_id: book.playlistId,
		youtube_title: book.youtubeTitle,
		channel_name: book.channelName,
		follow: book.follow,
		unfinished: !book.published,
		part_order: book.partOrder as BookSummary["part_order"],
		...effectiveStatus(book, runs),
		needs_details: book.author === null,
		part_count: parts.length,
		ready_parts: parts.filter((part) => part.status === "ready").length,
		skipped_parts: parts.length - playable.length,
		duration: playable.reduce((sum, part) => sum + (part.duration ?? 0), 0),
		chapter_count: parts.reduce((sum, part) => sum + chaptersOf(part).length, 0),
		cover_youtube_id: playable[0]?.youtubeId ?? null,
		cover_url: `/api/audiobooks/${book.id}/cover/`,
		created_at: book.createdAt.toISOString(),
		updated_at: book.updatedAt.toISOString(),
		progress: progress ? progressWire(progress, parts) : null,
	};
}

/** Every book, newest first, with the account's listening state. */
export async function listBooks(database: Database, userId: number, ids?: readonly number[]): Promise<BookSummary[]> {
	const books = await database.db
		.select()
		.from(audiobook)
		.where(ids ? inArray(audiobook.id, [...ids]) : undefined)
		.orderBy(sql`${audiobook.createdAt} DESC, ${audiobook.id} DESC`);
	if (books.length === 0) return [];
	const bookIds = books.map((book) => book.id);
	const [parts, progress, runs] = await Promise.all([
		database.db
			.select()
			.from(audiobookPart)
			.where(inArray(audiobookPart.bookId, bookIds))
			.orderBy(asc(audiobookPart.position)),
		database.db
			.select()
			.from(audiobookProgress)
			.where(and(eq(audiobookProgress.userId, userId), inArray(audiobookProgress.bookId, bookIds))),
		taskStatuses(
			database,
			books.flatMap((book) => (book.taskId ? [book.taskId] : [])),
		),
	]);
	const partsOf = new Map<number, PartRow[]>();
	for (const part of parts) partsOf.set(part.bookId, [...(partsOf.get(part.bookId) ?? []), part]);
	const progressOf = new Map(progress.map((row) => [row.bookId, row]));
	return books.map((book) => summary(book, partsOf.get(book.id) ?? [], progressOf.get(book.id), runs));
}

/** Books the account started and has not finished, the most recently listened first. */
export async function continueListening(database: Database, userId: number): Promise<BookSummary[]> {
	const rows = await database.db
		.select({ bookId: audiobookProgress.bookId })
		.from(audiobookProgress)
		.where(
			and(
				eq(audiobookProgress.userId, userId),
				eq(audiobookProgress.finished, false),
				sql`(${audiobookProgress.position} > 0 OR ${audiobookProgress.youtubeId} IS DISTINCT FROM ${firstPart(audiobookProgress.bookId)})`,
			),
		)
		.orderBy(sql`${audiobookProgress.updatedAt} DESC`);
	if (rows.length === 0) return [];
	const order = rows.map((row) => row.bookId);
	const books = await listBooks(database, userId, order);
	return books.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

export async function bookDetail(
	database: Database,
	id: number,
	userId: number,
	root: string,
): Promise<BookDetail | null> {
	const book = await loadBook(database, id);
	if (!book) return null;
	const [summaryRow] = await listBooks(database, userId, [id]);
	if (!summaryRow) return null;
	const parts = await loadParts(database, id);
	const layout = layoutBook(book);
	return {
		...summaryRow,
		description: book.description,
		folder: `${root.replace(/\/$/, "")}/${locationOf(id, layout)}`,
		library_folder: `${root.replace(/\/$/, "")}/${book.folder}`,
		parts: parts.map(
			(part): PartWire => ({
				position: part.position,
				source_position: part.sourcePosition,
				youtube_id: part.youtubeId,
				title: part.title,
				duration: part.duration,
				chapters: chaptersOf(part),
				status: part.status as PartWire["status"],
				error: part.error,
				file_name:
					part.status === "ready" ? fileNameOf(layout, layoutParts([part])[0] as LayoutPart, parts.length) : null,
				stream_url: part.status === "ready" ? `/api/audiobooks/${id}/parts/${part.youtubeId}/audio/` : null,
			}),
		),
	};
}

export async function readProgress(
	executor: Executor,
	bookId: number,
	userId: number,
): Promise<ProgressRow | undefined> {
	const [row] = await executor.db
		.select()
		.from(audiobookProgress)
		.where(and(eq(audiobookProgress.bookId, bookId), eq(audiobookProgress.userId, userId)));
	return row;
}

/** The account's listening state as the API shows it, read only. */
export async function progressOf(executor: Executor, bookId: number, userId: number): Promise<ProgressWire | null> {
	const row = await readProgress(executor, bookId, userId);
	return row ? progressWire(row, await loadParts(executor, bookId)) : null;
}

/** 0 for a downloaded part, 1 for one that may still come, 2 for one skipped as unavailable. */
const rank = (status: string) => (status === "ready" ? 0 : status === "skipped_unavailable" ? 2 : 1);

/**
 * Where listening starts: the earliest downloaded part, else the earliest that may still download, else the first.
 * firstPart() is the same rule in SQL, so reads, saves and Continue listening agree.
 */
export function firstPlayable<T extends Pick<PartRow, "status" | "position">>(parts: readonly T[]): T | undefined {
	return [...parts].sort((a, b) => rank(a.status) - rank(b.status) || a.position - b.position)[0];
}

/** The video ID of firstPlayable, as SQL. */
function firstPart(bookId: unknown) {
	return sql`(SELECT ${audiobookPart.youtubeId} FROM ${audiobookPart} WHERE ${audiobookPart.bookId} = ${bookId} ORDER BY CASE ${audiobookPart.status} WHEN 'ready' THEN 0 WHEN 'skipped_unavailable' THEN 2 ELSE 1 END, ${audiobookPart.position} LIMIT 1)`;
}

/**
 * Merges a progress change into the account's row in one statement, so two players saving at once never bring back
 * a value neither sent. Every save names the part by its video ID (the one given, else the one stored, else the
 * first part), so a later reorder never moves the listener; another part without a position starts at its beginning.
 */
export async function saveProgress(
	executor: Executor,
	bookId: number,
	userId: number,
	change: { youtube_id?: string; position?: number; finished?: boolean },
): Promise<ProgressWire> {
	const part = change.youtube_id ?? null;
	const position = change.position ?? null;
	const finished = change.finished ?? null;
	const [saved] = await executor.db
		.insert(audiobookProgress)
		.values({
			bookId,
			userId,
			youtubeId: sql`COALESCE(${part}::varchar, ${firstPart(bookId)})`,
			position: position ?? 0,
			finished: finished ?? false,
		})
		.onConflictDoUpdate({
			target: [audiobookProgress.bookId, audiobookProgress.userId],
			set: {
				youtubeId: sql`COALESCE(${part}::varchar, ${audiobookProgress.youtubeId}, ${firstPart(bookId)})`,
				position: sql`COALESCE(${position}::double precision, CASE WHEN ${part}::varchar IS NULL OR ${part}::varchar IS NOT DISTINCT FROM ${audiobookProgress.youtubeId} THEN ${audiobookProgress.position} ELSE 0 END)`,
				finished: sql`COALESCE(${finished}::boolean, ${audiobookProgress.finished})`,
				updatedAt: sql`now()`,
			},
		})
		.returning();
	if (!saved) throw new Error("progress was not saved");
	return progressWire(saved, await loadParts(executor, bookId));
}

function bookStatus(userId: number) {
	// Match progressWire at part boundaries, including a removed current part.
	const at = sql`coalesce(
		(select position from audiobook_part where book_id = ${audiobook.id} and youtube_id = ${audiobookProgress.youtubeId}),
		(select position from audiobook_part where book_id = ${audiobook.id} and youtube_id = ${firstPart(audiobook.id)}),
		1
	)`;
	return sql<string>`coalesce((
		select case
			when ${audiobookProgress.finished} then 'finished'
			when ${audiobookProgress.position} > 0 or exists (
				select 1 from audiobook_part
				where book_id = ${audiobook.id} and position < ${at}
					and status <> 'skipped_unavailable' and duration > 0
			) then 'progress'
			else 'new'
		end
		from ${audiobookProgress}
		where ${audiobookProgress.bookId} = ${audiobook.id} and ${audiobookProgress.userId} = ${userId}
	), 'new')`;
}

export async function searchBooks(database: Database, userId: number, terms: string, strict: boolean, status?: Status) {
	const fields = [audiobook.title, audiobook.author, audiobook.narrator, audiobook.series, audiobook.description];
	const order = terms ? [sql`${searchRank(fields, terms)} desc`] : [];
	const found = await database.db
		.select({ id: audiobook.id })
		.from(audiobook)
		.where(
			and(
				status ? inArray(bookStatus(userId), progressStates(status)) : undefined,
				!terms
					? undefined
					: strict
						? webMatch(fields, terms)
						: sql`(${webMatch(fields, terms)} or ${icontains(audiobook.title, terms)})`,
			),
		)
		.orderBy(...order, asc(audiobook.title), asc(audiobook.id))
		.limit(30);
	const books = await listBooks(
		database,
		userId,
		found.map((row) => row.id),
	);
	const positions = new Map(found.map((row, i) => [row.id, i]));
	return books.sort((a, b) => (positions.get(a.id) ?? 0) - (positions.get(b.id) ?? 0));
}
