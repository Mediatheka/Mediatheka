import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { is, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { type Executor, MIGRATIONS } from "./client.ts";
import { createPgliteDatabase } from "./pglite.ts";
import * as schema from "./schema/index.ts";
import { migrateAtStartup } from "./startup.ts";

type Snapshot = Parameters<typeof generateMigration>[0];

const folder = MIGRATIONS.migrationsFolder;
const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
	entries: { idx: number; tag: string; when: number }[];
};
const sqlFiles = readdirSync(folder).filter((name) => name.endsWith(".sql"));
const snapshot = (idx: number): Snapshot =>
	JSON.parse(readFileSync(join(folder, "meta", `${String(idx).padStart(4, "0")}_snapshot.json`), "utf8"));
const statements = (text: string) =>
	text
		.split("--> statement-breakpoint")
		.map((statement) => statement.trim())
		.filter(Boolean);

// The first line drizzle-kit writes into a custom migration.
const CUSTOM_MIGRATION = "-- Custom SQL migration file, put your code below! --";

/** Runs one committed migration again on a database that already holds all of them. */
async function rerun(database: Executor, tag: string) {
	const when = journal.entries.find((entry) => entry.tag === tag)?.when;
	const migration = readMigrationFiles(MIGRATIONS).find((candidate) => candidate.folderMillis === when);
	if (!migration) throw new Error(`no migration ${tag}`);
	for (const statement of migration.sql) await database.rows(sql.raw(statement));
}

describe("committed migrations", () => {
	it("end at the schema files (run bun run db:generate after a schema edit)", async () => {
		const last = journal.entries.at(-1);
		if (last === undefined) throw new Error("no migration in the journal");
		const latest = snapshot(last.idx);
		expect(await generateMigration(latest, generateDrizzleJson(schema, latest.id))).toEqual([]);
	});

	// The SQL is what PostgreSQL runs; a hand edit there must not hide behind an unchanged snapshot. A data
	// migration (drizzle-kit generate --custom) is written by hand: it sits between equal snapshots and changes rows only.
	it.each(journal.entries)("$tag holds exactly the SQL generated between its snapshots", async (entry) => {
		const previous = entry.idx === 0 ? generateDrizzleJson({}) : snapshot(entry.idx - 1);
		const expected = (await generateMigration(previous, snapshot(entry.idx))).map((statement) => statement.trim());
		const text = readFileSync(join(folder, `${entry.tag}.sql`), "utf8");
		if (text.startsWith(CUSTOM_MIGRATION)) {
			expect(expected).toEqual([]);
			expect(text).not.toMatch(/\b(CREATE|ALTER|DROP|TRUNCATE)\b/i);
		} else expect(statements(text)).toEqual(expected);
	});

	it("are all journaled", () => {
		expect(sqlFiles.sort()).toEqual(journal.entries.map((entry) => `${entry.tag}.sql`).sort());
	});

	// The restricted role has no extension or schema privileges beyond its own database (rewrite record).
	it.each(sqlFiles)("%s needs no administrator rights", (name) => {
		const text = readFileSync(join(folder, name), "utf8");
		expect(text).not.toMatch(/\bCREATE\s+EXTENSION\b/i);
		expect(text).not.toMatch(/\bCREATE\s+SCHEMA\b/i);
		expect(text).not.toMatch(/\b(CREATE|ALTER)\s+ROLE\b/i);
	});
});

describe("schema", () => {
	// Number-mode bigint would round values beyond 2^53 silently (schema/safe-integer.ts).
	it("bounds every number-mode bigint by a safe-integer check or a foreign key", () => {
		const tables: unknown[] = Object.values(schema);
		const unbounded = tables
			.filter((value): value is PgTable => is(value, PgTable))
			.flatMap((table) => {
				const config = getTableConfig(table);
				const checks = new Set(config.checks.map((check) => check.name));
				const referencing = new Set(
					config.foreignKeys.flatMap((key) => key.reference().columns.map((column) => column.name)),
				);
				return config.columns
					.filter((column) => column.columnType === "PgBigInt53")
					.filter(
						(column) => !referencing.has(column.name) && !checks.has(`${config.name}_${column.name}_safe_integer`),
					)
					.map((column) => `${config.name}.${column.name}`);
			});
		expect(unbounded).toEqual([]);
	});
});

describe("data migrations", () => {
	it("0006 forgets ignored queue rows of channels that are gone and keeps pending ones", async () => {
		const database = await createPgliteDatabase();
		try {
			await migrateAtStartup(database);
			await database.db.insert(schema.channel).values({
				id: "UCkept",
				name: "Kept",
				description: "",
				active: true,
				subscribed: false,
				lastRefresh: 0,
				overrides: {},
				metadata: {},
				subscriptionSchedule: {},
				checkGeneration: 0,
				checkPolicy: "inherit",
			});
			const row = (id: string, channelId: string, status: string) => ({
				id,
				channelId,
				title: id,
				status,
				videoType: "videos",
				timestamp: 0,
				metadata: {},
			});
			await database.db
				.insert(schema.download)
				.values([
					row("kept-ignored", "UCkept", "ignore"),
					row("kept-pending", "UCkept", "pending"),
					row("gone-ignored", "UCgone", "ignore"),
					row("gone-pending", "UCgone", "pending"),
				]);
			await rerun(database, "0006_forget_ignored_of_deleted_channels");
			const left = await database.db.select({ id: schema.download.id }).from(schema.download);
			expect(left.map((entry) => entry.id).sort()).toEqual(["gone-pending", "kept-ignored", "kept-pending"]);
		} finally {
			await database.close();
		}
	});
});
