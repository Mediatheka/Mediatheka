import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { and, eq, ne } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import { audiobook, audiobookPart } from "../../shared/db/schema/index.ts";
import type { JobContext } from "../../shared/jobs/index.ts";
import { countOf } from "../../shared/lib/plural.ts";
import { type YtDlp, YtDlpCancelledError } from "../../shared/ytdlp/index.ts";
import {
	type AudioTools,
	audiobooksAvailability,
	changeBook,
	locationOf,
	mkdirBelow,
	pendingBooks,
	regularFile,
	removeBookWork,
	removeStrayWork,
	removeWork,
	UnavailableError,
	workArea,
	workPath,
} from "./files.ts";
import { chaptersOf, entryAvailable, readPlaylist, type VideoInfo, videoInfo } from "./lookup.ts";
import { MAX_PARTS } from "./schema.ts";
import {
	appendedParts,
	type BookRow,
	bookOperation,
	bookState,
	layoutBook,
	layoutParts,
	loadBook,
	loadParts,
	type Notify,
	type PartRow,
	removedVideos,
	requireLibrary,
	settledError,
	settledStatus,
	settleLocked,
	withBookLock,
} from "./service.ts";
import { newEntries, type PartOrder } from "./sources.ts";

// The download_audiobook and check_audiobooks handlers. A book downloads part by part: each part's audio goes
// to a work folder inside the audiobooks root, is remuxed with its chapters there, and is tagged and moved into the
// book folder in one rename under the book's lock. Parts already downloaded are skipped, so a stopped or failed run
// resumes where it ended; yt-dlp resumes a partial file of the part it was on.

export type Enqueue = (name: "download_audiobook", data: { book_id: number }, executor?: Executor) => Promise<string>;

export type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export type AudiobookJobDeps = Readonly<{
	database: Database;
	root: string;
	ytdlp: Pick<YtDlp, "downloadAudio" | "listEntries">;
	tools: AudioTools;
	enqueue: Enqueue;
	fetch?: Fetch;
	/** Tells Audiobookshelf about library changes, when it is connected. */
	notify?: Notify | undefined;
	/** The feature switch: while it is off, downloads and playlist checks do nothing. Read in executor when given. */
	enabled: (executor?: Executor) => Promise<boolean>;
}>;

const TURNED_OFF = "Audiobooks are turned off.";

/** The run was stopped or its book deleted; the parts downloaded so far stay. */
class Interrupted extends Error {
	override name = "Interrupted";
}

/** Thumbnail attempts per cover: YouTube lists sizes it does not have (maxresdefault is often missing). */
const COVER_ATTEMPTS = 4;

/** Thumbnail URLs, best first: by preference, then width, then the plain thumbnail URL; HTTPS only, each once. */
export function thumbnailCandidates(info: VideoInfo): string[] {
	const ranked = [...(info.thumbnails ?? [])]
		.filter((thumb) => thumb.url.startsWith("https://"))
		.sort((a, b) => (b.preference ?? 0) - (a.preference ?? 0) || (b.width ?? 0) - (a.width ?? 0))
		.map((thumb) => thumb.url);
	if (info.thumbnail?.startsWith("https://")) ranked.push(info.thumbnail);
	return [...new Set(ranked)].slice(0, COVER_ATTEMPTS);
}

async function setPart(
	executor: Executor,
	part: Pick<PartRow, "bookId" | "youtubeId">,
	values: Partial<typeof audiobookPart.$inferInsert>,
) {
	await executor.db
		.update(audiobookPart)
		.set(values)
		.where(and(eq(audiobookPart.bookId, part.bookId), eq(audiobookPart.youtubeId, part.youtubeId)));
}

async function setBook(executor: Executor, id: number, values: Partial<typeof audiobook.$inferInsert>) {
	await executor.db
		.update(audiobook)
		.set({ ...values, updatedAt: new Date() })
		.where(eq(audiobook.id, id));
}

/** The file yt-dlp wrote: the path it reports, else the one m4a in the part's work folder. */
async function downloadedFile(folder: string, info: Record<string, unknown>): Promise<string | null> {
	const requested = info.requested_downloads;
	if (Array.isArray(requested)) {
		const path = (requested[0] as { filepath?: unknown } | undefined)?.filepath;
		if (typeof path === "string" && dirname(path) === folder) return path;
	}
	const names = await readdir(folder).catch(() => [] as string[]);
	const name = names.find((entry) => entry.endsWith(".m4a") && !entry.startsWith("book-"));
	return name ? join(folder, name) : null;
}

