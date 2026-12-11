import {
	booleanField,
	charField,
	choiceField,
	type Field,
	FieldError,
	integerField,
	type Json,
	rollingWindowSizeField,
	ServerError,
} from "../../shared/lib/drf-fields.ts";
import type { CustomTheme } from "./custom-theme.ts";

// Port of django:appsettings/src/config.py (CONFIG_DEFAULTS, the TypedDicts) and
// django:appsettings/serializers.py (AppConfigSerializer and its sections).

export const PRESETS = ["archive_all", "keep_latest", "custom"] as const;
export type Preset = (typeof PRESETS)[number];

export type SubscriptionsSettings = {
	channel_size: number;
	live_channel_size: number;
	shorts_channel_size: number;
	auto_start: boolean;
	podcast_detection: boolean;
	/** Applied to new subscriptions made without an explicit preset. */
	default_preset: Preset;
	default_keep_latest: number;
};

export type DownloadsSettings = {
	limit_speed: number | null;
	sleep_interval: number | null;
	format: string | null;
	format_sort: string | null;
	subtitle: string | null;
	subtitle_source: "user" | "auto" | null;
	subtitle_index: boolean;
	cookie_import: boolean;
	pot_provider_url: string | null;
	throttledratelimit: number | null;
	integrate_sponsorblock: boolean;
	/** A PCRE2 pattern: a video of any channel whose title matches is ignored before download. */
	title_filter?: string | null;
};

// Cast is always on, so the former enable_cast setting is gone.
export type ApplicationSection = { custom_theme?: CustomTheme };

/** app_settings.sections as Django's AppConfigType describes it. */
export type AppSettings = {
	subscriptions: SubscriptionsSettings;
	downloads: DownloadsSettings;
	application: ApplicationSection;
};

/** AppConfig.CONFIG_DEFAULTS: what the first start stores. */
export const SETTINGS_DEFAULTS: AppSettings = {
	subscriptions: {
		channel_size: 50,
		live_channel_size: 50,
		shorts_channel_size: 50,
		auto_start: false,
		podcast_detection: false,
		default_preset: "keep_latest",
		default_keep_latest: 30,
	},
	downloads: {
		limit_speed: null,
		sleep_interval: 10,
		format: null,
		format_sort: null,
		subtitle: null,
		subtitle_source: null,
		subtitle_index: false,
		cookie_import: false,
		pot_provider_url: null,
		throttledratelimit: null,
		integrate_sponsorblock: false,
	},
	application: {},
};

type Declared = Field<unknown> & {
	/** required=False: a missing stored key is left out of the answer instead of failing. */
	optional?: boolean;
	/** default=…: a missing stored key is answered with it. */
	fallback?: Json;
	writeOnly?: boolean;
	/** Not in Django: a missing stored key is left out even when null is allowed, so answers recorded there stay as they are. */
	omitMissing?: boolean;
};

const optional = (field: Field<unknown>): Declared => ({ ...field, optional: true });

// Declaration order is the order of the answer and of the error object.
const SECTIONS: Record<keyof AppSettings, Record<string, Declared>> = {
	subscriptions: {
		channel_size: optional(integerField({ allowNull: true })),
		live_channel_size: optional(integerField({ allowNull: true })),
		shorts_channel_size: optional(integerField({ allowNull: true })),
		auto_start: optional(booleanField()),
		// BooleanField(default=False); a partial update never applies the default.
		podcast_detection: { ...booleanField(), fallback: false },
		default_preset: optional(choiceField(PRESETS, { allowNull: false })),
		default_keep_latest: optional(rollingWindowSizeField()),
	},
	downloads: {
		limit_speed: integerField({ allowNull: true }),
		sleep_interval: integerField({ allowNull: true }),
		format: charField({ allowNull: true }),
		format_sort: charField({ allowNull: true }),
		subtitle: charField({ allowNull: true }),
		subtitle_source: choiceField(["auto", "user"], { allowNull: true }),
		subtitle_index: booleanField(),
		cookie_import: booleanField(),
		pot_provider_url: charField({ allowNull: true }),
		throttledratelimit: integerField({ allowNull: true }),
		integrate_sponsorblock: booleanField(),
		title_filter: {
			allowNull: true,
			omitMissing: true,
			// A pattern keeps its spaces; none at all is no filter. The router compiles it before it is stored.
			parse(value) {
				if (typeof value !== "string") throw new FieldError("Not a valid string.");
				return value === "" ? null : value;
			},
			represent: (value) => value,
		},
	},
	application: {
		theme_url: {
			allowNull: true,
			writeOnly: true,
			parse(value) {
				if (typeof value !== "string") throw new FieldError("Enter a tweakcn theme URL.");
				return value;
			},
			represent: (value) => value,
		},
	},
};

const SECTION_NAMES = Object.keys(SECTIONS) as (keyof AppSettings)[];

/** A validated partial update: only the sections and keys the request named. */
type WritableSettings = Omit<AppSettings, "application"> & {
	application: { theme_url: string | null };
};
export type SettingsUpdate = { [S in keyof WritableSettings]?: Partial<WritableSettings[S]> };

