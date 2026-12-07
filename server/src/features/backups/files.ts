import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";

// Every backup operation is anchored in <cache>/backup itself. Node has no openat(), so the folder is checked to be
// a real directory (not a symbolic link to somewhere else) before and after a file is opened without following a
// link, and the file is then used through that one open handle: what was checked is what gets served or restored.

/** <cache>/backup is missing its directory, or is a symbolic link or something else. */
export class BackupDirError extends Error {
	override name = "BackupDirError";
}

/** The backup folder of a cache folder; the cache folder itself is configuration and trusted as given. */
export function backupDir(cacheDir: string): string {
	return join(cacheDir, "backup");
}

/** The backup folder's identity after checking it is a directory and no symbolic link. */
export async function trustedDir(dir: string, { create = false } = {}): Promise<Stats> {
	if (create) await mkdir(dir, { recursive: true });
	const info = await lstat(dir).catch(() => null);
	if (!info?.isDirectory()) {
		throw new BackupDirError(`${dir} must be a directory, not a symbolic link or missing`);
	}
	return info;
}

const sameNode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

export type OpenedBackup = { handle: FileHandle; info: Stats; filename: string; path: string };

/**
 * Opens a backup file of the trusted folder for reading: the folder must stay the same directory while the leaf is
 * opened without following a symbolic link, and the leaf must be a regular file. Null when it is anything else.
 */
export async function openBackup(dir: string, filename: string): Promise<OpenedBackup | null> {
	const before = await trustedDir(dir);
	const path = join(dir, filename);
	// O_NONBLOCK: a FIFO in place of a backup must not block the open; it is refused below.
	const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	const handle = await open(path, flags).catch(() => null);
	if (!handle) return null;
	try {
		const info = await handle.stat();
		const after = await trustedDir(dir);
		if (!info.isFile() || !sameNode(before, after)) {
			await handle.close();
			return null;
		}
		return { handle, info, filename, path };
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/** Opens the same file again (for a tool that needs its own offset), refusing anything that is no longer it. */
export async function reopenBackup(dir: string, opened: OpenedBackup): Promise<FileHandle> {
	const again = await openBackup(dir, opened.filename);
	if (again && sameNode(again.info, opened.info)) return again.handle;
	await again?.handle.close();
	throw new BackupDirError(`${opened.path} changed after it was checked`);
}
