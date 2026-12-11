import { z } from "zod";
import type { Info, Listing, Result, YtDlp } from "../../shared/ytdlp/index.ts";
import { guessPartOrder, proposeDetails } from "./details.ts";
import { bookFolder, partFileName } from "./naming.ts";
import { type Chapter, MAX_PARTS, type Preview, type Proposal, type ProposedPart } from "./schema.ts";
import { inReadingOrder, type ParsedLinks, type PartOrder, VIDEO_ID } from "./sources.ts";

// The add flow's "Look up": what YouTube says about the links, without downloading anything.

export type LookupDeps = { ytdlp: Pick<YtDlp, "extractInfo" | "listEntries"> };

const chapter = z.looseObject({ start_time: z.number(), end_time: z.number(), title: z.string().nullish() });

/** The fields of a video's yt-dlp metadata this feature reads. */
export const videoInfo = z.looseObject({
	id: z.string(),
	title: z.string().nullish(),
	channel: z.string().nullish(),
	uploader: z.string().nullish(),
	description: z.string().nullish(),
	duration: z.number().nullish(),
	language: z.string().nullish(),
	chapters: z.array(chapter).nullish(),
	thumbnail: z.string().nullish(),
	thumbnails: z
		.array(z.looseObject({ url: z.string(), preference: z.number().nullish(), width: z.number().nullish() }))
		.nullish(),
});
export type VideoInfo = z.infer<typeof videoInfo>;

const playlistEntry = z.looseObject({
	id: z.string(),
	title: z.string().nullish(),
	duration: z.number().nullish(),
	availability: z.string().nullish(),
});
const playlistInfo = z.looseObject({
	title: z.string().nullish(),
	channel: z.string().nullish(),
	uploader: z.string().nullish(),
	description: z.string().nullish(),
	entries: z.array(playlistEntry),
});

/** The chapters a part embeds, in seconds. */
export function chaptersOf(info: VideoInfo): Chapter[] {
	return (info.chapters ?? []).map((entry) => ({
		start: entry.start_time,
		end: entry.end_time,
		title: entry.title ?? null,
	}));
}

// yt-dlp lists a playlist's removed and private videos with these titles or availabilities.
const GONE_TITLE = /^\[(private|deleted|unavailable) video\]$/i;
const GONE = new Set(["private", "needs_auth", "subscriber_only", "premium_only"]);

export function entryAvailable(entry: { title?: string | null; availability?: string | null }): boolean {
	return Boolean(entry.title) && !GONE_TITLE.test(entry.title ?? "") && !GONE.has(entry.availability ?? "");
}

export const playlistUrl = (playlistId: string) => `https://www.youtube.com/playlist?list=${playlistId}`;

/** A failed lookup the user can act on, with YouTube's reason. */
export class LookupError extends Error {
	override name = "LookupError";
}

/** A playlist's entries in its own order, or null when YouTube does not list it. */
export async function readPlaylist(
	ytdlp: Pick<YtDlp, "listEntries">,
	playlistId: string,
): Promise<{ ok: true; listing: z.infer<typeof playlistInfo> } | { ok: false; message: string }> {
	const result: Result<Listing> = await ytdlp.listEntries(playlistUrl(playlistId));
	if (!result.ok) return { ok: false, message: result.failure.message };
	const parsed = playlistInfo.safeParse(result.value);
	if (!parsed.success) return { ok: false, message: "YouTube returned an incomplete playlist" };
	// IDs name staging folders and files: anything but a plain video ID is dropped here, before it is stored.
	return {
		ok: true,
		listing: { ...parsed.data, entries: parsed.data.entries.filter((entry) => VIDEO_ID.test(entry.id)) },
	};
}

/** File names as a book with these parts in reading order would get them. */
export function preview(
	kind: Proposal["source_kind"],
	details: Proposal["details"],
	parts: readonly { youtube_id: string; title: string | null }[],
): Preview {
	return {
		folder: bookFolder(details),
		files: parts.map((part, index) =>
			partFileName(details, kind, { position: index + 1, title: part.title, youtubeId: part.youtube_id }, parts.length),
		),
	};
}

