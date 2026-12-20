import { lstat, readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { length } from "../../shared/lib/python.ts";
import { pyRound } from "../../shared/media-tools/image.ts";
import { ytdlpSessionOf } from "../../shared/sources/index.ts";
import { mediaFile } from "../../shared/storage/storage.ts";
import { YtDlpAbortError } from "../../shared/ytdlp/errors.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { publishNew } from "./archive.ts";

// django:video/src/subtitle.py as a download uses it: choose the configured tracks, fetch them through yt-dlp,
// publish each as a <video>.<lang>.vtt sidecar that is never replaced, and optionally index their cues.

export type Track = { ext: string; lang: string; media_url: string; name: string; source: string; url: string | null };
export type Cue = { start: string; end: string; text: string; idx: number };

export type SubtitleSettings = {
	subtitle: string | null;
	subtitle_source: "user" | "auto" | null;
	subtitle_index: boolean;
};

/** The video as the subtitle code reads it: its document and the yt-dlp metadata of the download. */
export type SubtitleVideo = {
	youtubeId: string;
	mediaUrl: string;
	title: string;
	channel: { channel_id: string; channel_name: string };
	existing: Track[];
	meta: Record<string, unknown>;
};

export type SubtitleDeps = Readonly<{
	database: Database;
	ytdlp: Pick<YtDlp, "fetchText">;
	mediaDir: string;
	settings: SubtitleSettings;
	randSleep: () => Promise<void>;
	now?: () => number;
}>;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** html.unescape for numeric references and the common named ones. */
export function unescapeHtml(text: string): string {
	return text.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z]+);?/g, (match, ref: string) => {
		if (ref.startsWith("#")) {
			const code =
				ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
			if (code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return "\ufffd";
			return String.fromCodePoint(code);
		}
		return NAMED[ref] ?? match;
	});
}

/** _timestamp_seconds */
export function timestampSeconds(value: unknown): number {
	let seconds: number;
	if (typeof value === "string" && value.includes(":")) {
		const parts = value.split(":");
		if (parts.length !== 3) throw new RangeError("invalid subtitle timestamp");
		seconds = Number.parseInt(parts[0] ?? "", 10) * 3600 + Number.parseInt(parts[1] ?? "", 10) * 60 + Number(parts[2]);
	} else seconds = Number(value);
	if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError("invalid subtitle timestamp");
	return seconds;
}

/** _ms_conv */
export function msConv(ms: number): string {
	const rounded = pyRound(ms);
	const pad = (value: number, size = 2) => String(value).padStart(size, "0");
	return `${pad(Math.floor(rounded / 3_600_000) % 24)}:${pad(Math.floor(rounded / 60_000) % 60)}:${pad(Math.floor(rounded / 1000) % 60)}.${pad(rounded % 1000, 3)}`;
}

const VTT_TIMESTAMP = "(?:[0-9]{2,9}:)?[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}";
const VTT_TIMING = new RegExp(`^(${VTT_TIMESTAMP})[ \\t]+-->[ \\t]+(${VTT_TIMESTAMP})(?:[ \\t].*)?$`);

export class SubtitleParser {
	cues: Cue[] = [];
	readonly lang: string;
	readonly source: string;
	constructor(lang: string, source: string) {
		this.lang = lang;
		this.source = source;
	}

	/** from_vtt: native and saved WebVTT. */
	static fromVtt(input: string, lang: string, source: string): SubtitleParser {
		const parser = new SubtitleParser(lang, source);
		const text = input
			.replace(/^\ufeff/, "")
			.replaceAll("\r\n", "\n")
			.replaceAll("\r", "\n");
		const firstLine = text.split("\n", 1)[0] ?? "";
		if (!/^WEBVTT(?:[ \t].*)?$/.test(firstLine)) return parser;
		const [, ...blocks] = text.split(/\n[ \t]*\n+/);
		for (const block of blocks) {
			const cue = SubtitleParser.vttCue(block, parser.cues.length + 1);
			if (cue) parser.cues.push(cue);
		}
		return parser;
	}

