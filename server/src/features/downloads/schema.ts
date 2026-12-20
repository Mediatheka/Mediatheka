import { type VideoKind, videoKinds } from "../../shared/kinds.ts";
import {
	booleanField,
	charField,
	choiceField,
	type Field,
	FieldError,
	integerField,
	type Json,
	ServerError,
} from "../../shared/lib/drf-fields.ts";
import type { Paginate } from "../../shared/lib/pagination.ts";
import { type QueryDict, split, strip } from "../../shared/lib/python.ts";
import { choiceFilter, sourceFilter } from "../../shared/sources/index.ts";
import { internalId, internalIdMessage, libraryLink } from "../../shared/sources/youtube/library.ts";
import { type LibraryAdd, libraryAdd } from "./youtube-library.ts";

// Request and answer shapes of django:download/serializers.py, field order and DRF messages included (decision 3).

export const VIDEO_TYPES = ["videos", "streams", "shorts", "unknown"] as const;
export const KNOWN_VIDEO_TYPES = ["videos", "streams", "shorts"] as const;
export type VideoType = (typeof VIDEO_TYPES)[number];

/** Download.metadata["ignore_reason"]: why a row is ignored; none is a user's decision. */
export const IGNORE_ROLLING_WINDOW = "rolling_window";
export const IGNORE_MEMBERS_ONLY = "members_only";
/** The channel's own title filter. */
export const IGNORE_TITLE_FILTER = "title_filter";
/** The title filter of the application settings, which applies to every channel. */
export const IGNORE_GLOBAL_TITLE_FILTER = "global_title_filter";
export const IGNORE_REASONS = [
	IGNORE_ROLLING_WINDOW,
	IGNORE_MEMBERS_ONLY,
	IGNORE_TITLE_FILTER,
	IGNORE_GLOBAL_TITLE_FILTER,
] as const;
/** An ignore reason as the lists filter and count it; "none" is a person's decision or a row from before reasons. */
export type IgnoreReasonKey = (typeof IGNORE_REASONS)[number] | "none";

/** DownloadItemSerializer: one queue row as the API shows it. */
export type DownloadWire = Record<string, Json>;
export type DownloadList = { data: DownloadWire[]; paginate: Paginate };

export type FieldErrors = Record<string, Json>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

type OutputField = { field: Field<unknown>; required: boolean };

const ITEM_FIELDS: [string, OutputField][] = [
	["auto_start", { field: booleanField(), required: false }],
	["channel_id", { field: charField({ allowNull: false }), required: true }],
	["channel_indexed", { field: booleanField(), required: true }],
	["channel_name", { field: charField({ allowNull: false }), required: true }],
	["duration", { field: charField({ allowNull: false }), required: true }],
	["message", { field: charField({ allowNull: false }), required: false }],
	[
		"ignore_reason",
		{
			field: choiceField(IGNORE_REASONS, { allowNull: false }),
			required: false,
		},
	],
	["published", { field: charField({ allowNull: true }), required: true }],
	["status", { field: choiceField(["pending", "ignore"], { allowNull: false }), required: false }],
	["timestamp", { field: integerField({ allowNull: true }), required: true }],
	["title", { field: charField({ allowNull: false }), required: true }],
	["vid_thumb_url", { field: charField({ allowNull: true }), required: true }],
	["vid_type", { field: choiceField(VIDEO_TYPES, { allowNull: false }), required: true }],
	["youtube_id", { field: charField({ allowNull: false }), required: true }],
];

/**
 * Serializer.to_representation of a dict: a missing optional field is left out, a missing nullable one is null,
 * a missing required one fails (Django answers 500), and a stored null stays null.
 */
export function representItem(item: Record<string, Json>): DownloadWire {
	const out: DownloadWire = {};
	for (const [name, { field, required }] of ITEM_FIELDS) {
		if (!(name in item)) {
			if (field.allowNull) out[name] = null;
			else if (required) throw new ServerError(`download item without ${name}`);
			continue;
		}
		const value = item[name] as Json;
		out[name] = value === null ? null : field.represent(value);
	}
	return out;
}

// --- query strings ---------------------------------------------------------------------------------------------

/** Field.get_value of an HTML (query) input: a missing optional value is skipped, "" of an optional one too. */
type QueryValue = { kind: "missing" } | { kind: "value"; value: string };

