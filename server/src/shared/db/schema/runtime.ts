import { bigint, index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { safeInteger } from "./safe-integer.ts";

export const runtimeValue = pgTable(
	"runtime_value",
	{
		key: text("key").primaryKey(),
		// JSON text, not jsonb: Django stores the serialized string.
		value: text("value").notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }),
	},
	(t) => [
		index("runtime_value_key_like_idx").on(t.key.op("text_pattern_ops")),
		index("runtime_value_expires_at_idx").on(t.expiresAt),
	],
);

export const runtimeQueueEntry = pgTable(
	"runtime_queue_entry",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		queue: text("queue").notNull(),
		value: text("value").notNull(),
		position: bigint("position", { mode: "number" }).notNull(),
		claimedUntil: timestamp("claimed_until", { withTimezone: true }),
		claimedBy: uuid("claimed_by"),
	},
	(t) => [
		safeInteger("runtime_queue_entry", t.id),
		safeInteger("runtime_queue_entry", t.position),
		unique("runtime_queue_value_unique").on(t.queue, t.value),
		index("runtime_queue_position").on(t.queue, t.position),
		index("runtime_queue_entry_claimed_until_idx").on(t.claimedUntil),
	],
);

export const runtimeQueueState = pgTable(
	"runtime_queue_state",
	{
		queue: text("queue").primaryKey(),
		nextPosition: bigint("next_position", { mode: "number" }).notNull(),
	},
	(t) => [
		safeInteger("runtime_queue_state", t.nextPosition),
		index("runtime_queue_state_queue_like_idx").on(t.queue.op("text_pattern_ops")),
	],
);