	private static vttCue(block: string, index: number): Cue | null {
		const split = (value: string): [string, string] => {
			const at = value.indexOf("\n");
			return at === -1 ? [value, ""] : [value.slice(0, at), value.slice(at + 1)];
		};
		let [timing, payload] = split(block);
		if (/^(?:NOTE(?:[ \t]|$)|(?:STYLE|REGION)$)/.test(timing)) return null;
		if (!timing.includes("-->")) [timing, payload] = split(payload);
		const match = VTT_TIMING.exec(timing);
		if (!match) return null;
		const [start, end] = [match[1] ?? "", match[2] ?? ""].map((value) =>
			value.split(":").length - 1 === 2 ? value : `00:${value}`,
		) as [string, string];
		const text = unescapeHtml(payload.replace(/<[^>\n]+>/g, "")).trim();
		if (!text || timestampSeconds(start) >= timestampSeconds(end)) return null;
		return { start, end, text: text.replaceAll("\0", "\ufffd"), idx: index };
	}

	/** SubtitleParser(json).process(): YouTube's json3 captions. Throws on malformed data, as Python does. */
	static fromJson3(input: string, lang: string, source: string): SubtitleParser {
		const parser = new SubtitleParser(lang, source);
		const raw = JSON.parse(input) as { events?: Record<string, unknown>[] };
		let events = raw.events;
		if (!events || events.length === 0) return parser;
		if (source === "auto") events = flatAutoCaption(events);
		for (const [index, event] of events.entries()) {
			if (!("dDurationMs" in event) || !("segs" in event)) continue;
			const start = Number(event.tStartMs);
			const duration = Number(event.dDurationMs);
			if (!Number.isFinite(start) || !Number.isFinite(duration)) throw new TypeError("invalid caption time");
			parser.cues.push({
				start: msConv(start),
				end: msConv(start + duration),
				text: joinSegs(event.segs),
				idx: index + 1,
			});
		}
		return parser;
	}

	/** get_subtitle_str */
	toVtt(): string {
		let out = `WEBVTT\nKind: captions\nLanguage: ${this.lang}`;
		for (const cue of this.cues) out += `\n\n${cue.idx}\n${cue.start} --> ${cue.end}\n${cue.text}`;
		return out;
	}

	/** create_documents with _chunk_list: five cues per search fragment. */
	documents(video: SubtitleVideo, now: number): Record<string, unknown>[] {
		const chunks: Record<string, unknown>[] = [];
		let chunk: Record<string, unknown> = {};
		let idx = 0;
		for (const cue of this.cues) {
			if (Object.keys(chunk).length > 0) chunk.subtitle_line = `${String(chunk.subtitle_line)} ${cue.text}\n`;
			else {
				idx = chunks.length + 1;
				chunk = { subtitle_index: idx, subtitle_line: cue.text, subtitle_start: cue.start };
			}
			chunk.subtitle_fragment_id = `${video.youtubeId}-${this.lang}-${idx}`;
			chunk.subtitle_end = cue.end;
			if (cue.idx % 5 === 0) {
				chunks.push(chunk);
				chunk = {};
			}
		}
		if (Object.keys(chunk).length > 0) chunks.push(chunk);
		const meta = {
			subtitle_channel: video.channel.channel_name,
			subtitle_channel_id: video.channel.channel_id,
			subtitle_lang: this.lang,
			subtitle_last_refresh: now,
			subtitle_source: this.source,
			title: video.title,
			youtube_id: video.youtubeId,
		};
		return chunks.map((item) => ({ ...item, ...meta }));
	}
}

function joinSegs(segs: unknown): string {
	if (!Array.isArray(segs)) throw new TypeError("segs is not a list");
	return segs
		.map((seg) => {
			const text = (seg as Record<string, unknown>).utf8;
			if (typeof text !== "string") throw new TypeError("sequence item: expected str instance");
			return text;
		})
		.join("");
}

