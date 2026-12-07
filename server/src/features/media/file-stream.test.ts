import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileRangeStream } from "./file-stream.ts";

let root: string;
let path: string;
// 600 KiB, so a range spans several 256 KiB chunks.
const DATA = Buffer.from(Array.from({ length: 600 * 1024 }, (_, index) => (index * 31 + (index >> 10)) % 256));

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "file-stream-"));
	path = join(root, "file.bin");
	await writeFile(path, DATA);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const collect = async (stream: ReadableStream<Uint8Array>) => {
	const chunks: Uint8Array[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	return chunks;
};

describe("fileRangeStream", () => {
	it("yields exactly the inclusive range in chunks of at most 256 KiB", async () => {
		const chunks = await collect(fileRangeStream(path, 1000, 600 * 1024 - 7));
		expect(chunks.map((chunk) => chunk.length)).toEqual([262144, 262144, 89106]);
		expect(Buffer.concat(chunks).equals(DATA.subarray(1000, 600 * 1024 - 6))).toBe(true);
	});

	it("ends early when the file is shorter than the range", async () => {
		const chunks = await collect(fileRangeStream(path, DATA.length - 10, DATA.length + 100));
		expect(Buffer.concat(chunks).equals(DATA.subarray(DATA.length - 10))).toBe(true);
	});

	it("does not open the file before the first read", async () => {
		const stream = fileRangeStream(join(root, "missing.bin"), 0, 10);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await expect(stream.getReader().read()).rejects.toThrow(/ENOENT/);
	});

	it("stops reading when cancelled", async () => {
		const reader = fileRangeStream(path, 0, DATA.length - 1).getReader();
		const first = await reader.read();
		expect(first.value?.length).toBe(262144);
		await reader.cancel();
		expect(await reader.read()).toEqual({ done: true, value: undefined });
	});
});
