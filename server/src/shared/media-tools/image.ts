import { z } from "zod";
import { runTool, ToolError, type ToolOptions } from "./process.ts";

// The Pillow work of download/src/thumbnails.py and video/src/archive_metadata.py, done by ffmpeg and ffprobe:
// decode any image, crop video thumbnails to 16:9 and store RGB JPEG.

export type ImageTools = Readonly<{ ffmpeg?: string; ffprobe?: string; env?: ToolOptions["env"] }>;

export type ImageInfo = { codec: string; width: number; height: number };

const probed = z.object({
	streams: z.array(z.looseObject({ codec_name: z.string(), width: z.number(), height: z.number() })).min(1),
});

/** The codec and size of an image, or null when ffprobe cannot decode it. */
export async function imageInfo(bytes: Uint8Array, tools: ImageTools = {}): Promise<ImageInfo | null> {
	const result = await runTool(
		tools.ffprobe ?? "ffprobe",
		["-v", "error", "-print_format", "json", "-show_entries", "stream=codec_name,width,height", "-i", "pipe:0"],
		{ input: bytes, env: tools.env },
	);
	if (result.code !== 0) return null;
	const parsed = probed.safeParse(JSON.parse(result.stdout.toString("utf8") || "{}"));
	if (!parsed.success) return null;
	const [stream] = parsed.data.streams;
	return stream ? { codec: stream.codec_name, width: stream.width, height: stream.height } : null;
}

/** Python's round(): halves to even, as Pillow rounds crop boxes. */
export function pyRound(value: number): number {
	const floor = Math.floor(value);
	const diff = value - floor;
	if (diff > 0.5) return floor + 1;
	if (diff < 0.5) return floor;
	return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * ThumbManager._video_thumb_rgb: images that are not exactly 16:9 lose (or, when wider, gain black) equal bands
 * at top and bottom, with Pillow's rounding of the crop box.
 */
export function videoThumbFilter(width: number, height: number): string {
	if (width / height === 16 / 9) return "null";
	const newHeight = (width / 16) * 9;
	const offset = (height - newHeight) / 2;
	const top = pyRound(offset);
	const bottom = pyRound(height - offset);
	const outHeight = bottom - top;
	if (top >= 0) return `crop=${width}:${outHeight}:0:${top}`;
	return `pad=${width}:${outHeight}:0:${-top}:black`;
}

async function encodeJpeg(bytes: Uint8Array, filter: string, tools: ImageTools): Promise<Uint8Array> {
	const result = await runTool(
		tools.ffmpeg ?? "ffmpeg",
		[
			"-v",
			"error",
			"-nostdin",
			"-i",
			"pipe:0",
			"-frames:v",
			"1",
			"-vf",
			`${filter},format=yuvj420p`,
			"-c:v",
			"mjpeg",
			"-q:v",
			"3",
			"-f",
			"image2pipe",
			"pipe:1",
		],
		{ input: bytes, env: tools.env },
	);
	if (result.code !== 0 || result.stdout.length === 0) {
		throw new ToolError(`ffmpeg could not convert the image: ${result.stderr.trim().split("\n").at(-1) ?? ""}`);
	}
	return new Uint8Array(result.stdout);
}

/** A video thumbnail as the cache stores it: 16:9, RGB JPEG. Null when the bytes are no image. */
export async function videoThumbJpeg(bytes: Uint8Array, tools: ImageTools = {}): Promise<Uint8Array | null> {
	const info = await imageInfo(bytes, tools);
	if (!info) return null;
	return encodeJpeg(bytes, videoThumbFilter(info.width, info.height), tools);
}

/**
 * ThumbManager.download_playlist_thumb's rendering: cropped to 16:9 as video thumbnails are, resized to 336×189
 * with a bicubic filter (Pillow's resize default), RGB JPEG. Null when the bytes are no image.
 */
export async function playlistThumbJpeg(bytes: Uint8Array, tools: ImageTools = {}): Promise<Uint8Array | null> {
	const info = await imageInfo(bytes, tools);
	if (!info) return null;
	return encodeJpeg(bytes, `${videoThumbFilter(info.width, info.height)},scale=336:189:flags=bicubic`, tools);
}

/** Any image as RGB JPEG (channel art). Null when the bytes are no image. */
export async function rgbJpeg(bytes: Uint8Array, tools: ImageTools = {}): Promise<Uint8Array | null> {
	if (!(await imageInfo(bytes, tools))) return null;
	return encodeJpeg(bytes, "null", tools);
}
