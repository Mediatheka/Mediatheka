import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { channelKinds } from "../../kinds.ts";
import { MAX_ID_LENGTH } from "../../sources/index.ts";
import { appUser } from "./auth.ts";
import { safeInteger } from "./safe-integer.ts";

export const channel = pgTable(
	"channel",
	{
		// The channel ID as its source stores it (shared/sources), independent of the display name.
		id: varchar("id", { length: MAX_ID_LENGTH }).primaryKey(),
		source: varchar("source", { length: 32 }).notNull().default("youtube"),
		kind: varchar("kind", { length: 32, enum: channelKinds }).notNull().default("channel"),
		name: text("name").notNull(),
		showFolder: text("show_folder").unique(),
		playlistOrder: jsonb("playlist_order"),
		description: text("description"),
		active: boolean("active").notNull(),
		subscribed: boolean("subscribed").notNull(),
		// Epoch seconds.
		lastRefresh: bigint("last_refresh", { mode: "number" }).notNull(),
		overrides: jsonb("overrides").notNull(),
		metadata: jsonb("metadata").notNull(),
		nextSubscriptionCheck: timestamp("next_subscription_check", { withTimezone: true }),
		subscriptionSchedule: jsonb("subscription_schedule").notNull(),
		checkGeneration: bigint("check_generation", { mode: "number" }).notNull(),
		checkPolicy: varchar("check_policy", { length: 128 }).notNull(),
	},
	(t) => [
		check("channel_kind_check", sql`${t.kind} IN ('channel', 'series', 'films')`),
		safeInteger("channel", t.lastRefresh),
		safeInteger("channel", t.checkGeneration),
		check("channel_check_generation_check", sql`${t.checkGeneration} >= 0`),
		index("channel_text_fts").using(
			"gin",
			sql`to_tsvector('english', coalesce(${t.name}, '') || ' ' || coalesce(${t.description}, ''))`,
		),
		// Search: the GiST index answers name trigram matches, prefixes and nearest names.
		index("channel_name_trgm_gist").using("gist", t.name.op("gist_trgm_ops")),
		index("channel_description_trgm").using("gin", t.description.op("gin_trgm_ops")),
		index("channel_id_like_idx").on(t.id.op("varchar_pattern_ops")),
		index("channel_active_idx").on(t.active),
		index("channel_subscribed_idx").on(t.subscribed),
		index("channel_next_subscription_check_idx").on(t.nextSubscriptionCheck),
	],
);

export const channelFollow = pgTable(
	"channel_follow",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		channelId: varchar("channel_id", { length: MAX_ID_LENGTH })
			.notNull()
			.references(() => channel.id, { onDelete: "cascade" }),
	},
	(t) => [
		safeInteger("channel_follow", t.id),
		unique("channel_follow_key").on(t.userId, t.channelId),
		index("channel_follow_user_id_idx").on(t.userId),
		index("channel_follow_channel_id_idx").on(t.channelId),
		index("channel_follow_channel_id_like_idx").on(t.channelId.op("varchar_pattern_ops")),
	],
);

export const channelRequest = pgTable(
	"channel_request",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		// Plain ID without a foreign key: null until the handle resolves, the channel may not be indexed.
		channelId: varchar("channel_id", { length: MAX_ID_LENGTH }),
		url: varchar("url", { length: 300 }).notNull(),
		status: varchar("status", { length: 16 }).notNull(),
		reason: varchar("reason", { length: 500 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
		decidedAt: timestamp("decided_at", { withTimezone: true }),
		followedAt: timestamp("followed_at", { withTimezone: true }),
		decidedById: bigint("decided_by_id", { mode: "number" }).references(() => appUser.id, {
			onDelete: "set null",
		}),
		requestedById: bigint("requested_by_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		preset: varchar("preset", { length: 16 }),
		presetSize: integer("preset_size"),
	},
	(t) => [
		safeInteger("channel_request", t.id),
		check("channel_request_preset_size_check", sql`${t.presetSize} >= 0`),
		uniqueIndex("channel_request_one_pending")
			.on(t.channelId)
			.where(sql`${t.channelId} IS NOT NULL AND ${t.status} = 'pending'`),
		index("channel_request_channel_id_idx").on(t.channelId),
		index("channel_request_channel_id_like_idx").on(t.channelId.op("varchar_pattern_ops")),
		index("channel_request_status_idx").on(t.status),
		index("channel_request_status_like_idx").on(t.status.op("varchar_pattern_ops")),
		index("channel_request_decided_by_id_idx").on(t.decidedById),
		index("channel_request_requested_by_id_idx").on(t.requestedById),
	],
);

export const channelRequestRequester = pgTable(
	"channel_request_requester",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		requestId: bigint("request_id", { mode: "number" })
			.notNull()
			.references(() => channelRequest.id, { onDelete: "cascade" }),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
	},
	(t) => [
		safeInteger("channel_request_requester", t.id),
		unique("channel_request_requester_request_user_key").on(t.requestId, t.userId),
		index("channel_request_requester_request_id_idx").on(t.requestId),
		index("channel_request_requester_user_id_idx").on(t.userId),
	],
);
