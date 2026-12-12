// The singular or plural word for a count, never "video(s)". The words are English, so are the rules;
// Intl.PluralRules keeps the choice ready for other languages. The web UI picks its words the same way
// (frontend/src/new/lib/plural.ts).

const rules = new Intl.PluralRules("en");

/** one for a count English says in the singular (1), other for every other count (0, 2, 1.5). */
export function plural(count: number, one: string, other: string): string {
	return rules.select(count) === "one" ? one : other;
}

/** The count and its word: "1 video", "0 videos", "3 videos". */
export function countOf(count: number, one: string, other: string): string {
	return `${count} ${plural(count, one, other)}`;
}
