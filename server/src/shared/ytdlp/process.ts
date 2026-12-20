import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { YtDlpCancelledError, YtDlpProcessError } from "./errors.ts";
import type { YtDlpParams } from "./options.ts";

export const DRIVER_PATH = fileURLToPath(new URL("./driver.py", import.meta.url));

/** How to start the Python that has yt-dlp and its PO token plugin installed. */
export type PythonCommand = readonly [string, ...string[]];

export type DriverRequest =
	| Readonly<{
			action: "extract" | "download" | "fetch_text";
			url: string;
			params: YtDlpParams;
			/** Netscape cookie jar text; null runs without a jar. Sent only through stdin. */
			cookie: string | null;
			sys_path: readonly string[];
	  }>
	| Readonly<{ action: "version"; sys_path: readonly string[] }>;

export type DriverProgress = Readonly<{
	event: "progress";
	status: string | null;
	id: string | null;
	title: string | null;
	downloaded_bytes: number | null;
	total_bytes: number | null;
	total_bytes_estimate: number | null;
	/** Bytes per second; null while yt-dlp does not know it yet. */
	speed: number | null;
	_percent_str: string | null;
	_eta_str: string | null;
}>;

export type DriverLog = Readonly<{ event: "log"; level: "warning" | "error"; message: string }>;

export type DriverResult =
	| Readonly<{ event: "result"; ok: true; info?: unknown; text?: string; cookie: string | null }>
	| Readonly<{
			event: "result";
			ok: false;
			error_type: "extractor" | "download" | "request" | "invalid_cookie";
			error: string;
			cookie: string | null;
			/** How a download's stream requests ended, format checks and manifests included; missing when it made none. */
			stream_requests?: readonly {
				kind: "stream" | "manifest";
				format_id: string | null;
				ok: boolean;
				status: number | null;
			}[];
	  }>;

export type DriverVersion = Readonly<{
	event: "version";
	version: string;
	channel: string | null;
	release_git_head: string | null;
	path: string;
}>;

type DriverMessage = DriverProgress | DriverLog | DriverResult | DriverVersion;

export type RunOptions = Readonly<{
	/** The process environment (env.SUBPROCESS_ENV); the parent's when left out, as in tests. */
	env?: Readonly<Record<string, string>>;
	signal?: AbortSignal;
	timeoutMs?: number;
	onProgress?: (progress: DriverProgress) => void;
	onLog?: (log: DriverLog) => void;
}>;

const KILL_GRACE_MS = 5000;

/**
 * Runs one driver request. Stderr is drained and dropped because yt-dlp and Python
 * can print cookie lines there. A throwing progress callback stops the process and
 * rejects with its error, so a caller can end a download whose lease it lost.
 */
export function runDriver(
	python: PythonCommand,
	request: DriverRequest,
	options: RunOptions = {},
): Promise<DriverResult | DriverVersion> {
	const { env, signal, timeoutMs, onProgress, onLog } = options;
	if (signal?.aborted) return Promise.reject(new YtDlpCancelledError());
	const [executable, ...prefix] = python;

	return new Promise((resolvePromise, rejectPromise) => {
		// Its own process group, so a stop also ends ffmpeg and Deno children.
		const child = spawn(executable, [...prefix, "-I", DRIVER_PATH], {
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
			...(env ? { env: { ...env } } : {}),
		});
		let final: DriverResult | DriverVersion | null = null;
		let stopError: Error | null = null;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

		const stop = (error: Error) => {
			if (stopError) return;
			stopError = error;
			signalGroup("SIGTERM");
			killTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
		};
		const signalGroup = (name: NodeJS.Signals) => {
			if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
			try {
				process.kill(-child.pid, name);
			} catch {
				// The group is already gone.
			}
		};
		const onAbort = () => stop(new YtDlpCancelledError());
		signal?.addEventListener("abort", onAbort, { once: true });
		if (timeoutMs !== undefined) {
			timeoutTimer = setTimeout(() => stop(new YtDlpProcessError(`yt-dlp timed out after ${timeoutMs} ms`)), timeoutMs);
		}

		child.stderr.resume();
		child.stdin.on("error", () => {
			// The exit handler reports a process that ended before reading its request.
		});
		child.stdin.end(JSON.stringify(request));

		const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
		lines.on("line", (line) => {
			if (stopError || !line) return;
			let message: DriverMessage;
			try {
				message = JSON.parse(line) as DriverMessage;
			} catch {
				stop(new YtDlpProcessError("yt-dlp driver broke the protocol"));
				return;
			}
			try {
				if (message.event === "progress") onProgress?.(message);
				else if (message.event === "log") onLog?.(message);
				else final = message;
			} catch (error) {
				stop(error instanceof Error ? error : new Error(String(error)));
			}
		});

		child.on("error", (error) => {
			stopError ??= new YtDlpProcessError(`could not start yt-dlp: ${error.message}`);
		});
		child.on("close", (code) => {
			clearTimeout(killTimer);
			clearTimeout(timeoutTimer);
			signal?.removeEventListener("abort", onAbort);
			if (stopError) rejectPromise(stopError);
			else if (final) resolvePromise(final);
			else rejectPromise(new YtDlpProcessError(`yt-dlp exited with code ${code} without a result`, code));
		});
	});
}
