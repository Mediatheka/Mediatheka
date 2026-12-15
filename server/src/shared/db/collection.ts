import { and, eq, exists, inArray, not, or, sql } from "drizzle-orm";
import type { AppDatabase } from "./client.ts";
import { video, videoWatch } from "./schema/index.ts";

export const statuses = [
	"new",
	"progress",
	"finished",
	"unfinished",
	"new,finished",
	"progress,finished",
	"none",
] as const;
export type Status = (typeof statuses)[number];

export function progressStates(status: Status) {
	return status === "unfinished" ? ["new", "progress"] : status === "none" ? [] : status.split(",");
}
export function videoStatus(db: AppDatabase, userId: number, started: string[], status: Status) {
	const watched = exists(
		db
			.select({ one: sql`1` })
			.from(videoWatch)
			.where(and(eq(videoWatch.userId, userId), eq(videoWatch.videoId, video.id))),
	);
	if (status === "finished") return watched;
	if (status === "unfinished") return not(watched);
	if (status === "none") return sql`false`;
	const partial = inArray(video.id, started);
	if (status === "new,finished" || status === "progress,finished")
		return or(watched, status === "progress,finished" ? partial : not(partial)) ?? sql`false`;
	return and(not(watched), status === "progress" ? partial : not(partial)) ?? sql`false`;
}

// A correlated aggregate keeps filtering before pagination. Joining video excludes remote-only entries.
// An empty aggregate has no status. A watch stamp takes precedence over an old playback position.
export function playlistStatus(userId: number, started: string[]) {
	return sql<Status | null>`(
		select case
			when count(*) = 0 then null
			when bool_and(w.video_id is not null) then 'finished'
			when bool_or(w.video_id is not null or ${inArray(sql`v.id`, started)}) then 'progress'
			else 'new'
		end
		from playlist_entry e
		join video v on v.id = e.video_id
		left join video_watch w on w.video_id = v.id and w.user_id = ${userId}
		where e.playlist_id = playlist.id
	)`;
}
