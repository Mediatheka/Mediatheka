// Python semantics the Django API leaks into its answers: whitespace, int(), str.isdigit and quote_plus.

// str.isspace() for the characters str.strip() and str.split() remove; JavaScript's trim differs
// (it keeps \x1c-\x1f and \x85 and removes \ufeff).
const SPACE = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000";
const LEADING = new RegExp(`^[${SPACE}]+`);
const TRAILING = new RegExp(`[${SPACE}]+$`);
const RUNS = new RegExp(`[${SPACE}]+`);

/** str.strip() */
export function strip(value: string): string {
	return value.replace(LEADING, "").replace(TRAILING, "");
}

/** str.split() without arguments */
export function split(value: string): string[] {
	const stripped = strip(value);
	return stripped === "" ? [] : stripped.split(RUNS);
}

/** len() of a str counts code points, not UTF-16 units. */
export function length(value: string): number {
	let count = 0;
	for (const _ of value) count += 1;
	return count;
}

/** int() of a str in base 10; null where Python raises ValueError. */
export function parseInt10(value: string): number | null {
	const match = /^[+-]?\d+(?:_\d+)*$/.exec(strip(value));
	if (!match) return null;
	return Number(match[0].replaceAll("_", ""));
}

/** Python's truthiness of a JSON value. */
export function truthy(value: unknown): boolean {
	if (Array.isArray(value)) return value.length > 0;
	if (value !== null && typeof value === "object") return Object.keys(value).length > 0;
	return Boolean(value);
}

const ALWAYS_SAFE = /[A-Za-z0-9_.~-]/;

/** urllib.parse.quote_plus(value, safe="") */
export function quotePlus(value: string): string {
	let out = "";
	for (const char of value) {
		if (char === " ") out += "+";
		else if (ALWAYS_SAFE.test(char)) out += char;
		else
			for (const byte of new TextEncoder().encode(char)) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

/** A query string as Django's QueryDict holds it: every key with its values in order. */
export class QueryDict {
	readonly #lists = new Map<string, string[]>();

	constructor(search: string) {
		for (const [key, value] of new URLSearchParams(search)) {
			const values = this.#lists.get(key);
			if (values) values.push(value);
			else this.#lists.set(key, [value]);
		}
	}

	static fromUrl(url: string): QueryDict {
		return new QueryDict(new URL(url).search);
	}

	has(key: string): boolean {
		return this.#lists.has(key);
	}

	/** QueryDict.get: the last value of the key. */
	get(key: string): string | undefined {
		return this.#lists.get(key)?.at(-1);
	}

	without(key: string): QueryDict {
		const copy = new QueryDict("");
		for (const [name, values] of this.#lists) if (name !== key) copy.#lists.set(name, [...values]);
		return copy;
	}

	/** QueryDict.urlencode(): grouped by key in first-seen order, quote_plus encoded. */
	urlencode(): string {
		return [...this.#lists]
			.flatMap(([key, values]) => values.map((value) => `${quotePlus(key)}=${quotePlus(value)}`))
			.join("&");
	}
}
