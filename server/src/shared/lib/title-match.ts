import { setImmediate } from "node:timers/promises";
import type { PCRE2, PCRE2Regex } from "pcre2-wasm";

type Span = [number, number];
type Module = typeof import("pcre2-wasm");

/** The standalone frontend fixture installs the same engine in its own package. */
export function createTitleMatcher(load: () => Promise<Module>) {
	let engine: Promise<{ pcre: PCRE2; library: Module }> | undefined;

	return async (pattern: string, titles: readonly string[], signal?: AbortSignal): Promise<(Span | null)[]> => {
		signal?.throwIfAborted();
		engine ??= load()
			.then(async (library) => ({ library, pcre: await library.createPCRE2() }))
			.catch((error) => {
				engine = undefined;
				throw error;
			});
		const { library, pcre } = await engine;
		let regex: PCRE2Regex;
		try {
			// A byte match can split a UTF-8 character and has no corresponding browser highlight.
			regex = pcre.compile(pattern, library.FLAGS.UTF | library.FLAGS.UCP | library.FLAGS.NEVER_BACKSLASH_C);
		} catch (error) {
			if (error instanceof library.PCRE2CompileError) throw new SyntaxError(error.message);
			throw error;
		}
		try {
			const deadline = performance.now() + 3000;
			const spans: (Span | null)[] = [];
			for (const title of titles) {
				if (spans.length && spans.length % 64 === 0) await setImmediate();
				signal?.throwIfAborted();
				if (performance.now() > deadline) throw new Error("Title matching exceeded the time limit.");
				const match = regex.match(title, { matchLimit: 100_000, depthLimit: 500 });
				spans.push(match ? [match.index, match.index + match.match.length] : null);
			}
			return spans;
		} finally {
			regex.destroy();
		}
	};
}

export const matchChannelTitles = createTitleMatcher(() => import("pcre2-wasm"));
