import { type Status, statuses } from "../../shared/db/collection.ts";
import { type VideoKind, videoKinds } from "../../shared/kinds.ts";
import {
	booleanField,
	charField,
	choiceField,
	type Field,
	FieldError,
	integerField,
	type Json,
} from "../../shared/lib/drf-fields.ts";
import type { Paginate } from "../../shared/lib/pagination.ts";
import { length, type QueryDict, strip } from "../../shared/lib/python.ts";
import { choiceFilter, sourceFilter } from "../../shared/sources/index.ts";
import type { ChannelWire } from "../channels/index.ts";

// Answers keep Django's shapes (decision 3): video/serializers.py and common/serializers.py, field order included.

export type PlayerWire = {
	watched: boolean;
	watched_date?: number | null;
	duration: number | null;
	duration_str: string | null;
	progress?: number | null;
	position?: number | null;
};

export type VideoWire = {
	active: boolean;
	category: unknown[] | null;
	channel: ChannelWire;
	date_downloaded: number | null;
	description: string | null;
	media_size: number;
	media_url: string;
	player: PlayerWire;
	playlist?: unknown[] | null;
	published: string | null;
	streams: unknown[];
	subtitle_failures?: unknown[] | null;
	subtitles?: unknown[] | null;
	tags: unknown[] | null;
	title: string;
	vid_last_refresh: string;
	vid_thumb_url: string;
	vid_type: string;
	youtube_id: string;
	kind: VideoKind;
	// Only videos of a source other than YouTube have these (videos/wire.ts videoSource).
	source?: string;
	variant?: string | null;
	season?: number | null;
	episode?: number | null;
	/** Epoch seconds of the moment the source stops offering the video; null when it named none. */
	available_until?: number | null;
	video_url?: string;
};

export type VideoList = { data: VideoWire[]; paginate: Paginate };

export type NavItem = {
	youtube_id: string;
	title: string;
	uploader: string | null;
	idx: number;
	downloaded: boolean;
	vid_thumb: string;
};

export type PlaylistNav = {
	playlist_meta: { current_idx: number; playlist_id: string; playlist_name: string; playlist_channel: string };
	playlist_previous: NavItem | null;
	playlist_next: NavItem | null;
};

export type SponsorBlockSegment = { actionType: "skip" | "none"; segment: [number, number] };
export type SponsorBlock = { has_unlocked: boolean; segments: SponsorBlockSegment[] };

export type WatchedBody = { id: string; is_watched: boolean };

export type ErrorBody = { error: string };

/** DRF's validation answer: every failing field with its messages, in field order. */
export type FieldErrors = Record<string, string[]>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export const VIDEO_TYPES = ["videos", "streams", "shorts"] as const;
export const PODCASTS = "podcasts";
const LIST_TYPES = [
	...VIDEO_TYPES,
	"videos,streams,shorts",
	PODCASTS,
	"videos,shorts",
	"videos,streams",
	"shorts,streams",
	"streams,shorts",
	"shorts,videos",
	"streams,videos",
	"none",
] as const;
const WATCH = ["watched", "unwatched", "continue"] as const;
const SORTS = ["published", "downloaded", "duration", "mediasize", "width", "height"] as const;

export type Sort = (typeof SORTS)[number];
export type ListQuery = {
	q?: string;
	status?: Status;
	playlist?: string;
	channel?: string;
	watch?: (typeof WATCH)[number];
	sort?: Sort | "season";
	playlist_sort?: Sort | "title" | "position";
	order?: "asc" | "desc";
	type?: string;
	type_scope?: "channel";
	height?: number;
	/** Not in Django: only the videos of these sources (?source=ard or ?source=ard,zdf); every source without it. */
	source?: string[];
	kind?: VideoKind[];
};

// DRF reads an empty query value of an optional field as if the field were missing.
function optional(query: QueryDict, name: string): string | undefined {
	const value = query.get(name);
	return value === "" ? undefined : value;
}

/** Runs a DRF field on a value; a FieldError becomes that field's error list. */
function run<T>(field: Field<T>, value: Exclude<Json, null>, name: string, errors: FieldErrors): T | undefined {
	try {
		return field.parse(value);
	} catch (error) {
		if (!(error instanceof FieldError)) throw error;
		errors[name] = [error.message];
		return undefined;
	}
}

