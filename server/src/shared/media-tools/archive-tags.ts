import { fileURLToPath } from "node:url";
import { z } from "zod";
import { pyRound } from "./image.ts";
import { runTool, ToolError, type ToolOptions } from "./process.ts";

// The MP4 archive tags of backend/video/src/archive_metadata.py. ffmpeg cannot write the freeform
// "----:media.archive:metadata" atom (spike f), so archive_tags.py writes and reads them with mutagen on the image's
// Python; this module is the one seam a TypeScript ilst writer could replace.

export const ARCHIVE_TAGS_HELPER = fileURLToPath(new URL("./archive_tags.py", import.meta.url));

/** How to start the Python that has mutagen, e.g. ["python"] in the image. */
export type TagPython = readonly [string, ...string[]];

export type ArchiveCover = { bytes: Uint8Array; format: "jpeg" | "png" };

export type ArchiveTags = Readonly<{
	title: string;
	channelName: string;
	description: string | null;
	/** \xa9day, written only when set. */
	published: string | null;
	/** The archive block; its key order is kept, json.dumps(ensure_ascii=False) encodes it. */
	block: Readonly<Record<string, unknown>>;
	cover: ArchiveCover | null;
}>;

const writeAnswer = z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), error: z.string() })]);

async function callHelper(python: TagPython, request: unknown, env?: ToolOptions["env"]): Promise<unknown> {
	const [executable, ...prefix] = python;
	const result = await runTool(executable, [...prefix, "-I", ARCHIVE_TAGS_HELPER], {
		input: JSON.stringify(request),
		env,
	});
	if (result.code !== 0) throw new ToolError(`archive tag helper exited with ${result.code}`);
	return JSON.parse(result.stdout.toString("utf8"));
}

/** write_archive_tags: sets the tags on a staged MP4 in place. */
export async function writeArchiveTags(
	python: TagPython,
	path: string,
	tags: ArchiveTags,
	env?: ToolOptions["env"],
): Promise<void> {
	const answer = writeAnswer.parse(
		await callHelper(
			python,
			{
				action: "write",
				path,
				title: tags.title,
				channel_name: tags.channelName,
				description: tags.description,
				published: tags.published,
				block: tags.block,
				cover: tags.cover ? Buffer.from(tags.cover.bytes).toString("base64") : null,
				cover_format: tags.cover?.format ?? null,
			},
			env,
		),
	);
	if (!answer.ok) throw new ToolError(`could not write MP4 archive tags: ${answer.error}`);
}

const readAnswer = z.union([
	z.object({
		ok: z.literal(true),
		block: z.string().nullable(),
		title: z.string().nullable(),
		artist: z.string().nullable(),
		description: z.string().nullable(),
		long_description: z.string().nullable(),
		day: z.string().nullable(),
		cover: z.string().nullable(),
		cover_format: z.enum(["jpeg", "png"]).nullable(),
		art: z.object({
			channel_banner: z.string().nullable(),
			channel_icon: z.string().nullable(),
			channel_tv: z.string().nullable(),
		}),
	}),
	z.object({ ok: z.literal(false), error: z.string() }),
]);

export type ReadTags = {
	/** The freeform block as text, or null when the file has none. */
	block: string | null;
	title: string | null;
	artist: string | null;
	description: string | null;
	longDescription: string | null;
	day: string | null;
	cover: ArchiveCover | null;
	/** The freeform "----:media.archive:<key>" channel art atoms, first item each. */
	art: Record<ArchiveArtKey, Uint8Array | null>;
};

export type ArchiveArtKey = "channel_banner" | "channel_icon" | "channel_tv";

const fromBase64 = (value: string | null) => (value === null ? null : new Uint8Array(Buffer.from(value, "base64")));

/** The archive tags of an MP4, as IndexFromEmbed reads them. */
export async function readArchiveTags(python: TagPython, path: string, env?: ToolOptions["env"]): Promise<ReadTags> {
	const answer = readAnswer.parse(await callHelper(python, { action: "read", path }, env));
	if (!answer.ok) throw new ToolError(`could not read MP4 archive tags: ${answer.error}`);
	return {
		block: answer.block,
		title: answer.title,
		artist: answer.artist,
		description: answer.description,
		longDescription: answer.long_description,
		day: answer.day,
		cover:
			answer.cover === null || answer.cover_format === null
				? null
				: { bytes: new Uint8Array(Buffer.from(answer.cover, "base64")), format: answer.cover_format },
		art: {
			channel_banner: fromBase64(answer.art.channel_banner),
			channel_icon: fromBase64(answer.art.channel_icon),
			channel_tv: fromBase64(answer.art.channel_tv),
		},
	};
}

export type Chapter = { start_time: number; end_time: number; title?: string | null };

/** _chapter_metadata: an ffmetadata document with escaped titles, times in milliseconds. */
export function chapterMetadata(chapters: readonly Chapter[]): string {
	const lines = [";FFMETADATA1"];
	for (const chapter of chapters) {
		let title = (chapter.title ?? "").replaceAll("\r", "").replaceAll("\0", "");
		for (const char of ["\\", "=", ";", "#", "\n"]) title = title.replaceAll(char, `\\${char}`);
		lines.push(
			"[CHAPTER]",
			"TIMEBASE=1/1000",
			`START=${pyRound(chapter.start_time * 1000)}`,
			`END=${pyRound(chapter.end_time * 1000)}`,
			`title=${title}`,
		);
	}
	return `${lines.join("\n")}\n`;
}

/** _copy_with_chapters: a stream copy whose chapters are replaced, with faststart as yt-dlp writes. */
export async function copyWithChapters(
	source: string,
	output: string,
	chapters: readonly Chapter[],
	{ ffmpeg = "ffmpeg", env }: { ffmpeg?: string; env?: ToolOptions["env"] } = {},
): Promise<void> {
	const result = await runTool(
		ffmpeg,
		[
			"-v",
			"error",
			"-nostdin",
			"-i",
			source,
			"-f",
			"ffmetadata",
			"-i",
			"pipe:0",
			"-map",
			"0",
			"-map",
			"-0:d?",
			"-map_chapters",
			"1",
			"-c",
			"copy",
			"-movflags",
			"+faststart",
			output,
		],
		{ input: chapterMetadata(chapters), env },
	);
	if (result.code !== 0) throw new ToolError("ffmpeg could not write the chapters");
}