function queryValue(query: QueryDict, name: string, { required = false } = {}): QueryValue {
	const value = query.get(name);
	if (value === undefined) return { kind: "missing" };
	if (value === "" && !required) return { kind: "missing" };
	return { kind: "value", value };
}

type QueryField =
	| { name: string; kind: "choice"; choices: readonly string[]; required?: boolean }
	| { name: string; kind: "char" }
	// One name or several separated by commas, each checked like a choice.
	| { name: string; kind: "sources" | "kinds" }
	| { name: string; kind: "integer" }
	| { name: string; kind: "boolean"; allowNull?: boolean };

/**
 * A DRF Serializer over request.query_params: fields in declaration order, each error list under its name.
 * A BooleanField that is missing reads as False (None when nullable), its default for HTML input;
 * the same field given empty is skipped.
 */
function parseQuery(
	query: QueryDict,
	fields: readonly QueryField[],
	{ rejectUnknown = false } = {},
): Parsed<Record<string, Json>> {
	if (rejectUnknown) {
		const known = new Set(fields.map((field) => field.name));
		const unknown = query.keys().filter((key) => !known.has(key));
		// The mixin raises a plain message, which DRF leaves unwrapped.
		if (unknown.length > 0) return { ok: false, errors: { error: `Unknown fields: ${unknown.join(", ")}` } };
	}
	const errors: FieldErrors = {};
	const value: Record<string, Json> = {};
	for (const field of fields) {
		if (field.kind === "boolean") {
			const raw = query.get(field.name);
			if (raw === undefined) {
				value[field.name] = field.allowNull ? null : false;
				continue;
			}
			if (raw === "") {
				if (field.allowNull) value[field.name] = null;
				continue;
			}
			try {
				value[field.name] = (field.allowNull ? booleanField({ allowNull: true }) : booleanField()).parse(raw);
			} catch (error) {
				if (!(error instanceof FieldError)) throw error;
				errors[field.name] = [error.message];
			}
			continue;
		}
		const required = field.kind === "choice" && field.required === true;
		const got = queryValue(query, field.name, { required });
		if (got.kind === "missing") {
			if (required) errors[field.name] = ["This field is required."];
			continue;
		}
		try {
			if (field.kind === "sources" || field.kind === "kinds") {
				const parsed =
					field.kind === "sources" ? sourceFilter(got.value) : choiceFilter(got.value, Object.values(videoKinds));
				if (!parsed.ok) throw new FieldError(`"${parsed.invalid}" is not a valid choice.`);
				value[field.name] = parsed.names;
			} else if (field.kind === "choice")
				value[field.name] = choiceField(field.choices, { allowNull: false }).parse(got.value);
			else if (field.kind === "integer") value[field.name] = integerField({ allowNull: false }).parse(got.value);
			else {
				// CharField: trimmed, a value blank after trimming is "This field may not be blank."
				if (strip(got.value) === "") throw new FieldError("This field may not be blank.");
				value[field.name] = charField({ allowNull: false }).parse(got.value);
			}
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[field.name] = [error.message];
		}
	}
	return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}

export type ListQuery = {
	filter?: "pending" | "ignore";
	vid_type?: VideoType;
	channel?: string;
	/** Only the rows of these sources; every source without it. */
	source?: string[];
	kind?: VideoKind[];
	q?: string;
	search?: string;
	error: boolean | null;
	ignore_reason?: IgnoreReasonKey;
	channel_unknown: boolean;
	/** Not a query parameter: the pending videos of one download run, as GET /api/task/runs/<task_id>/videos/ lists them. */
	task?: string;
};

/** A channel ID and channel_unknown contradict each other; the list and the summary must not read them differently. */
function channelConflict(value: {
	channel?: string;
	channel_unknown: boolean;
}): { ok: false; errors: FieldErrors } | undefined {
	if (!value.channel || !value.channel_unknown) return undefined;
	return { ok: false, errors: { channel_unknown: ["Use either channel or channel_unknown."] } };
}

