import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { TagPython } from "../../shared/media-tools/archive-tags.ts";
import { rgbJpeg } from "../../shared/media-tools/image.ts";
import { type M4aTags, remuxAudio, writeM4aTags } from "../../shared/media-tools/m4a.ts";
import type { ToolOptions } from "../../shared/media-tools/process.ts";
import { short2long } from "../maintenance/index.ts";
import { type BookNaming, bookFolder, partFileId, partFileName, type SourceKind } from "./naming.ts";
import type { Chapter } from "./schema.ts";
import { VIDEO_ID } from "./sources.ts";

// The audiobooks folder on disk: whether it can be used, where a book and its staged downloads live, and the
// renames, tags and text files that keep a book's folder in step with its details.
//
// The folder belongs to this server alone (Audiobookshelf mounts it read-only), so nothing here follows a symbolic
// link below it.
//
// A part file ends with its video ID, so which recording a file holds never depends on the database; reading
// order only shows in the number prefix and the track tag. Files are never written in place: tags go into a copy
// that replaces the file in one rename, so a listener keeps reading the bytes it opened.
//
// Every change of a book's files is one operation with its own ID and journal. The journal lists each rename before
// it happens (write-ahead), and a file that would be replaced or deleted is renamed into the operation's trash
// instead, so every step can be undone. The operation's transaction stores its ID in audiobook.disk_op. Settling a
// journal under the book's lock then needs no other knowledge: the ID in the database (or a book that is gone) means
// it committed and its trash is deleted; any other ID means it did not, and the renames are undone in reverse.

/**
 * Work files, inside the root so a finished part, a moved or a deleted book changes place in one rename on the same
 * filesystem. Its ".ignore" keeps Audiobookshelf's scanner out of it.
 */
// This on-disk name also identifies older libraries and their pending operations.
export const WORK_FOLDER = ".youtube-archivar";
const STAGING = "staging";
const JOURNAL = "journal";
const TRASH = "trash";

export type Availability = { available: boolean; reason: string | null };

/**
 * Whether the folder exists and the server can write it, probed with a file it writes and removes. A missing folder
 * is created by setup only. A missing library during operation must stay untouched.
 */
export async function audiobooksAvailability(root: string): Promise<Availability> {
	try {
		if (!(await stat(root)).isDirectory()) return { available: false, reason: "not a folder" };
		const probe = join(root, `${WORK_FOLDER}-write-check-${randomUUID()}`);
		await writeFile(probe, "", { flag: "wx" });
		await rm(probe, { force: true });
		return { available: true, reason: null };
	} catch (error) {
		const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
		return { available: false, reason: code === "ENOENT" ? "missing" : code };
	}
}

/** The audiobooks folder is missing or not writable; downloads, edits and deletes wait for it. */
export class UnavailableError extends Error {
	override name = "UnavailableError";

	constructor(root: string, reason: string | null) {
		super(
			`The audiobooks folder ${root} is not available (${reason ?? "unknown"}): check that the media root is mounted and its audiobooks folder is writable.`,
		);
	}
}

/** Another book, or something else, already has the folder these details lead to, or one inside or around it. */
export class FolderTakenError extends Error {
	override name = "FolderTakenError";

	constructor(folder: string) {
		super(
			`The folder ${folder} already exists or overlaps another book's folder; change the details so this book gets its own folder.`,
		);
	}
}

/** A path below the root runs through a symbolic link; the server does not follow it. */
export class UnsafePathError extends Error {
	override name = "UnsafePathError";

	constructor(path: string) {
		super(`${path} runs through a symbolic link inside the audiobooks folder; replace it with a real folder.`);
	}
}

/** A path below root, by its text alone; refuses anything that would leave it, a second guard behind the sanitized names. */
export function insideRoot(root: string, ...parts: string[]): string {
	const base = resolve(root);
	const path = resolve(base, ...parts);
	const inside = relative(base, path);
	if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`path escapes ${base}`);
	return path;
}

