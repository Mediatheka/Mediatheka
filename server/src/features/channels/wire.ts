import type { channel } from "../../shared/db/schema/index.ts";
import { legacyKind } from "../../shared/kinds.ts";
import { isoFromEpoch } from "../../shared/lib/format.ts";
import { truthy } from "../../shared/lib/python.ts";
import {
	channelOverridesOf,
	channelPageUrl,
	VARIANTS_OVERRIDE,
	variantsOf,
	youtube,
} from "../../shared/sources/index.ts";
import { validWindowSize } from "../subscriptions/window-policy.ts";
import type { ChannelOverwrites, ChannelWire } from "./schema.ts";

// A channel row as Django's API shows it: common/src/domain.py channel_data, then
// search_processor._process_channel_wire, then ChannelSerializer.

export type ChannelRow = typeof channel.$inferSelect;

// Metadata Django keeps but never shows (domain.RETIRED_CHANNEL_METADATA and the podcast lookup).
const HIDDEN_METADATA = new Set(["channel_subs", "podcasts"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** str() of a JSON scalar as Python writes it. */
function pyStr(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return value ? "True" : "False";
	if (typeof value === "number") return String(value);
	return JSON.stringify(value);
}

/** int() of a JSON value as IntegerField.to_representation calls it; Django answers 500 where this throws. */
function pyInt(value: unknown): number {
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	if (typeof value === "string" && /^\s*[+-]?\d+(?:_\d+)*\s*$/.test(value))
		return Number(value.replaceAll("_", "").trim());
	throw new TypeError(`int() cannot convert ${JSON.stringify(value)}`);
}

const TRUE_VALUES = new Set<unknown>([
	"t",
	"T",
	"y",
	"Y",
	"yes",
	"Yes",
	"YES",
	"true",
	"True",
	"TRUE",
	"on",
	"On",
	"ON",
	"1",
	1,
	true,
]);
const FALSE_VALUES = new Set<unknown>([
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
	0,
	false,
]);

/** BooleanField.to_representation */
function pyBool(value: unknown): boolean {
	if (TRUE_VALUES.has(value)) return true;
	if (FALSE_VALUES.has(value)) return false;
	return truthy(value);
}

/** A ListField answer: Python iterates a string by its characters. */
function pyList(value: unknown, item: (entry: unknown) => unknown): unknown[] | null {
	if (value === null) return null;
	if (Array.isArray(value)) return value.map((entry) => (entry === null ? null : item(entry)));
	if (typeof value === "string") return [...value].map(item);
	throw new TypeError(`not a list: ${JSON.stringify(value)}`);
}

function overwrites(value: unknown, channelId: string): ChannelOverwrites | null {
	if (value === null) return null;
	if (!isRecord(value)) throw new TypeError("channel overrides are not an object");
	const field = <T>(name: string, convert: (entry: unknown) => T): T | null => {
		const entry = value[name];
		return entry === undefined || entry === null ? null : convert(entry);
	};
	return {
		auto_ignore_filter: field("auto_ignore_filter", pyStr),
		// A corrupt size must not make the other window inaccessible.
		rolling_window_size: validWindowSize(value.rolling_window_size) ? value.rolling_window_size : null,
		rolling_window_shorts_size: validWindowSize(value.rolling_window_shorts_size)
			? value.rolling_window_shorts_size
			: null,
		download_format: field("download_format", pyStr),
		index_playlists: field("index_playlists", pyBool),
		integrate_sponsorblock: field("integrate_sponsorblock", pyBool),
		subscriptions_channel_size: field("subscriptions_channel_size", pyInt),
		subscriptions_live_channel_size: field("subscriptions_live_channel_size", pyInt),
		subscriptions_shorts_channel_size: field("subscriptions_shorts_channel_size", pyInt),
		// Only a channel whose source has variants has the key, so the answers for YouTube channels stay as they were.
		...(variantsOf(channelId) ? { [VARIANTS_OVERRIDE]: field(VARIANTS_OVERRIDE, variantList) } : {}),
		// A source's own switch, likewise only for a channel of a source that takes it.
		...(channelOverridesOf(channelId).includes(AUDIO_DESCRIPTION)
			? { [AUDIO_DESCRIPTION]: field(AUDIO_DESCRIPTION, pyBool) }
			: {}),
	};
}

const AUDIO_DESCRIPTION = "download_audio_description";

function variantList(value: unknown): string[] {
	if (!Array.isArray(value)) throw new TypeError("subscriptions_variants is not a list");
	return value.map(pyStr);
}

/** The channel as GET /api/channel/{id}/ answers it, with the caller's follow state. */
export function channelWire(row: ChannelRow, followed: boolean): ChannelWire {
	if (!isRecord(row.metadata)) throw new TypeError(`channel ${row.id}: metadata is not an object`);
	const metadata = Object.fromEntries(Object.entries(row.metadata).filter(([key]) => !HIDDEN_METADATA.has(key)));
	// Artwork URLs only say whether the art exists; /media/ serves it.
	const art = (key: string, name: string) =>
		truthy(metadata[key]) ? `/media/thumb/channel/${row.id}/${name}.jpg` : null;
	return {
		kind: row.kind,
		channel_id: row.id,
		channel_active: row.active,
		channel_banner_url: art("channel_banner_url", "banner"),
		channel_thumb_url: art("channel_thumb_url", "thumb"),
		channel_tvart_url: art("channel_tvart_url", "tvart"),
		channel_description: row.description,
		channel_last_refresh: isoFromEpoch(row.lastRefresh),
		channel_name: row.name,
		channel_overwrites: overwrites(row.overrides, row.id),
		channel_subscribed: row.subscribed,
		channel_followed: followed,
		...("channel_tags" in metadata
			? { channel_tags: pyList(metadata.channel_tags, pyStr) as (string | null)[] | null }
			: {}),
		channel_tabs: "channel_tabs" in metadata ? pyList(metadata.channel_tabs, (tab) => tab) : ["videos"],
		...channelSource(row),
	};
}

/** The source keys of a channel of any source but YouTube, whose answers keep their shape without them. */
export function channelSource(row: ChannelRow): Partial<ChannelWire> {
	if (row.source === youtube.name && row.kind === "channel") return {};
	return {
		source: row.source,
		channel_kind: legacyKind(row.kind),
		channel_url: channelPageUrl(row.id),
	};
}
