// The stored-ID rule every source shares, apart from the registry so a source module can use it without a cycle.

/** The longest stored channel or video ID; with ".<lang>.vtt" or "_tvart.jpg" it still fits a 255-byte file name. */
export const MAX_ID_LENGTH = 200;

/** The source YouTube is: its IDs are stored as they are. */
export const YOUTUBE = "youtube";

// One path segment and one file name: no slash, no "." or "..", at most the dot after the source name.
export const STORED_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/;
const NATIVE_ID = /^[A-Za-z0-9_-]+$/;

/** A native ID that cannot become a stored one; the message names the ID and is safe to show. */
export class StoredIdError extends Error {
	override name = "StoredIdError";
}

/**
 * The stored ID of an ID a source's service (or yt-dlp reading it) returned. The source is known from where the
 * ID came from, never guessed from its shape, so a native ID of another source that looks like a YouTube ID still
 * gets its prefix.
 */
export function toStoredId(source: string, nativeId: string): string {
	if (source === YOUTUBE) return nativeId;
	const stored = `${source}.${nativeId}`;
	if (!NATIVE_ID.test(nativeId)) throw new StoredIdError(`${JSON.stringify(nativeId)} is not a valid ${source} ID`);
	if (stored.length > MAX_ID_LENGTH) {
		throw new StoredIdError(
			`the ${source} ID ${nativeId} is longer than ${MAX_ID_LENGTH - source.length - 1} characters`,
		);
	}
	return stored;
}

/** The ID a source's service knows a stored ID by. */
export function toNativeId(storedId: string): string {
	const dot = storedId.indexOf(".");
	return dot < 0 ? storedId : storedId.slice(dot + 1);
}
