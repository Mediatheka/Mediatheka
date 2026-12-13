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

/** Explicit operators are predicates, never a rank threshold. The simple dictionary keeps stop
 * words and distinguishes e.g. "orchard" from "orchards". A positive word can first narrow
 * candidates through the existing English GIN index without changing the exact recheck. */
export function webMatch(fields: readonly TextColumn[], terms: string) {
	const tokens = terms.match(/[+-]?"[^"]*"?|\S+/gu) ?? [];
	const required: string[] = [];
	const excluded: string[] = [];
	const plain: string[] = [];
	for (const token of tokens) {
		if (token.length > 1 && token.startsWith("+")) required.push(token.slice(1));
		else if (token.length > 1 && token.startsWith("-")) excluded.push(token.slice(1));
		else plain.push(token);
	}
	const words = plain.join(" ");
	const vector = sql`to_tsvector('simple', ${sql.join(
		fields.map((field) => sql`coalesce(${field}, '')`),
		sql` || ' ' || `,
	)})`;
	const clauses: SQL[] = [];
	const anchor = [...required, ...(plain.some((word) => word.toLowerCase() === "or") ? [] : plain)]
		.map((word) => word.replaceAll('"', "").split(" ")[0])
		.find((word) => word && /^[a-z0-9]+$/i.test(word));
	if (anchor) {
		const lookup = sql`plainto_tsquery('english', ${anchor})`;
		clauses.push(sql`(numnode(${lookup}) = 0 or ${searchVector(fields)} @@ ${lookup})`);
	}
	if (words) clauses.push(sql`${vector} @@ websearch_to_tsquery('simple', ${words})`);
	for (const [items, exclude] of [
		[required, false],
		[excluded, true],
	] as const) {
		if (!items.length) continue;
		const query = items.map((item) => `"${item.replaceAll('"', "")}"`).join(exclude ? " OR " : " ");
		clauses.push(sql`${exclude ? sql`not` : sql``} (${vector} @@ websearch_to_tsquery('simple', ${query}))`);
	}
	return sql`(${sql.join(clauses, sql` and `)})`;
}

/** SearchRank(vector, query) */
export function searchRank(fields: readonly TextColumn[], terms: string): SQL<number> {
	return sql<number>`ts_rank(${searchVector(fields)}, ${searchQuery(terms)})`;
}

/**
 * Every lexeme of the terms as an OR query. A row ts_rank scores above 1e-20 shares at least one lexeme with the query,
 * so this finds it through the full-text index even when the query's AND or phrase does not match. Lexemes are quoted
 * for tsquery input: a quote doubled, a backslash escaped.
 */
export function anyLexeme(terms: string): SQL {
	return sql`coalesce(array_to_string(array(select '''' || replace(replace(lexeme, '\\', '\\\\'), '''', '''''') || ''''
		from unnest(tsvector_to_array(to_tsvector('english'::regconfig, ${terms}))) as lexeme), ' | '), '')::tsquery`;
}

/**
 * Django's _search for terms over (first, ...rest) with the record's primary key, split into two index-backed reads
 * whose union is Django's match.
 *
 * score: exact ID 4, exact first field 3, a field starting with the terms 2, otherwise full-text rank plus trigram
 * similarity (of the last field that is trigram-similar, else of the first).
 *
 * matched: Django's condition, an exact ID, a rank above 0, a prefix or, when fuzzy, trigram similarity. For an AND
 * or phrase query ts_rank is 1e-20, not 0, for every row with a non-empty document, so a multi-word query matches
 * nearly every row.
 *
 * indexed: the rows the primary key, full-text and trigram indexes find (exact ID, a shared lexeme, an ILIKE prefix,
 * %), each rechecked against matched; order them by score. partial: the rest of matched, only rows ranked 1e-20, so
 * their score is 1e-20 plus the similarity of the first field (none of their fields is trigram-similar). Ordering them
 * by the trigram distance nearest is ordering by score, which a GiST index answers without reading every row; a
 * one-time gate skips this read for queries without the 1e-20 rank. The best rows of both reads by score are Django's.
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
}): { score: SQL<number>; matched: SQL; indexed: SQL; partial: SQL; nearest: SQL } {
	const [first, ...rest] = fields;
	const query = searchQuery(terms);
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
	// Index-capable superset of the rows Django scores by more than the 1e-20 rank. ILIKE stands in for upper() LIKE,
	// which no trigram index answers; matched rechecks Django's exact condition.
	const found = sql.join(
		[
			sql`${id} = ${terms}`,
			sql`${searchVector(fields)} @@ ${anyLexeme(terms)}`,
			...fields.map((field) => sql`${field} ilike ${pattern}`),
			similar,
		],
		sql` or `,
	);
	return {
		score,
		matched,
		indexed: sql`(${found}) and ${matched}`,
		// The english configuration lowercases every lexeme, so no query matches 'X': its rank is 1e-20 exactly when the
		// query gives that rank to every document it does not match.
		partial: sql`ts_rank('X'::tsvector, ${query}) > 0 and not coalesce(${found}, false) and ${matched}`,
		nearest: sql`${first} <-> ${terms}`,
	};
}

/** The best rows of the indexed and partial reads: score descending, then ID, at most limit. */
export function bestRanked<T>(
	reads: readonly (readonly T[])[],
	key: (row: T) => { score: number; id: string },
	limit = 30,
): T[] {
	return reads
		.flat()
		.map((row) => ({ row, ...key(row) }))
		.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.slice(0, limit)
		.map(({ row }) => row);
}
