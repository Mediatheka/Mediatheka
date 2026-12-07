import { type Column, type SQL, sql } from "drizzle-orm";

// Django's PostgreSQL search lookups (common/src/searching.py _search with django.contrib.postgres), shared by the
// features that export a search read: videos, channels and playlists.
// Raw SQL throughout: Drizzle has no full-text, trigram or case-insensitive LIKE builders, and the expressions
// must match the index definitions (video_text_fts, video_title_trgm, …) character for character.

type TextColumn = Column | SQL;

/** Django escapes LIKE wildcards in its contains and startswith lookups. */
export function likeEscape(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** field__icontains */
export function icontains(column: TextColumn, value: string): SQL {
	return sql`upper(${column}::text) like upper(${`%${likeEscape(value)}%`})`;
}

/** field__iexact */
export function iexact(column: TextColumn, value: string): SQL {
	return sql`upper(${column}::text) = upper(${value})`;
}

/** SearchVector(*fields, config="english"): what the GIN full-text indexes cover. */
export function searchVector(fields: readonly TextColumn[]): SQL {
	const parts = fields.map((field) => sql`coalesce(${field}, '')`);
	return sql`to_tsvector('english'::regconfig, ${sql.join(parts, sql` || ' ' || `)})`;
}

/** SearchQuery(terms, config="english", search_type="websearch") */
export function searchQuery(terms: string): SQL {
	return sql`websearch_to_tsquery('english'::regconfig, ${terms})`;
}

/** SearchRank(vector, query) */
export function searchRank(fields: readonly TextColumn[], terms: string): SQL<number> {
	return sql<number>`ts_rank(${searchVector(fields)}, ${searchQuery(terms)})`;
}

/**
 * The score and the match condition of _search for terms over (first, ...rest) with the record's primary key:
 * exact ID 4, exact first field 3, a field starting with the terms 2, otherwise full-text rank plus trigram
 * similarity (of the last field that is trigram-similar, else of the first). The condition matches an exact ID, a
 * rank above 0, a prefix or, when fuzzy, trigram similarity. ts_rank is 1e-20, not 0, for most rows of a
 * multi-word query, so like Django this matches nearly every row and cannot be answered from an index.
 */
export function rankedMatch({
	id,
	fields,
	terms,
	fuzzy,
}: {
	id: TextColumn;
	fields: readonly [TextColumn, ...TextColumn[]];
	terms: string;
	fuzzy: boolean;
}): { score: SQL<number>; matched: SQL } {
	const [first, ...rest] = fields;
	const rank = searchRank(fields, terms);
	const pattern = `${likeEscape(terms)}%`;
	const prefix = sql.join(
		fields.map((field) => sql`upper(${field}::text) like upper(${pattern})`),
		sql` or `,
	);
	let similarity: SQL = sql`similarity(${first}, ${terms})`;
	for (const field of rest) {
		similarity = sql`case when ${field} % ${terms} then similarity(${field}, ${terms}) else ${similarity} end`;
	}
	const score = sql<number>`case when ${id} = ${terms} then 4.0 when ${iexact(first, terms)} then 3.0 when (${prefix}) then 2.0 else ${rank} + ${similarity} end`;
	const similar = sql.join(
		fields.map((field) => sql`${field} % ${terms}`),
		sql` or `,
	);
	const matched = sql`(${id} = ${terms} or ${rank} > 0 or ${prefix}${fuzzy ? sql` or ${similar}` : sql``})`;
	return { score, matched };
}