type ErrorBody = { [key: string]: string | string[] | ErrorBody };

export type ParsedUpdate = { update: SettingsUpdate } | { errors: ErrorBody };

const NULL_MESSAGE = "This field may not be null.";

function isObject(value: unknown): value is { [key: string]: Json } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ValidateUnknownFieldsMixin.to_internal_value runs data.keys() before any check, so data
// that is not an object raises AttributeError in Django. Django joins a set, in no fixed order.
function unknownFields(data: Json, allowed: readonly string[]): string | null {
	if (!isObject(data)) throw new ServerError("request data is not an object");
	const unknown = Object.keys(data).filter((key) => !allowed.includes(key));
	return unknown.length > 0 ? `Unknown fields: ${unknown.join(", ")}` : null;
}

function parseSection(
	fields: Record<string, Declared>,
	data: Json,
): { value: Record<string, unknown> } | { errors: ErrorBody } {
	const unknown = unknownFields(data, Object.keys(fields));
	if (unknown) return { errors: { error: unknown } };
	const input = data as { [key: string]: Json };
	const value: Record<string, unknown> = {};
	const errors: ErrorBody = {};
	for (const [name, field] of Object.entries(fields)) {
		if (!(name in input)) continue;
		const raw = input[name] ?? null;
		if (raw === null) {
			if (field.allowNull) value[name] = null;
			else errors[name] = [NULL_MESSAGE];
			continue;
		}
		try {
			value[name] = field.parse(raw);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[name] = [error.message];
		}
	}
	return Object.keys(errors).length > 0 ? { errors } : { value };
}

/**
 * AppConfigSerializer(data=…, partial=True).is_valid(): unknown keys at either level are refused
 * before any value is checked, retired settings included. Throws ServerError where Django fails with 500.
 */
export function parseSettingsUpdate(data: Json): ParsedUpdate {
	// A JSON null body: Serializer.is_valid without data.
	if (data === null) return { errors: { non_field_errors: ["No data provided"] } };
	const unknown = unknownFields(data, SECTION_NAMES);
	if (unknown) return { errors: { error: unknown } };
	const input = data as { [key: string]: Json };
	const update: Record<string, unknown> = {};
	const errors: ErrorBody = {};
	for (const name of SECTION_NAMES) {
		if (!(name in input)) continue;
		const raw = input[name] ?? null;
		if (raw === null) {
			errors[name] = [NULL_MESSAGE];
			continue;
		}
		const parsed = parseSection(SECTIONS[name], raw);
		if ("errors" in parsed) errors[name] = parsed.errors;
		else update[name] = parsed.value;
	}
	return Object.keys(errors).length > 0 ? { errors } : { update: update as SettingsUpdate };
}

/** AppConfig.update_config: a section object merges into the stored one, anything else replaces it. */
export function mergeSettings(stored: Record<string, Json>, update: SettingsUpdate): Record<string, Json> {
	const merged = structuredClone(stored);
	for (const [key, value] of Object.entries(update) as [string, Json][]) {
		const current = merged[key];
		merged[key] = isObject(value) && isObject(current) ? { ...current, ...value } : value;
	}
	return merged;
}

/**
 * AppConfigSerializer(config).data: only declared sections and keys, in declared order, so stored
 * keys of retired settings stay stored but are never answered. Throws ServerError where Django fails.
 */
export function representSettings(stored: Record<string, Json>): AppSettings {
	const out: Record<string, Json> = {};
	for (const name of SECTION_NAMES) {
		if (!(name in stored)) continue;
		const section = stored[name] ?? null;
		if (section === null) {
			out[name] = null;
			continue;
		}
		if (!isObject(section)) throw new ServerError(`stored section ${name} is not an object`);
		const values: Record<string, Json> = {};
		for (const [key, field] of Object.entries(SECTIONS[name])) {
			if (field.writeOnly) continue;
			if (!(key in section)) {
				if (field.omitMissing) continue;
				// Field.get_attribute: default, then null, then skip an optional field, else KeyError.
				if (field.fallback !== undefined) values[key] = field.fallback;
				else if (field.allowNull) values[key] = null;
				else if (!field.optional) throw new ServerError(`stored settings lack ${name}.${key}`);
				continue;
			}
			const value = section[key] ?? null;
			values[key] = value === null ? null : field.represent(value);
		}
		if (name === "application" && isObject(section.custom_theme)) values.custom_theme = section.custom_theme;
		out[name] = values;
	}
	return out as AppSettings;
}

/**
 * AppConfigApiView._serialize_config: ordinary accounts never see the PO token provider URL, nor the global
 * title filter, which only administrators read and write.
 */
export function settingsFor(stored: Record<string, Json>, isAdmin: boolean): AppSettings {
	if (isAdmin) return representSettings(stored);
	const downloads = stored.downloads;
	if (!isObject(downloads)) throw new ServerError("stored settings lack downloads");
	const { title_filter: _, ...shown } = downloads;
	return representSettings({ ...stored, downloads: { ...shown, pot_provider_url: null } });
}
