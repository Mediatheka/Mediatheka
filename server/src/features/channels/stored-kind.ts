import { sql } from "drizzle-orm";
import type { Executor } from "../../shared/db/client.ts";
import type { ResolveKind } from "../../shared/lib/url-parser.ts";

// A stored ID whose shape does not say whether it names a channel or a video (an ARD show or episode) is what the
// archive holds it as: a channel row, or a video or queue row. An ID held as both, or as neither, stays open.

export function knownKind(executor: Executor): ResolveKind {
	return async (id) => {
		const [row] = await executor.rows(sql`
			SELECT EXISTS (SELECT 1 FROM channel WHERE id = ${id}) AS channel,
				EXISTS (SELECT 1 FROM video WHERE id = ${id}) OR EXISTS (SELECT 1 FROM download WHERE id = ${id}) AS video
		`);
		const channel = row?.channel === true;
		const video = row?.video === true;
		if (channel === video) return null;
		return channel ? "channel" : "video";
	};
}
