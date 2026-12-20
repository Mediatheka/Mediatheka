import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	unique,
	varchar,
} from "drizzle-orm/pg-core";
import { MAX_ID_LENGTH } from "../../sources/index.ts";
import { appUser } from "./auth.ts";
import { channel } from "./channels.ts";
import { safeInteger } from "./safe-integer.ts";

export const video = pgTable(
	"video",
	{
		// The video ID as its source stores it (shared/sources), also the media file name.
		id: varchar("id", { length: MAX_ID_LENGTH }).primaryKey(),
		source: varchar("source", { length: 32 }).notNull().default("youtube"),
		title: text("title").notNull(),
		description: text("description"),
		published: timestamp("published", { withTimezone: true }),
		downloadedAt: timestamp("downloaded_at", { withTimezone: true }),
		// Epoch seconds.
		lastRefresh: bigint("last_refresh", { mode: "number" }).notNull(),
		videoType: varchar("video_type", { length: 16 }).notNull(),
		active: boolean("active").notNull(),
		duration: doublePrecision("duration").notNull(),
		mediaUrl: text("media_url").notNull(),
		mediaSize: bigint("media_size", { mode: "number" }).notNull(),
		tags: jsonb("tags").notNull(),
		metadata: jsonb("metadata").notNull(),
		channelId: varchar("channel_id", { length: MAX_ID_LENGTH })
			.notNull()
			.references(() => channel.id, { onDelete: "restrict" }),
		availabilityCheckedAt: timestamp("availability_checked_at", { withTimezone: true }),
		podcast: boolean("podcast").notNull(),
		// What a source with a catalog says of a video beyond YouTube's fields, final at download as the rest: which
		// variant it is (ARD's standard, audio description, original version, sign language), its season and episode,
		// and until when the source offers it. Null where the source says nothing.
		variant: varchar("variant", { length: 32 }),
		season: integer("season"),
		episode: integer("episode"),
		availableUntil: timestamp("available_until", { withTimezone: true }),
	},
	(t) => [
		safeInteger("video", t.lastRefresh),
		safeInteger("video", t.mediaSize),
		index("video_text_fts").using(
			"gin",
			sql`to_tsvector('english', coalesce(${t.title}, '') || ' ' || coalesce(${t.description}, ''))`,
		),
		index("video_title_trgm").using("gin", t.title.op("gin_trgm_ops")),
		// Search: trigram matches and prefixes in descriptions, nearest titles for the 1e-20-ranked rest.
		index("video_description_trgm").using("gin", t.description.op("gin_trgm_ops")),
		index("video_title_trgm_gist").using("gist", t.title.op("gist_trgm_ops")),
		index("video_id_like_idx").on(t.id.op("varchar_pattern_ops")),
		index("video_published_idx").on(t.published),
		index("video_downloaded_at_idx").on(t.downloadedAt),
		index("video_video_type_idx").on(t.videoType),
		index("video_video_type_like_idx").on(t.videoType.op("varchar_pattern_ops")),
		index("video_active_idx").on(t.active),
		index("video_channel_id_idx").on(t.channelId),
		index("video_channel_id_like_idx").on(t.channelId.op("varchar_pattern_ops")),
		index("video_podcast_idx").on(t.podcast),
	],
);

export const videoWatch = pgTable(
	"video_watch",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		// Epoch seconds.
		watchedAt: bigint("watched_at", { mode: "number" }).notNull(),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		videoId: varchar("video_id", { length: MAX_ID_LENGTH })
			.notNull()
			.references(() => video.id, { onDelete: "cascade" }),
	},
	(t) => [
		safeInteger("video_watch", t.id),
		safeInteger("video_watch", t.watchedAt),
		unique("video_watch_key").on(t.userId, t.videoId),
		index("video_watch_user_id_idx").on(t.userId),
		index("video_watch_video_id_idx").on(t.videoId),
		index("video_watch_video_id_like_idx").on(t.videoId.op("varchar_pattern_ops")),
	],
);

export const subtitleFragment = pgTable(
	"subtitle_fragment",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		language: varchar("language", { length: 32 }).notNull(),
		source: varchar("source", { length: 32 }).notNull(),
		position: integer("position").notNull(),
		start: doublePrecision("start").notNull(),
		end: doublePrecision("end").notNull(),
		text: text("text").notNull(),
		metadata: jsonb("metadata").notNull(),
		videoId: varchar("video_id", { length: MAX_ID_LENGTH })
			.notNull()
			.references(() => video.id, { onDelete: "cascade" }),
	},
	(t) => [
		safeInteger("subtitle_fragment", t.id),
		check("subtitle_fragment_position_check", sql`${t.position} >= 0`),
		unique("subtitle_fragment_identity").on(t.videoId, t.language, t.source, t.position),
		index("subtitle_text_fts").using("gin", sql`to_tsvector('english', coalesce(${t.text}, ''))`),
		// The text__icontains of full-text search (shared/db/search.ts icontains compares upper() of both sides).
		index("subtitle_text_upper_trgm").using("gin", sql`upper(${t.text}) gin_trgm_ops`),
		// The order of subtitle search results after their rank.
		index("subtitle_fragment_order_idx").on(t.videoId, t.language, t.position),
		index("subtitle_fragment_video_id_idx").on(t.videoId),
		index("subtitle_fragment_video_id_like_idx").on(t.videoId.op("varchar_pattern_ops")),
	],
);
