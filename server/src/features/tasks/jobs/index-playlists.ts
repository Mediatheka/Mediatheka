import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py index_channel_playlists). The body is ported by a later issue.
export const indexPlaylistsData = z.object({ channel_id: z.string() });

export const indexPlaylists = defineJob("index_playlists", indexPlaylistsData, notPortedYet("index_playlists"), {
	positional: ["channel_id"],
});
