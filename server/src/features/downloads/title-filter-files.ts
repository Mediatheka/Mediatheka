import { randomUUID } from "node:crypto";
import { link, lstat, rename, unlink } from "node:fs/promises";
import { relative } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { deleteMessage, listKeys, setMessage } from "../../shared/runtime/messages.ts";
import { removeEmptyFilm } from "../../shared/storage/library.ts";
import { mediaFile } from "../../shared/storage/storage.ts";

export class TitleFilterFileError extends Error {}

const PREFIX = "title-filter-files:";
const journalSchema = z.object({ id: z.uuid(), files: z.array(z.string()), committed: z.boolean() });

async function readEntry(tx: Executor, key: string) {
	const [row] = await tx.rows(sql`SELECT value FROM runtime_value WHERE key = ${key} FOR UPDATE`);
	return row ? journalSchema.parse(JSON.parse(String(row.value))) : undefined;
}

const fileInfo = (path: string) =>
	lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});

async function recover(database: Database, mediaDir: string, key: string, expectedId?: string) {
	const removed = await database.transaction(async (tx) => {
		const entry = await readEntry(tx, key);
		if (!entry || (expectedId && expectedId !== entry.id)) return;
		for (const file of entry.files) {
			const original = mediaFile(mediaDir, file);
			const staged = `${original}.${entry.id}.deleting`;
			const info = await fileInfo(staged);
			if (!info) continue;
			if (!entry.committed) {
				// A hard link restores the original name without replacing a newer file. A crash between
				// link and unlink is harmless: the next recovery sees two names for the same inode.
				const current = await fileInfo(original);
				if (!current) await link(staged, original);
				else if (current.dev !== info.dev || current.ino !== info.ino)
					throw new TitleFilterFileError(
						`Title-filter recovery found a replacement at ${original}. The archived copy is at ${staged}.`,
					);
			}
			await unlink(staged);
		}
		await deleteMessage(tx, key);
		return entry.committed ? entry.files : [];
	});
	for (const file of removed ?? []) await removeEmptyFilm(mediaDir, file);
}

/** Called before web and worker startup, while the archive is still quiescent. */
export async function recoverTitleFilterFiles(database: Database, mediaDir: string) {
	for (const key of await listKeys(database, PREFIX)) await recover(database, mediaDir, key);
}

/** Record the undo information before moving the first file. Each rename stays on that file's volume. */
export async function withTitleFilterFiles(
	database: Database,
	mediaDir: string,
	videoId: string,
	files: string[],
	removeVideo: (tx: Executor, stage: (path: string) => Promise<void>) => Promise<boolean>,
): Promise<boolean> {
	const key = PREFIX + videoId;
	const paths = new Set(files.map((file) => mediaFile(mediaDir, file)));
	const entry = { id: randomUUID(), files: [...paths].map((path) => relative(mediaDir, path)), committed: false };
	const reserve = () =>
		database.rows(sql`
		INSERT INTO runtime_value (key, value) VALUES (${key}, ${JSON.stringify(entry)})
		ON CONFLICT (key) DO NOTHING RETURNING key
	`);
	if (!(await reserve()).length) {
		await recover(database, mediaDir, key);
		if (!(await reserve()).length) return false;
	}
	try {
		return await database.transaction(async (tx) => {
			if ((await readEntry(tx, key))?.id !== entry.id) return false;
			const deleted = await removeVideo(tx, async (path) => {
				if (!paths.has(path))
					throw new TitleFilterFileError("The archived files changed during title-filter application.");
				const info = await fileInfo(path);
				if (!info) return;
				if (!info.isFile() && !info.isSymbolicLink()) throw new TitleFilterFileError("Expected an archived file.");
				await rename(path, `${path}.${entry.id}.deleting`);
			});
			if (deleted) await setMessage(tx, key, { ...entry, committed: true }, null);
			return deleted;
		});
	} finally {
		// Consult committed database state even when the commit acknowledgment was lost.
		await recover(database, mediaDir, key, entry.id);
	}
}
