import { bigint, jsonb, pgTable } from "drizzle-orm/pg-core";
import { appUser } from "./auth.ts";

export const userSettings = pgTable("user_settings", {
	userId: bigint("user_id", { mode: "number" })
		.primaryKey()
		.references(() => appUser.id, { onDelete: "cascade" }),
	values: jsonb("values").notNull(),
});
