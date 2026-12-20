import { channelKinds } from "../../shared/kinds.ts";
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
} from "../../shared/lib/drf-fields.ts";
import { sourceName } from "../../shared/sources/index.ts";
import type { ChannelData } from "../channels/index-channel.ts";
import { EmbedError } from "./embed-error.ts";

// The checks of channel.serializers.ChannelSerializer and video.serializers.VideoSerializer that
// IndexFromEmbed applies to a block read from a file: serializer.data keeps only the declared fields that were
// given, converted (CharField strips whitespace and turns numbers into text). Invalid data is refused as a
// whole, which the rescan reports and the import treats as a file without a usable block.

type Spec = { field: Field<unknown>; required: boolean };

const char = (allowNull = false): Field<string> => charField({ allowNull });

/** CharField(allow_blank=True) */
function blankChar(allowNull: boolean): Field<string> {
	const strict = charField({ allowNull });
	return {
		...strict,
		parse(value) {
			if (typeof value !== "object" && pyStrip(pyStr(value)) === "") return "";
			return strict.parse(value);
		},
	};
}

/** ListField(child=...): a list (not a string or an object), every item valid. */
function listOf(child: Field<unknown>): Field<unknown[]> {
	return {
		allowNull: false,
		parse(value) {
			if (!Array.isArray(value)) throw new FieldError(`Expected a list of items but got type "${typeName(value)}".`);
			return value.map((item) => run(child, item, true));
		},
		represent: (value) => value,
	};
}

/** A nested serializer, or many of them. */
function nested(specs: Record<string, Spec>, { many = false } = {}): Field<unknown> {
	return {
		allowNull: false,
		parse(value) {
			if (many) {
				if (!Array.isArray(value)) throw new FieldError(`Expected a list of items but got type "${typeName(value)}".`);
				return value.map((item) => validate(specs, item));
			}
			return validate(specs, value);
		},
		represent: (value) => value,
	};
}

function typeName(value: Json): string {
	if (typeof value === "string") return "str";
	if (Array.isArray(value)) return "list";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return value === null ? "NoneType" : "dict";
}

function run(field: Field<unknown>, value: Json | undefined, required: boolean): unknown {
	if (value === undefined) {
		if (required) throw new FieldError("This field is required.");
		return undefined;
	}
	if (value === null) {
		if (!field.allowNull) throw new FieldError("This field may not be null.");
		return null;
	}
	return field.parse(value);
}

function validate(specs: Record<string, Spec>, data: Json): Record<string, unknown> {
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new FieldError(`Invalid data. Expected a dictionary, but got ${typeName(data)}.`);
	}
	const out: Record<string, unknown> = {};
	for (const [name, { field, required }] of Object.entries(specs)) {
		const value = run(field, Object.hasOwn(data, name) ? data[name] : undefined, required);
		// Field.get_attribute: a field left out is skipped, unless it allows null; then it is represented as None.
		if (value !== undefined) out[name] = value;
		else if (field.allowNull) out[name] = null;
	}
	return out;
}

const VIDEO_TYPES = ["videos", "streams", "shorts"] as const;

const required = (field: Field<unknown>): Spec => ({ field, required: true });
const optional = (field: Field<unknown>): Spec => ({ field, required: false });

// ChannelSerializer without channel_overwrites, which IndexFromEmbed never takes from a file.
const CHANNEL: Record<string, Spec> = {
	channel_id: required(char()),
	kind: optional(choiceField(channelKinds, { allowNull: false })),
	channel_active: required(booleanField()),
	channel_banner_url: optional(char(true)),
	channel_thumb_url: optional(char(true)),
	channel_tvart_url: optional(char(true)),
	channel_description: optional(char(true)),
	channel_last_refresh: required(char()),
	channel_name: required(char()),
	channel_subscribed: required(booleanField()),
	channel_followed: optional(booleanField()),
	channel_tags: optional(listOf(char())),
	channel_tabs: required(listOf(choiceField(VIDEO_TYPES, { allowNull: false }))),
	_index: optional(char()),
	_score: optional(integerField({ allowNull: false })),
};

