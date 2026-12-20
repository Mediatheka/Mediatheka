import { mkdir, readdir, rename } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { deleteMessage, getText, setText } from "../../shared/runtime/messages.ts";
import {
	allocate,
	checkParents,
	info,
	lockDestination,
	readable,
	stem,
	tryWriteLibrary,
} from "../../shared/storage/library.ts";
import { mediaFile, newMediaUrl, type Storage } from "../../shared/storage/storage.ts";

const planSchema = z.object({
	from: z.string(),
	to: z.string(),
	files: z.array(
		z.object({
			suffix: z.string().regex(/^\.(mp4|jpg|webp|png|[a-zA-Z0-9_-]{1,32}\.vtt)$/),
			inode: z.string(),
			size: z.number(),
		}),
	),
});

// An offline run records the destinations before the first rename. If interrupted,
// only the very same files at their recorded destinations count as already moved.
export async function moveLibrary(
	database: Database,
	storage: Storage,
	report: (message: string) => void = console.log,
) {
	const root = storage.mediaDir;
	// Require the entire queue to be idle. Title-filter deletions run directly and journal their files.
	const busy = await database.rows(
		sql`SELECT 1 FROM task_run WHERE status IN ('PENDING','RETRY','STARTED')
		UNION ALL SELECT 1 FROM runtime_value WHERE starts_with(key,'title-filter-files:') LIMIT 1`,
	);
	if (busy.length) throw new Error("Move requires an idle queue");
	await database.rows(
		sql`DELETE FROM runtime_value WHERE starts_with(key,'move-library:') AND NOT EXISTS (SELECT 1 FROM video WHERE key='move-library:'||video.id)`,
	);
	const rows = await database.rows(
		sql`SELECT v.id,v.channel_id,c.kind,v.title,v.published,v.season,v.episode,v.variant,v.media_url,v.metadata->'subtitles' AS tracks FROM video v JOIN channel c ON c.id=v.channel_id WHERE c.kind IN ('films','series') ORDER BY v.id`,
	);
	let failures = 0;
	for (const row of rows) {
		const id = String(row.id),
			key = `move-library:${id}`;
		const owner = { channel_id: String(row.channel_id), kind: row.kind };
		const from = String(row.media_url);
		if (readable(from)) {
			await deleteMessage(database, key);
			report(`${id} skipped, already named`);
			continue;
		}
		let destinationUrl: string | undefined;
		const moved: [string, string][] = [];
		try {
			if (from !== newMediaUrl(owner, id)) throw new Error("unexpected stored path");
			await checkParents(root, from);
			const prior = await getText(database, key);
			const recorded = prior ? planSchema.parse(JSON.parse(prior)) : null;
			if (recorded && (recorded.from !== from || !readable(recorded.to) || !recorded.to.startsWith(`${owner.kind}/`)))
				throw new Error("inconsistent move record");
			const files: z.infer<typeof planSchema>["files"] = [];
			const base = basename(stem(from));
			const entries = await readdir(mediaFile(root, dirname(from))).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return [];
				throw error;
			});
			for (const name of entries) {
				if (!name.startsWith(`${base}.`)) continue;
				const suffix = name.slice(base.length);
				if (!/^\.(mp4|jpg|webp|png|[a-zA-Z0-9_-]{1,32}\.vtt)$/.test(suffix)) continue;
				const file = await info(mediaFile(root, stem(from) + suffix));
				if (!file?.isFile()) throw new Error("expected regular media and sidecars");
				files.push({ suffix, inode: `${file.dev}:${file.ino}`, size: file.size });
			}

			// Until the first rename the source is authoritative. Release the reservation even if allocation fails.
			const partial = recorded?.files.some((old) => !files.some((file) => file.suffix === old.suffix));
			let plan: z.infer<typeof planSchema>;
			if (recorded && partial) {
				plan = recorded;
				const added = files.filter((file) => !recorded.files.some((old) => old.suffix === file.suffix));
				if (added.length) {
					plan.files.push(...added);
					await setText(database, key, JSON.stringify(plan), null);
				}
			} else {
				if (recorded) await deleteMessage(database, key);
				if (!files.some((file) => file.suffix === ".mp4")) throw new Error("media file missing");
				plan = await database.transaction(async (tx) => {
					const to = await allocate(tx, root, { ...row, channel: owner, youtube_id: id });
					const result = { from, to, files };
					await setText(tx, key, JSON.stringify(result), null);
					return result;
				});
			}
			destinationUrl = plan.to;
			await checkParents(root, plan.to);
			const tracks = Array.isArray(row.tracks)
				? row.tracks.map((track) => {
						if (
							typeof track?.media_url !== "string" ||
							!track.media_url.startsWith(`${stem(from)}.`) ||
							!/^\.[a-zA-Z0-9_-]{1,32}\.vtt$/.test(track.media_url.slice(stem(from).length))
						)
							throw new Error("unexpected subtitle path");
						const suffix = track.media_url.slice(stem(from).length);
						return plan.files.some((file) => file.suffix === suffix)
							? { ...track, media_url: stem(plan.to) + suffix }
							: track;
					})
				: null;
			await mkdir(dirname(mediaFile(root, plan.to)), { recursive: true });
			await database.transaction(async (tx) => {
				await tx.rows(sql`SELECT id FROM channel WHERE id=${owner.channel_id} FOR UPDATE`);
				await lockDestination(tx, plan.to);
				if ((await tx.rows(sql`SELECT 1 FROM video WHERE lower(media_url)=lower(${plan.to})`)).length)
					throw new Error("destination already indexed");
				const updated = await tx.rows(
					sql`UPDATE video SET media_url=${plan.to},metadata=CASE WHEN ${tracks !== null} THEN jsonb_set(metadata,'{subtitles}',${JSON.stringify(tracks)}::jsonb) ELSE metadata END WHERE id=${id} AND media_url=${from} RETURNING id`,
				);
				if (!updated.length) throw new Error("stored path changed");
				for (const file of plan.files) {
					const source = mediaFile(root, stem(from) + file.suffix),
						target = mediaFile(root, stem(plan.to) + file.suffix);
					const original = await info(source),
						destination = await info(target);
					const current = original ?? destination;
					if (!current?.isFile() || `${current.dev}:${current.ino}` !== file.inode || current.size !== file.size)
						throw new Error(`file changed or missing ${file.suffix}`);
					if (!original) continue;
					if (destination) throw new Error(`occupied destination ${target}`);
					await rename(source, target);
					moved.push([source, target]);
				}

				await deleteMessage(tx, key);
			});
			await tryWriteLibrary(database, storage, id, false);
			report(`${id} moved ${from} → ${plan.to}`);
		} catch (error) {
			if (destinationUrl) {
				const [current] = await database.rows(sql`SELECT media_url FROM video WHERE id=${id}`);
				if (current?.media_url !== from) {
					if (current?.media_url === destinationUrl) {
						await tryWriteLibrary(database, storage, id, false);
						report(`${id} moved, commit confirmed`);
						continue;
					}
					throw error;
				}
			}
			for (const [source, target] of moved.reverse()) {
				if (await info(source)) throw new Error(`Cannot roll back over ${source}`);
				await rename(target, source);
			}
			failures++;
			report(`${id} skipped, ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return failures;
}
