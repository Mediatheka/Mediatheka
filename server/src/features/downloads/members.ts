import { sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { durationString } from "../../shared/lib/format.ts";
import { requireSameSource, sourceName } from "../../shared/sources/index.ts";
import { IGNORE_MEMBERS_ONLY, IGNORE_ROLLING_WINDOW } from "./schema.ts";
import { COLUMNS, metadataOf, selectRows } from "./service.ts";

// PendingList._ignore_members_video: a members-only video stays as an ignored row so the next run does not
// fetch it again; a later lookup after a cookie import may bring it back.

export type MembersIgnore = {
	videoId: string;
	vidType: string | null;
	/** The listing entry the video came from, if any. */
	entry: Record<string, unknown>;
	/** Epoch seconds with fractions, taken before the lookup. */
	checkedAt: number;
	/** The add asked for status ignore: no members reason is recorded. */
	userIgnore: boolean;
	allChannels: ReadonlySet<string>;
	restoreWindowIgnores: boolean;
};

export async function ignoreMembersVideo(database: Database, input: MembersIgnore): Promise<void> {
	const { videoId, entry, checkedAt, userIgnore } = input;
	const fields: Record<string, string> = {};
	for (const field of ["channel_id", "title"] as const) {
		const value = entry[field];
		if (value) fields[field] = String(value);
	}
	const metadata: Record<string, unknown> = userIgnore
		? {}
		: { ignore_reason: IGNORE_MEMBERS_ONLY, members_checked_at: checkedAt };
	if (fields.channel_id) metadata.channel_indexed = input.allChannels.has(fields.channel_id);
	if (entry.channel) metadata.channel_name = entry.channel;
	requireSameSource(videoId, fields.channel_id ?? "");
	await database.transaction(async (tx) => {
		const inserted = await tx.rows(sql`
			INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
			VALUES (${videoId}, ${sourceName(videoId)}, ${fields.channel_id ?? ""}, ${fields.title ?? videoId},
				'ignore', ${input.vidType || "videos"}, ${Math.trunc(checkedAt)}, ${JSON.stringify({
					channel_name: "",
					channel_indexed: false,
					duration: durationString(0),
					published: null,
					vid_thumb_url: null,
					...metadata,
				})}::jsonb)
			ON CONFLICT (id) DO NOTHING
			RETURNING id
		`);
		if (inserted.length > 0) return;
		const [row] = await selectRows(tx, sql`SELECT ${COLUMNS} FROM download WHERE id = ${videoId} FOR UPDATE`);
		if (row?.status !== "ignore") return;
		const stored = metadataOf(row);
		const reason = stored.ignore_reason;
		if (userIgnore) {
			if (reason === IGNORE_MEMBERS_ONLY || reason === IGNORE_ROLLING_WINDOW) {
				const { ignore_reason: _reason, members_checked_at: _checked, ...rest } = stored;
				await tx.rows(sql`
					UPDATE download SET title = ${fields.title || row.title || videoId}, metadata = ${JSON.stringify(rest)}::jsonb
					WHERE id = ${videoId}
				`);
			}
			return;
		}
		const previous = typeof stored.members_checked_at === "number" ? stored.members_checked_at : 0;
		if (!(checkedAt > previous)) return;
		if (reason === IGNORE_MEMBERS_ONLY) {
			const title = fields.title || row.title || videoId;
			const channelId = fields.channel_id ?? row.channel_id;
			await tx.rows(sql`
				UPDATE download SET title = ${title}, channel_id = ${channelId},
					metadata = ${JSON.stringify({ ...stored, ...metadata })}::jsonb
				WHERE id = ${videoId}
			`);
		} else if (input.restoreWindowIgnores && reason === IGNORE_ROLLING_WINDOW) {
			await tx.rows(sql`
				UPDATE download SET metadata = ${JSON.stringify({ ...stored, members_checked_at: checkedAt })}::jsonb
				WHERE id = ${videoId}
			`);
		}
	});
}