function errorCode(error: unknown): string | null {
	return error instanceof Error && "code" in error ? String(error.code) : null;
}

/**
 * A path below root whose existing components are real folders and files, none a symbolic link. Components that do
 * not exist yet end the check: whatever creates them creates real ones.
 */
export async function safePath(root: string, ...parts: string[]): Promise<string> {
	const path = insideRoot(root, ...parts);
	const base = resolve(root);
	let current = base;
	for (const segment of relative(base, path).split(sep)) {
		current = join(current, segment);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(current);
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT" || code === "ENOTDIR") return path;
			throw error;
		}
		if (info.isSymbolicLink()) throw new UnsafePathError(relative(base, current));
	}
	return path;
}

/** Whether two book folders are the same, or one lies inside the other; case-insensitive, as SMB shares compare. */
export function foldersOverlap(a: string, b: string): boolean {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

async function exists(path: string) {
	return lstat(path).then(
		() => true,
		() => false,
	);
}

/**
 * The subfolders of the work folder, created when missing. The work folder itself is made only with the library's
 * identity (createLibrary): an empty folder left by a lost mount never gets one by accident.
 */
export async function workArea(root: string): Promise<void> {
	const base = await safePath(root, WORK_FOLDER);
	const info = await lstat(base).catch(() => null);
	if (!info?.isDirectory()) throw new UnavailableError(root, `${WORK_FOLDER} is missing`);
	await writeFile(join(base, ".ignore"), "", { flag: "wx" }).catch((error: unknown) => {
		if (errorCode(error) !== "EEXIST") throw error;
	});
	for (const folder of [STAGING, JOURNAL, TRASH]) await mkdirBelow(root, await safePath(root, WORK_FOLDER, folder));
}

const LIBRARY_MARKER = "library-id";

/** The library ID written in the folder, or null without one. */
export async function readLibraryMarker(root: string): Promise<string | null> {
	const text = await readFile(await safePath(root, WORK_FOLDER, LIBRARY_MARKER), "utf8").catch(() => null);
	return text?.trim() || null;
}

/** First initialization only: the work folder and the marker with the library's new ID. */
export async function createLibrary(root: string, libraryId: string): Promise<void> {
	await mkdirBelow(root, await safePath(root, WORK_FOLDER));
	await writeFile(await safePath(root, WORK_FOLDER, LIBRARY_MARKER), `${libraryId}\n`, { flag: "wx" });
	await workArea(root);
}

/**
 * Asked afresh before anything is moved or deleted: the root must be writable and carry the marker of the library
 * the database knows. An empty mount point is writable too, but has no marker (or another library's).
 */
export async function assertLibrary(root: string, libraryId: string): Promise<void> {
	const state = await audiobooksAvailability(root);
	if (!state.available) throw new UnavailableError(root, state.reason);
	if ((await readLibraryMarker(root)) !== libraryId) {
		throw new UnavailableError(root, `its ${WORK_FOLDER}/${LIBRARY_MARKER} is missing or names another library`);
	}
}

/** mkdir -p below the root, which must exist: a missing mount is never recreated as an empty folder. */
export async function mkdirBelow(root: string, path: string): Promise<void> {
	const info = await lstat(resolve(root)).catch(() => null);
	if (!info?.isDirectory()) throw new UnavailableError(root, "missing");
	await mkdir(path, { recursive: true });
}

/** The staging folder of one part of one book: a direct child of the staging area, "<book ID>-<video ID>". */
export async function workPath(root: string, bookId: number, videoId: string): Promise<string> {
	if (!VIDEO_ID.test(videoId)) throw new Error(`not a YouTube video ID: ${JSON.stringify(videoId)}`);
	if (!Number.isSafeInteger(bookId) || bookId < 1) throw new Error("not a book ID");
	const path = await safePath(root, WORK_FOLDER, STAGING, `${bookId}-${videoId}`);
	if (dirname(path) !== insideRoot(root, WORK_FOLDER, STAGING)) throw new Error("staging path is not a direct child");
	return path;
}

export async function removeWork(root: string, bookId: number, videoId: string): Promise<void> {
	await rm(await workPath(root, bookId, videoId), { recursive: true, force: true });
}

/** Every staged download of a book, for a book that is gone. */
export async function removeBookWork(root: string, bookId: number): Promise<void> {
	const staging = await safePath(root, WORK_FOLDER, STAGING);
	const names = await readdir(staging).catch(() => [] as string[]);
	for (const name of names) {
		const [owner, videoId] = name.split(/-(.*)/s);
		if (owner === String(bookId) && videoId) await removeWork(root, bookId, videoId);
	}
}

/** The staged downloads of a book whose video is no longer one of its parts (removed meanwhile). */
export async function removeStrayWork(root: string, bookId: number, parts: Iterable<string>): Promise<void> {
	const keep = new Set(parts);
	const staging = await safePath(root, WORK_FOLDER, STAGING);
	const names = await readdir(staging).catch(() => [] as string[]);
	for (const name of names) {
		const [owner, videoId] = name.split(/-(.*)/s);
		if (owner === String(bookId) && videoId && !keep.has(videoId)) await removeWork(root, bookId, videoId);
	}
}

/** Removes the folders above a moved or deleted book while they are empty, up to the root. */
async function pruneEmpty(root: string, folder: string): Promise<void> {
	const base = resolve(root);
	let current = resolve(folder);
	while (current !== base && current.startsWith(`${base}/`)) {
		try {
			await rmdir(current);
		} catch {
			return;
		}
		current = dirname(current);
	}
}

/** Replaces a small file in one rename, so Audiobookshelf never reads half of it. */
async function writeAtomic(path: string, content: string | Uint8Array): Promise<void> {
	const staged = join(dirname(path), `.${randomUUID()}.tmp`);
	await writeFile(staged, content);
	try {
		await rename(staged, path);
	} catch (error) {
		await rm(staged, { force: true });
		throw error;
	}
}

/** What audio work needs: remux, tags and cover conversion. Tests replace it; production runs ffmpeg and mutagen. */
export type AudioTools = Readonly<{
	remux(
		source: string,
		output: string,
		options: { chapters: readonly Chapter[]; language: string | null },
	): Promise<void>;
	writeTags(items: readonly { path: string; tags: M4aTags }[]): Promise<void>;
	/** Any image as JPEG, or null when the bytes are no image. */
	coverJpeg(bytes: Uint8Array): Promise<Uint8Array | null>;
}>;

export function audioTools({ python, env }: { python: TagPython; env?: ToolOptions["env"] }): AudioTools {
	return {
		remux: (source, output, { chapters, language }) =>
			remuxAudio(
				source,
				output,
				{
					chapters: chapters.map((chapter) => ({
						start_time: chapter.start,
						end_time: chapter.end,
						title: chapter.title,
					})),
					language: language ? short2long(language) : null,
				},
				{ env },
			),
		writeTags: (items) => writeM4aTags(python, items, env),
		coverJpeg: (bytes) => rgbJpeg(bytes, { env }),
	};
}

export type LayoutBook = BookNaming & {
	sourceKind: SourceKind;
	/** The library folder as stored: where the book is once published, reserved for it while it is unfinished. */
	folder: string;
	/** In the library; until then the book lives in the unfinished folder of the work area. */
	published: boolean;
	playlistId: string | null;
	description: string;
	language: string | null;
};

/**
 * Unfinished books, one folder per book ID inside the work area, which Audiobookshelf ignores: it imports a book as
 * soon as its first file appears and keeps that state, so a book enters the library only complete, in one rename.
 */
const UNFINISHED = "unfinished";

/** Where a book's files are now, relative to the root. */
export function locationOf(bookId: number, book: Pick<LayoutBook, "folder" | "published">): string {
	return book.published ? book.folder : `${WORK_FOLDER}/${UNFINISHED}/${bookId}`;
}

/** Every part downloaded or skipped as unavailable, at least one downloaded. */
export function allPartsHere(parts: readonly Pick<LayoutPart, "status">[]) {
	return (
		parts.some((part) => part.status === "ready") &&
		parts.every((part) => part.status === "ready" || part.status === "skipped_unavailable")
	);
}

/** Complete: all parts are here and an author is set. */
export function publishable(state: { book: Pick<LayoutBook, "author">; parts: readonly Pick<LayoutPart, "status">[] }) {
	return state.book.author !== null && allPartsHere(state.parts);
}

export type LayoutPart = {
	youtubeId: string;
	position: number;
	title: string | null;
	status: string;
};

/**
 * The tags of one part file. Nothing in them depends on how many parts the book has, so appending a part never
 * touches the files already there.
 */
export function tagsFor(book: LayoutBook, part: Pick<LayoutPart, "position" | "title">): M4aTags {
	return {
		title: book.sourceKind === "video" ? book.title : (part.title ?? `Part ${part.position}`),
		artist: book.author,
		albumArtist: book.author,
		album: book.title,
		composer: book.narrator,
		track: part.position,
		series: book.series,
		seriesPart: book.series ? book.volume : null,
		year: book.year === null ? null : String(book.year),
		language: book.language,
	};
}

/** The file name a part gets in this book with this many parts. */
export function fileNameOf(book: LayoutBook, part: LayoutPart, partCount: number): string {
	return partFileName(book, book.sourceKind, part, partCount);
}

/** The part files in a book folder by video ID: regular files whose name ends with "[<video ID>].m4a". */
export async function partFiles(root: string, folder: string): Promise<Map<string, string>> {
	const path = await safePath(root, folder);
	const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
	const files = new Map<string, string>();
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const id = entry.isFile() ? partFileId(entry.name) : null;
		if (id && !files.has(id)) files.set(id, entry.name);
	}
	return files;
}

