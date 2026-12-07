import { readFileSync } from "node:fs";
import { join } from "node:path";
import { failure } from "../../shared/ytdlp/errors.ts";
import type { Info, Listing, Result } from "../../shared/ytdlp/index.ts";

// Recorded yt-dlp answers (fixtures/answers.json) behind the adapter methods the download code calls.

export const FIXTURES = join(import.meta.dirname, "fixtures");

export function answers(): Record<string, Record<string, unknown>> {
	return JSON.parse(readFileSync(join(FIXTURES, "answers.json"), "utf8"));
}

export function recordedYtDlp(recorded = answers()) {
	const calls: string[] = [];
	function answer(url: string): Result<Record<string, unknown>> {
		calls.push(url);
		const found = recorded[url];
		if (!found) return { ok: false, failure: failure(`ERROR: no recorded answer for ${url}`) };
		if (typeof found.error === "string") return { ok: false, failure: failure(found.error) };
		return { ok: true, value: structuredClone(found) };
	}
	return {
		calls,
		async extractInfo(url: string): Promise<Result<Info>> {
			return answer(url) as Result<Info>;
		},
		async listEntries(url: string): Promise<Result<Listing>> {
			const result = answer(url);
			if (result.ok && !Array.isArray(result.value.entries)) {
				return { ok: false, failure: { kind: "other", reason: "incomplete", message: "incomplete" } };
			}
			return result as Result<Listing>;
		},
	};
}
