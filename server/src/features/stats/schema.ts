import { choiceField, FieldError, integerField } from "../../shared/lib/drf-fields.ts";
import type { QueryDict } from "../../shared/lib/python.ts";

// Answers keep Django's shapes (decision 3): stats/serializers.py, field order included.

export type VideoStatsItem = { doc_count: number; media_size: number; duration: number; duration_str: string };

export type VideoStats = VideoStatsItem & {
	type_videos: VideoStatsItem;
	type_shorts: VideoStatsItem;
	type_streams: VideoStatsItem;
	active_true: VideoStatsItem;
	active_false: VideoStatsItem;
};

export type ChannelStats = {
	doc_count: number;
	active_true: number;
	active_false: number;
	subscribed_true: number;
	subscribed_false: number;
};

export type PlaylistStats = {
	doc_count: number;
	active_true: number;
	active_false: number;
	subscribed_false: number;
	subscribed_true: number;
};

export type DownloadStats = {
	pending: number;
	ignore: number;
	pending_videos: number;
	pending_shorts: number;
	pending_streams: number;
};

export type WatchStats = {
	total: { duration: number; duration_str: string; items: number };
	unwatched: { duration: number; duration_str: string; progress: number; items: number };
	watched: { duration: number; duration_str: string; progress: number; items: number };
};

export type DownloadHistItem = { date: string; count: number; media_size: number };

export type BiggestChannelItem = {
	kind?: "series";
	id: string;
	name: string;
	doc_count: number;
	duration: number;
	duration_str: string;
	media_size: number;
};

export type BiggestChannelPage = { data: BiggestChannelItem[]; total: number; page_size: number };

export const BIGGEST_ORDERS = ["name", "doc_count", "duration", "media_size"] as const;
export type BiggestOrder = (typeof BIGGEST_ORDERS)[number];
export type BiggestQuery = { order: BiggestOrder; direction: "asc" | "desc"; page?: number };

/** DRF's validation answer: every failing field with its messages, in field order. */
export type FieldErrors = Record<string, string[]>;

const FIELDS = {
	order: choiceField(BIGGEST_ORDERS, { allowNull: false }),
	direction: choiceField(["asc", "desc"], { allowNull: false }),
	page: integerField({ allowNull: false, min: 1, max: 2147483647 }),
};

/** BiggestChannelQuerySerializer; DRF reads an empty query value of these optional fields as missing. */
export function parseBiggestQuery(
	query: QueryDict,
): { ok: true; value: BiggestQuery } | { ok: false; errors: FieldErrors } {
	const errors: FieldErrors = {};
	const read = <T>(name: keyof typeof FIELDS, field: { parse(value: string): T }): T | undefined => {
		const raw = query.get(name);
		if (raw === undefined || raw === "") return undefined;
		try {
			return field.parse(raw);
		} catch (error) {
			if (!(error instanceof FieldError)) throw error;
			errors[name] = [error.message];
			return undefined;
		}
	};
	const order = read("order", FIELDS.order) ?? "doc_count";
	const direction = read("direction", FIELDS.direction) ?? "desc";
	const page = read("page", FIELDS.page);
	if (Object.keys(errors).length) return { ok: false, errors };
	return { ok: true, value: page === undefined ? { order, direction } : { order, direction, page } };
}
