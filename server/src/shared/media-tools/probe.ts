import { z } from "zod";
import { runTool, type ToolOptions } from "./process.ts";

// video/src/media_streams.py MediaStreamExtractor: the stream list and duration a video document keeps.

export type MediaStream =
	| { bitrate: number; codec: string; height: number; index: number; type: "video"; width: number }
	| { bitrate: number; codec: string; index: number; type: "audio" };

export type Probe = { streams: MediaStream[]; duration: number };

const probeSchema = z.looseObject({
	format: z.looseObject({ duration: z.unknown().optional() }).optional(),
	streams: z.array(z.record(z.string(), z.unknown())).nullish(),
});

/** Python's int() of a stored bit rate string or number. */
function bitrate(value: unknown): number {
	const parsed = Number.parseInt(String(value ?? 0), 10);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Streams and whole-second duration of a media file. An archived MP4 is read as a self-contained local file
 * (no protocols, no external data references). A file ffprobe cannot read has no streams and duration 0.
 */
export async function probeMedia(
	path: string,
	{
		archived = false,
		ffprobe = "ffprobe",
		env,
	}: { archived?: boolean; ffprobe?: string; env?: ToolOptions["env"] } = {},
): Promise<Probe> {
	const input = archived ? ["-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0"] : [];
	const result = await runTool(
		ffprobe,
		["-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", ...input, path],
		{ env },
	);
	if (result.code !== 0) return { streams: [], duration: 0 };
	const data = probeSchema.parse(JSON.parse(result.stdout.toString("utf8")));
	const seconds = Number.parseFloat(String(data.format?.duration ?? 0));
	const duration = Number.isFinite(seconds) ? Math.max(0, Math.trunc(seconds)) : 0;
	const streams: MediaStream[] = [];
	for (const stream of data.streams ?? []) {
		if (stream.codec_type === "video") {
			// A video stream without a bit rate is probably the cover.
			if (!("bit_rate" in stream)) continue;
			streams.push({
				bitrate: bitrate(stream.bit_rate),
				codec: String(stream.codec_name),
				height: Number(stream.height),
				index: Number(stream.index),
				type: "video",
				width: Number(stream.width),
			});
		} else if (stream.codec_type === "audio") {
			streams.push({
				bitrate: bitrate(stream.bit_rate),
				codec: typeof stream.codec_name === "string" ? stream.codec_name : "undefined",
				index: Number(stream.index),
				type: "audio",
			});
		}
	}
	return { streams, duration };
}