const OPF_NAMESPACE = "http://www.idpf.org/2007/opf";
const DC_NAMESPACE = "http://purl.org/dc/elements/1.1/";
const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/** Text for XML 1.0: characters it cannot carry removed, the rest escaped. */
function xml(value: string, limit = 300): string {
	return value
		.slice(0, limit)
		.replace(
			// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 allows these three control characters.
			/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu,
			"",
		)
		.trim()
		.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

/**
 * metadata.opf (OPF 2.0) as Audiobookshelf reads it, ahead of audio tags (after Listenarr's builder): title, author
 * and narrator, year, language, plain-text description and series with its place. The identifier is the playlist or
 * the first video, under a "yta" scheme.
 */
export function buildMetadataOpf(book: LayoutBook, identifier: string): string {
	const fields = [
		`<dc:identifier id="yta" opf:scheme="yta">${xml(identifier, 64)}</dc:identifier>`,
		`<dc:title>${xml(book.title) || "Untitled"}</dc:title>`,
	];
	const add = (tag: string, value: string | null, limit?: number) => {
		const escaped = xml(value ?? "", limit);
		if (escaped) fields.push(`<dc:${tag}>${escaped}</dc:${tag.split(" ")[0]}>`);
	};
	add('creator opf:role="aut"', book.author);
	add('creator opf:role="nrt"', book.narrator);
	add("date", book.year === null ? null : String(book.year));
	add("language", book.language);
	// The whole description the API accepts (20 000 characters).
	add("description", book.description.replace(/\s+/gu, " "), 20_000);
	fields.push('<dc:contributor opf:role="bkp">Mediatheka</dc:contributor>');
	const series = book.series ? xml(book.series) : "";
	if (series) {
		fields.push(`<meta name="calibre:series" content="${series}"/>`);
		fields.push(`<meta name="calibre:series_index" content="${xml(book.volume ?? "", 48)}"/>`);
	}
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		`<package xmlns="${OPF_NAMESPACE}" version="2.0" unique-identifier="yta">`,
		`  <metadata xmlns:dc="${DC_NAMESPACE}" xmlns:opf="${OPF_NAMESPACE}">`,
		...fields.map((field) => `    ${field}`),
		"  </metadata>",
		"  <manifest/>",
		"  <spine/>",
		"</package>",
		"",
	].join("\n");
}

