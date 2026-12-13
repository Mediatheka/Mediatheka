import { casefold, split, strip } from "../../shared/lib/python.ts";

// SearchParser (common/src/searching.py): an optional leading selector "kind:" and inline "key:value" filters
// the selected kind accepts; every other word is a search term.

export type SearchKind = "simple" | "video" | "channel" | "playlist" | "full" | "audiobook";

export type SearchFilters = {
	videoType?: "videos" | "shorts";
	web?: boolean;
	active?: boolean;
	subscribed?: boolean;
	channel?: string;
	lang?: string;
	source?: string;
	fuzzy?: string;
};

const TYPES = new Map<string, ReadonlySet<string>>([
	["simple", new Set()],

	["video", new Set(["channel", "active", "fuzzy"])],
	["channel", new Set(["active", "subscribed", "fuzzy"])],
	["playlist", new Set(["active", "subscribed", "fuzzy"])],
	["full", new Set(["lang", "source", "channel", "fuzzy"])],
]);

/** "a:b:c" split at the first colon, as str.split(":", 1). */
function splitOnce(word: string): [string, string] {
	const at = word.indexOf(":");
	return [word.slice(0, at), word.slice(at + 1)];
}

export function parseSearch(query: string, web = false): { kind: SearchKind; terms: string; filters: SearchFilters } {
	const words = web ? (query.match(/(?:[^\s"]+|"[^"]*"?)+/gu) ?? []) : split(strip(query));
	let kind = "simple";
	const first = words[0];
	if (first?.includes(":") && TYPES.has(splitOnce(first)[0])) {
		words.shift();
		const [selected, value] = splitOnce(first);
		kind = selected;
		if (value) words.unshift(value);
	}
	const filters: SearchFilters = {};
	if (web) {
		const media = words.findIndex((word) => /^type:(video|short|audiobook)$/i.test(word));
		if (media >= 0) {
			const type = words[media]?.toLowerCase();
			if (type === "type:audiobook" && kind === "simple") {
				kind = "audiobook";
				words.splice(media, 1);
			} else if (type !== "type:audiobook" && ["simple", "video", "full"].includes(kind)) {
				if (kind === "simple") kind = "video";
				filters.videoType = type === "type:short" ? "shorts" : "videos";
				words.splice(media, 1);
			}
		}
	}
	const accepted = TYPES.get(kind) ?? new Set<string>();
	const terms: string[] = [];
	const raw = new Map<string, string>();
	for (const word of words) {
		if (word.includes(":")) {
			const [key, value] = splitOnce(word);
			if (accepted.has(key)) {
				raw.set(key, value);
				continue;
			}
		}
		terms.push(word);
	}
	if (web && terms.some((word) => /^[+-]\S|^"|^OR$/.test(word))) filters.web = true;
	for (const [key, value] of raw) {
		if (key === "active" || key === "subscribed") filters[key] = casefold(value) === "yes";
		else if (key === "channel" || key === "lang" || key === "source" || key === "fuzzy") filters[key] = value;
	}
	return { kind: kind as SearchKind, terms: terms.join(" "), filters };
}
