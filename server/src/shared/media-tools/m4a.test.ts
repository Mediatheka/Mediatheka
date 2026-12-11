import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readM4aTags, remuxAudio, writeM4aTags } from "./m4a.ts";
import { mediaTools } from "./testing.ts";

// Audiobook parts with the real ffmpeg and mutagen: the remux copies the AAC stream, adds chapters and the
// language, and the helper writes the tags Audiobookshelf reads. Missing tools skip visibly outside CI.

const { python, available } = mediaTools();

function source() {
	const dir = mkdtempSync(join(tmpdir(), "m4a-"));
	const path = join(dir, "abcdefghijk.m4a");
	// A YouTube format 140 stand-in: AAC in an MP4 container, with a title of its own that must not survive.
	execFileSync("ffmpeg", [
		"-v",
		"error",
		"-y",
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=440:duration=4",
		"-c:a",
		"aac",
		"-metadata",
		"title=YouTube title",
		path,
	]);
	return { dir, path };
}

function probe(path: string) {
	return JSON.parse(
		execFileSync("ffprobe", ["-v", "error", "-of", "json", "-show_streams", "-show_chapters", "-show_format", path], {
			encoding: "utf8",
		}),
	) as {
		streams: { codec_name: string; codec_type: string; tags?: Record<string, string> }[];
		chapters: { start_time: string; tags?: { title?: string } }[];
		format: { format_name: string; tags?: Record<string, string> };
	};
}

describe.skipIf(!available)("m4a audiobook parts", () => {
	it("remuxes without re-encoding, with chapters and language, and tags the result", async () => {
		const { dir, path } = source();
		const output = join(dir, "book.m4a");
		await remuxAudio(path, output, {
			chapters: [
				{ start_time: 0, end_time: 2, title: "Prologue: = ; #" },
				{ start_time: 2, end_time: 4, title: "Theseus" },
			],
			language: "eng",
		});
		const probed = probe(output);
		// Besides the audio, only the QuickTime chapter track the muxer adds for the chapter titles.
		const audio = probed.streams.filter((stream) => stream.codec_type === "audio");
		expect(audio.map((stream) => stream.codec_name)).toEqual(["aac"]);
		expect(probed.streams.filter((stream) => stream.codec_type !== "audio").map((stream) => stream.codec_type)).toEqual(
			["data"],
		);
		expect(audio[0]?.tags?.language).toBe("eng");
		expect(probed.chapters.map((chapter) => [Number(chapter.start_time), chapter.tags?.title])).toEqual([
			[0, "Prologue: = ; #"],
			[2, "Theseus"],
		]);
		expect(probed.format.tags?.title).toBeUndefined();

		await writeM4aTags(python, [
			{
				path: output,
				tags: {
					title: "Prologue",
					artist: "Peter Watts",
					albumArtist: "Peter Watts",
					album: "Blindsight",
					composer: "Zachary Reed",
					track: 3,
					series: "Firefall",
					seriesPart: "1",
					year: "2006",
					language: "en",
				},
			},
		]);
		expect(await readM4aTags(python, output)).toEqual({
			title: "Prologue",
			artist: "Peter Watts",
			album_artist: "Peter Watts",
			album: "Blindsight",
			composer: "Zachary Reed",
			year: "2006",
			series: "Firefall",
			track: [3, 0],
			series_index: 1,
			free_series: "Firefall",
			free_series_part: "1",
			free_language: "en",
		});
		// ffmpeg (and so Audiobookshelf's probe) sees the same tags and still the chapters.
		const tagged = probe(output);
		expect(tagged.format.tags).toMatchObject({ title: "Prologue", artist: "Peter Watts", album: "Blindsight" });
		expect(tagged.chapters).toHaveLength(2);

		// A rewrite with fewer details removes the atoms it no longer sets.
		await writeM4aTags(python, [
			{
				path: output,
				tags: {
					title: "Prologue",
					artist: null,
					albumArtist: null,
					album: "Blindsight",
					composer: null,
					track: 1,
					series: null,
					seriesPart: "1.5",
					year: null,
					language: null,
				},
			},
		]);
		expect(await readM4aTags(python, output)).toMatchObject({
			artist: null,
			composer: null,
			series: null,
			series_index: null,
			free_series: null,
			free_series_part: "1.5",
			track: [1, 0],
		});
	});

	it("writes the integer series index only for a plain ASCII number", async () => {
		const { dir, path } = source();
		const output = join(dir, "book.m4a");
		await remuxAudio(path, output, { chapters: [], language: null });
		const tagged = async (seriesPart: string) => {
			await writeM4aTags(python, [
				{
					path: output,
					tags: {
						title: "Prologue",
						artist: null,
						albumArtist: null,
						album: "Blindsight",
						composer: null,
						track: 1,
						series: "Firefall",
						seriesPart,
						year: null,
						language: null,
					},
				},
			]);
			const read = await readM4aTags(python, output);
			return [read.series_index, read.free_series_part];
		};
		expect(await tagged("12")).toEqual([12, "12"]);
		// Unicode digits Python's isdigit() accepts, and a number the 16-bit atom cannot hold, stay text only.
		expect(await tagged("²")).toEqual([null, "²"]);
		expect(await tagged("١٢")).toEqual([null, "١٢"]);
		expect(await tagged("70000")).toEqual([null, "70000"]);
	});

	it("reports a file it cannot tag", async () => {
		const { dir } = source();
		await expect(
			writeM4aTags(python, [
				{
					path: join(dir, "missing.m4a"),
					tags: {
						title: "x",
						artist: null,
						albumArtist: null,
						album: "x",
						composer: null,
						track: 1,
						series: null,
						seriesPart: null,
						year: null,
						language: null,
					},
				},
			]),
		).rejects.toThrow("could not write the m4a tags");
	});
});
