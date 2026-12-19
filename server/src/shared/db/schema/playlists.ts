import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, pgTable, text, unique, varchar } from "drizzle-orm/pg-core";
import { MAX_ID_LENGTH } from "../../sources/index.ts";
import { safeInteger } from "./safe-integer.ts";

export const playlist = pgTable(
	"playlist",
	{
		// YouTube playlist ID or custom ID.
		id: varchar("id", { length: 128 }).primaryKey(),
		name: text("name").notNull(),
		description: text("description"),
		// Plain owner channel ID without a foreign key; empty for custom playlists.
		channelId: varchar("channel_id", { length: MAX_ID_LENGTH }).notNull(),
		channelName: text("channel_name").notNull(),
		active: boolean("active").notNull(),
		subscribed: boolean("subscribed").notNull(),
		sortOrder: varchar("sort_order", { length: 16 }).notNull(),
		playlistType: varchar("playlist_type", { length: 16 }).notNull(),
		// Epoch seconds.
		lastRefresh: bigint("last_refresh", { mode: "number" }).notNull(),
		metadata: jsonb("metadata").notNull(),
	},
	(t) => [
		safeInteger("playlist", t.lastRefresh),
		index("playlist_text_fts").using(
			"gin",
			sql`to_tsvector('english', coalesce(${t.name}, '') || ' ' || coalesce(${t.description}, ''))`,
		),
		// Search: the GiST index answers name trigram matches, prefixes and nearest names.
		index("playlist_name_trgm_gist").using("gist", t.name.op("gist_trgm_ops")),
		index("playlist_description_trgm").using("gin", t.description.op("gin_trgm_ops")),
		index("playlist_id_like_idx").on(t.id.op("varchar_pattern_ops")),
		index("playlist_channel_id_idx").on(t.channelId),
		index("playlist_channel_id_like_idx").on(t.channelId.op("varchar_pattern_ops")),
		index("playlist_active_idx").on(t.active),
		index("playlist_subscribed_idx").on(t.subscribed),
	],
);

export const playlistEntry = pgTable(
	"playlist_entry",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		// Plain ID without a foreign key, also for videos that are not archived.
		videoId: varchar("video_id", { length: MAX_ID_LENGTH }).notNull(),
		position: integer("position").notNull(),
		title: text("title").notNull(),
		uploader: text("uploader"),
		playlistId: varchar("playlist_id", { length: 128 })
			.notNull()
			.references(() => playlist.id, { onDelete: "cascade" }),
	},
	(t) => [
		safeInteger("playlist_entry", t.id),
		check("playlist_entry_position_check", sql`${t.position} >= 0`),
		unique("playlist_entry_position").on(t.playlistId, t.position),
		index("playlist_entry_video_id_idx").on(t.videoId),
		index("playlist_entry_video_id_like_idx").on(t.videoId.op("varchar_pattern_ops")),
		index("playlist_entry_playlist_id_idx").on(t.playlistId),
		index("playlist_entry_playlist_id_like_idx").on(t.playlistId.op("varchar_pattern_ops")),
	],
);
