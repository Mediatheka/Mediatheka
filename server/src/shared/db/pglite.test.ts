import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { createMigratedPgliteDatabase, createPgliteDatabase } from "./pglite.ts";
import { detectState, migrateAtStartup } from "./startup.ts";

it("keeps the migrated template isolated from schema changes and empty databases", async () => {
	const first = await createMigratedPgliteDatabase();
	try {
		await first.rows(sql`DROP TABLE video CASCADE`);
	} finally {
		await first.close();
	}

	const second = await createMigratedPgliteDatabase();
	try {
		expect(await migrateAtStartup(second)).toEqual({ state: "rewrite" });
		expect(await second.rows(sql`SELECT id FROM video`)).toEqual([]);
	} finally {
		await second.close();
	}

	const empty = await createPgliteDatabase();
	try {
		expect(await detectState(empty)).toEqual({ kind: "empty" });
	} finally {
		await empty.close();
	}
});
