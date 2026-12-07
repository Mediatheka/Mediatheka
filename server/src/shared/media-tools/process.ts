import { spawn } from "node:child_process";

export type ToolResult = { code: number | null; stdout: Buffer; stderr: string };

export type ToolOptions = Readonly<{
	/** The whole environment of the process; the parent's only in tests. */
	env?: Readonly<Record<string, string>>;
	input?: string | Uint8Array;
	/** An open file descriptor the tool reads as its stdin instead of input. */
	stdinFd?: number;
	signal?: AbortSignal;
}>;

/** Runs one tool to its end and collects its output; stdin gets input, or nothing. */
export function runTool(executable: string, args: readonly string[], options: ToolOptions = {}): Promise<ToolResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(executable, args, {
			stdio: [options.stdinFd ?? "pipe", "pipe", "pipe"],
			signal: options.signal,
			...(options.env ? { env: { ...options.env } } : {}),
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
		child.stdin?.on("error", () => {
			// A tool that exits before reading its input reports through its exit code.
		});
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
		);
		child.stdin?.end(options.input ?? "");
	});
}

/** A tool that failed; the message names the tool and its last error line, never its input. */
export class ToolError extends Error {
	override name = "ToolError";
}
