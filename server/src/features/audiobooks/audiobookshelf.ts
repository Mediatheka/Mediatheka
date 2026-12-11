import { posix } from "node:path";
import { z } from "zod";
import type { LibraryUpdate } from "./files.ts";
import type { Notify } from "./service.ts";

// Telling Audiobookshelf about changes in its library, after Listenarr's client: one watcher update per changed
// file, mapped from our root to the library's one folder, and a library scan when the watcher cannot say it (the
// watcher is off, more than 1000 files, a deletion, paths that do not map, or the first update failing over HTTP).
// Nothing here fails an operation: every failure ends in a log line, which never contains the API key.

export type AudiobookshelfConfig = Readonly<{ url: string; apiKey: string; libraryId: string }>;

export class AudiobookshelfError extends Error {
	override name = "AudiobookshelfError";
}

class AudiobookshelfHttpError extends AudiobookshelfError {}

const WATCHER_LIMIT = 1000;

const absolutePath = (path: string) =>
	posix.isAbsolute(path) && !path.includes("\\") && !path.split("/").includes("..");

const libraryDetails = z.object({
	folders: z.array(z.object({ fullPath: z.string().max(4096).refine(absolutePath) })).max(256),
	settings: z.object({ disableWatcher: z.boolean().optional() }).optional(),
});

type WatcherUpdate = LibraryUpdate;

const libraryList = z.object({
	libraries: z
		.array(z.object({ id: z.string().min(1).max(128), name: z.string().max(256), mediaType: z.string().max(32) }))
		.max(256),
});

const account = z.object({ type: z.string().max(32) });

async function json<T>(response: Response, schema: z.ZodType<T>, unexpected: string): Promise<T> {
	try {
		const text = await response.text();
		if (text.length > 1024 * 1024) throw new Error("too large");
		return schema.parse(JSON.parse(text));
	} catch {
		throw new AudiobookshelfError(unexpected);
	}
}

export function audiobookshelfClient(
	config: Omit<AudiobookshelfConfig, "libraryId"> & { libraryId?: string },
	request: typeof fetch = fetch,
) {
	const base = config.url.replace(/\/+$/, "");
	async function call(path: string, method = "GET", body?: string): Promise<Response> {
		let response: Response;
		try {
			response = await request(`${base}/api/${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${config.apiKey}`,
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				body,
				redirect: "error",
				signal: AbortSignal.timeout(8000),
			});
		} catch {
			throw new AudiobookshelfError("Could not reach Audiobookshelf; check its URL and network access.");
		}
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw new AudiobookshelfHttpError(
				response.status === 401 || response.status === 403
					? "Audiobookshelf rejected the API key; use an administrator's API key."
					: `Audiobookshelf answered HTTP ${response.status}.`,
			);
		}
		return response;
	}
	return {
		/** The book libraries, after checking that the key belongs to an administrator (watcher updates need one). */
		async books(): Promise<{ id: string; name: string }[]> {
			const me = await json(await call("me"), account, "Audiobookshelf returned an unexpected account.");
			if (me.type !== "root" && me.type !== "admin") {
				throw new AudiobookshelfError("The API key belongs to an account without administrator rights.");
			}
			const { libraries } = await json(
				await call("libraries"),
				libraryList,
				"Audiobookshelf returned an unexpected library list.",
			);
			return libraries.filter((item) => item.mediaType === "book").map(({ id, name }) => ({ id, name }));
		},
		async library() {
			return json(
				await call(`libraries/${encodeURIComponent(config.libraryId ?? "")}`),
				libraryDetails,
				"Audiobookshelf returned an unexpected library.",
			);
		},
		async updateWatcher(update: WatcherUpdate) {
			const response = await call("watcher/update", "POST", JSON.stringify({ libraryId: config.libraryId, ...update }));
			await response.body?.cancel().catch(() => {});
		},
		async scan() {
			const response = await call(`libraries/${encodeURIComponent(config.libraryId ?? "")}/scan`, "POST");
			await response.body?.cancel().catch(() => {});
		},
	};
}

/** Our paths, relative to the root, as paths in the library's one folder. */
export function mapUpdates(
	folders: readonly { fullPath: string }[],
	updates: readonly WatcherUpdate[],
): WatcherUpdate[] {
	const [folder, ...more] = folders;
	if (!folder || more.length > 0) {
		throw new AudiobookshelfError("The Audiobookshelf library must have exactly one folder, the audiobooks folder.");
	}
	const map = (path: string) => {
		if (!path || posix.isAbsolute(path) || path.split("/").includes("..") || path.includes("\\")) {
			throw new AudiobookshelfError("A changed path does not lie inside the audiobooks folder.");
		}
		return posix.join(folder.fullPath, path);
	};
	return updates.map((update) =>
		update.type === "rename"
			? { type: "rename", path: map(update.path), oldPath: map(update.oldPath) }
			: { type: "add", path: map(update.path) },
	);
}

export type Log = (level: "info" | "warn", message: string) => void;

const consoleLog: Log = (level, message) => (level === "warn" ? console.warn(message) : console.info(message));

/**
 * A Notify for the configured connection (none: nothing happens). Watcher updates first; a scan when they cannot
 * carry the change. Like Listenarr, a failure after the first update was accepted is not followed by a scan, which
 * could race the queued watcher events.
 */
export function audiobookshelfNotifier(
	connection: () => Promise<AudiobookshelfConfig | null>,
	{ request = fetch, log = consoleLog }: { request?: typeof fetch; log?: Log } = {},
): Notify {
	return async (reason, change) => {
		let action = "Watcher update";
		try {
			const config = await connection();
			if (!config) return;
			const client = audiobookshelfClient(config, request);
			if (!change.scan && change.updates.length > 0) {
				let sent = 0;
				let started = false;
				try {
					if (change.updates.length > WATCHER_LIMIT) {
						throw new AudiobookshelfError(`The change has more than ${WATCHER_LIMIT} files.`);
					}
					const { folders, settings } = await client.library();
					if (settings?.disableWatcher) throw new AudiobookshelfError("The library watcher is turned off.");
					for (const update of mapUpdates(folders, change.updates)) {
						started = true;
						await client.updateWatcher(update);
						sent += 1;
					}
					log("info", `Sent ${sent} Audiobookshelf watcher updates after ${reason}.`);
					return;
				} catch (error) {
					if (started && (sent > 0 || !(error instanceof AudiobookshelfHttpError))) throw error;
					const detail = error instanceof AudiobookshelfError ? ` ${error.message}` : "";
					log("warn", `Asking Audiobookshelf for a library scan after ${reason} instead.${detail}`);
				}
			}
			action = "Scan request";
			await client.scan();
			log("info", `Asked Audiobookshelf to scan its library after ${reason}.`);
		} catch (error) {
			log(
				"warn",
				error instanceof AudiobookshelfError
					? `${action} after ${reason} failed: ${error.message}`
					: `${action} after ${reason} failed.`,
			);
		}
	};
}
