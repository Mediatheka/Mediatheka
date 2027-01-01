import { constants } from "node:fs";
import { type FileHandle, lstat, open, stat } from "node:fs/promises";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { audiobook, audiobookPart, audiobookRemovedVideo } from "../../shared/db/schema/index.ts";
import { readBody } from "../../shared/lib/request-body.ts";
import { type ZipEntry, zipLayout, zipStream } from "../../shared/lib/zip-stream.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";
import { fileRangeStream, parseRange } from "../media/index.ts";
import { AudiobookshelfError, audiobookshelfClient } from "./audiobookshelf.ts";
import { continuedSource, type Enqueue, partRows, resetParts } from "./download.ts";
import {
	type AudioTools,
	type Availability,
	allPartsHere,
	audiobooksAvailability,
	changeBook,
	FolderTakenError,
	locationOf,
	partFiles,
	removeBookWork,
	removeWork,
	safePath,
	trashBook,
	UnavailableError,
	UnsafePathError,
} from "./files.ts";
import { type LookupDeps, LookupError, lookup, preview } from "./lookup.ts";
import { bookFolder, titleName, withoutPartId } from "./naming.ts";
import {
	appendRequest,
	createRequest,
	lookupRequest,
	MAX_PARTS,
	orderRequest,
	previewRequest,
	progressRequest,
	updateRequest,
} from "./schema.ts";
import {
	appendedParts,
	assertFolderFree,
	bookDetail,
	bookOperation,
	bookState,
	continueListening,
	firstPlayable,
	initLibrary,
	LastPartError,
	listBooks,
	loadBook,
	loadParts,
	lockFolders,
	type Notify,
	progressOf,
	removePart,
	saveProgress,
	settledStatus,
	withBookLock,
} from "./service.ts";
import { type AudiobookSettingsService, audiobookshelfRequest, enabledRequest } from "./settings.ts";
import { inReadingOrder, LinkError, parseLinks } from "./sources.ts";

export type AudiobooksDeps = {
	database: Database;
	/** APP_MEDIA_DIR/audiobooks. */
	root: string;
	/** Queues a task, inside the given transaction when there is one. */
	enqueue: Enqueue;
	/** Asks a running download to stop; a deleted book's download ends at its next part anyway. */
	stopTask?: (taskId: string) => Promise<void>;
	ytdlp: LookupDeps["ytdlp"];
	tools: AudioTools;
	/** Turns the scheduled playlist check on (a task schedule with its default) once a book follows its playlist. */
	followSchedule: () => Promise<void>;
	/** Whether the folder can be used; probed at most every few seconds. */
	availability: () => Promise<Availability>;
	/** Tells Audiobookshelf about library changes, when it is connected. */
	notify?: Notify | undefined;
	/** The feature switch and the Audiobookshelf connection. */
	settings: AudiobookSettingsService;
	/** fetch for the Audiobookshelf connection test. */
	request?: typeof fetch;
};

/** The health of the feature: off, or on and whether its folder works. */
export async function audiobooksHealth(deps: Pick<AudiobooksDeps, "settings" | "availability">) {
	if (!(await deps.settings.enabled())) return { enabled: false, available: false, reason: "turned off" };
	return { enabled: true, ...(await deps.availability()) };
}

const ID = ":id{[0-9]+}";
const PART = ":part{[A-Za-z0-9_-]{11}}";
const NOT_FOUND = { error: "Audiobook not found" } as const;

/** Probes the folder at most once per period, so listing and health stay cheap. */
export function cachedAvailability(probe: () => Promise<Availability>, periodMs = 10_000): () => Promise<Availability> {
	let last: { at: number; value: Promise<Availability> } | null = null;
	return () => {
		const now = Date.now();
		if (!last || now - last.at > periodMs) last = { at: now, value: probe() };
		return last.value;
	};
}

async function parse<T extends z.ZodType>(c: Context<AuthEnv>, schema: T): Promise<z.output<T> | Response> {
	const body = await readBody(c.req.raw);
	if ("status" in body) return c.json({ detail: body.detail }, body.status);
	const parsed = schema.safeParse(body.data);
	if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);
	return parsed.data;
}

