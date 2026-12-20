// HTTP reads that must stay on a known set of HTTPS origins: an answer from a third-party service is trusted only as
// far as the service itself, so a redirect may not take the request elsewhere, and an answer is read only up to a
// bound, also when it names no length. The timeout covers the whole read, headers and body alike.

export type PinnedFetch = (url: string, init: RequestInit & { signal: AbortSignal }) => Promise<Response>;

export type PinnedFailure = "origin" | "redirect" | "too_large" | "timeout" | "network";

export class PinnedFetchError extends Error {
	override name = "PinnedFetchError";
	readonly reason: PinnedFailure;

	constructor(message: string, reason: PinnedFailure) {
		super(message);
		this.reason = reason;
	}
}

export type Pin = Readonly<{
	/** The origins requests and redirects may reach, as "https://host". */
	origins: readonly string[];
	maxBytes: number;
	timeoutMs: number;
	headers?: Record<string, string>;
}>;

const MAX_REDIRECTS = 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Whether a URL is plain HTTPS on one of the origins, without credentials. */
export function onOrigins(url: string, origins: readonly string[]): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	return parsed.protocol === "https:" && !parsed.username && !parsed.password && origins.includes(parsed.origin);
}

async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
	const declared = Number(response.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		await response.body?.cancel().catch(() => {});
		throw new PinnedFetchError(`the answer is larger than ${maxBytes} bytes`, "too_large");
	}
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => {});
			throw new PinnedFetchError(`the answer is larger than ${maxBytes} bytes`, "too_large");
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/**
 * GETs a URL on the pinned origins, following redirects only while they stay there. Resolves the status and, for a
 * successful answer, its body; throws PinnedFetchError for anything that leaves the origins, exceeds the bound, times
 * out or fails in transport.
 */
export async function fetchPinned(
	fetch: PinnedFetch,
	url: string,
	pin: Pin,
): Promise<{ status: number; body: Uint8Array | null }> {
	const signal = AbortSignal.timeout(pin.timeoutMs);
	const transport = (error: unknown): PinnedFetchError => {
		if (error instanceof PinnedFetchError) return error;
		return signal.aborted
			? new PinnedFetchError(`no answer within ${pin.timeoutMs} ms`, "timeout")
			: new PinnedFetchError("the connection failed", "network");
	};
	let current = url;
	for (let hop = 0; ; hop += 1) {
		if (!onOrigins(current, pin.origins)) {
			throw new PinnedFetchError(`${current} is not on ${pin.origins.join(", ")}`, hop ? "redirect" : "origin");
		}
		let response: Response;
		try {
			response = await fetch(current, { headers: pin.headers, redirect: "manual", signal });
		} catch (error) {
			throw transport(error);
		}
		if (REDIRECTS.has(response.status) || response.type === "opaqueredirect") {
			await response.body?.cancel().catch(() => {});
			const location = response.headers.get("location");
			if (!location || hop >= MAX_REDIRECTS) throw new PinnedFetchError("the redirect leads nowhere", "redirect");
			try {
				current = new URL(location, current).href;
			} catch {
				throw new PinnedFetchError("the redirect leads nowhere", "redirect");
			}
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			return { status: response.status, body: null };
		}
		try {
			return { status: response.status, body: await readBounded(response, pin.maxBytes) };
		} catch (error) {
			throw transport(error);
		}
	}
}