/** DownloadListQuerySerializer, with ValidateUnknownFieldsMixin. */
export function parseListQuery(query: QueryDict): Parsed<ListQuery> {
	const parsed = parseQuery(
		query,
		[
			{ name: "filter", kind: "choice", choices: ["pending", "ignore"] },
			{ name: "vid_type", kind: "choice", choices: KNOWN_VIDEO_TYPES },
			{ name: "channel", kind: "char" },
			{ name: "page", kind: "integer" },
			{ name: "q", kind: "char" },
			{ name: "error", kind: "boolean", allowNull: true },
			// Not in Django: the channel's ignored list shows each reason on its own.
			{ name: "ignore_reason", kind: "choice", choices: [...IGNORE_REASONS, "none"] },
			// Not in Django: rows without a channel ID (a members-only lookup without channel metadata), which an
			// empty channel parameter cannot select because it reads as absent.
			{ name: "channel_unknown", kind: "boolean" },
			// Not in Django: text anywhere in the title, or in the channel name when no channel is selected.
			{ name: "search", kind: "char" },
			// Not in Django: only the rows of the sources named, one or several separated by commas.
			{ name: "source", kind: "sources" },
			{ name: "kind", kind: "kinds" },
		],
		{ rejectUnknown: true },
	);
	if (!parsed.ok) return parsed;
	const value = parsed.value as ListQuery;
	return channelConflict(value) ?? { ok: true, value };
}

export type IgnoredQuery = { channel?: string; channel_unknown: boolean; search?: string };

/** GET /api/download/ignored/: optionally one channel, optionally only the rows a search finds. */
export function parseIgnoredQuery(query: QueryDict): Parsed<IgnoredQuery> {
	const parsed = parseQuery(
		query,
		[
			{ name: "channel", kind: "char" },
			{ name: "channel_unknown", kind: "boolean" },
			{ name: "search", kind: "char" },
		],
		{ rejectUnknown: true },
	);
	if (!parsed.ok) return parsed;
	const value = parsed.value as IgnoredQuery;
	return channelConflict(value) ?? { ok: true, value };
}

export type FilterQuery = { filter: "pending" | "ignore"; channel?: string; vid_type?: VideoType };

/** DownloadListQueueDeleteQuerySerializer: bulk delete and aggregations. */
export function parseFilterQuery(query: QueryDict): Parsed<FilterQuery> {
	const parsed = parseQuery(query, [
		{ name: "filter", kind: "choice", choices: ["pending", "ignore"], required: true },
		{ name: "channel", kind: "char" },
		{ name: "vid_type", kind: "choice", choices: KNOWN_VIDEO_TYPES },
	]);
	return parsed.ok ? { ok: true, value: parsed.value as FilterQuery } : parsed;
}

export type BulkQuery = {
	filter: "pending" | "ignore" | "priority";
	channel?: string;
	vid_type?: VideoType;
	error: boolean | null;
};

/** BulkUpdateDowloadQuerySerializer. */
export function parseBulkQuery(query: QueryDict): Parsed<BulkQuery> {
	const parsed = parseQuery(query, [
		{ name: "filter", kind: "choice", choices: ["pending", "ignore", "priority"], required: true },
		{ name: "channel", kind: "char" },
		{ name: "vid_type", kind: "choice", choices: KNOWN_VIDEO_TYPES },
		{ name: "error", kind: "boolean", allowNull: true },
	]);
	return parsed.ok ? { ok: true, value: parsed.value as BulkQuery } : parsed;
}

export type AddQuery = { autostart?: boolean; flat?: boolean; force?: boolean };

/** AddToDownloadQuerySerializer; a flag given empty is absent, one left out is False. */
export function parseAddQuery(query: QueryDict): Parsed<AddQuery> {
	const parsed = parseQuery(query, [
		{ name: "autostart", kind: "boolean" },
		{ name: "flat", kind: "boolean" },
		{ name: "force", kind: "boolean" },
	]);
	return parsed.ok ? { ok: true, value: parsed.value as AddQuery } : parsed;
}

// --- request bodies --------------------------------------------------------------------------------------------

function pyTypeName(value: Json): string {
	if (value === null) return "NoneType";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	if (typeof value === "string") return "str";
	return Array.isArray(value) ? "list" : "dict";
}