const idOf = (c: Context<AuthEnv>) => Number(c.req.param("id"));

/** Answers the errors a change of a book folder ends with on purpose; anything else is a server error. */
function folderError(c: Context<AuthEnv>, error: unknown) {
	if (error instanceof FolderTakenError || error instanceof UnsafePathError)
		return c.json({ error: error.message }, 409);
	if (error instanceof UnavailableError) return c.json({ error: error.message }, 503);
	throw error;
}

/** The book was deleted while the request waited for its lock. */
class Gone extends Error {}

class PlaylistTaken extends Error {}

class BadOrder extends Error {}

class TooManyParts extends Error {}

/** /api/audiobooks/: listing, streaming and own progress for every account; changes for administrators. */
export function audiobooksRouter(deps: AudiobooksDeps & { authenticate: Authenticate }) {
	const { database, root } = deps;
	const auth = requireAuth(deps.authenticate);
	const admin = [auth, requireAdmin] as const;

	// Asked afresh, not from the cached probe: every caller is about to change, move or delete something.
	const unavailable = async (c: Context<AuthEnv>) => {
		const state = await audiobooksAvailability(root);
		return state.available ? null : c.json({ error: new UnavailableError(root, state.reason).message }, 503);
	};

	const detail = async (c: Context<AuthEnv>, id: number, status: 200 | 201 = 200) => {
		const found = await bookDetail(database, id, c.get("userId"), root);
		return found ? c.json(found, status) : c.json(NOT_FOUND, 404);
	};

	/** Queues the book's download in the transaction that prepared it. */
	const queueDownload = async (tx: Executor, bookId: number) => {
		await tx.db.update(audiobook).set({ status: "queued", error: null, taskId: null }).where(eq(audiobook.id, bookId));
		const taskId = await deps.enqueue("download_audiobook", { book_id: bookId }, tx);
		await tx.db.update(audiobook).set({ taskId, updatedAt: new Date() }).where(eq(audiobook.id, bookId));
		return taskId;
	};

	const settingsPath = /^\/api\/audiobooks\/(settings|audiobookshelf)\//;
	return (
		new Hono<AuthEnv>()
			// Turned off, the feature answers as unavailable and changes nothing; only its settings stay reachable.
			.use("/api/audiobooks/*", async (c, next) => {
				if (settingsPath.test(c.req.path) || (await deps.settings.enabled())) return next();
				return c.json({ error: "Audiobooks are turned off.", available: false, reason: "turned off" }, 503);
			})
			.get("/api/audiobooks/settings/", ...admin, async (c) => c.json({ enabled: await deps.settings.enabled() }))
			.put("/api/audiobooks/settings/", ...admin, async (c) => {
				const body = await parse(c, enabledRequest);
				if (body instanceof Response) return body;
				// Turning it off deletes nothing; books, files and progress are back when it is on again.
				await deps.settings.setEnabled(body.enabled);
				return c.json({ enabled: body.enabled });
			})
			.get("/api/audiobooks/audiobookshelf/", ...admin, async (c) => c.json(await deps.settings.audiobookshelf()))
			.put("/api/audiobooks/audiobookshelf/", ...admin, async (c) => {
				const body = await parse(c, audiobookshelfRequest);
				if (body instanceof Response) return body;
				return c.json(await deps.settings.updateAudiobookshelf(body));
			})
			.post("/api/audiobooks/audiobookshelf/test/", ...admin, async (c) => {
				const credentials = await deps.settings.credentials();
				if (!credentials) return c.json({ error: "Set the Audiobookshelf URL and API key first." }, 400);
				try {
					const libraries = await audiobookshelfClient(
						{ url: credentials.url, apiKey: credentials.apiKey },
						deps.request,
					).books();
					// Named for the server and library of this test; a choice changed meanwhile keeps its own name.
					const tested = { url: credentials.url, libraryId: credentials.libraryId };
					return c.json({ libraries, settings: await deps.settings.refreshLibraryName(libraries, tested) });
				} catch (error) {
					if (error instanceof AudiobookshelfError) return c.json({ error: error.message }, 502);
					throw error;
				}
			})
			.get("/api/audiobooks/", auth, async (c) => {
				const state = await deps.availability();
				return c.json({
					available: state.available,
					reason: state.reason,
					root,
					books: await listBooks(database, c.get("userId")),
				});
			})
			.get("/api/audiobooks/continue/", auth, async (c) =>
				c.json({ books: await continueListening(database, c.get("userId")) }),
			)
			.post("/api/audiobooks/lookup/", ...admin, async (c) => {
				const body = await parse(c, lookupRequest);
				if (body instanceof Response) return body;
				try {
					return c.json(await lookup(deps, parseLinks(body.links)));
				} catch (error) {
					if (error instanceof LinkError) return c.json({ error: error.message }, 400);
					if (error instanceof LookupError) return c.json({ error: error.message }, 422);
					throw error;
				}
			})
			.post("/api/audiobooks/preview/", ...admin, async (c) => {
				const body = await parse(c, previewRequest);
				if (body instanceof Response) return body;
				const { folder, files } = preview(body.source_kind, body.details, body.parts);
				return c.json({ folder: `${root}/${folder}`, files });
			})
			.post("/api/audiobooks/", ...admin, async (c) => {
				const body = await parse(c, createRequest);
				if (body instanceof Response) return body;
				const refused = await unavailable(c);
				if (refused) return refused;
				const folder = bookFolder(body.details);
				const order = body.part_order ?? "playlist";
				const parts = inReadingOrder(
					body.parts.filter(
						(part, index, all) => all.findIndex((other) => other.youtube_id === part.youtube_id) === index,
					),
					order,
				);
				let id: number;
				try {
					// The library's identity is made with its first book, so a lost mount is never taken for it later.
					await initLibrary(database, root);
					id = await database.transaction(async (tx) => {
						await lockFolders(tx);
						if (body.playlist_id) {
							const [same] = await tx.db
								.select({ id: audiobook.id })
								.from(audiobook)
								.where(eq(audiobook.playlistId, body.playlist_id));
							if (same) throw new PlaylistTaken();
						}
						await assertFolderFree(tx, folder, null);
						// A folder on disk that no book owns (made by hand, or left over) is taken too.
						const path = await safePath(root, folder);
						if (
							await stat(path).then(
								() => true,
								() => false,
							)
						)
							throw new FolderTakenError(folder);
						const [row] = await tx.db
							.insert(audiobook)
							.values({
								...body.details,
								sourceKind: body.source_kind,
								playlistId: body.playlist_id ?? null,
								youtubeTitle: body.youtube_title,
								channelName: body.channel_name ?? null,
								follow: body.follow ?? false,
								partOrder: order,
								status: "queued",
								folder,
							})
							.returning({ id: audiobook.id });
						if (!row) throw new Error("the audiobook was not created");
						// Their places in the source: parts came in the source's order and are read in the chosen one.
						await tx.db
							.insert(audiobookPart)
							.values(
								partRows(
									row.id,
									parts,
									1,
									order === "reversed" ? { first: parts.length, step: -1 } : { first: 1, step: 1 },
								),
							);
						await queueDownload(tx, row.id);
						return row.id;
					});
				} catch (error) {
					if (error instanceof PlaylistTaken) return c.json({ error: "This playlist is already an audiobook." }, 409);
					return folderError(c, error);
				}
				if (body.follow) await deps.followSchedule();
				return detail(c, id, 201);
			})
			.get(`/api/audiobooks/${ID}/`, auth, async (c) => detail(c, idOf(c)))
			.patch(`/api/audiobooks/${ID}/`, ...admin, async (c) => {
				const body = await parse(c, updateRequest);
				if (body instanceof Response) return body;
				const id = idOf(c);
				const current = await loadBook(database, id);
				if (!current) return c.json(NOT_FOUND, 404);
				if (current.sourceKind !== "playlist" && body.follow !== undefined) {
					return c.json({ error: "Following is for playlist books." }, 400);
				}
				const { follow, ...details } = body;
				if (Object.keys(details).length > 0) {
					const refused = await unavailable(c);
					if (refused) return refused;
				}
				try {
					await bookOperation(deps, id, async (tx, opId) => {
						const book = await loadBook(tx, id);
						if (!book) throw new Gone();
						if (Object.keys(details).length === 0) {
							if (follow !== undefined) {
								await tx.db.update(audiobook).set({ follow, updatedAt: new Date() }).where(eq(audiobook.id, id));
							}
							return;
						}
						await lockFolders(tx);
						const before = await bookState(tx, book);
						const after = { ...before, book: { ...before.book, ...details } };
						await assertFolderFree(tx, bookFolder(after.book), id);
						const settled = book.status === "ready" || book.status === "needs_details";
						// While a download run is queued or going, its finish step publishes the book, cover included.
						const change = await changeBook(root, deps.tools, opId, { bookId: id, before, after, mayPublish: settled });
						await tx.db
							.update(audiobook)
							.set({
								...details,
								folder: change.folder,
								published: change.published,
								diskOp: opId,
								...(follow !== undefined ? { follow } : {}),
								...(settled ? { status: settledStatus(after.book.author, await loadParts(tx, id)) } : {}),
								updatedAt: new Date(),
							})
							.where(eq(audiobook.id, id));
					});
				} catch (error) {
					if (error instanceof Gone) return c.json(NOT_FOUND, 404);
					return folderError(c, error);
				}
				if (follow) await deps.followSchedule();
				return detail(c, id);
			})
			.put(`/api/audiobooks/${ID}/order/`, ...admin, async (c) => {
				const body = await parse(c, orderRequest);
				if (body instanceof Response) return body;
				const id = idOf(c);
				const current = await loadBook(database, id);
				if (!current) return c.json(NOT_FOUND, 404);
				if (current.sourceKind === "video") return c.json({ error: "A book of one video has nothing to sort." }, 400);
				if (current.sourceKind !== "playlist" && body.part_order !== undefined) {
					return c.json({ error: "part_order is for playlist books." }, 400);
				}
				const refused = await unavailable(c);
				if (refused) return refused;
				try {
					await bookOperation(deps, id, async (tx, opId) => {
						const book = await loadBook(tx, id);
						if (!book) throw new Gone();
						const before = await bookState(tx, book);
						// Checked against the parts under the lock: a playlist check may have appended some meanwhile.
						const wanted = body.youtube_ids;
						const known = new Set(before.parts.map((part) => part.youtubeId));
						if (
							wanted.length !== known.size ||
							new Set(wanted).size !== wanted.length ||
							!wanted.every((v) => known.has(v))
						) {
							throw new BadOrder();
						}
						const place = new Map(wanted.map((youtubeId, index) => [youtubeId, index + 1]));
						// Out of the way first, so the unique place of each part holds at every step.
						await tx.db
							.update(audiobookPart)
							.set({ position: sql`${audiobookPart.position} + ${wanted.length}` })
							.where(eq(audiobookPart.bookId, id));
						for (const [youtubeId, position] of place) {
							await tx.db
								.update(audiobookPart)
								.set({ position })
								.where(and(eq(audiobookPart.bookId, id), eq(audiobookPart.youtubeId, youtubeId)));
						}
						const after = {
							book: before.book,
							parts: before.parts
								.map((part) => ({ ...part, position: place.get(part.youtubeId) ?? part.position }))
								.sort((a, b) => a.position - b.position),
						};
						const change = await changeBook(root, deps.tools, opId, {
							bookId: id,
							before,
							after,
							// While a download run is queued or going, its finish step publishes the book, cover included.
							mayPublish: book.status === "ready" || book.status === "needs_details",
						});
						await tx.db
							.update(audiobook)
							.set({
								folder: change.folder,
								published: change.published,
								diskOp: opId,
								...(body.part_order ? { partOrder: body.part_order } : {}),
								updatedAt: new Date(),
							})
							.where(eq(audiobook.id, id));
					});
				} catch (error) {
					if (error instanceof Gone) return c.json(NOT_FOUND, 404);
					if (error instanceof BadOrder) {
						return c.json({ error: "Give every part's video ID exactly once, in the new order." }, 400);
					}
					return folderError(c, error);
				}
				return detail(c, id);
			})
			.delete(`/api/audiobooks/${ID}/`, ...admin, async (c) => {
				const id = idOf(c);
				const book = await loadBook(database, id);
				if (!book) return c.json(NOT_FOUND, 404);
				const refused = await unavailable(c);
				if (refused) return refused;
				if (book.taskId && deps.stopTask) await deps.stopTask(book.taskId);
				try {
					await bookOperation(deps, id, async (tx, opId) => {
						const current = await loadBook(tx, id);
						if (!current) return;
						// The folder goes to the operation's trash; settling deletes it once the records are gone for good.
						await trashBook(root, opId, id, locationOf(id, current));
						await tx.db.delete(audiobook).where(eq(audiobook.id, id));
					});
				} catch (error) {
					return folderError(c, error);
				}
				// Its staged downloads too; a download still running removes what it writes once it sees the book gone.
				await removeBookWork(root, id);
				return c.body(null, 204);
			})
			.post(`/api/audiobooks/${ID}/download/`, ...admin, async (c) => {
				const id = idOf(c);
				if (!(await loadBook(database, id))) return c.json(NOT_FOUND, 404);
				const refused = await unavailable(c);
				if (refused) return refused;
				const taskId = await withBookLock(database, id, async (tx) => {
					await resetParts(tx, id);
					return queueDownload(tx, id);
				});
				return c.json({ task_id: taskId, status: "PENDING" });
			})
			.post(`/api/audiobooks/${ID}/parts/`, ...admin, async (c) => {
				const body = await parse(c, appendRequest);
				if (body instanceof Response) return body;
				const id = idOf(c);
				const book = await loadBook(database, id);
				if (!book) return c.json(NOT_FOUND, 404);
				if (book.sourceKind !== "list")
					return c.json({ error: "Only a book made of a list of videos takes more videos." }, 400);
				const refused = await unavailable(c);
				if (refused) return refused;
				try {
					await bookOperation(deps, id, async (tx, opId) => {
						const book = await loadBook(tx, id);
						if (!book) throw new Gone();
						const before = await bookState(tx, book);
						const known = new Set(before.parts.map((part) => part.youtubeId));
						const fresh = body.parts.filter((part) => {
							if (known.has(part.youtube_id)) return false;
							known.add(part.youtube_id);
							return true;
						});
						if (fresh.length === 0) return;
						if (before.parts.length + fresh.length > MAX_PARTS) throw new TooManyParts();
						const last = before.parts.reduce((max, part) => Math.max(max, part.position), 0);
						await tx.db
							.insert(audiobookPart)
							.values(partRows(id, fresh, last + 1, continuedSource(await loadParts(tx, id), "playlist")));
						// Added by hand: a video removed earlier is part of the book again.
						await tx.db.delete(audiobookRemovedVideo).where(
							and(
								eq(audiobookRemovedVideo.bookId, id),
								inArray(
									audiobookRemovedVideo.youtubeId,
									fresh.map((part) => part.youtube_id),
								),
							),
						);
						await appendedParts(tx, root, deps.tools, opId, book, before);
						await queueDownload(tx, id);
					});
				} catch (error) {
					if (error instanceof Gone) return c.json(NOT_FOUND, 404);
					if (error instanceof TooManyParts) return c.json({ error: `A book has at most ${MAX_PARTS} parts.` }, 400);
					return folderError(c, error);
				}
				return detail(c, id);
			})
			.delete(`/api/audiobooks/${ID}/parts/${PART}/`, ...admin, async (c) => {
				const id = idOf(c);
				const youtubeId = c.req.param("part");
				if (!(await loadBook(database, id))) return c.json(NOT_FOUND, 404);
				const refused = await unavailable(c);
				if (refused) return refused;
				try {
					const removed = await bookOperation(deps, id, async (tx, opId) => {
						const book = await loadBook(tx, id);
						if (!book) throw new Gone();
						const part = (await loadParts(tx, id)).find((row) => row.youtubeId === youtubeId);
						// A run writes a part it marked downloading, or a ready one it fetches anew; a queued run has not
						// started any.
						const writing = book.status === "downloading" && (part?.status === "downloading" || part?.refetch === true);
						const found = await removePart(tx, root, deps.tools, opId, book, youtubeId);
						return { found, writing };
					});
					if (!removed.found) return c.json({ error: "Part not found" }, 404);
					// The run writing it removes it once it sees the part gone, and every run of the book starts by removing
					// what no part owns, so a run that stopped meanwhile leaves nothing behind for good.
					if (!removed.writing) await removeWork(root, id, youtubeId);
				} catch (error) {
					if (error instanceof Gone) return c.json(NOT_FOUND, 404);
					if (error instanceof LastPartError) {
						return c.json({ error: "A book keeps at least one part; delete the book instead." }, 409);
					}
					return folderError(c, error);
				}
				return detail(c, id);
			})
			.get(`/api/audiobooks/${ID}/progress/`, auth, async (c) => {
				const id = idOf(c);
				if (!(await loadBook(database, id))) return c.json(NOT_FOUND, 404);
				const progress = await progressOf(database, id, c.get("userId"));
				if (progress) return c.json(progress);
				const first = firstPlayable(await loadParts(database, id));
				return c.json({
					youtube_id: first?.youtubeId ?? null,
					part: first?.position ?? 1,
					position: 0,
					finished: false,
					listened: 0,
					updated_at: null,
				});
			})
			.put(`/api/audiobooks/${ID}/progress/`, auth, async (c) => {
				const body = await parse(c, progressRequest);
				if (body instanceof Response) return body;
				const id = idOf(c);
				if (!(await loadBook(database, id))) return c.json(NOT_FOUND, 404);
				// Checked and saved under the book's lock: a part removed in between never comes back as the listener's.
				const saved = await withBookLock(database, id, async (tx) => {
					if (!(await loadBook(tx, id))) return NOT_FOUND;
					if (body.youtube_id !== undefined) {
						const parts = await loadParts(tx, id);
						if (!parts.some((part) => part.youtubeId === body.youtube_id)) return null;
					}
					return saveProgress(tx, id, c.get("userId"), body);
				});
				if (saved === NOT_FOUND) return c.json(NOT_FOUND, 404);
				if (saved === null) return c.json({ error: "The book has no such part." }, 400);
				return c.json(saved);
			})
			.get(`/api/audiobooks/${ID}/cover/`, auth, async (c) => {
				const book = await loadBook(database, idOf(c));
				if (!book) return c.json(NOT_FOUND, 404);
				return serveFile(c, root, [locationOf(book.id, book), "cover.jpg"], "image/jpeg", false);
			})
			.get(`/api/audiobooks/${ID}/parts/${PART}/audio/`, auth, async (c) => {
				const id = idOf(c);
				const book = await loadBook(database, id);
				if (!book) return c.json(NOT_FOUND, 404);
				const youtubeId = c.req.param("part");
				const part = (await loadParts(database, id)).find((row) => row.youtubeId === youtubeId);
				if (part?.status !== "ready") return c.json({ error: "file not found" }, 404);
				// Found by the video ID its name ends with, so a reorder or rename racing this request can never hand out
				// another part's recording: at worst the file is not found.
				const name = (await partFiles(root, locationOf(id, book)).catch(() => new Map<string, string>())).get(
					youtubeId,
				);
				if (!name) return c.json({ error: "file not found" }, 404);
				return serveFile(c, root, [locationOf(id, book), name], "audio/mp4", true);
			})
			// The whole book to keep: its recording, or a ZIP of the cover and the numbered parts.
			.get(`/api/audiobooks/${ID}/file/`, auth, async (c) => {
				const id = idOf(c);
				const book = await loadBook(database, id);
				if (!book) return c.json(NOT_FOUND, 404);
				const parts = await loadParts(database, id);
				if (!allPartsHere(parts)) return c.json({ error: "The book is not completely downloaded yet." }, 409);
				const folder = locationOf(id, book);
				const files = await partFiles(root, folder).catch(() => new Map<string, string>());
				const names = parts.filter((part) => part.status === "ready").map((part) => files.get(part.youtubeId));
				if (!names.every((name) => name !== undefined)) return c.json({ error: "file not found" }, 404);
				const title = titleName(book.title);
				const [only] = names;
				if (names.length === 1 && only) {
					return serveFile(c, root, [folder, only], "audio/mp4", true, {
						"Content-Disposition": attachment(`${title}.m4a`),
					});
				}
				const entries: ZipEntry[] = [];
				for (const name of ["cover.jpg", ...names]) {
					const path = await safePath(root, folder, name).catch(() => null);
					const info = path ? await lstat(path).catch(() => null) : null;
					if (path && info?.isFile()) {
						entries.push({
							name: `${title}/${withoutPartId(name)}`,
							path,
							size: info.size,
							ino: info.ino,
							modified: info.mtime,
						});
					} else if (name !== "cover.jpg") return c.json({ error: "file not found" }, 404);
				}
				const headers = {
					"Content-Type": "application/zip",
					"Content-Length": String(zipLayout(entries).length),
					"Content-Disposition": attachment(`${title}.zip`),
					"Cache-Control": "private, no-store",
				};
				return c.req.method === "HEAD" ? c.body(null, 200, headers) : c.body(zipStream(entries), 200, headers);
			})
	);
}

