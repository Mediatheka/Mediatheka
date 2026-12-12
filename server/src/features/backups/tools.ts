import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import type { PostgresSettings } from "../../shared/db/client.ts";
import { plural } from "../../shared/lib/plural.ts";
import { runTool } from "../../shared/media-tools/process.ts";

// pg_dump and pg_restore run as subprocesses with the minimal environment of env.ts plus PGPASSWORD: the password
// never appears on a command line, and no other secret of the server reaches the tool.

export type PgTool = "pg_dump" | "pg_restore" | "psql";

export type PgToolResult = { code: number | null; stdout: string; stderr: string };

export type PgToolOptions = Readonly<{
	/** env.SUBPROCESS_ENV: PATH selects the PostgreSQL client. */
	env: Readonly<Record<string, string>>;
	/** Adds PGPASSWORD for the application role; left out by calls that do not connect. */
	password?: string;
	/** An open archive the tool reads as stdin, in place of a path that could be swapped after it was checked. */
	stdin?: FileHandle;
	timeoutMs: number;
}>;

/** A PostgreSQL client tool that could not run or failed; the message never contains the password. */
export class PgToolError extends Error {
	override name = "PgToolError";
}

/** Runs one tool to its end and collects its output; a timeout stops it and rejects. */
export async function runPgTool(tool: PgTool, args: readonly string[], options: PgToolOptions): Promise<PgToolResult> {
	const env: Record<string, string> = { ...options.env };
	if (options.password !== undefined) env.PGPASSWORD = options.password;
	try {
		const result = await runTool(tool, args, {
			env,
			stdinFd: options.stdin?.fd,
			signal: AbortSignal.timeout(options.timeoutMs),
		});
		return { code: result.code, stdout: result.stdout.toString("utf8"), stderr: result.stderr };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
			throw new PgToolError(`${tool} timed out after ${options.timeoutMs} ms`);
		}
		throw new PgToolError(`${tool} could not run: ${message}`);
	}
}

/** The major version of "pg_dump (PostgreSQL) 18.1" and the like, or null. */
export function clientMajor(versionOutput: string): number | null {
	const match = /\(PostgreSQL\) (\d+)(?:\.\d+)?\b/.exec(versionOutput);
	return match ? Number(match[1]) : null;
}

/** The version line of a tool, after checking it runs. */
export async function toolVersion(tool: PgTool, env: Readonly<Record<string, string>>): Promise<string> {
	const result = await runPgTool(tool, ["--version"], { env, timeoutMs: 5000 });
	if (result.code !== 0) throw new PgToolError(`${tool} --version exited with ${result.code}`);
	return result.stdout.trim();
}

/** Host, port, role and database of the application role, as Django passes them. */
export function connectionArgs(settings: PostgresSettings): string[] {
	return [
		"--host",
		settings.POSTGRES_HOST,
		"--port",
		String(settings.POSTGRES_PORT),
		"--username",
		settings.POSTGRES_USER,
		"--dbname",
		settings.POSTGRES_DB,
	];
}

/** The last line a failed tool printed, for an error message. */
export function lastLine(text: string): string {
	return (
		text
			.trim()
			.split("\n")
			.filter((line) => line.trim())
			.at(-1) ?? ""
	);
}

// The restore's script ends with pg_restore's COMMIT and a short footer; holding back this much of its end keeps
// the COMMIT from psql until pg_restore has exited cleanly.
const HELD_TAIL_BYTES = 64 * 1024;
const COMMIT_LINE = "\nCOMMIT;\n";

// psql prints errors as "psql:<stdin>:LINE: ERROR:  SQLSTATE" with VERBOSITY=sqlstate: never the message, DETAIL or
// CONTEXT, which can quote a row of the dump (tokens, sessions, secrets).
const PSQL_SQLSTATE = /^psql:<stdin>:\d+: (ERROR|FATAL|WARNING): {2}[0-9A-Z]{5}$/;
// Failures to connect and pg_restore's own archive errors name no row data.
const TOOL_ERROR = /^(psql: error: |pg_restore: error: )/;
const MAX_DIAGNOSTIC_LINES = 20;
const MAX_DIAGNOSTIC_CHARS = 300;

/** The lines of the tools' stderr that may be shown, bounded; everything else is only counted. */
export function restoreDiagnostics(stderr: string): string[] {
	const lines = stderr.split("\n").filter((line) => line.trim());
	const shown = lines
		.filter((line) => PSQL_SQLSTATE.test(line) || TOOL_ERROR.test(line))
		.slice(0, MAX_DIAGNOSTIC_LINES)
		.map((line) => (line.length > MAX_DIAGNOSTIC_CHARS ? `${line.slice(0, MAX_DIAGNOSTIC_CHARS)}…` : line));
	const withheld = lines.length - shown.length;
	return withheld > 0
		? [...shown, `(${withheld} further ${plural(withheld, "line", "lines")} of tool output withheld)`]
		: shown;
}

