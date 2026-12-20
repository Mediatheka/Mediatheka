import {
	booleanField,
	choiceField,
	type Field,
	FieldError,
	integerField,
	type Json,
	ServerError,
} from "../../shared/lib/drf-fields.ts";

// Port of django:user/src/user_config.py (UserConfigType, _DEFAULT_USER_SETTINGS) and
// django:user/serializers.py (UserMeConfigSerializer).

const STYLESHEETS = ["dark.css", "light.css", "matrix.css", "midnight.css", "custom.css"] as const;
// SortEnum.names(), OrderEnum.values() and VideoTypeEnum.values_known() (video/src/constants.py).
const SORT_BY = ["published", "downloaded", "duration", "mediasize", "width", "height"] as const;
const SORT_ORDER = ["asc", "desc"] as const;
const VIDEO_TYPES = ["videos", "streams", "shorts"] as const;
const VIEW_STYLES = ["grid", "list", "table"] as const;

export type UserConfig = {
	stylesheet: (typeof STYLESHEETS)[number];
	paging: boolean;
	autoplay: boolean;
	theater_mode: boolean;
	playback_speed: number;
	page_size: number;
	sort_by: (typeof SORT_BY)[number];
	sort_order: (typeof SORT_ORDER)[number];
	view_style_home: (typeof VIEW_STYLES)[number];
	view_style_channel: (typeof VIEW_STYLES)[number];
	view_style_downloads: "grid" | "list";
	view_style_playlist: (typeof VIEW_STYLES)[number];
	vid_type_filter: (typeof VIDEO_TYPES)[number] | null;
	grid_items: number;
	hide_watched: boolean | null;
	hide_watched_channel: boolean | null;
	hide_watched_playlist: boolean | null;
	show_ignored_only: boolean;
	show_subed_only: boolean | null;
	show_followed_only: boolean;
	show_subed_only_playlists: boolean | null;
};

/** UserConfig._DEFAULT_USER_SETTINGS: what a new account starts with. */
export const USER_CONFIG_DEFAULTS: UserConfig = {
	stylesheet: "dark.css",
	paging: false,
	autoplay: true,
	theater_mode: false,
	playback_speed: 1,
	page_size: 100,
	sort_by: "published",
	sort_order: "desc",
	view_style_home: "grid",
	view_style_channel: "list",
	view_style_downloads: "list",
	view_style_playlist: "grid",
	vid_type_filter: null,
	grid_items: 3,
	hide_watched: false,
	hide_watched_channel: null,
	hide_watched_playlist: null,
	show_ignored_only: false,
	show_subed_only: null,
	show_followed_only: false,
	show_subed_only_playlists: null,
};

// Declaration order is the order of the answer and of the error object.
const FIELDS: { [K in keyof UserConfig]: Field<UserConfig[K]> } = {
	stylesheet: choiceField(STYLESHEETS, { allowNull: false }),
	paging: booleanField(),
	autoplay: booleanField(),
	theater_mode: booleanField(),
	playback_speed: {
		allowNull: false,
		parse(value) {
			if (
				typeof value !== "number" ||
				value < 0.1 ||
				value > 4 ||
				Math.abs(value * 10 - Math.round(value * 10)) > 1e-9
			) {
				throw new FieldError("Choose a playback speed from 0.1 to 4 in steps of 0.1.");
			}
			return value;
		},
		represent: (value) => value,
	},
	page_size: integerField({ allowNull: false, min: 1, max: 1000 }),
	sort_by: choiceField(SORT_BY, { allowNull: false }),
	sort_order: choiceField(SORT_ORDER, { allowNull: false }),
	view_style_home: choiceField(VIEW_STYLES, { allowNull: false }),
	view_style_channel: choiceField(VIEW_STYLES, { allowNull: false }),
	view_style_downloads: choiceField(["grid", "list"], { allowNull: false }),
	view_style_playlist: choiceField(VIEW_STYLES, { allowNull: false }),
	vid_type_filter: choiceField(VIDEO_TYPES, { allowNull: true }),
	grid_items: integerField({ allowNull: false, min: 3, max: 7 }),
	hide_watched: booleanField({ allowNull: true }),
	hide_watched_channel: booleanField({ allowNull: true }),
	hide_watched_playlist: booleanField({ allowNull: true }),
	show_ignored_only: booleanField(),
	show_subed_only: booleanField({ allowNull: true }),
	show_followed_only: booleanField(),
	show_subed_only_playlists: booleanField({ allowNull: true }),
};

