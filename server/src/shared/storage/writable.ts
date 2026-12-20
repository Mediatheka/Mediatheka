import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { countOf, plural } from "../lib/plural.ts";
import { isChannelId } from "../sources/index.ts";
import { VIDEO_FOLDERS } from "./storage.ts";

/** The user and group the server runs as; folders it writes must belong to them. */
export type ProcessOwner = { uid: number; gid: number };

/** One storage root as the server sees it, with the command that gives it to the server when it cannot write. */
export type FolderState = {
	/** The container path, /media or /cache. */
	folder: string;
	/** The host folder mapped to it, when the container's mount table names it (Unraid's user shares). */
	hostFolder: string | null;
	writable: boolean;
	/** The error code of the failed write probe, null while writable. */
	reason: string | null;
	reasonCode?: "old_media_layout";
	/** The exact command to run on the host; null when neither the host folder nor the container is known. */
	command: string | null;
};

export type StorageReport = {
	owner: ProcessOwner;
	media: FolderState;
	cache: FolderState;
	/** Channel folders inside the media root the server cannot write, sorted, at most MAX_NAMED of them. */
	lockedChannels: { count: number; named: string[] };
};

/** Where the mount table and the container's name come from; tests replace them. */
export type HostProbe = { mountinfo: () => Promise<string>; hostname: () => string };

const OLD_LAYOUT =
	"Old media layout detected. Move each item folder into channels/, series/ or films/ according to its kind before starting.";
const MAX_NAMED = 5;

const SYSTEM_PROBE: HostProbe = {
	mountinfo: () => readFile("/proc/self/mountinfo", "utf8"),
	hostname,
};

