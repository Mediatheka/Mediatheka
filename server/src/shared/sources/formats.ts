// yt-dlp format selection for the sources whose catalog downloads through yt-dlp: the size limits of a configured
// format string (the web UI's quality presets) held for every alternative within it, so that a source's own filter
// of its renditions cannot widen a preset to an unlimited "best".

/** yt-dlp's default format selection, which a missing setting means. */
export const DEFAULT_FORMAT = "bv*+ba/b";
// The size limits a format string sets, e.g. a preset's "[width<=1280][height<=720]" and its portrait box's
// "[width<=720][height<=1280]".
const SIZE_LIMIT = /\[(?:height|width)<=?(\d+)\]/g;

/**
 * The box a format string limits video to: its short side, the smallest of its size limits, and its long side, the
 * largest where it sets two different ones (a preset's 1280 × 720), else null. Null for no limit at all.
 */
export type SizeBox = Readonly<{ short: number; long: number | null }>;
export function sizeBox(format: string): SizeBox | null {
	const limits = [...format.matchAll(SIZE_LIMIT)].map((match) => Number(match[1]));
	if (!limits.length) return null;
	const short = Math.min(...limits);
	const long = Math.max(...limits);
	return { short, long: long > short ? long : null };
}

export function boxFilters(box: SizeBox): string[] {
	const long = (side: "width" | "height") => (box.long === null ? "" : `[${side}<=${box.long}]`);
	return [
		`[aspect_ratio>=1]${long("width")}[height<=${box.short}]`,
		`[aspect_ratio<1][width<=${box.short}]${long("height")}`,
	];
}

/**
 * The configured format with its box and a source's filter applied to every alternative within it. A filter after a
 * group narrows the formats every selector inside it chooses from; audio-only formats have no size, so within a box
 * only streams with video are left, and a preset's "best video within the box + best audio" falls through to its
 * "best" combined stream within the box.
 */
export function within(base: string, box: SizeBox | null, filter: string): string[] {
	if (box === null) return [`(${base})${filter}`];
	return boxFilters(box).map((size) => `(${base})${size}${filter}`);
}