/**
 * metadata.opf and (when given) cover.jpg, each replaced only when its content changes. The OPF carries the
 * description and narrator, so desc.txt and reader.txt of earlier versions go.
 */
async function writeBookFiles(
	journal: Journal,
	folder: string,
	state: BookState,
	cover: Uint8Array | null,
): Promise<void> {
	const put = async (name: string, content: string | Uint8Array | null) => {
		const path = await safePath(journal.root, folder, name);
		if (content === null) {
			if (await exists(path)) await journal.discard(`${folder}/${name}`, `old/${name}`);
			return;
		}
		const wanted = Buffer.from(content);
		const current = await readFile(path).catch(() => null);
		if (!current?.equals(wanted)) await journal.replace(folder, name, (staged) => writeFile(staged, wanted));
	};
	const identifier = state.book.playlistId ?? state.parts[0]?.youtubeId ?? "";
	await put("metadata.opf", buildMetadataOpf(state.book, identifier));
	await put("desc.txt", null);
	await put("reader.txt", null);
	if (cover) await put("cover.jpg", cover);
}

const OP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const journalSchema = z.object({
	id: z.string().regex(OP_ID),
	bookId: z.number(),
	// Renames relative to the root, in the order they were (or were about to be) made.
	steps: z.array(z.object({ from: z.string(), to: z.string() })),
});
type JournalRecord = z.infer<typeof journalSchema>;

