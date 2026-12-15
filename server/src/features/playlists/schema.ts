import { type Status, statuses } from "../../shared/db/collection.ts";
import { booleanField, charField, choiceField, integerField, type Json } from "../../shared/lib/drf-fields.ts";
import { type FieldErrors, type Parsed, parseFlat, pyTypeName, type Spec } from "../../shared/lib/drf-serializer.ts";
import type { Paginate } from "../../shared/lib/pagination.ts";
import type { QueryDict } from "../../shared/lib/python.ts";

// Answers keep Django's shapes (decision 3): playlist/serializers.py, field order included.

export type { FieldErrors, Parsed };

export type PlaylistEntryWire = {
	youtube_id: string;
	title: string;
	uploader: string | null;
	idx: number;
	downloaded: boolean;
};

/** PlaylistSerializer. */
export type PlaylistWire = {
	playlist_active: boolean;
	playlist_channel: string;
	playlist_channel_id: string;
	playlist_description?: string | null;
	playlist_entries: PlaylistEntryWire[];
	playlist_id: string;
	playlist_last_refresh: string;
	playlist_name: string;
	playlist_subscribed: boolean;
	playlist_sort_order: string;
	playlist_thumbnail: string | null;
	playlist_type: string;
	_index?: string | null;
	_score?: number | null;
};

export type PlaylistList = { data: PlaylistWire[]; paginate: Paginate };
export type ErrorBody = { error: string };
/** AsyncTaskResponseSerializer of a started task. */
export type StartedTask = { message: string; task_id: string; status: "PENDING" };

export const SORT_ORDERS = ["top", "bottom"] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];
export const PLAYLIST_TYPES = ["regular", "custom"] as const;
export const CUSTOM_ACTIONS = ["create", "remove", "up", "down", "top", "bottom"] as const;
export type CustomAction = (typeof CUSTOM_ACTIONS)[number];

function queryData(query: QueryDict, names: readonly string[]): { [key: string]: Json } {
	const data: { [key: string]: Json } = {};
	for (const name of names) {
		const value = query.get(name);
		if (value !== undefined) data[name] = value;
	}
	return data;
}

const LIST_SORTS = ["name", "channel", "refreshed", "videos"] as const;
export type ListQuery = {
	q?: string;
	status?: Status;
	sort?: (typeof LIST_SORTS)[number];
	order?: "asc" | "desc";
	channel?: string;
	subscribed?: boolean | null;
	type?: "regular" | "custom" | "none";
};

/** PlaylistListQuerySerializer: channel, subscribed, type, page. */
export function parseListQuery(query: QueryDict): Parsed<ListQuery> {
	const specs: Record<string, Spec> = {
		q: { field: charField({ allowNull: false }), required: false },
		status: { field: choiceField(statuses, { allowNull: false }), required: false },
		sort: { field: choiceField(LIST_SORTS, { allowNull: false }), required: false },
		order: { field: choiceField(["asc", "desc"] as const, { allowNull: false }), required: false },
		channel: { field: charField({ allowNull: false }), required: false },
		// BooleanField(allow_null=True) reads a missing value as None.
		subscribed: { field: booleanField({ allowNull: true }), required: false, emptyHtml: null },
		type: { field: choiceField([...PLAYLIST_TYPES, "none"], { allowNull: false }), required: false },
		// Only validated here; the pagination reads ?page= again on its own.
		page: { field: integerField({ allowNull: false }), required: false },
	};
	return parseFlat(queryData(query, Object.keys(specs)), specs, { html: true }) as Parsed<ListQuery>;
}

/** PlaylistDeleteQuerySerializer: delete_videos, False when missing. */
export function parseDeleteQuery(query: QueryDict): Parsed<{ delete_videos: boolean }> {
	const specs: Record<string, Spec> = {
		delete_videos: { field: booleanField(), required: false, emptyHtml: false },
	};
	const parsed = parseFlat(queryData(query, ["delete_videos"]), specs, { html: true });
	if (!parsed.ok) return parsed;
	return { ok: true, value: { delete_videos: parsed.value.delete_videos === true } };
}

