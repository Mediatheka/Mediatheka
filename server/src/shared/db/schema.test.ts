import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "./client.ts";
import * as schema from "./schema/index.ts";

type Snapshot = Parameters<typeof generateMigration>[0];

const folder = MIGRATIONS.migrationsFolder;
const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
	entries: { idx: number; tag: string }[];
};
const sqlFiles = readdirSync(folder).filter((name) => name.endsWith(".sql"));
const snapshot = (idx: number): Snapshot =>
	JSON.parse(readFileSync(join(folder, "meta", `${String(idx).padStart(4, "0")}_snapshot.json`), "utf8"));
const statements = (text: string) =>
	text
		.split("--> statement-breakpoint")
		.map((statement) => statement.trim())
		.filter(Boolean);

describe("committed migrations", () => {
	it("end at the schema files (run bun run db:generate after a schema edit)", async () => {
		const last = journal.entries.at(-1);
		if (last === undefined) throw new Error("no migration in the journal");
		const latest = snapshot(last.idx);
		expect(await generateMigration(latest, generateDrizzleJson(schema, latest.id))).toEqual([]);
	});

	// The SQL is what PostgreSQL runs; a hand edit there must not hide behind an unchanged snapshot.
	it.each(journal.entries)("$tag holds exactly the SQL generated between its snapshots", async (entry) => {
		const previous = entry.idx === 0 ? generateDrizzleJson({}) : snapshot(entry.idx - 1);
		const expected = (await generateMigration(previous, snapshot(entry.idx))).map((statement) => statement.trim());
		expect(statements(readFileSync(join(folder, `${entry.tag}.sql`), "utf8"))).toEqual(expected);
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
