// Proposed book details from what YouTube shows: the video or playlist title, its channel and its description.
// Heuristics only; the user checks the proposal before adding, and a book without an author needs details.

export type Details = {
	title: string;
	author: string | null;
	narrator: string | null;
	series: string | null;
	volume: string | null;
	year: number | null;
	language: string | null;
	description: string;
};

export type DetailSource = Readonly<{
	kind: "video" | "playlist";
	title: string;
	channel: string | null;
	description: string | null;
	/** yt-dlp's language of a video, such as "en-US". */
	language?: string | null;
	/** Titles of the parts, which tell the language of a playlist. */
	partTitles?: readonly (string | null)[];
}>;

const DESCRIPTION_LIMIT = 20_000;

// Words that mark a separated piece of a title as packaging, not title or author.
const NOISE =
	/\b(audio ?books?|hörbuch|hörbücher|hörspiel\w*|unabridged|ungekürzt|komplett\w*|subtitles?|read-along|immersive reading|podcast|edition|full audio|complete novel)\b|^in order$/i;
// A packaging word at the end of the title itself ("… Audiobook").
const TRAILING_NOISE = /\s+(audio ?book|hörbuch|podcast)$/i;
const YEAR = /[([{]\s*((?:1[5-9]|20)\d\d)\s*[)\]}]/;
const PART_OF = /\b(?:part|teil)\s+\d+\s*(?:\/|of|von)\s*\d+\b/i;
const NARRATOR = /\b(?:read|narrated|performed)\s+by:?\s+|\bgelesen(?:\s+und\s+\w+)?\s+von\s+|\bsprecher(?:in)?:\s*/giu;
const SERIES_VOLUME = /^(.+?),?\s+(?:book|band|volume|vol\.?|teil|#)\s*(\d+(?:\.\d+)?)$/i;
const NUMBERED_PREFIX = /^(?:campaign|season|staffel|book|band|volume|vol\.?|part|teil)\s+(\d+(?:\.\d+)?)$/i;
const SERIES_KIND = /^(?:an?|the)\s+(.+?)\s+(?:novel|story|mystery|adventure|tale)$/i;
const SEPARATOR = /\s+[|/–—-]\s+/;

// Tokens that never belong to a person's name.
const NOT_NAME = new Set([
	"a",
	"an",
	"the",
	"of",
	"and",
	"story",
	"stories",
	"novel",
	"tale",
	"tales",
	"book",
	"books",
	"part",
	"episode",
	"chapter",
	"audio",
	"audiobook",
	"audiobooks",
	"library",
	"podcast",
	"collection",
	"complete",
	"edition",
	"hörbuch",
	"hörbücher",
	"hörspiel",
	"stream",
	"channel",
	"official",
]);
const PARTICLES = new Set(["von", "van", "de", "der", "den", "da", "di", "du", "le", "la", "del", "dos", "ter"]);
const SMALL_WORDS = new Set(["a", "an", "and", "at", "by", "for", "from", "in", "of", "on", "or", "the", "to", "with"]);
// Credits a "by" names that are not the author.
const NOT_AUTHOR_BEFORE =
	/(read|narrated|performed|production|produced|music|visuals|summary|translated|translation|edited|art|cover|uploaded|übersetzt|übersetzung|gelesen|produziert|drehbuch)\W*$/i;

const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();

/** A title written in capitals as a title: "GAV AND BOB" → "Gav and Bob". Mixed case stays as written. */
function titleCase(text: string): string {
	if (/\p{Ll}/u.test(text) || !/\p{Lu}.*\p{Lu}/u.test(text)) return text;
	return text
		.split(" ")
		.map((word, index) => (index > 0 && SMALL_WORDS.has(word.toLowerCase()) ? word.toLowerCase() : capitalize(word)))
		.join(" ");
}

/** Names in capitals get their usual case: "Alexandre DUMAS" → "Alexandre Dumas"; initials stay. */
function nameCase(name: string): string {
	return name
		.split(" ")
		.map((word) => (/^\p{Lu}{2,}$/u.test(word) ? capitalize(word) : word))
		.join(" ");
}

function isNameToken(token: string): boolean {
	return /^\p{Lu}\.(?:\p{Lu}\.)*$/u.test(token) || /^\p{Lu}[\p{L}'-]*\p{L}$/u.test(token);
}

/** Whether text reads as a person's name: two to five capitalized words or initials, nothing else. */
export function isPersonName(text: string): boolean {
	const tokens = nameCase(text.trim()).split(/\s+/);
	if (tokens.length < 2 || tokens.length > 5) return false;
	return tokens.every((token, index) => {
		const lower = token.toLowerCase();
		if (NOT_NAME.has(lower) || /\d/.test(token) || /['’]s$/.test(token)) return false;
		if (index > 0 && index < tokens.length - 1 && PARTICLES.has(lower)) return true;
		return isNameToken(token);
	});
}

/** The longest name at the start of words: name tokens until a lowercase word or punctuation ends it. */
function readName(words: readonly string[]): string | null {
	const name: string[] = [];
	for (const raw of words) {
		const word = raw.replace(/^[("'“]+/, "");
		const bare = word.replace(/[),;:!?"'”]+$/, "");
		// A trailing full stop ends a word but belongs to an initial.
		const token = /^\p{Lu}\.$/u.test(bare) ? bare : bare.replace(/\.$/, "");
		if (!token || !(isNameToken(nameCase(token)) || (name.length > 0 && PARTICLES.has(token.toLowerCase())))) break;
		name.push(token);
		if (token !== bare || bare !== word) break;
		if (name.length === 5) break;
	}
	while (name.length > 0 && PARTICLES.has((name.at(-1) ?? "").toLowerCase())) name.pop();
	const text = nameCase(name.join(" "));
	return isPersonName(text) ? text : null;
}

/** The first name after a cue, skipping up to three words such as "the American author,". */
function nameAfter(text: string, cue: RegExp, skipBefore?: RegExp): string | null {
	for (const match of text.matchAll(cue)) {
		const at = match.index ?? 0;
		if (skipBefore?.test(text.slice(Math.max(0, at - 40), at))) continue;
		// A name never runs over a line break.
		const words = (text.slice(at + match[0].length).split("\n")[0] ?? "").split(/\s+/).filter(Boolean).slice(0, 9);
		for (let skip = 0; skip <= 3; skip += 1) {
			const name = readName(words.slice(skip));
			if (name) return name;
		}
	}
	return null;
}

function narratorIn(text: string): string | null {
	return nameAfter(text, new RegExp(NARRATOR.source, NARRATOR.flags));
}

function authorFrom(text: string): string | null {
	return nameAfter(text, /\b(?:by|von)\s+|\b(?:author|autor|autorin):\s*/giu, NOT_AUTHOR_BEFORE); // codespell:ignore autor
}

function unquote(text: string): string {
	return text.replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").trim();
}

function firstUpper(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** de or en from common words; null when neither clearly wins. */
function guessLanguage(texts: readonly string[]): string | null {
	const text = ` ${texts.join(" ").toLowerCase()} `;
	const count = (pattern: RegExp) => (text.match(pattern) ?? []).length;
	const german = count(
		/\b(der|die|das|und|nicht|mit|ein|eine|von|zum|hörbuch|hörspiel|ungekürzt|teil|folge)\b|[äöüß]/g,
	);
	const english = count(/\b(the|and|of|by|with|audiobook|read|part|episode)\b/g);
	if (german > english) return "de";
	if (english > german) return "en";
	return null;
}

type Pieces = { title: string; author: string | null; series: string | null; volume: string | null };

/** The title and what its separated pieces say about author and series. */
function readTitle(raw: string): Pieces & { narrator: string | null; year: number | null } {
	let text = raw.normalize("NFC").replace(/\s+/g, " ").trim();
	let year: number | null = null;
	const yearMatch = YEAR.exec(text);
	if (yearMatch?.[1]) {
		year = Number(yearMatch[1]);
		text = text.replace(yearMatch[0], " ");
	}
	text = text.replace(PART_OF, " ");
	let series: string | null = null;
	let volume: string | null = null;
	// Brackets carry series and volume or packaging; neither belongs to the title.
	text = text.replace(
		/\(([^()]*)\)|\[([^[\]]*)\]/g,
		(_match, round: string | undefined, square: string | undefined) => {
			for (const piece of (round ?? square ?? "").split(/\s+--\s+|\s+[|–—-]\s+/)) {
				const found = SERIES_VOLUME.exec(piece.trim());
				if (found?.[1] && found[2] && !series) {
					series = found[1].trim();
					volume = found[2];
				}
			}
			return " ";
		},
	);
	text = text.replace(/\s+/g, " ").trim();
	let narrator: string | null = null;
	const segments: string[] = [];
	for (let segment of text.split(SEPARATOR)) {
		const named = narratorIn(segment);
		if (named) {
			narrator ??= named;
			// "Title by Author, read by Narrator" in one piece: what comes before the cue is still title.
			const cue = new RegExp(NARRATOR.source, NARRATOR.flags.replace("g", "")).exec(segment);
			const before = segment.slice(0, cue?.index ?? 0).replace(/[\s,;]+$/, "");
			if (!before.trim()) continue;
			segment = before;
		}
		if (NOISE.test(segment.trim())) continue;
		const piece = segment.trim().replace(TRAILING_NOISE, "").trim();
		if (!piece) continue;
		segments.push(piece);
	}
	const quoted = segments.find((segment) => /^["“'‘].+["”'’]$/.test(segment));
	let title = quoted ?? segments[0] ?? text;
	let author: string | null = null;
	if (!quoted && segments.length >= 2) {
		const [first = "", second = ""] = segments;
		if (isPersonName(first) && !isPersonName(second)) {
			author = nameCase(first);
			title = second;
		} else if (isPersonName(second) && !isPersonName(first)) {
			author = nameCase(second);
		}
	}
	if (!quoted) {
		const by = /^(.+?)\s+by\s+(.+)$/i.exec(title);
		const colon = /^(.+?):\s+(.+)$/.exec(title);
		if (by?.[1] && by[2] && isPersonName(by[2])) {
			title = by[1];
			author ??= nameCase(by[2]);
		} else if (colon?.[1] && colon[2]) {
			const [, left, right] = colon;
			const seriesOf = SERIES_KIND.exec(left);
			const numbered = NUMBERED_PREFIX.exec(left);
			if (isPersonName(left)) {
				author ??= nameCase(left);
				title = right;
			} else if (seriesOf?.[1]) {
				series ??= seriesOf[1];
				title = right;
			} else if (numbered?.[1]) {
				volume ??= numbered[1];
				title = right;
			} else if (NOISE.test(right)) {
				title = left;
			}
		}
	}
	title = firstUpper(titleCase(unquote(title.replace(TRAILING_NOISE, "").trim())));
	return { title, author, series, volume, narrator, year };
}

/**
 * The details proposed for a book. The author comes from the title, else from a "by …" in the description, else
 * from the channel: always for a playlist, for a video only when the channel reads as a person's name.
 */
export function proposeDetails(source: DetailSource): Details {
	const description = (source.description ?? "").replace(/\r\n?/g, "\n").trim();
	const read = readTitle(source.title);
	const channel = source.channel?.trim() || null;
	let author = read.author ?? authorFrom(description);
	if (!author && channel && (source.kind === "playlist" || isPersonName(channel))) author = channel;
	let year = read.year;
	if (year === null) {
		const found = YEAR.exec(description.split("\n")[0] ?? "");
		if (found?.[1]) year = Number(found[1]);
	}
	const language =
		source.language?.split(/[-_]/)[0]?.toLowerCase() ||
		guessLanguage([source.title, description.slice(0, 2000), ...(source.partTitles ?? []).filter((t) => t !== null)]);
	return {
		title: read.title || "Untitled",
		author,
		narrator: read.narrator ?? narratorIn(description),
		series: read.series,
		volume: read.volume,
		year,
		language,
		description: description.slice(0, DESCRIPTION_LIMIT),
	};
}

const EPISODE = /(?:#|\bep(?:isode)?\.?\s*|\bfolge\s+|\bteil\s+|\bpart\s+|\/e)(\d+)/i;

function episodeNumber(title: string | null): number | null {
	if (!title) return null;
	const found = EPISODE.exec(title) ?? /^(\d+)\b/.exec(title.trim());
	return found?.[1] ? Number(found[1]) : null;
}

/** "reversed" when a playlist's episode numbers fall from its first to its last available entry (newest first). */
export function guessPartOrder(titles: readonly (string | null)[]): "playlist" | "reversed" {
	const numbers = titles.map(episodeNumber).filter((value): value is number => value !== null);
	const first = numbers[0];
	const last = numbers.at(-1);
	return first !== undefined && last !== undefined && first > last ? "reversed" : "playlist";
}
