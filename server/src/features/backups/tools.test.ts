import { chmod, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clientMajor, restoreDiagnostics, runRestorePipeline } from "./tools.ts";

// The restore pipeline with stand-ins for pg_restore and psql; restore.test.ts runs the real ones.

const SETTINGS = {
	POSTGRES_HOST: "db.example.com",
	POSTGRES_PORT: 5432,
	POSTGRES_DB: "youtube_archivar",
	POSTGRES_USER: "app",
	POSTGRES_PASSWORD: "secret-password-2",
};

let bin: string;

beforeEach(async () => {
	bin = await mkdtemp(join(tmpdir(), "pg-tools-"));
});

afterEach(() => rm(bin, { recursive: true, force: true }));

async function tool(name: string, body: string) {
	await writeFile(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
	await chmod(join(bin, name), 0o755);
}

async function run(archive = "PGDMP archive bytes") {
	await writeFile(join(bin, "x.dump"), archive);
	const handle = await open(join(bin, "x.dump"), "r");
	try {
		return await runRestorePipeline(handle, "PRELUDE;", SETTINGS, {
			env: { PATH: `${bin}:/usr/bin:/bin` },
			timeoutMs: 20_000,
		});
	} finally {
		await handle.close();
	}
}

describe("restore pipeline", () => {
	it("sends the prelude and pg_restore's whole single-transaction script, with the password only in psql's environment", async () => {
		await tool(
			"pg_restore",
			`printf '%s\\n' "$@" > "${bin}/restore.args"; env > "${bin}/restore.env"; cat > "${bin}/restore.in"; printf 'BEGIN;\\nSCRIPT;\\nCOMMIT;\\n'`,
		);
		await tool("psql", `printf '%s\\n' "$@" > "${bin}/psql.args"; env > "${bin}/psql.env"; cat > "${bin}/psql.in"`);
		expect(await run()).toEqual({ restoreCode: 0, psqlCode: 0, complete: true, diagnostics: [] });
		expect(await readFile(join(bin, "psql.in"), "utf8")).toBe("PRELUDE;\nBEGIN;\nSCRIPT;\nCOMMIT;\n");
		// The archive reaches pg_restore as stdin from the open handle, never by path.
		expect(await readFile(join(bin, "restore.in"), "utf8")).toBe("PGDMP archive bytes");
		const restoreArgs = await readFile(join(bin, "restore.args"), "utf8");
		expect(restoreArgs.split("\n")).toContain("--single-transaction");
		expect(restoreArgs).not.toContain("x.dump");
		const args = [restoreArgs, await readFile(join(bin, "psql.args"), "utf8")];
		expect(args.join("")).not.toContain(SETTINGS.POSTGRES_PASSWORD);
		expect(await readFile(join(bin, "psql.env"), "utf8")).toContain(`PGPASSWORD=${SETTINGS.POSTGRES_PASSWORD}`);
		expect(await readFile(join(bin, "restore.env"), "utf8")).not.toContain("PGPASSWORD");
	});

	it("holds pg_restore's COMMIT back when it failed after writing it", async () => {
		await tool(
			"pg_restore",
			`printf 'BEGIN;\\nPARTIAL;\\nCOMMIT;\\n'; echo "pg_restore: error: unexpected end of file" >&2; exit 1`,
		);
		await tool("psql", `cat > "${bin}/psql.in"`);
		const result = await run();
		expect(result).toMatchObject({ restoreCode: 1, psqlCode: 0, complete: false });
		expect(result.diagnostics).toEqual(["pg_restore: error: unexpected end of file"]);
		expect(await readFile(join(bin, "psql.in"), "utf8")).toBe("PRELUDE;\n");
	});

	it("streams a large script through and still holds back its end", async () => {
		await tool("pg_restore", `head -c 1000000 /dev/zero | tr '\\0' 'x'; printf '\\nCOMMIT;\\n'`);
		await tool("psql", `wc -c > "${bin}/psql.count"`);
		expect(await run()).toMatchObject({ restoreCode: 0, psqlCode: 0, complete: true });
		expect(Number((await readFile(join(bin, "psql.count"), "utf8")).trim())).toBe(9 + 1_000_000 + 9);
	});

	it("ends pg_restore when psql stops early instead of waiting on a full pipe", async () => {
		await tool("pg_restore", "exec head -c 50000000 /dev/zero");
		await tool("psql", 'echo "psql:<stdin>:3: ERROR:  42P01" >&2; exit 3');
		const started = Date.now();
		const result = await run();
		expect(result.psqlCode).toBe(3);
		expect(result.complete).toBe(false);
		expect(result.diagnostics).toEqual(["psql:<stdin>:3: ERROR:  42P01"]);
		expect(Date.now() - started).toBeLessThan(10_000);
	});
});

describe("restore diagnostics", () => {
	it("keeps SQLSTATE lines and tool errors, never messages, details or context that can quote a row", () => {
		const stderr = [
			"psql:<stdin>:812: ERROR:  23514",
			'psql:<stdin>:812: ERROR:  value for domain secret_text violates check constraint "c"',
			"DETAIL:  Key (token)=(tok-secret) already exists.",
			'CONTEXT:  COPY api_token, line 1: "1\ttok-secret"',
			'psql: error: connection to server at "db.example.com" (10.0.0.1), port 5432 failed: FATAL:  too many connections',
			"pg_restore: error: could not read from input file: end of file",
		].join("\n");
		const shown = restoreDiagnostics(stderr);
		expect(shown).toEqual([
			"psql:<stdin>:812: ERROR:  23514",
			'psql: error: connection to server at "db.example.com" (10.0.0.1), port 5432 failed: FATAL:  too many connections',
			"pg_restore: error: could not read from input file: end of file",
			"(3 further lines of tool output withheld)",
		]);
		expect(shown.join("\n")).not.toContain("tok-secret");
		expect(restoreDiagnostics("pg_restore: error: x\nDETAIL:  y")).toEqual([
			"pg_restore: error: x",
			"(1 further line of tool output withheld)",
		]);
		expect(restoreDiagnostics("pg_restore: error: x")).toEqual(["pg_restore: error: x"]);
		expect(restoreDiagnostics(Array(50).fill("pg_restore: error: x".padEnd(400, "y")).join("\n"))).toHaveLength(21);
	});
});

describe("client versions", () => {
	it.each([
		["pg_dump (PostgreSQL) 18.1", 18],
		["pg_restore (PostgreSQL) 18.7 (Debian 18.7-1.pgdg13+1)", 18],
		["psql (PostgreSQL) 17.18", 17],
		["something else", null],
	])("reads %s", (line, major) => {
		expect(clientMajor(line)).toBe(major);
	});
});