function isMapping(value: Json): value is { [key: string]: Json } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Serializer.run_validation of the root: null or a non-dictionary fails as a whole. */
function rootErrors(data: Json): FieldErrors | null {
	if (data === null) return { non_field_errors: ["No data provided"] };
	if (!isMapping(data)) {
		return { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pyTypeName(data)}.`] };
	}
	return null;
}

/** One required field of a JSON body: required, not null, then the field's own parse. */
function bodyField<T>(
	data: { [key: string]: Json },
	name: string,
	field: Field<T>,
): { value: T } | { errors: string[] } {
	if (!(name in data)) return { errors: ["This field is required."] };
	const raw = data[name] as Json;
	if (raw === null) return { errors: ["This field may not be null."] };
	try {
		return { value: field.parse(raw) };
	} catch (error) {
		if (!(error instanceof FieldError)) throw error;
		return { errors: [error.message] };
	}
}

const STATUS_FIELD = choiceField(["pending", "ignore", "ignore-force", "priority"], { allowNull: false });

/** DownloadQueueItemUpdateSerializer. */
export function parseItemUpdate(data: Json): Parsed<{ status: "pending" | "ignore" | "ignore-force" | "priority" }> {
	const root = rootErrors(data);
	if (root) return { ok: false, errors: root };
	const status = bodyField(data as { [key: string]: Json }, "status", STATUS_FIELD);
	return "errors" in status
		? { ok: false, errors: { status: status.errors } }
		: { ok: true, value: { status: status.value } };
}

const BULK_STATUS = choiceField(["pending", "ignore", "priority", "clear_error"], { allowNull: false });

/** BulkUpdateDowloadDataSerializer. */
export function parseBulkUpdate(data: Json): Parsed<{ status: "pending" | "ignore" | "priority" | "clear_error" }> {
	const root = rootErrors(data);
	if (root) return { ok: false, errors: root };
	const status = bodyField(data as { [key: string]: Json }, "status", BULK_STATUS);
	return "errors" in status
		? { ok: false, errors: { status: status.errors } }
		: { ok: true, value: { status: status.value } };
}

export type AddItem = { library?: LibraryAdd; youtube_id: string; status: "pending" | "ignore-force" };

const ADD_STATUS = choiceField(["pending", "ignore-force"], { allowNull: false });
const YOUTUBE_ID = charField({ allowNull: false });

/** AddToDownloadListSerializer: { data: [{ youtube_id, status }] } with ListSerializer's messages. */
export function parseAddList(data: Json): Parsed<AddItem[]> {
	const root = rootErrors(data);
	if (root) return { ok: false, errors: root };
	const body = data as { [key: string]: Json };
	if (!("data" in body)) return { ok: false, errors: { data: ["This field is required."] } };
	const list = body.data as Json;
	if (list === null) return { ok: false, errors: { data: ["This field may not be null."] } };
	if (!Array.isArray(list)) {
		return {
			ok: false,
			errors: { data: { non_field_errors: [`Expected a list of items but got type "${pyTypeName(list)}".`] } },
		};
	}
	const items: AddItem[] = [];
	// DRF 3.18 keys the errors of a list by the index of each failing item.
	const itemErrors: Record<string, FieldErrors> = {};
	for (const [index, entry] of list.entries()) {
		const root = rootErrors(entry);
		if (root) {
			itemErrors[index] = root;
			continue;
		}
		const record = entry as { [key: string]: Json };
		const errors: FieldErrors = {};
		const youtubeId = bodyField(record, "youtube_id", YOUTUBE_ID);
		if ("errors" in youtubeId) errors.youtube_id = youtubeId.errors;
		const status = bodyField(record, "status", ADD_STATUS);
		if ("errors" in status) errors.status = status.errors;
		if ("value" in youtubeId && split(youtubeId.value).some(internalId)) {
			return { ok: false, errors: { error: internalIdMessage } };
		}
		const library = libraryAdd.optional().safeParse(record.library);
		if (
			!library.success ||
			(library.data &&
				(list.length !== 1 ||
					record.status !== "pending" ||
					typeof record.youtube_id !== "string" ||
					!libraryLink(record.youtube_id, library.data.kind)))
		) {
			itemErrors[index] = { library: ["Expected one YouTube link and valid library settings."] };
			continue;
		}
		if ("value" in youtubeId && "value" in status)
			items.push({
				...(library.data ? { library: library.data } : {}),
				youtube_id: youtubeId.value,
				status: status.value,
			});
		else itemErrors[index] = errors;
	}
	return Object.keys(itemErrors).length > 0 ? { ok: false, errors: { data: itemErrors } } : { ok: true, value: items };
}

/** DownloadAggsSerializer. */
export type DownloadAggs = {
	doc_count_error_upper_bound: number;
	sum_other_doc_count: number;
	buckets: { key: string[]; key_as_string: string; doc_count: number }[];
};

/** The ignored rows counted by reason. */
export type IgnoredSummary = { total: number; reasons: Record<IgnoreReasonKey, number> };

/** AsyncTaskResponseSerializer of a started task. */
export type StartedTask = { library_message?: string; message: string; task_id: string; status: "PENDING" };