/** _flat_auto_caption: one cue per line, overlapping lines joined. */
function flatAutoCaption(events: Record<string, unknown>[]): Record<string, unknown>[] {
	const flatten: Record<string, unknown>[] = [];
	for (const event of events) {
		if (!("segs" in event)) continue;
		const text = joinSegs(event.segs);
		if (!text.trim()) continue;
		const last = flatten.at(-1);
		if (last) {
			if (!("dDurationMs" in last) || !("segs" in last)) continue;
			const lastEnd = Number(last.tStartMs) + Number(last.dDurationMs);
			if (Number(event.tStartMs) < lastEnd) {
				const first = (last.segs as Record<string, string>[])[0] as Record<string, string>;
				first.utf8 = `${first.utf8}\n${text}`;
				continue;
			}
		}
		event.segs = [{ utf8: text }];
		flatten.push(event);
	}
	return flatten;
}

/** yt-dlp's orderedSet_from_options with "all" as the only alias and regex languages, matched case-insensitively. */
export function selectLanguages(options: readonly string[], all: readonly string[]): string[] {
	let requested: string[] = [];
	const apply = (values: readonly string[], useRegex: boolean) => {
		for (let value of values) {
			const discard = value.startsWith("-");
			if (discard) value = value.slice(1);
			if (value === "all") {
				apply(discard ? all.map((item) => (item.startsWith("-") ? item.slice(1) : `-${item}`)) : all, false);
				continue;
			}
			let current: string[];
			if (useRegex) {
				let pattern: RegExp;
				try {
					pattern = new RegExp(`^(?:${value})$`, "i");
				} catch {
					throw new RangeError(`wrong regex in subtitle config: ${value}`);
				}
				current = all.filter((item) => pattern.test(item));
			} else {
				if (!all.includes(value)) throw new RangeError(value);
				current = [value];
			}
			if (discard) requested = requested.filter((item) => !current.includes(item));
			else requested.push(...current);
		}
	};
	apply(options, true);
	return [...new Set(requested)];
}

/** YoutubeSubtitle.sidecar_language: the language code of an archived WebVTT file name, or null. */
export function sidecarLanguage(path: string): string | null {
	if (!path.endsWith(".vtt")) return null;
	const name = basename(path).slice(0, basename(path).endsWith(".vtt") ? -4 : undefined);
	const at = name.lastIndexOf(".");
	if (at === -1) return null;
	const lang = name.slice(at + 1);
	return /^[A-Za-z0-9_-]{1,32}$/.test(lang) ? lang : null;
}

const MAX_SIDECAR = 16 * 1024 * 1024;

/** A sidecar as index_archive_sidecars reads it: no link, no other file type, UTF-8, at most 16 MiB, no NUL. */
async function readSidecar(path: string): Promise<string | null> {
	try {
		if (!(await lstat(path)).isFile()) return null;
		const bytes = await readFile(path);
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		if (text.length > MAX_SIDECAR && length(text) > MAX_SIDECAR) return null;
		return text.includes("\0") ? null : text;
	} catch {
		return null;
	}
}

