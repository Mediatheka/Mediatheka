// Python semantics the Django API leaks into its answers: whitespace, int(), str.isdigit, quote_plus,
// casefold(), str ordering and round().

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

/** str.casefold() for sort keys: full case folding where JavaScript's case mapping reaches it (ß → ss, ς → σ). */
export function casefold(value: string): string {
	return value.toUpperCase().toLowerCase().replaceAll("ς", "σ");
}

/** Python's str comparison: by code point, where JavaScript's < compares UTF-16 units. */
export function compareStr(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
		const x = left[i]?.codePointAt(0) ?? 0;
		const y = right[i]?.codePointAt(0) ?? 0;
		if (x !== y) return x < y ? -1 : 1;
	}
	return left.length - right.length;
}

/**
 * round(value, ndigits) of a float: the decimal of the exact binary value rounded half to even, returned as the
 * nearest float. Math.round rounds halves up and toFixed rounds exact ties away from zero.
 */
export function round(value: number, ndigits = 0): number {
	if (!Number.isFinite(value) || Math.abs(value) >= 1e21 || ndigits < 0 || ndigits > 15) {
		throw new RangeError(`round(${value}, ${ndigits}) is not supported`);
	}
	// Below half a unit of the last digit nothing rounds up; toFixed(100) is exact for every larger value.
	if (Math.abs(value) < 0.5 * 10 ** -ndigits) return value < 0 || Object.is(value, -0) ? -0 : 0;
	const [whole = "", fraction = ""] = Math.abs(value).toFixed(100).split(".");
	let digits = BigInt(whole + fraction.slice(0, ndigits));
	const rest = fraction.slice(ndigits).replace(/0+$/, "");
	if (rest > "5" || (rest === "5" && digits % 2n === 1n)) digits += 1n;
	const rounded = Number(digits) / 10 ** ndigits;
	return value < 0 ? -rounded : rounded;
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

	/** The keys in first-seen order. */
	keys(): string[] {
		return [...this.#lists.keys()];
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

/**
 * A Python re pattern as a JavaScript RegExp for re.search: leading global flags such as (?i) become RegExp
 * flags, (?P<name>...) and (?P=name) become named groups, \\A and \\Z anchor the whole text. Throws SyntaxError
 * where Python raises re.error, and for Python syntax JavaScript lacks (verbose and locale flags).
 */
export function pythonRegExp(pattern: string): RegExp {
	let source = pattern;
	let flags = "";
	const leading = /^\(\?([aiLmsux]+)\)/.exec(source);
	if (leading) {
		source = source.slice(leading[0].length);
		for (const flag of leading[1] ?? "") {
			if (flag === "x" || flag === "L") throw new SyntaxError(`unsupported flag ${flag}`);
			if ((flag === "i" || flag === "m" || flag === "s") && !flags.includes(flag)) flags += flag;
		}
	}
	if (/\(\?[aiLmsux]+\)/.test(source)) throw new SyntaxError("global flags not at the start of the expression");
	source = source
		.replace(/\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/g, "(?<$1>")
		.replace(/\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)/g, "\\k<$1>")
		.replace(/(^|[^\\])\\A/g, "$1(?<![\\s\\S])")
		.replace(/(^|[^\\])\\Z/g, "$1(?![\\s\\S])");
	// Without the u flag, JavaScript accepts Python's escapes of any punctuation.
	return new RegExp(source, flags);
}