export function createAudiobookDownloader(deps: AudiobookJobDeps) {
	const fetchImpl: Fetch = deps.fetch ?? ((url, init) => fetch(url, init));

	/** The first thumbnail, best first, that downloads and decodes. */
	async function coverFrom(info: VideoInfo): Promise<Uint8Array | null> {
		for (const url of thumbnailCandidates(info)) {
			try {
				const response = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
				if (!response.ok) {
					await response.body?.cancel().catch(() => {});
					continue;
				}
				const jpeg = await deps.tools.coverJpeg(new Uint8Array(await response.arrayBuffer()));
				if (jpeg) return jpeg;
			} catch {
				// The cover is a nicety: the next thumbnail, or the next run, may do.
			}
		}
		return null;
	}

	/** Downloads, remuxes and tags one part in its work folder; the finished file, or why there is none. */
	async function fetchPart(
		book: BookRow,
		part: PartRow,
		label: string,
		task: JobContext | undefined,
	): Promise<{ file: string; info: VideoInfo } | { skipped: string } | { failed: string }> {
		const folder = await workPath(deps.root, book.id, part.youtubeId);
		await mkdirBelow(deps.root, folder);
		const controller = new AbortController();
		let stopped = false;
		const result = await deps.ytdlp
			.downloadAudio(part.youtubeId, folder, {
				signal: controller.signal,
				onProgress: (progress) => {
					void (async () => {
						if (await task?.checkpoint()) {
							stopped = true;
							controller.abort();
							return;
						}
						await task?.progress([`Downloading ${book.title}`, `${label}: ${progress.message}`], {
							progress: progress.fraction ?? false,
							youtubeId: part.youtubeId,
						});
					})().catch(() => {});
				},
			})
			.catch((error: unknown) => {
				if (error instanceof YtDlpCancelledError) throw new Interrupted("Download stopped");
				throw error;
			});
		if (stopped) throw new Interrupted("Download stopped");
		if (!result.ok) {
			const { kind, message } = result.failure;
			return kind === "unavailable" || kind === "private" || kind === "members_only"
				? { skipped: message }
				: { failed: message };
		}
		const info = videoInfo.safeParse(result.value);
		const source = await downloadedFile(folder, result.value);
		if (!info.success || !source) return { failed: "yt-dlp reported no audio file" };
		const output = join(folder, `book-${part.youtubeId}.m4a`);
		await deps.tools.remux(source, output, { chapters: chaptersOf(info.data), language: book.language });
		return { file: output, info: info.data };
	}

	/**
	 * One operation on the book: tags the remuxed file and moves it into the book folder. The other parts keep their
	 * files and tags unless the part count changes them; an earlier download of the part stays in the operation's
	 * trash until it commits.
	 */
	async function publish(
		bookId: number,
		youtubeId: string,
		staged: string,
		info: VideoInfo,
	): Promise<"published" | "book gone" | "part gone"> {
		return bookOperation(deps, bookId, async (tx, opId) => {
			const book = await loadBook(tx, bookId);
			if (!book) return "book gone";
			const rows = await loadParts(tx, bookId);
			const part = rows.find((candidate) => candidate.youtubeId === youtubeId);
			// Removed while it downloaded.
			if (!part) return "part gone";
			const before = { book: layoutBook(book), parts: layoutParts(rows) };
			const title = info.title ?? part.title;
			const after = {
				book: before.book,
				parts: before.parts.map((row) => (row.youtubeId === youtubeId ? { ...row, title, status: "ready" } : row)),
			};
			const { folder, published } = await changeBook(deps.root, deps.tools, opId, {
				bookId,
				before,
				after,
				publish: { youtubeId, staged },
				mayPublish: false,
			});
			await setPart(
				tx,
				{ bookId, youtubeId },
				{
					status: "ready",
					error: null,
					refetch: false,
					title,
					duration: info.duration === null || info.duration === undefined ? part.duration : Math.round(info.duration),
					chapters: chaptersOf(info),
				},
			);
			await setBook(tx, bookId, { folder, published, diskOp: opId });
			return "published";
		});
	}

	/** The book's text files and cover, and its status once the run is over. */
	async function finish(bookId: number, cover: Uint8Array | null): Promise<void> {
		await bookOperation(deps, bookId, async (tx, opId) => {
			const book = await loadBook(tx, bookId);
			if (!book) return;
			const state = await bookState(tx, book);
			const coverMissing = !(await regularFile(deps.root, locationOf(bookId, book), "cover.jpg"));
			const { folder, published } = await changeBook(deps.root, deps.tools, opId, {
				bookId,
				before: state,
				after: state,
				cover: coverMissing ? cover : null,
			});
			const parts = await loadParts(tx, bookId);
			await setBook(tx, bookId, {
				folder,
				published,
				diskOp: opId,
				status: settledStatus(book.author, parts),
				error: settledError(parts),
			});
		});
	}

	async function download(bookId: number, task?: JobContext): Promise<string | null> {
		const book = await loadBook(deps.database, bookId);
		if (!book) return "The audiobook was deleted.";
		if (!(await deps.enabled())) {
			// Download again, once the feature is on, picks it up.
			await setBook(deps.database, bookId, { status: "error", error: TURNED_OFF });
			return TURNED_OFF;
		}
		try {
			const available = await audiobooksAvailability(deps.root);
			if (!available.available) throw new UnavailableError(deps.root, available.reason);
			await requireLibrary(deps.database, deps.root);
			await workArea(deps.root);
		} catch (error) {
			if (error instanceof UnavailableError) {
				await setBook(deps.database, bookId, { status: "error", error: error.message });
			}
			throw error;
		}
		await setBook(deps.database, bookId, {
			status: "downloading",
			error: null,
			...(task ? { taskId: task.taskId } : {}),
		});
		let cover: Uint8Array | null = null;
		let downloaded = 0;
		let current: PartRow | null = null;
		try {
			const parts = await loadParts(deps.database, bookId);
			// A part removed while an earlier run wrote it, and that run stopped before removing its download.
			await removeStrayWork(
				deps.root,
				bookId,
				parts.map((part) => part.youtubeId),
			);
			const todo = parts.filter(
				(part) => part.refetch || part.status === "pending" || part.status === "error" || part.status === "downloading",
			);
			for (const [index, part] of todo.entries()) {
				if (await task?.checkpoint()) throw new Interrupted("Download stopped");
				// Turned off meanwhile: the parts done so far stay, the rest waits for Download again.
				if (!(await deps.enabled())) throw new Interrupted(TURNED_OFF);
				// Removed since the run began: what an earlier run left of it goes.
				if (!(await loadParts(deps.database, bookId)).some((row) => row.youtubeId === part.youtubeId)) {
					await removeWork(deps.root, bookId, part.youtubeId);
					continue;
				}
				current = part;
				const label = `Part ${index + 1} of ${todo.length}`;
				await task?.progress([`Downloading ${book.title}`, label], { progress: index / todo.length });
				// A ready part stays playable while its fresh copy downloads.
				const kept = part.status === "ready";
				if (!kept) await setPart(deps.database, part, { status: "downloading", error: null });
				const outcome = await fetchPart(book, part, label, task);
				if (kept && !("file" in outcome)) {
					const reason = "skipped" in outcome ? outcome.skipped : outcome.failed;
					await setPart(deps.database, part, { refetch: false, error: reason });
				} else if ("skipped" in outcome) {
					await setPart(deps.database, part, { status: "skipped_unavailable", error: outcome.skipped });
				} else if ("failed" in outcome) {
					await setPart(deps.database, part, { status: "error", error: outcome.failed });
				} else {
					// The download stays in the work area, so a later run resumes it instead of publishing now.
					if (!(await deps.enabled())) throw new Interrupted(TURNED_OFF);
					const published = await publish(bookId, part.youtubeId, outcome.file, outcome.info);
					if (published === "book gone") throw new Interrupted("The audiobook was deleted.");
					if (published === "published") {
						downloaded += 1;
						cover ??= await coverFrom(outcome.info);
					}
				}
				await removeWork(deps.root, bookId, part.youtubeId);
			}
		} catch (error) {
			// A stopped run keeps its partial download to resume; a deleted book's work goes with it.
			if (!(await loadBook(deps.database, bookId))) {
				if (current) await removeWork(deps.root, bookId, current.youtubeId);
				await removeBookWork(deps.root, bookId);
				return "The audiobook was deleted.";
			}
			const message = error instanceof Error ? error.message : "The download failed; download again.";
			await deps.database.db
				.update(audiobookPart)
				.set({ status: "pending" })
				.where(and(eq(audiobookPart.bookId, bookId), eq(audiobookPart.status, "downloading")));
			if (await loadBook(deps.database, bookId))
				await setBook(deps.database, bookId, { status: "error", error: message });
			if (error instanceof Interrupted) return message;
			throw error;
		}
		// Finishing can move the book into the library, which a switched-off feature no longer does.
		if (!(await deps.enabled())) {
			await setBook(deps.database, bookId, { status: "error", error: TURNED_OFF });
			return TURNED_OFF;
		}
		await finish(bookId, cover);
		return partsSummary(downloaded, book.title);
	}

	/** Appends the new videos of followed playlists as parts and queues their download. */
	async function checkPlaylists(task?: JobContext): Promise<string | null> {
		if (!(await deps.enabled())) return TURNED_OFF;
		await recover();
		const books = await deps.database.db
			.select()
			.from(audiobook)
			.where(and(eq(audiobook.follow, true), eq(audiobook.sourceKind, "playlist")));
		let added = 0;
		let grown = 0;
		let stopped = false;
		for (const [index, listed] of books.entries()) {
			if (await task?.checkpoint()) break;
			// Turned off meanwhile: no further lookups; what was added so far stays.
			if (!(await deps.enabled())) {
				stopped = true;
				break;
			}
			await task?.progress([`Checking ${listed.title}`], { progress: index / books.length });
			if (!listed.playlistId) continue;
			try {
				const read = await readPlaylist(deps.ytdlp, listed.playlistId);
				if (!read.ok) {
					console.warn(`audiobook ${listed.id}: playlist check failed`);
					continue;
				}
				const appended = await bookOperation(deps, listed.id, async (tx, opId) => {
					// The lookup took a while: the book may be gone, unfollowed or reordered by now.
					const book = await loadBook(tx, listed.id);
					if (!book?.follow || book.sourceKind !== "playlist" || book.playlistId !== listed.playlistId) return 0;
					// The switch may have been turned off during the lookup: then the book stays as it is.
					if (!(await deps.enabled(tx))) {
						stopped = true;
						return 0;
					}
					const before = await bookState(tx, book);
					const parts = await loadParts(tx, book.id);
					// Removed parts stay out.
					const fresh = newEntries(
						[...parts.map((part) => part.youtubeId), ...(await removedVideos(tx, book.id))],
						read.listing.entries,
						book.partOrder as PartOrder,
					).slice(0, Math.max(0, MAX_PARTS - parts.length));
					// A playlist past the limit stops growing the book; the parts it has stay.
					if (fresh.length === 0) {
						await renumberSource(tx, book.id, read.listing.entries);
						return 0;
					}
					const start = parts.reduce((max, part) => Math.max(max, part.position), 0);
					const run = continuedSource(parts, book.partOrder as PartOrder);
					await tx.db.insert(audiobookPart).values(
						fresh.map((entry, offset) => ({
							bookId: book.id,
							position: start + offset + 1,
							sourcePosition: run.first + run.step * offset,
							youtubeId: entry.id,
							title: entryAvailable(entry) ? (entry.title ?? null) : null,
							duration: entry.duration === null || entry.duration === undefined ? null : Math.round(entry.duration),
							status: entryAvailable(entry) ? "pending" : "skipped_unavailable",
						})),
					);
					// New parts go to the end of the reading order; their source places follow the playlist as fetched.
					await renumberSource(tx, book.id, read.listing.entries);
					await appendedParts(tx, deps.root, deps.tools, opId, book, before);
					await setBook(tx, book.id, { status: "queued", error: null, taskId: null });
					const taskId = await deps.enqueue("download_audiobook", { book_id: book.id }, tx);
					await setBook(tx, book.id, { taskId });
					return fresh.length;
				});
				added += appended;
				grown += appended ? 1 : 0;
			} catch (error) {
				// One book's trouble leaves the others to check.
				console.warn(`audiobook ${listed.id}: playlist check failed: ${error instanceof Error ? error.name : "error"}`);
			}
		}
		const summary = playlistSummary(added, grown);
		return stopped ? [summary, TURNED_OFF].filter(Boolean).join("; ") : summary;
	}

	/**
	 * Settles every operation a stopped process left in the journal. Only an existing, writable folder is touched:
	 * a missing mount stays missing instead of turning into an empty folder.
	 */
	async function recover(): Promise<void> {
		if (!(await audiobooksAvailability(deps.root)).available) return;
		// Only in the library this database knows: an empty folder of a lost mount is left as it is.
		try {
			await requireLibrary(deps.database, deps.root);
		} catch (error) {
			if (error instanceof UnavailableError) return;
			throw error;
		}
		await workArea(deps.root);
		for (const id of await pendingBooks(deps.root)) {
			await withBookLock(deps.database, id, (tx) => settleLocked(tx, deps.root, id));
		}
	}

	return { download, checkPlaylists, recover };
}