/** PlaylistListCustomPostSerializer. */
export function parseCustomCreate(data: Json, { html = false } = {}): Parsed<{ playlist_name: string }> {
	return parseFlat(
		data,
		{ playlist_name: { field: charField({ allowNull: false }), required: true } },
		{ html },
	) as Parsed<{
		playlist_name: string;
	}>;
}

/** PlaylistCustomPostSerializer. */
export function parseCustomAction(
	data: Json,
	{ html = false } = {},
): Parsed<{ action: CustomAction; video_id: string }> {
	return parseFlat(
		data,
		{
			action: { field: choiceField(CUSTOM_ACTIONS, { allowNull: false }), required: true },
			video_id: { field: charField({ allowNull: false }), required: true },
		},
		{ html },
	) as Parsed<{ action: CustomAction; video_id: string }>;
}

export type SingleUpdate = { playlist_subscribed?: boolean; playlist_sort_order?: SortOrder };

/** PlaylistSingleUpdate; form data without playlist_subscribed reads as False (BooleanField.default_empty_html). */
export function parseSingleUpdate(data: Json, { html = false } = {}): Parsed<SingleUpdate> {
	return parseFlat(
		data,
		{
			playlist_subscribed: { field: booleanField(), required: false, emptyHtml: false },
			playlist_sort_order: { field: choiceField(SORT_ORDERS, { allowNull: false }), required: false },
		},
		{ html },
	) as Parsed<SingleUpdate>;
}

// ChoiceField(choices=[True]) compares str(data) with "True".
const SUBSCRIBE_CHOICE = choiceField(["True"], { allowNull: false });

const DATA_ITEM = /^data\[([0-9]+)\](.*)$/;

/** PlaylistBulkAddSerializer: data, a list of {playlist_id, playlist_subscribed: True}. Returns the playlist IDs. */
export function parseBulkAdd(data: Json, { html = false } = {}): Parsed<string[]> {
	if (data === null) return { ok: false, errors: { non_field_errors: ["No data provided"] } };
	if (typeof data !== "object" || Array.isArray(data)) {
		return {
			ok: false,
			errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pyTypeName(data)}.`] },
		};
	}
	let items: Json | undefined;
	if (html) {
		// html.parse_html_list: data[0] is an item, data[0]playlist_id a key of one.
		const byIndex = new Map<number, Json>();
		for (const [key, value] of Object.entries(data)) {
			const match = DATA_ITEM.exec(key);
			if (!match) continue;
			const index = Number(match[1]);
			const field = match[2] ?? "";
			const item = byIndex.get(index);
			if (!field) byIndex.set(index, value);
			else if (typeof item === "object" && item !== null && !Array.isArray(item)) item[field] = value;
			else byIndex.set(index, { [field]: value });
		}
		items = byIndex.size ? [...byIndex].sort(([a], [b]) => a - b).map(([, item]) => item) : undefined;
	} else if ("data" in data) {
		items = data.data ?? null;
	}
	if (items === undefined) return { ok: false, errors: { data: ["This field is required."] } };
	if (items === null) return { ok: false, errors: { data: ["This field may not be null."] } };
	if (!Array.isArray(items)) {
		return {
			ok: false,
			errors: { data: { non_field_errors: [`Expected a list of items but got type "${pyTypeName(items)}".`] } },
		};
	}
	const ids: string[] = [];
	// LIST_SERIALIZER_ERRORS_AS_DICT, DRF 3.18's default: the failing items by index.
	const itemErrors: { [index: string]: Json } = {};
	for (const [index, item] of items.entries()) {
		// A null item fails like any field, as a list of messages; "No data provided" is only the top level's.
		if (item === null) {
			itemErrors[index] = ["This field may not be null."];
			continue;
		}
		const parsed = parseFlat(
			item,
			{
				playlist_id: { field: charField({ allowNull: false }), required: true },
				playlist_subscribed: { field: SUBSCRIBE_CHOICE, required: true },
			},
			{ html },
		);
		if (parsed.ok) ids.push(parsed.value.playlist_id as string);
		else itemErrors[index] = parsed.errors;
	}
	if (Object.keys(itemErrors).length) return { ok: false, errors: { data: itemErrors } };
	return { ok: true, value: ids };
}
