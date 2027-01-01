// The Audiobookshelf book layout (https://www.audiobookshelf.org/docs/documentation/libraries/book-library/directory-structure):
// <Author>/[<Series>/][Vol <n> - ][<Year> - ]<Title>[ {<Narrator>}]/ with one "<NN> - <part title> [<video ID>].m4a"
// per part, or "<Title> [<video ID>].m4a" for a book of one video. Every segment is sanitized here and nowhere else.
//
// The YouTube video ID is a part's identity: it ends every part file name, so a file names its video whatever the
// database says at the moment. Audiobookshelf orders the parts by the leading number and the track tag.

export type SourceKind = "video" | "playlist" | "list";

export type BookNaming = Readonly<{
	title: string;
	author: string | null;
	narrator: string | null;
	series: string | null;
	volume: string | null;
	year: number | null;
}>;

export const UNKNOWN_AUTHOR = "Unknown author";
const UNTITLED = "Untitled";

// Most filesystems allow 255 bytes per name; this leaves room for the number prefix, the narrator and ".m4a".
const SEGMENT_BYTES = 180;
const NAME_BYTES = 240;
const FILE_TITLE_BYTES = 200;

// Windows reserves these names in any case, with or without an extension; SMB shares of the folder refuse them.
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

function truncateBytes(text: string, max: number): string {
	const encoder = new TextEncoder();
	if (encoder.encode(text).length <= max) return text;
	let out = "";
	let size = 0;
	// By code point, so no character is cut in half.
	for (const char of text) {
		const bytes = encoder.encode(char).length;
		if (size + bytes > max) break;
		out += char;
		size += bytes;
	}
	return out;
}

/**
 * One path segment from free text: NFC, no control characters, no path or shell-hostile characters (slashes and
 * pipes become hyphens, the rest go), braces as parentheses so Audiobookshelf does not read them as a narrator, single
 * spaces, no leading dots (hidden files) and no trailing dots or spaces (Windows and SMB), at most maxBytes of UTF-8.
 * The fallback stands in for a segment that ends up empty.
 */
export function sanitizeSegment(value: string | null | undefined, fallback: string, maxBytes = SEGMENT_BYTES): string {
	const clean = (text: string) =>
		text
			.replace(/^[.\s]+/, "")
			.replace(/[.\s]+$/, "")
			.trim();
	let text = (value ?? "")
		.normalize("NFC")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/[/\\|]/g, "-")
		.replace(/[:*?"<>]/g, "")
		.replace(/\{/g, "(")
		.replace(/\}/g, ")")
		.replace(/\s+/g, " ");
	text = clean(truncateBytes(clean(text), maxBytes));
	// Punctuation alone ("-" from "../..") names nothing a listener could find.
	if (!/[\p{L}\p{N}]/u.test(text)) return fallback;
	return RESERVED.test(text) ? `${text}_` : text;
}

/** The book folder relative to the audiobooks root, as "/"-joined segments. */
export function bookFolder(book: BookNaming): string {
	const author = sanitizeSegment(book.author, UNKNOWN_AUTHOR);
	const series = book.series ? sanitizeSegment(book.series, "") : "";
	// Audiobookshelf reads "Vol <n> - " as the place in the series; without a series it would mean nothing.
	const volume = series && book.volume ? sanitizeSegment(book.volume, "", 16) : "";
	const prefix = `${volume ? `Vol ${volume} - ` : ""}${book.year !== null ? `${book.year} - ` : ""}`;
	const narrator = book.narrator ? sanitizeSegment(book.narrator, "", 60) : "";
	const suffix = narrator ? ` {${narrator}}` : "";
	// The title gives way, so the whole name stays within NAME_BYTES.
	const budget = NAME_BYTES - new TextEncoder().encode(prefix + suffix).length;
	const name = `${prefix}${sanitizeSegment(book.title, UNTITLED, budget)}${suffix}`;
	return [author, ...(series ? [series] : []), name].join("/");
}

/**
 * Zero padding of part numbers. A playlist pads to at least three digits and a list of videos to at least two, so
 * numbers of parts already on disk stay the same while new parts are appended; only past 999 (or 99) parts does
 * the width grow, and then every file is renamed once to the new width.
 */
export function numberWidth(kind: SourceKind, partCount: number): number {
	const minimum = kind === "playlist" ? 3 : kind === "list" ? 2 : 1;
	return Math.max(minimum, String(partCount).length);
}

const PART_FILE = /\[([A-Za-z0-9_-]{11})\]\.m4a$/;

/** The video ID a part file name ends with, or null for any other file. */
export function partFileId(name: string): string | null {
	return PART_FILE.exec(name)?.[1] ?? null;
}

/** A part file name without its video ID, for a listener's own copy. */
export const withoutPartId = (name: string) => name.replace(/ \[[A-Za-z0-9_-]{11}\]\.m4a$/, ".m4a");

/** The title as a file or folder name. */
export const titleName = (title: string) => sanitizeSegment(title, UNTITLED, FILE_TITLE_BYTES);

/**
 * The file of one part: "<NN> - <title> [<video ID>].m4a", or "<Book title> [<video ID>].m4a" for a book of one
 * video. A list or playlist of one part is numbered too, so appending to it renames nothing.
 */
export function partFileName(
	book: Pick<BookNaming, "title">,
	kind: SourceKind,
	part: { position: number; title: string | null; youtubeId: string },
	partCount: number,
): string {
	const id = ` [${part.youtubeId}].m4a`;
	if (kind === "video") return `${sanitizeSegment(book.title, UNTITLED, FILE_TITLE_BYTES)}${id}`;
	const number = String(part.position).padStart(numberWidth(kind, partCount), "0");
	return `${number} - ${sanitizeSegment(part.title, `Part ${part.position}`, FILE_TITLE_BYTES)}${id}`;
}