/** Where new parts sit in their source: the first one's place, and +1 or -1 for each next one in reading order. */
export type SourceRun = { first: number; step: 1 | -1 };

/**
 * Parts of a book, in the given reading order, as new rows; unavailable ones are recorded as skipped. source: their
 * places in the playlist or list, as they run in reading order.
 */
export function partRows(
	bookId: number,
	parts: readonly { youtube_id: string; title?: string | null; duration?: number | null; available?: boolean }[],
	firstPosition: number,
	source: SourceRun,
): (typeof audiobookPart.$inferInsert)[] {
	return parts.map((part, index) => ({
		bookId,
		position: firstPosition + index,
		sourcePosition: source.first + source.step * index,
		youtubeId: part.youtube_id,
		title: part.title ?? null,
		duration: part.duration ?? null,
		status: part.available === false ? "skipped_unavailable" : "pending",
	}));
}

/**
 * Parts added after the book was made continue its source order the way they are read: after the last place, or
 * before the first for a book read in reverse (a playlist listing its newest videos first).
 */
export function continuedSource(existing: readonly { sourcePosition: number }[], order: PartOrder): SourceRun {
	const places = existing.map((part) => part.sourcePosition);
	if (order === "reversed") return { first: Math.min(1, ...places) - 1, step: -1 };
	return { first: Math.max(0, ...places) + 1, step: 1 };
}

