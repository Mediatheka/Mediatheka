import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkStorageWritable, type HostProbe, hostFolderOf, inspectStorage } from "./writable.ts";

const OWNER = { uid: 99, gid: 100 };
// Root writes anywhere, so permission bits cannot refuse it.
const isRoot = process.getuid?.() === 0;
// No mount table and a host name that is no container ID: the commands fall back to the container path.
const NO_HOST: HostProbe = { mountinfo: async () => "", hostname: () => "laptop" };

let root: string;
let mediaDir: string;
let cacheDir: string;
let warnings: string[];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "writable-"));
	mediaDir = join(root, "youtube");
	cacheDir = join(root, "cache");
	await mkdir(mediaDir);
	await mkdir(cacheDir);
	warnings = [];
});

afterEach(async () => {
	for (const folder of [mediaDir, cacheDir, root]) await chmod(folder, 0o755).catch(() => undefined);
	for (const entry of await readdir(mediaDir).catch(() => [])) {
		await chmod(join(mediaDir, entry), 0o755).catch(() => undefined);
	}
	await rm(root, { recursive: true, force: true });
});

const check = (host: HostProbe = NO_HOST) =>
	checkStorageWritable({ mediaDir, cacheDir }, OWNER, (line) => warnings.push(line), host);

// Two lines of an Unraid container's /proc/self/mountinfo: user shares are fuse.shfs mounted at /mnt/user.
const UNRAID_MOUNTS = [
	"1520 1490 0:51 /appdata/youtube-archivar/cache /cache rw,noatime - fuse.shfs shfs rw,user_id=0",
	"1521 1490 0:51 /data/my\\040videos /youtube rw,noatime - fuse.shfs shfs rw,user_id=0",
	"1522 1490 8:3 /docker/containers/abc/hosts /etc/hosts rw - btrfs /dev/sdb1 rw",
].join("\n");

describe("hostFolderOf", () => {
	it("names the Unraid share behind a container path, with a trailing slash", () => {
		expect(hostFolderOf(UNRAID_MOUNTS, "/cache")).toBe("/mnt/user/appdata/youtube-archivar/cache/");
		expect(hostFolderOf(UNRAID_MOUNTS, "/youtube")).toBe("/mnt/user/data/my videos/");
		expect(hostFolderOf(UNRAID_MOUNTS, "/youtube/UCchannel")).toBe("/mnt/user/data/my videos/UCchannel/");
	});

	it("gives null for mounts whose host location the container cannot see", () => {
		expect(hostFolderOf(UNRAID_MOUNTS, "/etc/hosts")).toBeNull();
		expect(hostFolderOf(UNRAID_MOUNTS, "/elsewhere")).toBeNull();
		expect(hostFolderOf("", "/cache")).toBeNull();
	});
});

describe("checkStorageWritable", () => {
	it("passes writable folders without warnings and leaves no probe file behind", async () => {
		await mkdir(join(mediaDir, "UCchannel"));
		const report = await check();
		expect(warnings).toEqual([]);
		expect(report.media.writable).toBe(true);
		expect(report.cache.writable).toBe(true);
		expect(await readdir(mediaDir)).toEqual(["UCchannel"]);
		expect(await readdir(cacheDir)).toEqual([]);
	});

	it("warns with the chown command and goes on when the media root cannot hold files", async () => {
		// A file where the folder belongs refuses the probe for root too.
		await rm(mediaDir, { recursive: true });
		await writeFile(mediaDir, "");
		const report = await check();
		expect(report.media.writable).toBe(false);
		expect(report.cache.writable).toBe(true);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(`media folder ${mediaDir} is not writable by the server (uid:gid 99:100`);
		expect(warnings[0]).toContain(`run chown -R 99:100 on the host folder mapped to ${mediaDir}`);
	});

	it("gives the exact host command for an Unraid share", async () => {
		await rm(cacheDir, { recursive: true });
		await writeFile(cacheDir, "");
		const host: HostProbe = {
			mountinfo: async () => UNRAID_MOUNTS.replace(" /cache ", ` ${cacheDir} `),
			hostname: () => "laptop",
		};
		const report = await check(host);
		expect(report.cache.hostFolder).toBe("/mnt/user/appdata/youtube-archivar/cache/");
		expect(report.cache.command).toBe("chown -R 99:100 /mnt/user/appdata/youtube-archivar/cache/");
		expect(warnings[0]).toContain("run chown -R 99:100 /mnt/user/appdata/youtube-archivar/cache/ on the host");
	});

	it("falls back to docker exec when the host folder is unknown but the container is", async () => {
		await rm(mediaDir, { recursive: true });
		await writeFile(mediaDir, "");
		const report = await check({ mountinfo: async () => "", hostname: () => "0123456789ab" });
		expect(report.media.command).toBe(`docker exec -u 0 0123456789ab chown -R 99:100 ${mediaDir}`);
	});

	it("shell-quotes a folder with a space in the command", async () => {
		const spaced = join(root, "video library");
		await writeFile(spaced, "");
		const report = await inspectStorage({ mediaDir: spaced, cacheDir }, OWNER, {
			mountinfo: async () => "",
			hostname: () => "0123456789ab",
		});
		expect(report.media.command).toBe(`docker exec -u 0 0123456789ab chown -R 99:100 '${spaced}'`);
	});

	it("escapes single quotes inside the quoted folder", async () => {
		const quoted = join(root, "it's");
		await writeFile(quoted, "");
		const report = await inspectStorage({ mediaDir: quoted, cacheDir }, OWNER, {
			mountinfo: async () => "",
			hostname: () => "0123456789ab",
		});
		expect(report.media.command).toContain(`chown -R 99:100 '${join(root, "it")}'\\''s'`);
	});

	it.skipIf(isRoot)("reports an unwritable cache root without stopping", async () => {
		await chmod(cacheDir, 0o555);
		const report = await check();
		expect(report.cache).toMatchObject({ folder: cacheDir, writable: false, reason: "EACCES" });
		expect(warnings[0]).toMatch(new RegExp(`^cache folder ${cacheDir} is not writable `));
	});

	it.skipIf(isRoot)("reports an unwritable media root without stopping", async () => {
		await chmod(mediaDir, 0o555);
		expect((await check()).media.writable).toBe(false);
	});

	it.skipIf(isRoot)("warns once about channel folders that are not writable and starts anyway", async () => {
		const names = ["UC1", "UC2", "UC3", "UC4", "UC5", "UC6", "UCok"];
		for (const name of names) await mkdir(join(mediaDir, name));
		for (const name of names.slice(0, 6)) await chmod(join(mediaDir, name), 0o555);
		const report = await check();
		expect(report.lockedChannels).toEqual({ count: 6, named: ["UC1", "UC2", "UC3", "UC4", "UC5"] });
		expect(warnings).toEqual([
			`6 channel folders in ${mediaDir} are not writable by the server (uid:gid 99:100): UC1, UC2, UC3, UC4, UC5, …; downloads into them fail until you run chown -R 99:100 on the host folder mapped to ${mediaDir}`,
		]);
	});

	it.skipIf(isRoot)("names a single unwritable channel folder", async () => {
		await mkdir(join(mediaDir, "UClocked"));
		await mkdir(join(mediaDir, "UClocked", "nested"));
		await chmod(join(mediaDir, "UClocked"), 0o555);
		await check();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/^1 channel folder in .* is not writable .*: UClocked; downloads into it fail/);
	});
});
