import { sponsorBlockKnows } from "../../shared/sources/index.ts";
import type { SponsorBlock, SponsorBlockSegment } from "./schema.ts";

// Live SponsorBlock segments for the player (video/src/sponsorblock.py). Nothing is stored in the
// database: valid answers stay in this process for a day, failures are retried on the next request.

export const API_URL = "https://sponsor.ajay.app/api/skipSegments";
export const CATEGORIES = [
	"sponsor",
	"selfpromo",
	"interaction",
	"intro",
	"outro",
	"preview",
	"music_offtopic",
	"poi_highlight",
	"filler",
] as const;
const CACHE_MS = 24 * 60 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 2000;
// Django's local-memory cache keeps at most 300 entries and culls a third when full.
const MAX_ENTRIES = 300;

/** Looks up a video's segments; null when SponsorBlock is unavailable or answers nonsense. */
export type SponsorBlockLookup = (videoId: string) => Promise<SponsorBlock | null>;

function segment(entry: unknown): SponsorBlockSegment | null {
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
	const { category, segment: times } = entry as Record<string, unknown>;
	if (!CATEGORIES.some((known) => known === category) || !Array.isArray(times) || times.length !== 2) return null;
	const [start, end] = times;
	if (typeof start !== "number" || typeof end !== "number") return null;
	if (!(0 <= start && start < end && end <= Number.MAX_VALUE)) return null;
	// Only sponsor segments ever auto-skip, whatever SponsorBlock suggests.
	return { actionType: category === "sponsor" ? "skip" : "none", segment: [start, end] };
}

async function fetchSegments(fetcher: typeof fetch, userAgent: string, videoId: string): Promise<SponsorBlock | null> {
	const url = new URL(API_URL);
	url.searchParams.append("videoID", videoId);
	for (const category of CATEGORIES) url.searchParams.append("category", category);
	let payload: unknown;
	try {
		const response = await fetcher(url, {
			headers: { "User-Agent": userAgent },
			redirect: "manual",
			signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
		});
		if (response.status === 404) return { has_unlocked: false, segments: [] };
		if (response.status !== 200) return null;
		payload = JSON.parse(await response.text());
	} catch {
		return null;
	}
	if (!Array.isArray(payload)) return null;
	const segments: SponsorBlockSegment[] = [];
	let anyLocked = false;
	for (const entry of payload) {
		const found = segment(entry);
		if (!found) continue;
		segments.push(found);
		const locked = (entry as Record<string, unknown>).locked;
		anyLocked ||= locked === 1 || locked === true;
	}
	if (payload.length && !segments.length) return null;
	return { has_unlocked: segments.length > 0 && !anyLocked, segments };
}

/** A lookup that shares valid answers for a day; `fetch` and `now` are replaceable for tests. */
export function createSponsorBlockLookup({
	version,
	fetch: fetcher = fetch,
	now = Date.now,
}: {
	/** The build version, sent in the User-Agent. */
	version: string;
	fetch?: typeof fetch;
	now?: () => number;
}): SponsorBlockLookup {
	const cache = new Map<string, { value: SponsorBlock; expires: number }>();
	const userAgent = `Mediatheka/${version}`;
	return async (videoId) => {
		// Only the IDs of a source SponsorBlock knows (YouTube's) are ever sent to it.
		if (!sponsorBlockKnows(videoId)) return null;
		const cached = cache.get(videoId);
		if (cached && cached.expires > now()) return cached.value;
		cache.delete(videoId);
		const value = await fetchSegments(fetcher, userAgent, videoId);
		if (value !== null) {
			if (cache.size >= MAX_ENTRIES) {
				for (const key of [...cache.keys()].slice(0, Math.floor(MAX_ENTRIES / 3))) cache.delete(key);
			}
			cache.set(videoId, { value, expires: now() + CACHE_MS });
		}
		return value;
	};
}
