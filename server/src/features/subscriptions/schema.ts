import {
	booleanField,
	charField,
	choiceField,
	type Field,
	FieldError,
	integerField,
	type Json,
	pyStr,
	pyStrip,
	rollingWindowSizeField,
	ServerError,
} from "../../shared/lib/drf-fields.ts";
import { length } from "../../shared/lib/python.ts";
import { matchChannelTitles } from "../../shared/lib/title-match.ts";
import { knownVariants, sourceOverrides, VARIANTS_OVERRIDE } from "../../shared/sources/index.ts";
import { CUSTOM, KEEP_LATEST } from "./presets.ts";
import type { RequestWire } from "./requests.ts";

// Request bodies as django:channel/serializers.py validates them, with DRF's messages and error shapes (decision 3).

export const PRESET_CHOICES = ["archive_all", KEEP_LATEST, CUSTOM] as const;
export type PresetChoice = (typeof PRESET_CHOICES)[number];

type Errors = { [key: string]: string | string[] | Errors };
export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: Errors };

const NULL_MESSAGE = "This field may not be null.";
const REQUIRED_MESSAGE = "This field is required.";

export type ErrorBody = { error: string };
export type RequestList = { data: RequestWire[] };
export type RequestResult = {
	result: "created" | "merged" | "indexed";
	channel_id: string | null;
	request: RequestWire | null;
};
export type SubscribeAllSummary = { count: number; with_window: number; default_preset: unknown };

function isObject(value: unknown): value is { [key: string]: Json } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Serializer.run_validation of a root serializer: no data, then anything but an object. */
function rootObject(data: Json, unknownCheck: boolean): Parsed<{ [key: string]: Json }> {
	if (data === null) return { ok: false, errors: { non_field_errors: ["No data provided"] } };
	// ValidateUnknownFieldsMixin calls data.keys() before anything else checks the type.
	if (unknownCheck && !isObject(data)) throw new ServerError("request data has no keys()");
	if (!isObject(data)) {
		const kind = Array.isArray(data)
			? "list"
			: typeof data === "string"
				? "str"
				: typeof data === "boolean"
					? "bool"
					: Number.isInteger(data)
						? "int"
						: "float";
		return { ok: false, errors: { non_field_errors: [`Invalid data. Expected a dictionary, but got ${kind}.`] } };
	}
	return { ok: true, value: data };
}

/** ValidateUnknownFieldsMixin: refused before any value is checked. Django joins a set, in no fixed order. */
function unknownFields(data: { [key: string]: Json }, allowed: readonly string[]): Errors | null {
	const unknown = Object.keys(data).filter((key) => !allowed.includes(key));
	return unknown.length ? { error: `Unknown fields: ${unknown.join(", ")}` } : null;
}

type Declared = { field: Field<unknown>; required?: boolean };

/** Serializer.to_internal_value over declared fields in order; missing optional fields are left out. */
function parseFields(
	data: { [key: string]: Json },
	fields: Record<string, Declared>,
	errors: Errors,
): Record<string, unknown> {
	const value: Record<string, unknown> = {};
	for (const [name, { field, required }] of Object.entries(fields)) {
		if (!Object.hasOwn(data, name)) {
			if (required) errors[name] = [REQUIRED_MESSAGE];
			continue;
		}
		const raw = data[name] ?? null;
		try {
			if (raw === null) {
				if (!field.allowNull) throw new FieldError(NULL_MESSAGE);
				value[name] = null;
			} else value[name] = field.parse(raw);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[name] = [error.message];
		}
	}
	return value;
}

/** CharField with max_length, and allow_blank and trim_whitespace as given (fields.py CharField). */
function boundedCharField({
	maxLength,
	allowBlank = false,
	allowNull = false,
	trim = true,
}: {
	maxLength?: number;
	allowBlank?: boolean;
	allowNull?: boolean;
	trim?: boolean;
}): Field<string> {
	return {
		allowNull,
		parse(value) {
			const text = pyStr(value);
			// run_validation tests for blank on str() of any value, before the type check.
			if (text === "" || (trim && pyStrip(text) === "")) {
				if (!allowBlank) throw new FieldError("This field may not be blank.");
				return "";
			}
			if (typeof value !== "string" && typeof value !== "number") throw new FieldError("Not a valid string.");
			const parsed = trim ? pyStrip(text) : text;
			if (maxLength !== undefined && length(parsed) > maxLength) {
				throw new FieldError(`Ensure this field has no more than ${maxLength} characters.`);
			}
			if (parsed.includes("\0")) throw new FieldError("Null characters are not allowed.");
			return parsed;
		},
		represent: (value) => pyStr(value),
	};
}