function journalName(bookId: number, opId: string): string {
	if (!OP_ID.test(opId)) throw new Error("not an operation ID");
	return `${bookId}-${opId}.json`;
}

/** The operation's trash: what it replaced or deleted, and its tag copies; deleted when the journal is settled. */
const trashOf = (opId: string) => `${WORK_FOLDER}/${TRASH}/${opId}`;

/**
 * An operation's journal, written before each rename it lists. Nothing is overwritten or written in place: a file
 * being replaced moves into the trash and its successor is renamed in, so undoing any step is a rename and never
 * needs free space.
 */
class Journal {
	private readonly record: JournalRecord;
	readonly root: string;
	private readonly path: string;

	private constructor(root: string, path: string, bookId: number, opId: string) {
		this.root = root;
		this.path = path;
		this.record = { id: opId, bookId, steps: [] };
	}

	static async open(root: string, bookId: number, opId: string): Promise<Journal> {
		await workArea(root);
		const journal = new Journal(
			root,
			await safePath(root, WORK_FOLDER, JOURNAL, journalName(bookId, opId)),
			bookId,
			opId,
		);
		await journal.save();
		return journal;
	}

	private save() {
		return writeAtomic(this.path, JSON.stringify(this.record));
	}

	/** Renames from to to, both relative to the root; whatever is at to goes to the trash first, never overwritten. */
	async move(from: string, to: string): Promise<void> {
		if (await exists(await safePath(this.root, to))) await this.discard(to, `displaced-${this.record.steps.length}`);
		this.record.steps.push({ from, to });
		await this.save();
		const target = await safePath(this.root, to);
		await mkdirBelow(this.root, dirname(target));
		await rename(await safePath(this.root, from), target);
	}

	/** Moves a file or folder into the operation's trash, deleted once the operation committed. */
	discard(from: string, name: string): Promise<void> {
		return this.move(from, `${trashOf(this.record.id)}/${name}`);
	}

