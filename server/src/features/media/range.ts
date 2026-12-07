// Port of backend/common/src/streaming.py: one byte range (RFC 9110 section 14), multipart ranges unsupported.

export type ByteRange = { start: number; end: number };

// Python's str.strip() for the characters a Latin-1 header value can hold.
const PYTHON_WHITESPACE = new Set(["\t", "\n", "\v", "\f", "\r", "\x1c", "\x1d", "\x1e", "\x1f", " ", "\x85", "\xa0"]);
const DECIMAL = /^[0-9]+$/;

function strip(text: string): string {
	let from = 0;
	let to = text.length;
	while (from < to && PYTHON_WHITESPACE.has(text.charAt(from))) from++;
	while (to > from && PYTHON_WHITESPACE.has(text.charAt(to - 1))) to--;
	return text.slice(from, to);
}

/**
 * The inclusive offsets a Range header selects in a file of size bytes: null when the header is absent or
 * not a single byte range (the whole file is served), "unsatisfiable" for 416.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
	if (!header) return null;
	const separator = header.indexOf("=");
	if (separator < 0 || header.slice(0, separator).toLowerCase() !== "bytes") return null;
	const value = strip(header.slice(separator + 1));
	if (value.includes(",") || value.split("-").length !== 2) return null;
	const [first = "", last = ""] = value.split("-");
	if ((!first && !last) || (first && !DECIMAL.test(first)) || (last && !DECIMAL.test(last))) return null;

	if (!first) {
		// Suffix range: bytes=-500
		const suffix = Number(last);
		if (suffix === 0 || size === 0) return "unsatisfiable";
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(first);
	if (start >= size) return "unsatisfiable";
	const end = last ? Number(last) : size - 1;
	if (end < start) return "unsatisfiable";
	return { start, end: Math.min(end, size - 1) };
}
