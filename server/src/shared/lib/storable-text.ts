// PostgreSQL stores no NUL character, in text as in jsonb, and jsonb refuses a lone UTF-16 surrogate, which
// JSON.stringify writes as an escape; the driver would turn a lone surrogate in text into another character. Text
// from outside services is checked before anything of it is stored, so such an answer fails as a whole instead of
// partway through storing it.
// With the u flag a surrogate pair is one code point; only a lone surrogate matches the range.
const LONE_SURROGATE = /[\ud800-\udfff]/u;

const unstorable = (text: string) => text.includes("\u0000") || LONE_SURROGATE.test(text);

/** Where in a JSON-like value (keys included) the first text PostgreSQL cannot store is, or null for none. */
export function unstorableText(value: unknown, path = "$"): string | null {
	if (typeof value === "string") return unstorable(value) ? path : null;
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			const found = unstorableText(item, `${path}[${index}]`);
			if (found) return found;
		}
		return null;
	}
	if (value !== null && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			if (unstorable(key)) return `${path} (a key)`;
			const found = unstorableText(item, `${path}.${key}`);
			if (found) return found;
		}
	}
	return null;
}
