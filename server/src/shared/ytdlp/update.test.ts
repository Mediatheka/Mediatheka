import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { captureLog, tempDir, ytDlpPython } from "./testing/harness.ts";
import { prepareYtDlp } from "./update.ts";

// pip is replaced by a script so no test installs from the network; the version
// report runs the real driver with the bundled or the "updated" yt-dlp.

const { python, available } = ytDlpPython();

const FAKE = fileURLToPath(new URL("./testing/fake-python.sh", import.meta.url));

function fakePip(behaviour: "fail" | "succeed-empty" | "install") {
	const dir = tempDir("pip");
	const argsFile = join(dir, "pip-args.txt");
	return { command: ["bash", FAKE, behaviour, argsFile, ...python] as const, argsFile, target: join(dir, "update") };
}

describe.skipIf(!available)("APP_AUTO_UPDATE_YTDLP", () => {
	it("uses the bundled yt-dlp without an update setting", async () => {
		const { log, lines } = captureLog();
		const prepared = await prepareYtDlp({ python, update: null, targetDir: tempDir("unused"), log });
		expect(prepared).toMatchObject({ sysPath: [], source: "bundled" });
		expect(prepared.version).toMatch(/^\d{4}\.\d{2}\.\d{2}/);
		expect(lines).toContain(`yt-dlp ${prepared.version} (${prepared.channel}, bundled)`);
	}, 60_000);

	it("falls back to the bundled version when the update fails", async () => {
		const pip = fakePip("fail");
		const { log, lines } = captureLog();
		const prepared = await prepareYtDlp({ python: pip.command, update: "release", targetDir: pip.target, log });
		expect(prepared).toMatchObject({ sysPath: [], source: "bundled" });
		expect(prepared.version).not.toBe("2099.01.01.000000");
		expect(lines).toContain("yt-dlp update failed, using bundled version");
		expect(readFileSync(pip.argsFile, "utf8").split("\n")).toEqual([
			"-m",
			"pip",
			"install",
			"--no-cache-dir",
			`--target=${pip.target}`,
			"--upgrade",
			"yt-dlp[default]",
			"",
		]);
	}, 60_000);

	it("falls back when the update installed nothing importable", async () => {
		const pip = fakePip("succeed-empty");
		const { log, lines } = captureLog();
		const prepared = await prepareYtDlp({ python: pip.command, update: "release", targetDir: pip.target, log });
		expect(prepared.source).toBe("bundled");
		expect(lines).toContain("yt-dlp update failed, using bundled version");
	}, 60_000);

	it("uses and reports the updated version, nightly with pre-releases", async () => {
		const pip = fakePip("install");
		const { log, lines } = captureLog();
		const prepared = await prepareYtDlp({ python: pip.command, update: "nightly", targetDir: pip.target, log });
		expect(prepared).toEqual({
			sysPath: [pip.target],
			version: "2099.01.01.000000",
			channel: "nightly",
			source: "updated",
		});
		expect(readFileSync(pip.argsFile, "utf8")).toContain("--pre\n");
		expect(lines).toContain("yt-dlp 2099.01.01.000000 (nightly, updated)");
	}, 60_000);
});
