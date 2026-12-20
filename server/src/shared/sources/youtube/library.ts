import type { ParsedUrl } from "../../lib/url-parser.ts";
// Copies are slugs just like ordinary YouTube IDs. The last eleven characters
// always name the native video, even when the playlist ID contains underscores.
export const filmsId = "yt_films_holder";
export const seriesId = (playlist: string) => `yt_series_${playlist}`;
export const filmId = (video: string) => `yt_film_${video}`;
export function playlistId(id: string) {
	return /^yt_series_([\w-]{2,128})$/.exec(id)?.[1];
}
export function episodeId(channel: string, video: string) {
	const list = playlistId(channel);
	if (!list) throw new Error("Invalid playlist series");
	return `yt_episode_${list}_${video}`;
}
const copy = /^(?:yt_film|yt_episode_([\w-]{2,128}))_([\w-]{11})$/;
export function nativeVideo(id: string) {
	return copy.exec(id)?.[2] ?? id;
}
export function copyOwner(id: string) {
	const match = copy.exec(id);
	if (!match) return null;
	return match[1] ? seriesId(match[1]) : filmsId;
}

export const internalIdMessage = "Use the original YouTube link instead of an internal archive ID.";
export function internalId(id: string) {
	return id === filmsId || !!copyOwner(id) || !!playlistId(id);
}

export function libraryLink(text: string, kind: "series" | "film"): ParsedUrl | null {
	if (/\s/.test(text.trim())) return null;
	let link: URL;
	try {
		link = new URL(text.trim());
	} catch {
		return null;
	}
	if (!["https:", "http:"].includes(link.protocol) || link.username || link.password) return null;
	const short = link.host === "youtu.be";
	if (!short && !/^(?:(?:www|m|music)\.)?youtube\.com$/.test(link.host)) return null;
	const video = short
		? link.pathname.slice(1)
		: (link.searchParams.get("v") ?? /^\/(?:shorts|live)\/([\w-]+)$/.exec(link.pathname)?.[1]);
	if (kind === "film" && video && /^[\w-]{11}$/.test(video)) return { type: "video", url: video, vid_type: "videos" };
	const list = link.searchParams.get("list");
	if (kind === "series" && !short && !video && link.pathname === "/playlist" && list && /^[\w-]{2,128}$/.test(list))
		return { type: "playlist", url: list, vid_type: "videos" };
	return null;
}

// A playlist can repeat a video. Its first occurrence determines its number.
export function seriesEntries(channelId: string, entries: readonly { id: string }[]) {
	const seen = new Set<string>();
	return entries.flatMap((entry) => {
		if (!/^[\w-]{11}$/.test(entry.id) || seen.has(entry.id)) return [];
		seen.add(entry.id);
		return [{ ...entry, id: episodeId(channelId, entry.id), vid_type: "videos" as const }];
	});
}
