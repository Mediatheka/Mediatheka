import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, smallint } from "drizzle-orm/pg-core";

export const appSettings = pgTable(
	"app_settings",
	{
		id: smallint("id").primaryKey(),
		sections: jsonb("sections").notNull(),
	},
	(t) => [check("app_settings_singleton", sql`${t.id} = 1`), check("app_settings_id_check", sql`${t.id} >= 0`)],
);