const PLAYER: Record<string, Spec> = {
	watched: required(booleanField()),
	watched_date: optional(integerField({ allowNull: false })),
	duration: required(integerField({ allowNull: false })),
	duration_str: required(char()),
	progress: optional(floatField()),
	position: optional(floatField()),
};

const STREAM: Record<string, Spec> = {
	bitrate: required(integerField({ allowNull: false })),
	codec: required(char()),
	height: optional(integerField({ allowNull: false })),
	index: required(integerField({ allowNull: false })),
	type: required(choiceField(["video", "audio"], { allowNull: false })),
	width: optional(integerField({ allowNull: false })),
};

const SUBTITLE: Record<string, Spec> = {
	ext: required(choiceField(["json3", "vtt"], { allowNull: false })),
	lang: required(char()),
	media_url: required(char()),
	name: required(char()),
	source: required(choiceField(["user", "auto", "file"], { allowNull: false })),
	url: required(char(true)),
};

const VIDEO: Record<string, Spec> = {
	active: required(booleanField()),
	category: required(listOf(char())),
	date_downloaded: required(integerField({ allowNull: true })),
	description: optional(blankChar(true)),
	media_size: required(integerField({ allowNull: false })),
	media_url: required(char()),
	player: required(nested(PLAYER)),
	playlist: optional(listOf(char())),
	published: required(char(true)),
	streams: required(nested(STREAM, { many: true })),
	subtitle_failures: optional(listOf(char())),
	subtitles: optional(nested(SUBTITLE, { many: true })),
	tags: required(listOf(char())),
	title: required(char()),
	vid_last_refresh: required(char()),
	vid_thumb_url: required(blankChar(false)),
	vid_type: required(choiceField(VIDEO_TYPES, { allowNull: false })),
	youtube_id: required(char()),
	_index: optional(char()),
	_score: optional(floatField()),
};

/** FloatField: a finite number or numeric string. */
function floatField(): Field<number> {
	return {
		allowNull: false,
		parse(value) {
			const number =
				typeof value === "number" ? value : typeof value === "string" ? Number(pyStrip(value)) : Number.NaN;
			if (typeof value === "string" && pyStrip(value) === "") throw new FieldError("A valid number is required.");
			if (!Number.isFinite(number)) throw new FieldError("A valid number is required.");
			return number;
		},
		represent: (value) => value,
	};
}

function checked<T>(what: string, specs: Record<string, Spec>, data: Record<string, Json>): T {
	try {
		return validate(specs, data) as T;
	} catch (error) {
		if (error instanceof FieldError) throw new EmbedError(`Invalid embedded ${what} metadata`, { cause: error });
		throw error;
	}
}

/** ChannelSerializer(data=...) of the block's channel, always unsubscribed; its serializer.data. */
export function channelFromEmbed(data: Record<string, Json>): ChannelData {
	const kept = Object.fromEntries(
		Object.entries(data).filter(
			([key]) =>
				![
					"channel_overwrites",
					"channel_followed",
					"channel_banner_url",
					"channel_thumb_url",
					"channel_tvart_url",
				].includes(key),
		),
	);
	const channel = checked<ChannelData>("channel", CHANNEL, { ...kept, channel_subscribed: false });
	if (channel.kind === undefined) {
		if (data.channel_kind === "broadcaster") channel.kind = "films";
		else if (data.channel_kind === "show") channel.kind = "series";
		else channel.kind = sourceName(channel.channel_id) === "youtube" ? "channel" : "series";
	}
	return channel;
}

/** VideoSerializer(data=...) of the block's video; its serializer.data. */
export function videoFromEmbed(data: Record<string, Json>): Record<string, unknown> {
	return checked("video", VIDEO, data);
}