	/**
	 * Replaces folder/name with a file that write produces in the trash: the current file moves into the trash, then
	 * the new one takes its name, so a reader keeps the inode it opened and an undo is two renames back.
	 */
	async replace(folder: string, name: string, write: (staged: string) => Promise<void>): Promise<void> {
		const trash = trashOf(this.record.id);
		const staged = await safePath(this.root, trash, "new", name);
		await mkdirBelow(this.root, dirname(staged));
		await write(staged);
		if (await exists(await safePath(this.root, folder, name))) {
			await this.move(`${folder}/${name}`, `${trash}/old/${name}`);
		}
		await this.move(`${trash}/new/${name}`, `${folder}/${name}`);
	}
}

/** Paths outside the work folder, whose emptied parents are pruned. */
function inLibrary(path: string): boolean {
	return path !== WORK_FOLDER && !path.startsWith(`${WORK_FOLDER}/`);
}

export type BookState = { book: LayoutBook; parts: readonly LayoutPart[] };

/**
 * Brings a book's files from one state to the next in one operation: moves the folder when author, series, volume,
 * year, title or narrator changed, renames part files whose number or title changed, moves a freshly downloaded part
 * in (tagged first; its earlier file goes to the trash), and retags only the parts whose tags differ between the two
 * states. metadata.opf and cover.jpg follow. An unfinished book that the new state completes moves from the work
 * area into the library in one rename. The caller stores the returned folder, published flag and opId as disk_op
 * in the same transaction; bookOperation settles the journal after it.
 */
export async function changeBook(
	root: string,
	tools: AudioTools,
	opId: string,
	{
		bookId,
		before,
		after,
		publish = null,
		cover = null,
		mayPublish = true,
	}: {
		bookId: number;
		/** The state on disk now (as last committed); before.book.folder is where the book is. */
		before: BookState;
		/** The state to apply; a published part is ready in it, and a part missing from it loses its file. */
		after: BookState;
		publish?: { youtubeId: string; staged: string } | null;
		cover?: Uint8Array | null;
		/** False while a download run is still going: the book enters the library at its end, cover included. */
		mayPublish?: boolean;
	},
): Promise<{ folder: string; published: boolean }> {
	const folder = bookFolder(after.book);
	const published = before.book.published || (mayPublish && publishable(after));
	const current = locationOf(bookId, before.book);
	const target = locationOf(bookId, { folder, published });
	const sameFolder = target.toLowerCase() === current.toLowerCase();
	// A book cannot move into its own folder or around it: refuse instead of nesting it.
	if (!sameFolder && foldersOverlap(target, current)) throw new FolderTakenError(target);
	const targetPath = await safePath(root, target);
	const currentPath = await safePath(root, current);
	const present = await exists(currentPath);
	// An unfinished book keeps its library folder reserved: a new one must be free on disk too, as at creation, or
	// publishing would fail later.
	if (!published && folder !== before.book.folder && (await exists(await safePath(root, folder)))) {
		throw new FolderTakenError(folder);
	}
	if (target !== current) {
		const [from, to] = await Promise.all([lstat(currentPath).catch(() => null), lstat(targetPath).catch(() => null)]);
		// The same folder under another case (a case-insensitive filesystem) may be renamed; anything else is taken.
		if (to && !(from && to.ino === from.ino && to.dev === from.dev)) throw new FolderTakenError(target);
	}
	// Always journalled, even with no rename: a change that does not commit gets its tags and text files rewritten
	// from the database when settled.
	const journal = await Journal.open(root, bookId, opId);
	// Every write happens where the book is now; moving the folder is the last step, so a book entering the library
	// (or moving within it) arrives complete, with its new names, tags, cover and metadata.opf.
	const work = present ? current : target;
	const files = await partFiles(root, work);
	const count = after.parts.length;
	const oldTags = new Map(before.parts.map((part) => [part.youtubeId, JSON.stringify(tagsFor(before.book, part))]));
	const retags: { name: string; tags: M4aTags }[] = [];
	const kept = new Set(after.parts.map((part) => part.youtubeId));
	for (const part of before.parts) {
		const name = files.get(part.youtubeId);
		// A removed part's recording goes to the trash, deleted once the change commits.
		if (name && !kept.has(part.youtubeId)) await journal.discard(`${work}/${name}`, `removed-${part.youtubeId}.m4a`);
	}
	for (const part of after.parts) {
		const name = files.get(part.youtubeId);
		if (part.status !== "ready" || !name || part.youtubeId === publish?.youtubeId) continue;
		const wanted = fileNameOf(after.book, part, count);
		// Names end with the video ID, so a new name can never be another part's current one.
		if (name !== wanted) await journal.move(`${work}/${name}`, `${work}/${wanted}`);
		const tags = tagsFor(after.book, part);
		if (oldTags.get(part.youtubeId) !== JSON.stringify(tags)) retags.push({ name: wanted, tags });
	}
	if (publish) {
		const part = after.parts.find((candidate) => candidate.youtubeId === publish.youtubeId);
		if (!part) throw new Error("the published part is not in the book");
		const staged = relative(resolve(root), await safePath(root, relative(resolve(root), publish.staged)));
		if (!staged.startsWith(`${WORK_FOLDER}/${STAGING}/`)) {
			throw new Error("a published part comes from the staging folder");
		}
		await tools.writeTags([{ path: await safePath(root, staged), tags: tagsFor(after.book, part) }]);
		// The earlier download stays recoverable in the trash until the new one is committed.
		const previous = files.get(part.youtubeId);
		if (previous) await journal.discard(`${work}/${previous}`, `previous-${part.youtubeId}.m4a`);
		await journal.move(staged, `${work}/${fileNameOf(after.book, part, count)}`);
	}
	if (await exists(await safePath(root, work))) {
		// One copy at a time: the free space needed is one part, and undoing never needs any.
		for (const item of retags) {
			const original = await safePath(root, work, item.name);
			await journal.replace(work, item.name, async (staged) => {
				await copyFile(original, staged);
				await tools.writeTags([{ path: staged, tags: item.tags }]);
			});
		}
		await writeBookFiles(journal, work, after, cover);
	}
	if (present && target !== current) await journal.move(current, target);
	return { folder, published };
}