const PRESET_FIELDS: Record<string, Declared> = {
	preset: { field: choiceField(PRESET_CHOICES, { allowNull: false }) },
	keep_latest: { field: rollingWindowSizeField() },
};

export type PresetChoiceInput = { preset?: PresetChoice; keep_latest?: number };

/** ChannelPresetSerializer.validate: keep_latest only goes with keep_latest. */
function presetErrors(value: PresetChoiceInput): Errors | null {
	if ("keep_latest" in value && value.preset !== KEEP_LATEST) {
		return { keep_latest: ["Only valid with preset keep_latest."] };
	}
	return null;
}

/** ChannelPresetSerializer over the preset and keep_latest keys of a request (POST /api/channel/). */
export function parsePreset(data: { [key: string]: Json }): Parsed<PresetChoiceInput> {
	const errors: Errors = {};
	const value = parseFields(data, PRESET_FIELDS, errors) as PresetChoiceInput;
	if (Object.keys(errors).length) return { ok: false, errors };
	const invalid = presetErrors(value);
	return invalid ? { ok: false, errors: invalid } : { ok: true, value };
}

/**
 * The variants a subscription queues: a non-empty list of distinct names any source knows. Whether the channel's
 * own source has them is checked where the channel is known (validateVariants).
 */
function variantsField(): Field<string[]> {
	return {
		allowNull: true,
		parse(value) {
			if (!Array.isArray(value)) throw new FieldError("Expected a list of variant names.");
			if (!value.length) throw new FieldError("Name at least one variant.");
			const known = knownVariants();
			for (const name of value) {
				if (typeof name !== "string" || !known.includes(name)) {
					throw new FieldError(`${JSON.stringify(name)} is not a valid variant.`);
				}
			}
			return [...new Set(value as string[])];
		},
		represent: (value) => value,
	};
}

/** The channel's source must have every variant named; errors in the shape of the other override errors. */
export function variantErrors(variants: readonly string[] | null, chosen: unknown): Errors | null {
	if (!Array.isArray(chosen)) return null;
	const invalid = chosen.filter((name) => !variants?.includes(String(name)));
	if (!invalid.length) return null;
	const message = variants?.length
		? `This channel's source has no variant ${invalid.map((name) => JSON.stringify(name)).join(", ")}.`
		: "This channel's source has no variants.";
	return { channel_overwrites: { [VARIANTS_OVERRIDE]: [message] } };
}

/** A source's own override set for a channel of a source without it; errors in the shape of the other override errors. */
export function sourceOverrideErrors(
	accepted: readonly string[],
	overwrites: Readonly<Record<string, unknown>> | undefined,
): Errors | null {
	const refused = Object.keys(overwrites ?? {}).filter(
		(name) => sourceOverrides().includes(name) && !accepted.includes(name),
	);
	if (!refused.length) return null;
	return {
		channel_overwrites: Object.fromEntries(
			refused.map((name) => [name, ["This channel's source has no such setting."]]),
		),
	};
}

const OVERWRITE_FIELDS: Record<string, Declared> = {
	auto_ignore_filter: { field: boundedCharField({ allowNull: true, allowBlank: true, trim: false }) },
	rolling_window_size: { field: { ...rollingWindowSizeField(), allowNull: true } },
	rolling_window_shorts_size: { field: { ...rollingWindowSizeField(), allowNull: true } },
	download_format: { field: charField({ allowNull: true }) },
	index_playlists: { field: booleanField({ allowNull: true }) },
	integrate_sponsorblock: { field: booleanField({ allowNull: true }) },
	subscriptions_channel_size: { field: integerField({ allowNull: true }) },
	subscriptions_live_channel_size: { field: integerField({ allowNull: true }) },
	subscriptions_shorts_channel_size: { field: integerField({ allowNull: true }) },
	[VARIANTS_OVERRIDE]: { field: variantsField() },
	// Only for a channel whose source takes it (sourceOverrideErrors): ZDF's audio description switch.
	download_audio_description: { field: booleanField({ allowNull: true }) },
};

