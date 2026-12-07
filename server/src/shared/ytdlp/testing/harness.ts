import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createYtDlp, type Logger } from "../client.ts";
import type { DownloadSettings } from "../options.ts";
import type { PythonCommand } from "../process.ts";
import { memoryCookieStore } from "./memory-store.ts";

export const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const REPLAY = fileURLToPath(new URL("./replay.sh", import.meta.url));

export function fixture(name: string): string {
	return readFileSync(join(FIXTURES, name), "utf8");
}

export function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), `ytdlp-${prefix}-`));
}

/** A logger that keeps every line, to prove what never reaches the logs. */
export function captureLog() {
	const lines: string[] = [];
	const log: Logger = {
		debug: (...args: unknown[]) => lines.push(args.join(" ")),
		info: (...args: unknown[]) => lines.push(args.join(" ")),
		warn: (...args: unknown[]) => lines.push(args.join(" ")),
	};
	return { log, lines };
}

/**
 * Answers driver requests with recorded or composed driver output and keeps every
 * request, so tests see exactly what reached yt-dlp through stdin.
 */
export function replay() {
	const dir = tempDir("replay");
	const answerFile = join(dir, "answer.jsonl");
	const requestFile = join(dir, "requests.jsonl");
	writeFileSync(requestFile, "");
	const python: PythonCommand = ["bash", REPLAY, answerFile, requestFile];
	return {
		python,
		dir,
		answer(lines: string | readonly object[]) {
			writeFileSync(
				answerFile,
				typeof lines === "string" ? lines : `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
			);
		},
		delay(seconds: number) {
			writeFileSync(`${answerFile}.delay`, String(seconds));
		},
		requests(): Record<string, unknown>[] {
			return readFileSync(requestFile, "utf8")
				.split("\n")
				.filter((line) => line.trim())
				.map((line) => JSON.parse(line) as Record<string, unknown>);
		},
	};
}

export const ok = (info: unknown, cookie: string | null = null) => ({ event: "result", ok: true, info, cookie });
export const fails = (error: string, cookie: string | null = null) => ({
	event: "result",
	ok: false,
	error_type: "download",
	error,
	cookie,
});

/** The adapter over a replayed driver and the in-memory cookie state. */
export function replayedYtDlp(settings: Partial<DownloadSettings> = {}) {
	const driver = replay();
	const state = memoryCookieStore(settings);
	const { log, lines } = captureLog();
	let clock = 1_000_000;
	const sleeps: number[] = [];
	const ytdlp = createYtDlp({
		python: driver.python,
		cacheDir: driver.dir,
		settings: state.settings,
		store: state.store,
		log,
		now: () => new Date(clock * 1000),
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		random: () => 0,
	});
	return {
		ytdlp,
		driver,
		state,
		logLines: lines,
		sleeps,
		tick(seconds = 1) {
			clock += seconds;
		},
	};
}

/**
 * The Python with yt-dlp for tests that run the real driver: YTDLP_PYTHON, else
 * "python". CI installs docker_assets/server-requirements.txt into its Python, so there a
 * missing yt-dlp fails the run instead of skipping.
 */
export function ytDlpPython(): { python: PythonCommand; available: boolean } {
	const executable = process.env.YTDLP_PYTHON ?? "python";
	const available = spawnSync(executable, ["-I", "-c", "import yt_dlp"], { stdio: "ignore" }).status === 0;
	if (!available && process.env.CI) throw new Error(`yt-dlp is not importable by ${executable} in CI`);
	if (!available) console.warn(`skipping real yt-dlp tests: ${executable} cannot import yt_dlp; set YTDLP_PYTHON`);
	return { python: [executable], available };
}