const GONE_KINDS: ReadonlySet<string> = new Set(["unavailable", "private", "members_only"]);

async function lookupVideos(ytdlp: LookupDeps["ytdlp"], ids: readonly string[]) {
	const infos: (VideoInfo | null)[] = [];
	// A few at a time: a pasted list is short, and YouTube throttles bursts.
	for (let at = 0; at < ids.length; at += 4) {
		const batch = await Promise.all(
			ids.slice(at, at + 4).map(async (id) => {
				const result: Result<Info> = await ytdlp.extractInfo(id);
				if (!result.ok) {
					// Only what YouTube says is gone counts as unavailable (and is stored as skipped); anything else may
					// pass, so the lookup fails and can simply be repeated.
					if (GONE_KINDS.has(result.failure.kind)) return null;
					throw new LookupError(`YouTube did not answer for video ${id}; try the lookup again.`);
				}
				const parsed = videoInfo.safeParse(result.value);
				if (!parsed.success) throw new LookupError(`YouTube returned incomplete details for video ${id}; try again.`);
				return parsed.data;
			}),
		);
		infos.push(...batch);
	}
	return infos;
}

export async function lookup(deps: LookupDeps, links: ParsedLinks): Promise<Proposal> {
	if (links.kind === "playlist") {
		const read = await readPlaylist(deps.ytdlp, links.playlistId);
		if (!read.ok) throw new LookupError(`YouTube does not list this playlist: ${read.message}`);
		const { listing } = read;
		const parts: ProposedPart[] = listing.entries.map((entry) => {
			const available = entryAvailable(entry);
			return {
				youtube_id: entry.id,
				title: available ? (entry.title ?? null) : null,
				duration: entry.duration ?? null,
				chapter_count: null,
				available,
			};
		});
		if (parts.length === 0) throw new LookupError("This playlist has no videos.");
		if (parts.length > MAX_PARTS) {
			throw new LookupError(`This playlist has ${parts.length} videos; an audiobook has at most ${MAX_PARTS} parts.`);
		}
		const titles = parts.map((part) => part.title);
		const details = proposeDetails({
			kind: "playlist",
			title: listing.title ?? links.playlistId,
			channel: listing.channel ?? listing.uploader ?? null,
			description: listing.description ?? null,
			partTitles: titles,
		});
		const order: PartOrder = guessPartOrder(titles);
		return {
			source_kind: "playlist",
			playlist_id: links.playlistId,
			youtube_title: listing.title ?? links.playlistId,
			channel_name: listing.channel ?? listing.uploader ?? null,
			details,
			needs_details: details.author === null,
			part_order: order,
			parts,
			...preview("playlist", details, inReadingOrder(parts, order)),
		};
	}
	const infos = await lookupVideos(deps.ytdlp, links.videoIds);
	const first = infos.find((info) => info !== null);
	if (!first) {
		throw new LookupError(
			links.kind === "video"
				? "This video is not available on YouTube."
				: "None of these videos is available on YouTube.",
		);
	}
	const parts: ProposedPart[] = links.videoIds.map((id, index) => {
		const info = infos[index] ?? null;
		return {
			youtube_id: id,
			title: info?.title ?? null,
			duration: info?.duration === undefined || info.duration === null ? null : Math.round(info.duration),
			chapter_count: info ? chaptersOf(info).length : null,
			available: info !== null,
		};
	});
	const details = proposeDetails({
		kind: "video",
		title: first.title ?? first.id,
		channel: first.channel ?? first.uploader ?? null,
		description: first.description ?? null,
		language: first.language ?? null,
	});
	return {
		source_kind: links.kind,
		playlist_id: null,
		youtube_title: first.title ?? first.id,
		channel_name: first.channel ?? first.uploader ?? null,
		details,
		needs_details: details.author === null,
		part_order: "playlist",
		parts,
		...preview(links.kind, details, parts),
	};
}