/** Content-Disposition for a name with any characters: plain ASCII for old clients, UTF-8 for the rest. */
function attachment(name: string): string {
	const plain = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
	const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
	return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
}

/**
 * A file with one byte range, as /media/ serves videos; covers are small and served whole. The file is opened once,
 * without following a link, and length, ETag and bytes all come from that one handle, so a file replaced meanwhile
 * can never mix with the headers. The ETag names the file itself (inode, size, modification), and clients revalidate
 * before reusing a copy.
 */
async function serveFile(
	c: Context<AuthEnv>,
	root: string,
	parts: string[],
	contentType: string,
	ranges: boolean,
	extra: Record<string, string> = {},
) {
	let handle: FileHandle;
	try {
		handle = await open(await safePath(root, ...parts), constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch {
		return c.json({ error: "file not found" }, 404);
	}
	let streaming = false;
	try {
		const info = await handle.stat();
		if (!info.isFile()) return c.json({ error: "file not found" }, 404);
		const size = info.size;
		const etag = `"${info.ino.toString(36)}-${size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`;
		const headers: Record<string, string> = {
			"Content-Type": contentType,
			"Cache-Control": "private, no-cache",
			ETag: etag,
			...extra,
		};
		if (ranges) headers["Accept-Ranges"] = "bytes";
		const match = c.req.header("If-None-Match");
		if (match?.split(",").some((value) => value.trim() === etag || value.trim() === "*")) {
			return c.body(null, 304, headers);
		}
		// A range of another version of the file would splice two files: If-Range that does not match asks for all of it.
		const ifRange = c.req.header("If-Range");
		const header =
			ranges && c.req.method === "GET" && (!ifRange || ifRange === etag) ? c.req.header("Range") : undefined;
		const range = parseRange(header, size);
		if (range === "unsatisfiable") {
			return c.body(null, 416, { ...headers, "Content-Range": `bytes */${size}`, "Content-Length": "0" });
		}
		const { start, end } = range ?? { start: 0, end: size - 1 };
		const length = Math.max(0, end - start + 1);
		headers["Content-Length"] = String(length);
		if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
		const status = range ? 206 : 200;
		if (c.req.method === "HEAD" || length === 0) return c.body(null, status, headers);
		streaming = true;
		return c.body(fileRangeStream(handle, start, end), status, headers);
	} finally {
		// The stream closes the handle when it ends; every other answer closes it here.
		if (!streaming) await handle.close();
	}
}
