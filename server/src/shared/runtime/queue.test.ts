import { beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../db/client.ts";
import { createPgliteDatabase } from "../db/pglite.ts";
import { migrateAtStartup } from "../db/startup.ts";
import { runtimeQueue } from "./queue.ts";

// Ported from backend/common/tests of RuntimeQueue: order, deduplication and fenced claims.

let database: Database;
beforeAll(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
});

describe("runtime queue", () => {
	it("keeps insertion order and skips duplicates", async () => {
		const queue = runtimeQueue(database, "test:order");
		await queue.addList(["a", "b", "a", ""]);
		await queue.add("c");
		expect(await queue.getAll()).toEqual(["a", "b", "c"]);
		expect(await queue.length()).toBe(3);
	});

	it("hands each entry to one claimant and only it may acknowledge", async () => {
		const first = runtimeQueue(database, "test:claims");
		const second = runtimeQueue(database, "test:claims");
		await first.addList(["x", "y"]);
		expect((await first.getNext())?.value).toBe("x");
		expect((await second.getNext())?.value).toBe("y");
		expect(await second.getNext()).toBeNull();
		expect(await second.ack("x")).toBe(false);
		expect(await first.release("x")).toBe(true);
		expect((await second.getNext())?.value).toBe("x");
		expect(await second.ack("x")).toBe(true);
		expect(await first.getAll()).toEqual(["y"]);
	});

	it("claims only eligible values and discards by hand", async () => {
		const queue = runtimeQueue(database, "test:eligible");
		await queue.addList(["p", "q"]);
		const { sql } = await import("drizzle-orm");
		expect((await queue.getNext(sql`SELECT 'q'`))?.value).toBe("q");
		expect(await queue.discard("q")).toBe(true);
		await queue.clear();
		expect(await queue.getAll()).toEqual([]);
	});
});