/** The SQLSTATEs psql reported, in order. */
export function reportedStates(diagnostics: readonly string[]): string[] {
	return diagnostics.flatMap((line) => (PSQL_SQLSTATE.test(line) ? [line.slice(-5)] : []));
}

/**
 * Runs pg_restore's SQL script for an open archive through psql as one transaction that begins with prelude.
 * pg_restore runs with --single-transaction, so its script has no transaction of its own around large objects (whose
 * COMMIT would end the prelude's transaction early) and ends in one COMMIT; the prelude's BEGIN comes first, so
 * pg_restore's BEGIN changes nothing. The script's end is held back until pg_restore exited cleanly and only then
 * reaches psql: if pg_restore fails midway, psql sees no COMMIT and the server rolls everything back when it
 * disconnects. psql stops at its first error (ON_ERROR_STOP) with the same effect.
 */
export function runRestorePipeline(
	archive: FileHandle,
	prelude: string,
	settings: PostgresSettings,
	options: Omit<PgToolOptions, "password" | "stdin">,
): Promise<{ restoreCode: number | null; psqlCode: number | null; complete: boolean; diagnostics: string[] }> {
	const env = { ...options.env };
	return new Promise((resolve, reject) => {
		const producer = spawn(
			"pg_restore",
			["--single-transaction", "--clean", "--if-exists", "--no-owner", "--no-acl", "--file=-"],
			{ env, stdio: [archive.fd, "pipe", "pipe"] },
		);
		const consumer = spawn(
			"psql",
			[
				"--no-psqlrc",
				"--quiet",
				"--set",
				"ON_ERROR_STOP=1",
				"--set",
				"VERBOSITY=sqlstate",
				"--set",
				"SHOW_CONTEXT=never",
				...connectionArgs(settings),
				"--file",
				"-",
			],
			{ env: { ...env, PGPASSWORD: settings.POSTGRES_PASSWORD }, stdio: ["pipe", "ignore", "pipe"] },
		);
		const { stdout: script, stderr: restoreErr } = producer;
		// Both are pipes by the stdio above; only stdin is the archive.
		if (!script || !restoreErr) throw new PgToolError("pg_restore started without output pipes");
		const err: Buffer[] = [];
		restoreErr.on("data", (chunk: Buffer) => err.push(chunk));
		consumer.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		// psql stops reading after its first error; what pg_restore still writes has nowhere to go.
		consumer.stdin.on("error", () => {});
		let failed: Error | null = null;
		const fail = (error: Error) => {
			failed ??= error;
			producer.kill("SIGKILL");
			consumer.kill("SIGKILL");
		};
		producer.on("error", (error) => fail(new PgToolError(`pg_restore could not run: ${error.message}`)));
		consumer.on("error", (error) => fail(new PgToolError(`psql could not run: ${error.message}`)));
		const timer = setTimeout(
			() => fail(new PgToolError(`restore timed out after ${options.timeoutMs} ms`)),
			options.timeoutMs,
		);

		consumer.stdin.write(`${prelude}\n`);
		let held = Buffer.alloc(0);
		script.on("data", (chunk: Buffer) => {
			held = Buffer.concat([held, chunk]);
			if (held.length <= HELD_TAIL_BYTES) return;
			const ready = held.subarray(0, held.length - HELD_TAIL_BYTES);
			held = Buffer.from(held.subarray(held.length - HELD_TAIL_BYTES));
			if (!consumer.stdin.write(ready)) script.pause();
		});
		consumer.stdin.on("drain", () => script.resume());
		const restored = new Promise<number | null>((done) => producer.on("close", done));
		restored.then((code) => {
			// A clean exit with the script's own COMMIT at its end: the whole script reaches psql.
			if (code === 0 && !failed && held.includes(COMMIT_LINE)) consumer.stdin.end(held);
			else consumer.stdin.end();
		});
		consumer.on("close", async (psqlCode) => {
			// psql is gone, so nothing can commit any more; pg_restore would block on a full pipe otherwise.
			if (producer.exitCode === null && producer.signalCode === null) producer.kill("SIGKILL");
			// A paused stdout never ends, and pg_restore's close waits for it; nothing reads it any more.
			script.destroy();
			clearTimeout(timer);
			const restoreCode = await restored;
			if (failed) return reject(failed);
			resolve({
				restoreCode,
				psqlCode,
				complete: restoreCode === 0 && held.includes(COMMIT_LINE),
				diagnostics: restoreDiagnostics(Buffer.concat(err).toString("utf8")),
			});
		});
	});
}