export function createSubtitles(deps: SubtitleDeps) {
	const now = deps.now ?? (() => Math.trunc(Date.now() / 1000));

	function mediaUrl(video: SubtitleVideo, lang: string): string {
		return `${video.mediaUrl.replace(/\.[^./]*$/, "")}.${lang}.vtt`;
	}

	/** _get_all_subtitles */
	function allSubtitles(video: SubtitleVideo, source: "user" | "auto"): Map<string, Track> {
		const key = source === "user" ? "subtitles" : "automatic_captions";
		const subtitles = video.meta[key];
		const candidates = new Map<string, Track>();
		if (!subtitles || typeof subtitles !== "object") return candidates;
		for (const [lang, formats] of Object.entries(subtitles as Record<string, unknown>)) {
			if (!/^[A-Za-z0-9-]{1,32}$/.test(lang)) continue;
			if (!Array.isArray(formats) || formats.length === 0) continue;
			const items = formats as Record<string, unknown>[];
			const subtitle = ["json3", "vtt"].flatMap((ext) => items.filter((item) => item.ext === ext && item.url))[0] ?? {};
			candidates.set(lang, {
				ext: typeof subtitle.ext === "string" ? subtitle.ext : "vtt",
				lang,
				media_url: mediaUrl(video, lang),
				name: (subtitle.name as string | undefined) || lang,
				source,
				url: (subtitle.url as string | undefined) ?? null,
			});
		}
		return candidates;
	}

	async function replaceSubtitles(video: SubtitleVideo, documents: Record<string, unknown>[], parser: SubtitleParser) {
		const fragments = documents.map((document) => {
			if (
				document.subtitle_lang !== parser.lang ||
				document.subtitle_source !== parser.source ||
				document.youtube_id !== video.youtubeId
			) {
				throw new Error("subtitle fragment identity mismatch");
			}
			const position = document.subtitle_index;
			if (typeof position !== "number" || !Number.isInteger(position) || position < 1) {
				throw new Error("subtitle index must be a positive integer");
			}
			const metadata = Object.fromEntries(
				Object.entries(document).filter(
					([key]) =>
						![
							"subtitle_fragment_id",
							"youtube_id",
							"subtitle_lang",
							"subtitle_source",
							"subtitle_index",
							"subtitle_start",
							"subtitle_end",
							"subtitle_line",
						].includes(key),
				),
			);
			return {
				position,
				start: timestampSeconds(document.subtitle_start),
				end: timestampSeconds(document.subtitle_end),
				text: String(document.subtitle_line),
				metadata,
			};
		});
		if (new Set(fragments.map((item) => item.position)).size !== fragments.length) {
			throw new Error("duplicate subtitle indices");
		}
		await deps.database.transaction(async (tx) => {
			await tx.rows(sql`
				DELETE FROM subtitle_fragment WHERE video_id = ${video.youtubeId} AND language = ${parser.lang}
					AND source = ${parser.source}
			`);
			for (const item of fragments) {
				await tx.rows(sql`
					INSERT INTO subtitle_fragment (video_id, language, source, position, start, "end", text, metadata)
					VALUES (${video.youtubeId}, ${parser.lang}, ${parser.source}, ${item.position}, ${item.start},
						${item.end}, ${item.text}, ${JSON.stringify(item.metadata)}::jsonb)
				`);
			}
		});
	}

	async function indexTrack(video: SubtitleVideo, parser: SubtitleParser) {
		await replaceSubtitles(video, parser.documents(video, now()), parser);
	}

	async function restoreSidecarIndex(video: SubtitleVideo, path: string, track: Track) {
		if (!deps.settings.subtitle_index) return;
		if (track.source !== "user" && track.source !== "auto") return;
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch {
			console.log(`${video.youtubeId}-${track.lang}: subtitle read failed`);
			return;
		}
		const parser = SubtitleParser.fromVtt(text, track.lang, track.source);
		if (parser.cues.length > 0) await indexTrack(video, parser);
	}

	/** _fetch_subtitle: parsed cues and their sidecar text from one request. */
	async function fetchSubtitle(video: SubtitleVideo, track: Track): Promise<[SubtitleParser, string] | null> {
		try {
			// Another source's subtitles are fetched without YouTube's cookies.
			const response = ytdlpSessionOf(video.youtubeId)
				? await deps.ytdlp.fetchText(String(track.url))
				: await deps.ytdlp.fetchText(String(track.url), { anonymous: true });
			if (!response.ok || !response.value) return null;
			if (track.ext === "vtt") {
				const parser = SubtitleParser.fromVtt(response.value, track.lang, track.source);
				return parser.cues.length > 0 ? [parser, response.value] : null;
			}
			const parser = SubtitleParser.fromJson3(response.value, track.lang, track.source);
			if (parser.cues.some((cue) => cue.text.trim())) return [parser, parser.toVtt()];
		} catch (error) {
			if (error instanceof YtDlpAbortError) throw error;
			return null;
		}
		return null;
	}

	async function fetchTrack(video: SubtitleVideo, track: Track) {
		if (track.url) {
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const result = await fetchSubtitle(video, track);
				await deps.randSleep();
				if (result) return result;
			}
		}
		console.log(`${video.youtubeId}-${track.lang}: subtitle request failed`);
		return null;
	}

	async function archiveSubtitle(video: SubtitleVideo, track: Track, existing: Track | undefined) {
		if (existing) track = { ...track, media_url: existing.media_url };
		const destination = mediaFile(deps.mediaDir, track.media_url);
		const saved = existing ?? track;
		if ((await stat(destination).catch(() => null))?.isFile()) {
			await restoreSidecarIndex(video, destination, saved);
			return saved;
		}
		const result = await fetchTrack(video, track);
		if (!result) return null;
		const [parser, text] = result;
		let written: boolean;
		try {
			written = await publishNew(destination, text);
		} catch {
			console.log(`${video.youtubeId}-${track.lang}: subtitle write failed`);
			return null;
		}
		if (!written) {
			await restoreSidecarIndex(video, destination, saved);
			return saved;
		}
		if (deps.settings.subtitle_index) await indexTrack(video, parser);
		return track;
	}

	return {
		/** get_subtitles: the configured tracks the video offers, or null when none are configured. */
		select(video: SubtitleVideo): Track[] | null {
			const languages = deps.settings.subtitle ? deps.settings.subtitle.split(",").map((item) => item.trim()) : [];
			if (languages.length === 0) return null;
			const available = allSubtitles(video, "user");
			if (deps.settings.subtitle_source === "auto") {
				for (const [lang, auto] of allSubtitles(video, "auto")) {
					const uploaded = available.get(lang);
					if (uploaded === undefined || (!uploaded.url && auto.url)) available.set(lang, auto);
				}
			}
			return selectLanguages(languages, [...available.keys()]).map((lang) => available.get(lang) as Track);
		},

		/**
		 * index_archive_sidecars: rebuilds the local tracks and their search cues from sidecars without writing
		 * them. With repair the recorded tracks stay and the sidecars add to them. Returns the new track list, or
		 * null when it equals the recorded one; the caller stores it.
		 */
		async indexArchiveSidecars(
			video: SubtitleVideo,
			paths: readonly string[],
			{ repair = false }: { repair?: boolean } = {},
		): Promise<Track[] | null> {
			const previous = new Map(video.existing.map((track) => [track.lang, track]));
			const tracks = new Map(repair ? previous : []);
			for (const path of paths) {
				const lang = sidecarLanguage(path);
				if (!lang) continue;
				const text = await readSidecar(path);
				if (text === null) continue;
				const recorded = previous.get(lang);
				const source = recorded?.source === "user" || recorded?.source === "auto" ? recorded.source : "file";
				const parser = SubtitleParser.fromVtt(text, lang, source);
				if (parser.cues.length === 0) continue;
				if (deps.settings.subtitle_index) {
					await indexTrack(video, parser);
					await deps.database.rows(sql`
						DELETE FROM subtitle_fragment WHERE video_id = ${video.youtubeId} AND language = ${lang}
							AND source <> ${source}
					`);
				}
				tracks.set(lang, {
					ext: "vtt",
					lang,
					media_url: mediaUrl(video, lang),
					name: recorded?.name || lang,
					source,
					url: null,
				});
			}
			const indexed = [...tracks.values()];
			return isDeepStrictEqual(indexed, video.existing) ? null : indexed;
		},

		/** check_subtitles after a download: the tracks to record and the languages that failed. */
		async check(video: SubtitleVideo): Promise<{ subtitles?: Track[]; failures?: string[] }> {
			const selected = this.select(video);
			if (!selected || selected.length === 0) return {};
			console.log(`${video.youtubeId}: downloading subtitles: ${selected.map((item) => item.lang).join(", ")}`);
			const existing = new Map(video.existing.map((item) => [item.lang, item]));
			const indexed: Track[] = [];
			const failures: string[] = [];
			for (const track of selected) {
				const result = await archiveSubtitle(video, track, existing.get(track.lang));
				if (result) indexed.push(result);
				else failures.push(track.lang);
			}
			const tracks = new Map(
				video.existing.filter((item) => !failures.includes(item.lang)).map((item) => [item.lang, item]),
			);
			for (const item of indexed) tracks.set(item.lang, item);
			return { subtitles: [...tracks.values()], ...(failures.length > 0 ? { failures } : {}) };
		},
	};
}