/**
 * The source order of a book's parts after a fresh look at its playlist: the playlist's order, with parts the
 * playlist no longer lists kept right after the part they followed before (or first). current: the parts' IDs by
 * their present source places. Returns each part's new place, from 1.
 */
export function sourceOrder(current: readonly string[], playlist: readonly string[]): Map<string, number> {
	const listed = new Set(playlist);
	const known = new Set(current);
	// Gone from the playlist: kept behind the nearest earlier part that is still listed.
	const behind = new Map<string | null, string[]>();
	let anchor: string | null = null;
	for (const id of current) {
		if (listed.has(id)) anchor = id;
		else behind.set(anchor, [...(behind.get(anchor) ?? []), id]);
	}
	const order = [...(behind.get(null) ?? [])];
	const seen = new Set<string>();
	for (const id of playlist) {
		if (!known.has(id) || seen.has(id)) continue;
		seen.add(id);
		order.push(id, ...(behind.get(id) ?? []));
	}
	return new Map(order.map((id, index) => [id, index + 1]));
}

/** Renumbers the source places of a playlist book's parts to the playlist as it was just read. */
async function renumberSource(tx: Executor, bookId: number, entries: readonly { id: string }[]): Promise<void> {
	const parts = await loadParts(tx, bookId);
	const current = [...parts].sort((a, b) => a.sourcePosition - b.sourcePosition).map((part) => part.youtubeId);
	const places = sourceOrder(
		current,
		entries.map((entry) => entry.id),
	);
	for (const part of parts) {
		const place = places.get(part.youtubeId);
		if (place === undefined || place === part.sourcePosition) continue;
		await tx.db
			.update(audiobookPart)
			.set({ sourcePosition: place })
			.where(and(eq(audiobookPart.bookId, bookId), eq(audiobookPart.youtubeId, part.youtubeId)));
	}
}

/**
 * "Download again": every part is fetched anew, unavailable ones too. A ready part keeps its file and stays playable
 * until a fresh copy replaces it; a failed attempt only records its error.
 */
export async function resetParts(executor: Executor, bookId: number): Promise<void> {
	await executor.db
		.update(audiobookPart)
		.set({ refetch: true, error: null })
		.where(and(eq(audiobookPart.bookId, bookId), eq(audiobookPart.status, "ready")));
	await executor.db
		.update(audiobookPart)
		.set({ status: "pending", error: null })
		.where(and(eq(audiobookPart.bookId, bookId), ne(audiobookPart.status, "ready")));
}

/** A book download's result: how many of its parts came down, nothing when none. */
export function partsSummary(downloaded: number, title: string): string | null {
	return downloaded ? `downloaded ${countOf(downloaded, "part", "parts")} of ${title}` : null;
}

/** The playlist check's result: the parts it appended and to how many books, nothing when none. */
export function playlistSummary(added: number, grown: number): string | null {
	return added ? `added ${countOf(added, "part", "parts")} to ${countOf(grown, "audiobook", "audiobooks")}` : null;
}
