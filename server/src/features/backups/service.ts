import { randomBytes } from "node:crypto";
import { link, lstat, open, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Executor, PostgresSettings } from "../../shared/db/client.ts";
import { backupDir, type OpenedBackup, openBackup, trustedDir } from "./files.ts";
import { BACKUP_FILENAME, type BackupFile, isBackupReason, POSTGRES_MAJOR } from "./schema.ts";
import { clientMajor, connectionArgs, lastLine, PgToolError, runPgTool, toolVersion } from "./tools.ts";

export type BackupsOptions = {
	/** APP_CACHE_DIR; the backups live in its backup folder. */
	cacheDir: string;
	/** Reads the rotation count of the run_backup schedule. */
	database: Executor;
	/** The application role pg_dump connects as. */
	postgres: PostgresSettings;
	/** env.SUBPROCESS_ENV. */
	subprocessEnv: Readonly<Record<string, string>>;
	now?: () => Date;
};

// create_backup's pg_dump timeout.
const DUMP_TIMEOUT_MS = 3_600_000;

/** %Y%m%dT%H%M%SZ of an instant in UTC. */
export function backupStamp(instant: Date): string {
	return instant
		.toISOString()
		.replace(/\.\d{3}Z$/, "Z")
		.replaceAll("-", "")
		.replaceAll(":", "");
}

const rotateRow = z.object({ rotate: z.string().nullable() });

export type Backups = ReturnType<typeof createBackups>;

/** PostgreSQLBackup: native pg_dump archives in <cache>/backup, listed, deleted, created and rotated. */
export function createBackups({ cacheDir, database, postgres, subprocessEnv, now = () => new Date() }: BackupsOptions) {
	const dir = backupDir(cacheDir);

	const fileData = (filename: string, size: number): BackupFile | null => {
		const [, timestamp, reason] = BACKUP_FILENAME.exec(filename) ?? [];
		if (timestamp === undefined || !isBackupReason(reason)) return null;
		return { filename, file_path: join(dir, filename), file_size: size, timestamp, reason };
	};

	/** A regular file (not a symbolic link) of the trusted folder whose whole name is a backup name, or null. */
	async function describeIn(filename: string): Promise<BackupFile | null> {
		if (!fileData(filename, 0)) return null;
		const info = await lstat(join(dir, filename)).catch(() => null);
		return info?.isFile() ? fileData(filename, info.size) : null;
	}

	/** build_backup_file_data, in the backup folder only when it is a real directory (BackupDirError otherwise). */
	async function describe(filename: string): Promise<BackupFile | null> {
		await trustedDir(dir);
		return describeIn(filename);
	}

	/** A backup opened for reading, with its data from the open file; the caller closes the handle. */
	async function openFile(filename: string): Promise<{ file: BackupFile; opened: OpenedBackup } | null> {
		if (!fileData(filename, 0)) return null;
		const opened = await openBackup(dir, filename);
		const file = opened && fileData(filename, opened.info.size);
		return opened && file ? { file, opened } : null;
	}

	/** get_all_backup_files: newest first by timestamp, then file name. */
	async function list(): Promise<BackupFile[]> {
		await trustedDir(dir, { create: true });
		const found = await Promise.all((await readdir(dir)).map(describeIn));
		return found
			.filter((file): file is BackupFile => file !== null)
			.sort((a, b) => {
				const key = (file: BackupFile) => [file.timestamp, file.filename] as const;
				const [left, right] = [key(a), key(b)];
				if (left[0] !== right[0]) return left[0] < right[0] ? 1 : -1;
				return left[1] < right[1] ? 1 : left[1] > right[1] ? -1 : 0;
			});
	}

	/** delete_file: the removed path, or null when the name is no backup. */
	async function remove(filename: string): Promise<string | null> {
		const file = await describe(filename);
		if (!file) return null;
		await unlink(file.file_path);
		return file.file_path;
	}

	/** rotate_backup: keeps the newest automatic backups when the run_backup schedule sets a positive rotate. */
	async function rotate(): Promise<string[]> {
		const [row] = z.array(rotateRow).parse(
			await database.rows(sql`
				SELECT (task_config -> 'rotate')::text AS rotate FROM task_schedule WHERE name = 'run_backup'
			`),
		);
		// Python's isinstance(rotate, int) without bool: a JSON integer, not 2.0, true or "2".
		if (!row?.rotate || !/^[0-9]+$/.test(row.rotate)) return [];
		const keep = Number(row.rotate);
		if (keep < 1) return [];
		const automatic = (await list()).filter((file) => file.reason === "auto");
		const removed: string[] = [];
		for (const file of automatic.slice(keep)) {
			const path = await remove(file.filename);
			if (path) removed.push(path);
		}
		return removed;
	}

	/** create_backup: pg_dump into a private temporary file, published under its final name by a hard link. */
	async function create(reason: string): Promise<string> {
		if (!isBackupReason(reason)) throw new Error("backup reason must be auto, manual, or update");
		const version = await toolVersion("pg_dump", subprocessEnv);
		if (clientMajor(version) !== POSTGRES_MAJOR) {
			throw new PgToolError(`PostgreSQL ${POSTGRES_MAJOR} pg_dump required; found ${JSON.stringify(version)}`);
		}
		await trustedDir(dir, { create: true });
		const stamp = backupStamp(now());
		// NamedTemporaryFile: a hidden name no listing matches, created exclusively with mode 0600.
		const temporary = join(dir, `.${stamp}.${randomBytes(6).toString("hex")}.dump`);
		await (await open(temporary, "wx", 0o600)).close();
		const target = join(dir, `backup-${stamp}-${reason}.dump`);
		try {
			const result = await runPgTool(
				"pg_dump",
				[
					"--format=custom",
					"--no-owner",
					"--no-acl",
					// The administrator owns pg_trgm; the restricted role restores without dropping it.
					"--exclude-extension=pg_trgm",
					...connectionArgs(postgres),
					"--file",
					temporary,
				],
				{ env: subprocessEnv, password: postgres.POSTGRES_PASSWORD, timeoutMs: DUMP_TIMEOUT_MS },
			);
			if (result.code !== 0) {
				throw new PgToolError(`pg_dump exited with ${result.code}: ${lastLine(result.stderr)}`);
			}
			const written = await stat(temporary);
			if (!written.isFile() || written.size === 0) {
				throw new PgToolError("pg_dump completed without producing a non-empty backup");
			}
			// A link never replaces an existing backup of the same second.
			await link(temporary, target);
			await unlink(temporary);
			if (reason === "auto") await rotate();
		} catch (error) {
			await unlink(temporary).catch(() => {});
			throw error;
		}
		return target;
	}

	return { dir, describe, open: openFile, list, remove, rotate, create };
}
