import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type Chapter, chapterMetadata, type TagPython } from "./archive-tags.ts";
import { runTool, ToolError, type ToolOptions } from "./process.ts";

// Audiobook parts: YouTube's AAC track remuxed into an .m4a with its chapters, never re-encoded, and the
// tags Audiobookshelf reads, written by m4a_tags.py (mutagen) because ffmpeg cannot write the movement atoms.

export const M4A_TAGS_HELPER = fileURLToPath(new URL("./m4a_tags.py", import.meta.url));

/** The tags of one part; null leaves an atom out (and removes it on a rewrite). */
export type M4aTags = Readonly<{
	title: string;
	artist: string | null;
	albumArtist: string | null;
	album: string;
	composer: string | null;
	/** The part number; no total, so appending a part leaves the other files alone. */
	track: number;
	series: string | null;
	seriesPart: string | null;
	year: string | null;
	language: string | null;
}>;

/**
 * Copies the first audio stream of source into an .m4a at output with the given chapters, YouTube's own tags
 * dropped, the stream language set (ISO 639-2) and the index in front for streaming.
 */
export async function remuxAudio(
	source: string,
	output: string,
	{ chapters, language }: { chapters: readonly Chapter[]; language: string | null },
	{ ffmpeg = "ffmpeg", env, signal }: { ffmpeg?: string; env?: ToolOptions["env"]; signal?: AbortSignal } = {},
): Promise<void> {
	const result = await runTool(
		ffmpeg,
		[
			"-v",
			"error",
			"-nostdin",
			"-y",
			"-i",
			source,
			"-f",
			"ffmetadata",
			"-i",
			"pipe:0",
			"-map",
			"0:a:0",
			// Only the global tags: "-map_metadata -1" would drop the chapter titles too.
			"-map_metadata:g",
			"-1",
			"-map_chapters",
			"1",
			"-c",
			"copy",
			...(language ? ["-metadata:s:a:0", `language=${language}`] : []),
			"-movflags",
			"+faststart",
			"-f",
			"ipod",
			output,
		],
		{ input: chapterMetadata(chapters), env, signal },
	);
	if (result.code !== 0) {
		throw new ToolError(`ffmpeg could not remux the audio: ${result.stderr.trim().split("\n").at(-1) ?? ""}`);
	}
}

async function callHelper(python: TagPython, request: unknown, env?: ToolOptions["env"]): Promise<unknown> {
	const [executable, ...prefix] = python;
	const result = await runTool(executable, [...prefix, "-I", M4A_TAGS_HELPER], { input: JSON.stringify(request), env });
	if (result.code !== 0) throw new ToolError(`m4a tag helper exited with ${result.code}`);
	return JSON.parse(result.stdout.toString("utf8"));
}

const writeAnswer = z.union([
	z.object({ ok: z.literal(true) }),
	z.object({ ok: z.literal(false), error: z.string(), path: z.string() }),
]);

/** Sets the tags of each .m4a in place, all in one helper process; the first failure stops it. */
export async function writeM4aTags(
	python: TagPython,
	items: readonly { path: string; tags: M4aTags }[],
	env?: ToolOptions["env"],
): Promise<void> {
	if (items.length === 0) return;
	const answer = writeAnswer.parse(
		await callHelper(
			python,
			{
				action: "write",
				items: items.map(({ path, tags }) => ({
					path,
					tags: {
						title: tags.title,
						artist: tags.artist,
						album_artist: tags.albumArtist,
						album: tags.album,
						composer: tags.composer,
						track: tags.track,
						series: tags.series,
						series_part: tags.seriesPart,
						year: tags.year,
						language: tags.language,
					},
				})),
			},
			env,
		),
	);
	if (!answer.ok) throw new ToolError(`could not write the m4a tags of ${answer.path}: ${answer.error}`);
}

const text = z.string().nullable();
const readAnswer = z.union([
	z.object({
		ok: z.literal(true),
		tags: z.object({
			title: text,
			artist: text,
			album_artist: text,
			album: text,
			composer: text,
			year: text,
			series: text,
			track: z.tuple([z.number(), z.number()]).nullable(),
			series_index: z.number().nullable(),
			free_series: text,
			free_series_part: text,
			free_language: text,
		}),
	}),
	z.object({ ok: z.literal(false), error: z.string() }),
]);

export type ReadM4aTags = Extract<z.infer<typeof readAnswer>, { ok: true }>["tags"];

/** The tags of an .m4a as the helper reads them back. */
export async function readM4aTags(python: TagPython, path: string, env?: ToolOptions["env"]): Promise<ReadM4aTags> {
	const answer = readAnswer.parse(await callHelper(python, { action: "read", path }, env));
	if (!answer.ok) throw new ToolError(`could not read the m4a tags: ${answer.error}`);
	return answer.tags;
}
