import { bigint, index, jsonb, pgTable, text, varchar } from "drizzle-orm/pg-core";
import { MAX_ID_LENGTH } from "../../sources/index.ts";
import { safeInteger } from "./safe-integer.ts";

export const download = pgTable(
	"download",
	{
		// The video ID as its source stores it (shared/sources).
		id: varchar("id", { length: MAX_ID_LENGTH }).primaryKey(),
		source: varchar("source", { length: 32 }).notNull().default("youtube"),
		// Plain ID without a foreign key: the channel may not be indexed yet.
		channelId: varchar("channel_id", { length: MAX_ID_LENGTH }).notNull(),
		title: text("title").notNull(),
		status: varchar("status", { length: 32 }).notNull(),
		videoType: varchar("video_type", { length: 16 }).notNull(),
		// Queue order, epoch seconds.
		timestamp: bigint("timestamp", { mode: "number" }).notNull(),
		metadata: jsonb("metadata").notNull(),
	},
	(t) => [
		safeInteger("download", t.timestamp),
		index("download_id_like_idx").on(t.id.op("varchar_pattern_ops")),
		index("download_channel_id_idx").on(t.channelId),
		index("download_channel_id_like_idx").on(t.channelId.op("varchar_pattern_ops")),
		index("download_status_idx").on(t.status),
		index("download_status_like_idx").on(t.status.op("varchar_pattern_ops")),
		index("download_video_type_idx").on(t.videoType),
		index("download_video_type_like_idx").on(t.videoType.op("varchar_pattern_ops")),
		index("download_timestamp_idx").on(t.timestamp),
	],
);
