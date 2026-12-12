// The singular or plural word for a count, never "video(s)". The words are English, so are the rules;
// Intl.PluralRules keeps the choice ready for other languages. The server picks its words the same way
// (server/src/shared/lib/plural.ts).

const rules = new Intl.PluralRules('en');
const number = new Intl.NumberFormat();

/** one for a count English says in the singular (1), other for every other count (0, 2, 1.5). */
export function plural<T>(count: number, one: T, other: T): T {
  return rules.select(count) === 'one' ? one : other;
}

/** The count, grouped for the reader's locale, and its word: "1 video", "0 videos", "1,234 videos". */
export function countOf(count: number, one: string, other: string): string {
  return `${number.format(count)} ${plural(count, one, other)}`;
}