const FIELD_NAMES = Object.keys(FIELDS) as (keyof UserConfig)[];

/** A validated partial update: only the keys the request named. */
export type UserConfigUpdate = Partial<UserConfig>;

export type ParsedUserConfigUpdate = { update: UserConfigUpdate } | { errors: Record<string, string[]> };

export type Stored = { [key: string]: Json };

function isObject(value: unknown): value is Stored {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// type(data).__name__ of a decoded JSON value that is not a dict.
function pyTypeName(data: Json): string {
	if (data === null) return "NoneType";
	if (typeof data === "boolean") return "bool";
	if (typeof data === "number") return Number.isInteger(data) ? "int" : "float";
	if (typeof data === "string") return "str";
	return "list";
}

/**
 * UserMeConfigSerializer(data=…, partial=True).is_valid(). It is a plain Serializer, so keys it does
 * not declare are dropped, never stored. html marks form data, where DRF reads "" of a nullable field as null.
 */
export function parseUserConfigUpdate(data: Json, { html = false } = {}): ParsedUserConfigUpdate {
	if (data === null) return { errors: { non_field_errors: ["No data provided"] } };
	if (!isObject(data)) {
		return { errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${pyTypeName(data)}.`] } };
	}
	const update: Record<string, unknown> = {};
	const errors: Record<string, string[]> = {};
	for (const name of FIELD_NAMES) {
		if (!(name in data)) continue;
		const field: Field<unknown> = FIELDS[name];
		let raw = data[name] ?? null;
		if (html && raw === "" && field.allowNull) raw = null;
		if (raw === null) {
			if (field.allowNull) update[name] = null;
			else errors[name] = ["This field may not be null."];
			continue;
		}
		try {
			update[name] = field.parse(raw);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[name] = [error.message];
		}
	}
	return Object.keys(errors).length > 0 ? { errors } : { update: update as UserConfigUpdate };
}

/**
 * UserConfig.get_config on a stored value: empty values become the defaults, a retired views or likes
 * sort falls back to the default sort, and keys added since are filled in. Returns null when nothing changed.
 * Throws ServerError where Django fails on values that are not an object.
 */
export function normalizeStored(values: unknown): Stored | null {
	// Python's "not values" for the JSON values a jsonb column can hold.
	const empty =
		values === null ||
		values === false ||
		values === 0 ||
		values === "" ||
		(Array.isArray(values) && values.length === 0) ||
		(isObject(values) && Object.keys(values).length === 0);
	if (empty) return { ...USER_CONFIG_DEFAULTS };
	if (!isObject(values)) throw new ServerError("user_settings.values is not a JSON object");
	let changed = false;
	const next: Stored = { ...values };
	if (next.sort_by === "views" || next.sort_by === "likes") {
		next.sort_by = USER_CONFIG_DEFAULTS.sort_by;
		next.sort_order = USER_CONFIG_DEFAULTS.sort_order;
		changed = true;
	}
	for (const [key, value] of Object.entries(USER_CONFIG_DEFAULTS)) {
		if (key in next) continue;
		next[key] = value;
		changed = true;
	}
	return changed ? next : null;
}

/** UserConfig.update_config: the update replaces the named keys, everything else stays. */
export function mergeUserConfig(values: unknown, update: UserConfigUpdate): Stored {
	// Django calls dict.update on the stored value, which fails on anything but an object.
	if (!isObject(values)) throw new ServerError("user_settings.values is not a JSON object");
	return { ...values, ...update };
}

/** UserMeConfigSerializer(config).data on normalized values: declared keys in declared order. */
export function representUserConfig(values: Stored): UserConfig {
	const out: Record<string, Json> = {};
	for (const name of FIELD_NAMES) {
		if (!(name in values)) throw new ServerError(`stored user settings lack ${name}`);
		const value = values[name] ?? null;
		out[name] = value === null ? null : FIELDS[name].represent(value);
	}
	return out as UserConfig;
}