// Quotes only a path the shell would split or expand, so the usual /media and /cache read as typed.
export function shellWord(path: string): string {
	return /^[\w/.,:@%+=-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

// mountinfo escapes space, tab, newline and backslash as octal.
function unescapeMount(field: string): string {
	return field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/**
 * The host folder behind a container path, read from the container's mount table. Only Unraid's user shares
 * (filesystem fuse.shfs, mounted at /mnt/user on the host) say where they live; other bind mounts name a path inside
 * a filesystem whose host mount point the container cannot see, so they give null.
 */
export function hostFolderOf(mountinfo: string, folder: string): string | null {
	let best: { mountPoint: string; root: string } | null = null;
	for (const line of mountinfo.split("\n")) {
		const [left, right] = line.split(" - ");
		if (!left || !right) continue;
		const fields = left.split(" ");
		const root = unescapeMount(fields[3] ?? "");
		const mountPoint = unescapeMount(fields[4] ?? "");
		const fsType = right.split(" ")[0] ?? "";
		if (fsType !== "fuse.shfs") continue;
		const inside = folder === mountPoint || folder.startsWith(`${mountPoint.replace(/\/$/, "")}/`);
		if (inside && mountPoint.length > (best?.mountPoint.length ?? -1)) best = { mountPoint, root };
	}
	if (!best) return null;
	const rest = folder.slice(best.mountPoint.length).replace(/^\/+/, "");
	const path = `/mnt/user${best.root === "/" ? "" : best.root}${rest ? `/${rest}` : ""}`;
	return path.endsWith("/") ? path : `${path}/`;
}

// Docker names a container's host after its ID unless told otherwise, so docker exec can reach it from the host.
function containerId(name: string): string | null {
	return /^[0-9a-f]{12}([0-9a-f]{52})?$/.test(name) ? name : null;
}

function chownCommand(owner: ProcessOwner, folder: string, hostFolder: string | null, container: string | null) {
	const ids = `${owner.uid}:${owner.gid}`;
	if (hostFolder) return `chown -R ${ids} ${shellWord(hostFolder)}`;
	if (container) return `docker exec -u 0 ${container} chown -R ${ids} ${shellWord(folder)}`;
	return null;
}

/** The fix as one sentence for the log. */
export function chownHint(state: Pick<FolderState, "folder" | "command">, owner: ProcessOwner): string {
	return state.command
		? `run ${state.command} on the host`
		: `run chown -R ${owner.uid}:${owner.gid} on the host folder mapped to ${shellWord(state.folder)}`;
}

// Writes and removes a file instead of reading mode bits, so ACLs, read-only mounts and root squashing count too.
async function probe(folder: string): Promise<string | null> {
	try {
		await mkdir(folder, { recursive: true });
		const path = join(folder, `.mediatheka-write-check-${randomUUID()}`);
		await writeFile(path, "", { flag: "wx" });
		await rm(path, { force: true });
		return null;
	} catch (error) {
		return error instanceof Error && "code" in error ? String(error.code) : String(error);
	}
}

async function lockedChannels(mediaDir: string): Promise<string[]> {
	let entries: string[];
	try {
		entries = (await readdir(mediaDir, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
	const locked: string[] = [];
	for (const name of entries) {
		try {
			await access(join(mediaDir, name), constants.W_OK);
		} catch {
			locked.push(name);
		}
	}
	return locked;
}

/**
 * Whether the server can write the media and cache roots and the channel folders. A library taken over from
 * TubeArchivist, which ran as root, can belong to root while this server runs as 99:100.
 */
export async function inspectStorage(
	dirs: { mediaDir: string; cacheDir: string },
	owner: ProcessOwner,
	host: HostProbe = SYSTEM_PROBE,
): Promise<StorageReport> {
	const mountinfo = await host.mountinfo().catch(() => "");
	const container = containerId(host.hostname());
	const state = async (folder: string): Promise<FolderState> => {
		const reason = await probe(folder);
		const hostFolder = hostFolderOf(mountinfo, folder);
		return {
			folder,
			hostFolder,
			writable: reason === null,
			reason,
			command: chownCommand(owner, folder, hostFolder, container),
		};
	};
	const media = await state(dirs.mediaDir);
	const cache = await state(dirs.cacheDir);
	const locked: string[] = [];
	const legacy = (
		await readdir(dirs.mediaDir, { withFileTypes: true }).catch((error) => {
			if (media.writable) throw error;
			return [];
		})
	).find((entry) => entry.isDirectory() && isChannelId(entry.name));
	if (legacy) {
		media.writable = false;
		media.reason = OLD_LAYOUT;
		media.reasonCode = "old_media_layout";
		media.command = null;
	} else if (media.writable) {
		for (const folder of [...VIDEO_FOLDERS, "audiobooks"]) {
			const path = join(dirs.mediaDir, folder);
			const reason = await probe(path);
			if (reason) {
				media.writable = false;
				media.reason = `${folder}: ${reason}`;
				break;
			}
			if (folder !== "audiobooks") locked.push(...(await lockedChannels(path)));
		}
	}
	return { owner, media, cache, lockedChannels: { count: locked.length, named: locked.slice(0, MAX_NAMED) } };
}

/** The report as log lines: one per root the server cannot write, one for the channel folders. */
export function storageWarnings(report: StorageReport): string[] {
	const { owner } = report;
	const ids = `uid:gid ${owner.uid}:${owner.gid}`;
	const lines: string[] = [];
	for (const [label, state] of [
		["media", report.media],
		["cache", report.cache],
	] as const) {
		if (state.writable) continue;
		if (state.reasonCode === "old_media_layout") {
			lines.push(OLD_LAYOUT);
			continue;
		}
		lines.push(
			`${label} folder ${state.folder} is not writable by the server (${ids}, ${state.reason}); ${chownHint(state, owner)}`,
		);
	}
	const { count, named } = report.lockedChannels;
	if (count > 0) {
		const list = named.join(", ") + (count > named.length ? ", …" : "");
		lines.push(
			`${countOf(count, "channel folder", "channel folders")} in ${report.media.folder} ${plural(count, "is", "are")} not writable by the server (${ids}): ${list}; downloads into ${plural(count, "it", "them")} fail until you ${chownHint(report.media, owner)}`,
		);
	}
	return lines;
}

/**
 * Warns about every folder the server cannot write and lets the start go on: the setup screen and the log show the
 * fix, and a later start finds the folders fixed.
 */
export async function checkStorageWritable(
	dirs: { mediaDir: string; cacheDir: string },
	owner: ProcessOwner,
	warn: (line: string) => void,
	host?: HostProbe,
): Promise<StorageReport> {
	const report = await inspectStorage(dirs, owner, host);
	for (const line of storageWarnings(report)) warn(line);
	return report;
}
