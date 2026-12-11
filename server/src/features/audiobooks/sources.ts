// What a book comes from: one video, one playlist, or videos pasted in reading order, and the order of its
// parts. Pure; lookup.ts asks YouTube.

export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
export const PLAYLIST_ID = /^[A-Za-z0-9_-]{13,64}$/;
const MAX_LINKS = 500;

export type PartOrder = "playlist" | "reversed";

export type ParsedLinks =
	| { kind: "video"; videoIds: [string] }
	| { kind: "list"; videoIds: string[] }
	| { kind: "playlist"; playlistId: string };

/** Input the user can fix; the message says what is wrong. */
export class LinkError extends Error {
	override name = "LinkError";
}

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);

function shown(token: string): string {
	return token.length > 60 ? `${token.slice(0, 57)}…` : token;
}

/** One link or bare ID. A watch link inside a playlist means the video. */
function readLink(token: string): { video: string } | { playlist: string } {
	if (VIDEO_ID.test(token)) return { video: token };
	if (/^(PL|OL|UU|FL|RD)/.test(token) && PLAYLIST_ID.test(token)) return { playlist: token };
	let url: URL;
	try {
		url = new URL(/^https?:\/\//i.test(token) ? token : `https://${token}`);
	} catch {
		throw new LinkError(`Not a YouTube video or playlist link: ${shown(token)}`);
	}
	const host = url.hostname.toLowerCase();
	const path = url.pathname.split("/").filter(Boolean);
	let video: string | undefined;
	if (host === "youtu.be") video = path[0];
	else if (YOUTUBE_HOSTS.has(host)) {
		if (path[0] === "watch") video = url.searchParams.get("v") ?? undefined;
		else if (["shorts", "live", "embed", "v"].includes(path[0] ?? "")) video = path[1];
		else if (path[0] === "playlist") {
			const list = url.searchParams.get("list") ?? "";
			if (PLAYLIST_ID.test(list)) return { playlist: list };
		}
	}
	if (video && VIDEO_ID.test(video)) return { video };
	throw new LinkError(`Not a YouTube video or playlist link: ${shown(token)}`);
}

/**
 * The links of the add form, one per line or separated by spaces: one playlist, one video, or several videos in
 * reading order (a repeated video counts once).
 */
export function parseLinks(input: string): ParsedLinks {
	const tokens = input.split(/\s+/).filter(Boolean);
	if (tokens.length === 0) throw new LinkError("Paste at least one YouTube link.");
	if (tokens.length > MAX_LINKS) throw new LinkError(`At most ${MAX_LINKS} links at once.`);
	const links = tokens.map(readLink);
	const playlists = links.flatMap((link) => ("playlist" in link ? [link.playlist] : []));
	if (playlists.length > 0) {
		if (links.length > 1) throw new LinkError("A playlist becomes a book of its own; add it without other links.");
		return { kind: "playlist", playlistId: playlists[0] as string };
	}
	const videoIds = [...new Set(links.flatMap((link) => ("video" in link ? [link.video] : [])))];
	const [first, ...rest] = videoIds;
	if (first === undefined) throw new LinkError("Paste at least one YouTube link.");
	return rest.length === 0 ? { kind: "video", videoIds: [first] } : { kind: "list", videoIds };
}

/** A playlist's entries in reading order: as listed, or reversed for playlists that list the newest first. */
export function inReadingOrder<T>(entries: readonly T[], order: PartOrder): T[] {
	return order === "reversed" ? [...entries].reverse() : [...entries];
}

/**
 * Entries of a playlist that are not parts yet, in reading order, to append at the end of the book: positions of
 * existing parts never change, whichever end of the playlist new videos appear at.
 */
export function newEntries<T extends { id: string }>(
	existing: Iterable<string>,
	playlist: readonly T[],
	order: PartOrder,
): T[] {
	const known = new Set(existing);
	const seen = new Set<string>();
	return inReadingOrder(playlist, order).filter((entry) => {
		if (known.has(entry.id) || seen.has(entry.id)) return false;
		seen.add(entry.id);
		return true;
	});
}
