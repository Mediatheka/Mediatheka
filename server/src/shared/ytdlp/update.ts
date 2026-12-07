import { spawn } from "node:child_process";
import { YtDlpProcessError } from "./errors.ts";
import { type DriverVersion, type PythonCommand, runDriver } from "./process.ts";

export type UpdateChannel = "release" | "nightly";

export type PreparedYtDlp = Readonly<{
	/** Pass to createYtDlp so every request uses the updated yt-dlp; empty for the bundled one. */
	sysPath: readonly string[];
	version: string;
	channel: string | null;
	source: "bundled" | "updated";
}>;

export type PrepareOptions = Readonly<{
	python: PythonCommand;
	/** env.APP_AUTO_UPDATE_YTDLP */
	update: UpdateChannel | null;
	/** Where the update is installed; run.sh used /tmp/yt-dlp. */
	targetDir: string;
	log?: Pick<Console, "info" | "warn">;
	/** The whole environment of pip and yt-dlp (env.SUBPROCESS_ENV). */
	env?: Readonly<Record<string, string>>;
	/** Bounds pip; past it the bundled version is used. */
	timeoutMs?: number;
}>;

/**
 * The startup step of docker_assets/run.sh: with APP_AUTO_UPDATE_YTDLP set to
 * release or nightly, install the newest yt-dlp into `targetDir` and use it ahead
 * of the bundled one. Any failure, including an update that cannot be imported,
 * falls back to the bundled version. Reports the version in use either way.
 */
export async function prepareYtDlp(options: PrepareOptions): Promise<PreparedYtDlp> {
	const log = options.log ?? console;
	let sysPath: string[] = [];
	if (options.update) {
		log.info("Updating yt-dlp...");
		const installed = await pipInstall(options);
		if (installed) {
			const updated = await versionOf(options.python, [options.targetDir], options.env).catch(() => null);
			if (updated && isInside(updated.path, options.targetDir)) sysPath = [options.targetDir];
		}
		if (sysPath.length === 0) log.warn("yt-dlp update failed, using bundled version");
	}
	const current = await versionOf(options.python, sysPath, options.env);
	const source = sysPath.length > 0 ? "updated" : "bundled";
	log.info(`yt-dlp ${current.version} (${current.channel ?? "unknown channel"}, ${source})`);
	return { sysPath, version: current.version, channel: current.channel, source };
}

async function versionOf(
	python: PythonCommand,
	sysPath: readonly string[],
	env?: Readonly<Record<string, string>>,
): Promise<DriverVersion> {
	const reply = await runDriver(python, { action: "version", sys_path: sysPath }, { env });
	if (reply.event !== "version") throw new YtDlpProcessError("yt-dlp driver did not report a version");
	return reply;
}

function isInside(path: string, dir: string): boolean {
	const base = dir.endsWith("/") ? dir : `${dir}/`;
	return path === dir || path.startsWith(base);
}

function pipInstall(options: PrepareOptions): Promise<boolean> {
	const [executable, ...prefix] = options.python;
	const args = [
		...prefix,
		"-m",
		"pip",
		"install",
		"--no-cache-dir",
		`--target=${options.targetDir}`,
		"--upgrade",
		...(options.update === "nightly" ? ["--pre"] : []),
		"yt-dlp[default]",
	];
	return new Promise((resolve) => {
		const child = spawn(executable, args, { stdio: "ignore", ...(options.env ? { env: { ...options.env } } : {}) });
		const timer =
			options.timeoutMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
		child.on("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0);
		});
	});
}
