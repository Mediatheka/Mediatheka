import { type FileHandle, open } from "node:fs/promises";

// stream_file's chunk size in streaming.py.
const CHUNK_BYTES = 256 * 1024;

/**
 * The inclusive byte range [start, end] of a file, read one chunk per pull, so memory stays at a few chunks
 * whatever the file size. A path opens on the first read, not before; a handle the caller already opened is
 * read as it is. Either closes at the end, on error or when the client goes away (cancel).
 */
export function fileRangeStream(source: string | FileHandle, start: number, end: number): ReadableStream<Uint8Array> {
	let handle: FileHandle | undefined = typeof source === "string" ? undefined : source;
	const path = typeof source === "string" ? source : null;
	let finished = false;
	let position = start;
	const close = async () => {
		finished = true;
		const opened = handle;
		handle = undefined;
		await opened?.close();
	};
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					if (!handle) {
						if (path === null) return;
						const opened = await open(path, "r");
						// Cancelled while opening: nobody will read or close it later.
						if (finished) return void (await opened.close());
						handle = opened;
					}
					const remaining = end - position + 1;
					const buffer = new Uint8Array(Math.min(CHUNK_BYTES, Math.max(remaining, 0)));
					const { bytesRead } =
						remaining > 0 ? await handle.read(buffer, 0, buffer.length, position) : { bytesRead: 0 };
					if (finished) return;
					// The range is done, or the file shrank since its size was read and ends early, as in stream_file.
					if (bytesRead === 0) {
						await close();
						controller.close();
						return;
					}
					position += bytesRead;
					controller.enqueue(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
				} catch (error) {
					if (finished) return;
					await close().catch(() => {});
					controller.error(error);
				}
			},
			cancel: close,
		},
		// Pull only on demand: a body nobody reads never opens its file.
		{ highWaterMark: 0 },
	);
}