const QUERY_FIELDS = {
	q: charField({ allowNull: false }),
	status: choiceField(statuses, { allowNull: false }),
	playlist: charField({ allowNull: false }),
	channel: charField({ allowNull: false }),
	watch: choiceField(WATCH, { allowNull: true }),
	sort: choiceField([...SORTS, "season"] as const, { allowNull: false }),
	playlist_sort: choiceField([...SORTS, "title", "position"] as const, { allowNull: false }),
	order: choiceField(["asc", "desc"] as const, { allowNull: false }),
	type_scope: choiceField(["channel"] as const, { allowNull: false }),
	type: choiceField(LIST_TYPES, { allowNull: false }),
	page: integerField({ allowNull: false }),
	height: integerField({ allowNull: false }),
};

/** VideoListQuerySerializer: playlist, channel, watch, sort, order, type, page, height. */
export function parseListQuery(query: QueryDict): Parsed<ListQuery> {
	const errors: FieldErrors = {};
	const value: Record<string, unknown> = {};
	for (const [name, field] of Object.entries(QUERY_FIELDS)) {
		const raw = optional(query, name);
		if (raw === undefined) continue;
		const parsed = run(field as Field<unknown>, raw, name, errors);
		// Only validated here; the pagination reads ?page= again on its own.
		if (parsed !== undefined && name !== "page") value[name] = parsed;
	}
	const kind = optional(query, "kind");
	if (kind !== undefined) {
		const parsed = choiceFilter(kind, Object.values(videoKinds));
		if (parsed.ok) value.kind = parsed.names;
		else errors.kind = [`"${parsed.invalid}" is not a valid choice.`];
	}
	const source = optional(query, "source");
	if (source !== undefined) {
		const parsed = sourceFilter(source);
		if (parsed.ok) value.source = parsed.names;
		else errors.source = [`"${parsed.invalid}" is not a valid choice.`];
	}
	return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: value as ListQuery };
}

function pythonType(value: unknown): string {
	if (Array.isArray(value)) return "list";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

/** A serializer's check that the body is an object. */
function bodyObject(data: unknown): { data: Record<string, unknown> } | { errors: FieldErrors } {
	if (data === null || data === undefined) return { errors: { non_field_errors: ["No data provided"] } };
	if (typeof data !== "object" || Array.isArray(data)) {
		return { errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pythonType(data)}.`] } };
	}
	return { data: data as Record<string, unknown> };
}

// Python's float() of a string: surrounding whitespace, underscores between digits, exponents.
const FLOAT = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;

/** VideoProgressUpdateSerializer: position, a finite float, 0 when missing. */
export function parseProgressBody(body: unknown): Parsed<{ position: number }> {
	const checked = bodyObject(body);
	if ("errors" in checked) return { ok: false, errors: checked.errors };
	if (!Object.hasOwn(checked.data, "position")) return { ok: true, value: { position: 0 } };
	const raw = checked.data.position;
	const fail = (message: string): Parsed<{ position: number }> => ({ ok: false, errors: { position: [message] } });
	if (raw === null) return fail("This field may not be null.");
	let position: number;
	if (typeof raw === "boolean") position = raw ? 1 : 0;
	else if (typeof raw === "number") position = raw;
	else if (typeof raw === "string") {
		if (length(raw) > 1000) return fail("String value too large.");
		const stripped = strip(raw);
		position = FLOAT.test(stripped) ? Number(stripped.replaceAll("_", "")) : Number.NaN;
	} else position = Number.NaN;
	if (!Number.isFinite(position)) return fail("A valid number is required.");
	return { ok: true, value: { position } };
}

/**
 * WatchedDataSerializer: id (CharField) and is_watched (BooleanField). `form` marks a form body,
 * where DRF reads a missing boolean as false.
 */
export function parseWatchedBody(body: unknown, form: boolean): Parsed<WatchedBody> {
	const checked = bodyObject(body);
	if ("errors" in checked) return { ok: false, errors: checked.errors };
	const data = checked.data as Record<string, Json>;
	const errors: FieldErrors = {};
	const field = <T>(name: string, parser: Field<T>, missing?: T): T | undefined => {
		if (!Object.hasOwn(data, name)) {
			if (missing === undefined) errors[name] = ["This field is required."];
			return missing;
		}
		const raw = data[name];
		if (raw === null || raw === undefined) {
			errors[name] = ["This field may not be null."];
			return undefined;
		}
		return run(parser, raw, name, errors);
	};
	const id = field("id", charField({ allowNull: false }));
	const isWatched = field("is_watched", booleanField(), form ? false : undefined);
	if (Object.keys(errors).length || id === undefined || isWatched === undefined) return { ok: false, errors };
	return { ok: true, value: { id, is_watched: isWatched } };
}