/** Moves a book folder into the operation's trash; it is deleted once the book's records are gone for good. */
export async function trashBook(root: string, opId: string, bookId: number, folder: string): Promise<void> {
	// A book folder is at least "<Author>/<Title>"; anything shorter would be a whole author or the root.
	if (folder.split("/").filter(Boolean).length < 2) throw new Error(`refusing to delete ${folder}`);
	// The caller verified the library (bookOperation), so a missing folder is really gone.
	if (!(await exists(await safePath(root, folder)))) return;
	const journal = await Journal.open(root, bookId, opId);
	await journal.discard(folder, "book");
}

export type LibraryUpdate = { type: "add"; path: string } | { type: "rename"; path: string; oldPath: string };

/** Every regular file at or below a path, relative to the root. */
async function filesBelow(root: string, path: string): Promise<string[]> {
	const info = await lstat(await safePath(root, path)).catch(() => null);
	if (info?.isFile()) return [path];
	if (!info?.isDirectory()) return [];
	const entries = await readdir(await safePath(root, path), { withFileTypes: true });
	const nested = await Promise.all(entries.map((entry) => filesBelow(root, `${path}/${entry.name}`)));
	return nested.flat();
}

/**
 * What a committed, not yet settled operation changed in the library, for Audiobookshelf: each library file it
 * touched, traced back through the journal to where it was before (a rename) or to the work area (new content,
 * an "add"). Removing something from the library has no watcher event, so it asks for a scan.
 */
