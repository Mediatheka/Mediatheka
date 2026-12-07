import { spawnSync } from "node:child_process";
import type { TagPython } from "./archive-tags.ts";

/**
 * ffmpeg, ffprobe and a Python with mutagen (YTDLP_PYTHON, else "python") for tests that tag and probe real
 * MP4s. Outside CI a missing tool skips those tests with a warning; CI installs them, so there it fails the run.
 */
export function mediaTools(): { python: TagPython; available: boolean } {
	const executable = process.env.YTDLP_PYTHON ?? "python";
	const runs = (command: string, args: string[]) => {
		try {
			return spawnSync(command, args, { stdio: "ignore" }).status === 0;
		} catch {
			return false;
		}
	};
	const missing = [
		runs("ffmpeg", ["-version"]) ? null : "ffmpeg",
		runs("ffprobe", ["-version"]) ? null : "ffprobe",
		runs(executable, ["-I", "-c", "import mutagen"]) ? null : `mutagen for ${executable}`,
	].filter((item): item is string => item !== null);
	if (missing.length > 0 && process.env.CI) throw new Error(`media tools missing in CI: ${missing.join(", ")}`);
	if (missing.length > 0) {
		console.warn(`skipping media tool tests: missing ${missing.join(", ")}; set YTDLP_PYTHON for mutagen`);
	}
	return { python: [executable], available: missing.length === 0 };
}
