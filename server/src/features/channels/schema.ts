import { type ChannelKind, channelKinds } from "../../shared/kinds.ts";
import type { Paginate } from "../../shared/lib/pagination.ts";
import { parseInt10, type QueryDict, strip } from "../../shared/lib/python.ts";
import { choiceFilter, sourceFilter } from "../../shared/sources/index.ts";

// Answers keep Django's shapes (decision 3): channel/serializers.py, field order included.

export type ChannelOverwrites = {
	auto_ignore_filter: string | null;
	rolling_window_size: number | null;
	rolling_window_shorts_size: number | null;
	download_format: string | null;
	index_playlists: boolean | null;
	integrate_sponsorblock: boolean | null;
	subscriptions_channel_size: number | null;
	subscriptions_live_channel_size: number | null;
	subscriptions_shorts_channel_size: number | null;
	/** The variants a subscription queues; only for a channel whose source has variants, null for its default. */
	subscriptions_variants?: string[] | null;
	/** Whether downloads take the described sound; only for a channel whose source takes it (ZDF), null for off. */
	download_audio_description?: boolean | null;
};

export type ChannelWire = {
	channel_id: string;
	channel_active: boolean;
	channel_banner_url: string | null;
	channel_thumb_url: string | null;
	channel_tvart_url: string | null;
	channel_description: string | null;
	channel_last_refresh: string;
	channel_name: string;
	channel_overwrites: ChannelOverwrites | null;
	channel_subscribed: boolean;
	channel_followed: boolean;
	channel_tags?: (string | null)[] | null;
	channel_tabs: unknown[] | null;
	kind: ChannelKind;
	// Only channels of a source other than YouTube have these, so the answers for YouTube channels stay as they were.
	/** The channel's source (shared/sources). */
	source?: string;
	/** What the channel is at its source, such as an ARD "show" or "broadcaster"; null where the source says nothing. */
	channel_kind?: string | null;
	/** The channel's page at its source, null for a channel without one. */
	channel_url?: string | null;
};

export type ChannelList = { data: ChannelWire[]; paginate: Paginate };

/** The minimum shown of a channel the caller may not follow yet. */
export type DiscoverItem = Pick<
	ChannelWire,
	"kind" | "channel_id" | "channel_name" | "channel_thumb_url" | "channel_followed"
>;
export type DiscoverList = { data: DiscoverItem[]; paginate: Paginate };

export type FollowState = { channel_id: string; channel_followed: boolean };
export type FollowAllSummary = { count: number };

export type ChannelAggs = {
	total_items: { value: number };
	total_size: { value: number };
	total_duration: { value: number; value_str: string };
};

export type ChannelNav = {
	has_pending: boolean;
	has_ignored: boolean;
	has_playlists: boolean;
	/** False when checks skip regular videos for this channel; the page then opens on another tab. */
	videos_on: boolean;
	has_videos: boolean;
	has_streams: boolean;
	has_shorts: boolean;
	has_podcasts: boolean;
};

export type ErrorBody = { error: string };

/** DRF's validation answer: every failing field with its messages, in field order. */
export type FieldErrors = Record<string, string[]>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

// rest_framework.fields.BooleanField of DRF 3.18; query values are always strings.
const TRUE_VALUES = new Set(["t", "T", "y", "Y", "yes", "Yes", "YES", "true", "True", "TRUE", "on", "On", "ON", "1"]);
const FALSE_VALUES = new Set([
	"f",
	"F",
	"n",
	"N",
	"no",
	"No",
	"NO",
	"false",
	"False",
	"FALSE",
	"off",
	"Off",
	"OFF",
	"0",
]);

// DRF reads an empty query value of an optional field as if the field were missing.
function optional(query: QueryDict, name: string): string | undefined {
	const value = query.get(name);
	return value === "" ? undefined : value;
}

export function parseChannelKinds(query: QueryDict) {
	const kind = optional(query, "kind");
	return kind === undefined ? { ok: true as const, names: undefined } : choiceFilter(kind, channelKinds);
}

export type ListQuery = {
	sort?: "name" | "refreshed" | "videos";
	order?: "asc" | "desc";
	filter?: "subscribed" | "unsubscribed";
	followed: boolean;
	/** Not in Django: only the channels of these sources (?source=ard or ?source=ard,zdf); every source without it. */
	source?: string[];
	kind?: ChannelKind[];
};

/** ChannelListQuerySerializer: filter, followed, page. */
export function parseListQuery(query: QueryDict): Parsed<ListQuery> {
	const errors: FieldErrors = {};
	const value: ListQuery = { followed: false };
	const sort = optional(query, "sort");
	if (sort === "name" || sort === "refreshed" || sort === "videos") value.sort = sort;
	else if (sort !== undefined) errors.sort = [`"${sort}" is not a valid choice.`];
	const order = optional(query, "order");
	if (order === "asc" || order === "desc") value.order = order;
	else if (order !== undefined) errors.order = [`"${order}" is not a valid choice.`];

	const filter = optional(query, "filter");
	if (filter === "subscribed" || filter === "unsubscribed") value.filter = filter;
	else if (filter !== undefined) errors.filter = [`"${filter}" is not a valid choice.`];

	const kind = parseChannelKinds(query);
	if (kind.ok) value.kind = kind.names;
	else errors.kind = [`"${kind.invalid}" is not a valid choice.`];
	const source = optional(query, "source");
	if (source !== undefined) {
		const parsed = sourceFilter(source);
		if (parsed.ok) value.source = parsed.names;
		else errors.source = [`"${parsed.invalid}" is not a valid choice.`];
	}

	const followed = optional(query, "followed");
	if (followed !== undefined) {
		if (TRUE_VALUES.has(followed)) value.followed = true;
		else if (FALSE_VALUES.has(followed)) value.followed = false;
		else errors.followed = ["Must be a valid boolean."];
	}

	// Only validated here; the pagination reads ?page= again on its own.
	const page = optional(query, "page");
	if (page !== undefined) {
		if (page.length > 1000) errors.page = ["String value too large."];
		else if (parseInt10(page.replace(/\.0*\s*$/, "")) === null) errors.page = ["A valid integer is required."];
	}

	return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

/** ChannelSearchQuerySerializer: a required, non-blank q, whitespace stripped. */
export function parseSearchQuery(query: QueryDict): Parsed<{ q: string }> {
	const raw = query.get("q");
	if (raw === undefined) return { ok: false, errors: { q: ["This field is required."] } };
	const q = strip(raw);
	if (q === "") return { ok: false, errors: { q: ["This field may not be blank."] } };
	if (q.includes("\0")) return { ok: false, errors: { q: ["Null characters are not allowed."] } };
	return { ok: true, value: { q } };
}