export async function journalChanges(
	root: string,
	bookId: number,
	opId: string,
): Promise<{ updates: LibraryUpdate[]; scan: boolean }> {
	const path = await safePath(root, WORK_FOLDER, JOURNAL, journalName(bookId, opId));
	const text = await readFile(path, "utf8").catch(() => null);
	if (!text) return { updates: [], scan: false };
	const { steps } = journalSchema.parse(JSON.parse(text));
	const finals = new Set<string>();
	for (const step of steps) {
		if (inLibrary(step.to)) for (const found of await filesBelow(root, step.to)) finals.add(found);
	}
	const updates: LibraryUpdate[] = [];
	for (const final of [...finals].sort()) {
		let origin = final;
		let created = false;
		let replaced = false;
		for (const [index, step] of [...steps.entries()].reverse()) {
			if (origin !== step.to && !origin.startsWith(`${step.to}/`)) continue;
			if (inLibrary(step.from)) {
				origin = `${step.from}${origin.slice(step.to.length)}`;
				continue;
			}
			// From the work area: new content for a file an earlier step moved aside (a replacement), or a new file.
			if (steps.slice(0, index).some((earlier) => earlier.from === origin && !inLibrary(earlier.to))) {
				replaced = true;
				continue;
			}
			created = true;
			break;
		}
		if (created) {
			updates.push({ type: "add", path: final });
			continue;
		}
		if (origin !== final) updates.push({ type: "rename", path: final, oldPath: origin });
		if (replaced) updates.push({ type: "add", path: final });
	}
	// Taken out of the library and nothing put back in its place: a deletion.
	const scan = steps.some(
		(step, index) =>
			inLibrary(step.from) && !inLibrary(step.to) && !steps.slice(index + 1).some((later) => later.to === step.from),
	);
	return { updates, scan };
}

/** The book IDs with an unsettled journal, for the sweep at start. */
export async function pendingBooks(root: string): Promise<number[]> {
	const names = await readdir(await safePath(root, WORK_FOLDER, JOURNAL)).catch(() => [] as string[]);
	return [...new Set(names.flatMap((name) => /^(\d+)-.+\.json$/.exec(name)?.[1] ?? []).map(Number))];
}

/**
 * Settles every journal of a book, under its lock: a committed operation (its ID is the book's disk_op, or the book
 * is gone) loses its trash; any other is undone by renaming each step back in reverse, which restores every file it
 * replaced and needs no free space. Each undo step checks the disk first, so settling again after a stop is safe.
 */
export async function settleBook(
	root: string,
	bookId: number,
	current: { diskOp: string | null } | null,
): Promise<void> {
	const folder = await safePath(root, WORK_FOLDER, JOURNAL).catch(() => null);
	if (!folder) return;
	const names = await readdir(folder).catch(() => [] as string[]);
	for (const name of names.filter((entry) => entry.startsWith(`${bookId}-`) && entry.endsWith(".json")).sort()) {
		const path = await safePath(root, WORK_FOLDER, JOURNAL, name);
		const journal = journalSchema.parse(JSON.parse(await readFile(path, "utf8")));
		if (current === null || current.diskOp === journal.id) {
			for (const step of journal.steps) {
				if (inLibrary(step.from)) await pruneEmpty(root, dirname(await safePath(root, step.from)));
			}
		} else {
			for (const step of [...journal.steps].reverse()) {
				const from = await safePath(root, step.from);
				const to = await safePath(root, step.to);
				if (!(await exists(to)) || (await exists(from))) continue;
				await mkdirBelow(root, dirname(from));
				await rename(to, from);
				if (inLibrary(step.to)) await pruneEmpty(root, dirname(to));
			}
		}
		await rm(await safePath(root, trashOf(journal.id)), { recursive: true, force: true });
		await rm(path, { force: true });
	}
}

/** A regular file reached without symbolic links, or null. */
export async function regularFile(root: string, ...parts: string[]) {
	const path = await safePath(root, ...parts);
	const info = await lstat(path).catch(() => null);
	return info?.isFile() ? { path, info } : null;
}
