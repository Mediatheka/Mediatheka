import type { Status } from "../../shared/db/collection.ts";
import { casefold, split, strip } from "../../shared/lib/python.ts";

// SearchParser (common/src/searching.py): an optional leading selector "kind:" and inline "key:value" filters
// the selected kind accepts; every other word is a search term.

export type SearchKind = "simple" | "video" | "channel" | "playlist" | "full" | "audiobook";

export type SearchFilters = {
	status?: Status;
	media?: string[];
	videoTypes?: string[];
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

const videos = ["video", "short", "stream"];
const media = [...videos, "audiobook", "channel", "playlist"];
const progress = ["new", "progress", "finished"];
const subscriptionAliases = new Map([
	["subscribed", "yes"],
	["unsubscribed", "no"],
]);
const aliases = new Map([
	["watched", "finished"],
	["unwatched", "new,progress"],
	["unfinished", "new,progress"],
	["not-finished", "new,progress"],
	["ongoing", "progress"],
	["unstarted", "new"],
	["not-started", "new"],
	["in-progress", "progress"],
]);

// Resolve signed lists together so exclusions win regardless of token order.
function selection(words: string[], key: string, options: string[]) {
	const names = key === "status" ? aliases : key === "subscribed" ? subscriptionAliases : undefined;
	const include = new Set<string>(),
		exclude = new Set<string>();
	for (let i = words.length - 1; i >= 0; i--) {
		const word = words[i]?.toLowerCase() ?? "";
		const normalized =
			key === "subscribed"
				? word.replace(/^([+-])(un)?subscribed$/, (_, sign, un) => `${sign}subscribed:${un ? "no" : "yes"}`)
				: word;
		const match = /^([+-]?)(type|status|subscribed):([^:]+)$/i.exec(normalized);
		if (!match?.[3] || match[2] !== key) continue;
		const values = match[3].split(",").flatMap((value) => (names?.get(value) ?? value).split(","));
		if (!values.every((value) => value === "none" || options.includes(value))) continue;
		for (const value of values) (match[1] === "-" ? exclude : include).add(value);
		words.splice(i, 1);
	}
	if (!include.size && !exclude.size) return undefined;
	return options.filter((value) => (!include.size || include.has(value)) && !exclude.has(value));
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
		const options = kind === "simple" ? media : kind === "video" || kind === "full" ? videos : [kind];
		let selected = selection(words, "type", options);
		const scope = selected ?? options;
		if (scope.includes("channel") || scope.includes("playlist")) {
			const subscriptions = selection(words, "subscribed", ["yes", "no"]);
			if (subscriptions && subscriptions.length < 2) {
				selected = subscriptions.length ? scope.filter((value) => value === "channel" || value === "playlist") : [];
				if (!subscriptions.length) kind = "simple";
				else filters.subscribed = subscriptions[0] === "yes";
			}
		}
		if (selected) {
			filters.media = selected;
			filters.videoTypes = selected.filter((value) => videos.includes(value)).map((value) => `${value}s`);
			if (kind === "simple" && selected.length) {
				if (selected.every((value) => videos.includes(value))) kind = "video";
				else if (selected.length === 1) kind = selected[0] ?? "simple";
			}
		}
		if (kind !== "full" && kind !== "channel") {
			const states = selection(words, "status", progress);
			if (states && states.length < progress.length) {
				const value = states.join(",");
				filters.status = value === "new,progress" ? "unfinished" : ((value || "none") as Status);
			}
		}
	}
	const accepted = TYPES.get(kind) ?? new Set<string>();
	const terms: string[] = [];
	const raw = new Map<string, string>();
	for (const word of words) {
		if (word.includes(":")) {
			const [key, value] = splitOnce(word);
			if (accepted.has(key) && !(web && key === "subscribed")) {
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
