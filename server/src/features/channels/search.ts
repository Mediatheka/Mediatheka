import { and, asc, eq, type SQL, sql } from "drizzle-orm";
import type { AppDatabase } from "../../shared/db/client.ts";
import { channel } from "../../shared/db/schema/index.ts";
import { rankedMatch } from "../../shared/db/search.ts";
import type { ChannelRow } from "./wire.ts";

// The channel part of Django's search (common/src/searching.py _search_channels), for features/search.
// Search is not follow-scoped: any account finds any indexed channel.

export type ChannelSearchFilters = { active?: boolean; subscribed?: boolean };
export type RankedChannel = { row: ChannelRow; score: number };

/**
 * Ranked channels for search terms over name and description: exact ID 4, exact name 3, prefix 2, otherwise
 * full-text rank plus trigram similarity; at most 30. Without terms, the first 30 by name, each scored 1.
 */
export async function searchChannels(
	db: AppDatabase,
	{ terms, filters = {}, fuzzy = true }: { terms: string; filters?: ChannelSearchFilters; fuzzy?: boolean },
): Promise<RankedChannel[]> {
	const conditions: SQL[] = [];
	if (filters.active !== undefined) conditions.push(eq(channel.active, filters.active));
	if (filters.subscribed !== undefined) conditions.push(eq(channel.subscribed, filters.subscribed));
	if (!terms) {
		const rows = await db
			.select()
			.from(channel)
			.where(conditions.length ? and(...conditions) : undefined)
			.orderBy(asc(channel.name), asc(channel.id))
			.limit(30);
		return rows.map((row) => ({ row, score: 1 }));
	}
	const { score, matched } = rankedMatch({ id: channel.id, fields: [channel.name, channel.description], terms, fuzzy });
	const rows = await db
		.select({ row: channel, score })
		.from(channel)
		.where(and(...conditions, matched))
		.orderBy(sql`${score} desc`, asc(channel.id))
		.limit(30);
	return rows.map(({ row, score: value }) => ({ row, score: Number(value) || 0 }));
}