export type ChannelUpdate = PresetChoiceInput & {
	channel_subscribed?: boolean;
	channel_overwrites?: Record<string, unknown>;
};

/**
 * ChannelUpdateSerializer (POST /api/channel/{id}/): the preset fields, channel_subscribed and the nested overrides,
 * which refuse unknown keys. html is a form body, where a missing boolean counts as false, as DRF reads QueryDicts.
 */
export async function parseChannelUpdate(data: Json, html: boolean): Promise<Parsed<ChannelUpdate>> {
	const root = rootObject(data, false);
	if (!root.ok) return root;
	const input = root.value;
	const errors: Errors = {};
	const value = parseFields(input, PRESET_FIELDS, errors) as ChannelUpdate;
	if (Object.hasOwn(input, "channel_subscribed")) {
		Object.assign(value, parseFields(input, { channel_subscribed: { field: booleanField() } }, errors));
	} else if (html) value.channel_subscribed = false;
	if (Object.hasOwn(input, "channel_overwrites")) {
		const raw = input.channel_overwrites ?? null;
		if (raw === null) errors.channel_overwrites = [NULL_MESSAGE];
		else {
			if (!isObject(raw)) throw new ServerError("channel_overwrites has no keys()");
			const unknown = unknownFields(raw, Object.keys(OVERWRITE_FIELDS));
			if (unknown) errors.channel_overwrites = unknown;
			else {
				const nested: Errors = {};
				const overwrites = parseFields(raw, OVERWRITE_FIELDS, nested);
				const pattern = overwrites.auto_ignore_filter;
				if (typeof pattern === "string" && pattern) {
					try {
						await matchChannelTitles(pattern, []);
					} catch (error) {
						if (!(error instanceof SyntaxError)) throw error;
						nested.auto_ignore_filter = [`Invalid regular expression: ${error.message}`];
					}
				}
				if (Object.keys(nested).length) errors.channel_overwrites = nested;
				else value.channel_overwrites = overwrites;
			}
		}
	}
	if (Object.keys(errors).length) return { ok: false, errors };
	const invalid = presetErrors(value);
	return invalid ? { ok: false, errors: invalid } : { ok: true, value };
}

/** serializer.data after validation: the validated fields in declaration order. */
export function channelUpdateWire(value: ChannelUpdate): Record<string, unknown> {
	const wire: Record<string, unknown> = {};
	for (const key of ["preset", "keep_latest", "channel_subscribed", "channel_overwrites"] as const) {
		if (key in value) wire[key] = value[key];
	}
	return wire;
}

/** ChannelRequestCreateSerializer: one address of at most 300 characters, nothing else. */
export function parseRequestCreate(data: Json): Parsed<{ url: string }> {
	const root = rootObject(data, true);
	if (!root.ok) return root;
	const unknown = unknownFields(root.value, ["url"]);
	if (unknown) return { ok: false, errors: unknown };
	const errors: Errors = {};
	const value = parseFields(
		root.value,
		{ url: { field: boundedCharField({ maxLength: 300 }), required: true } },
		errors,
	);
	return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: value as { url: string } };
}

export type Decision = PresetChoiceInput & { reason: string };

/** ChannelRequestDecisionSerializer: the preset fields and a reason of at most 500 characters, nothing else. */
export function parseDecision(data: Json): Parsed<Decision> {
	const root = rootObject(data, true);
	if (!root.ok) return root;
	const unknown = unknownFields(root.value, ["preset", "keep_latest", "reason"]);
	if (unknown) return { ok: false, errors: unknown };
	const errors: Errors = {};
	const value = parseFields(
		root.value,
		{ ...PRESET_FIELDS, reason: { field: boundedCharField({ maxLength: 500, allowBlank: true }) } },
		errors,
	) as Decision;
	if (Object.keys(errors).length) return { ok: false, errors };
	value.reason ??= "";
	const invalid = presetErrors(value);
	return invalid ? { ok: false, errors: invalid } : { ok: true, value };
}
