import { execFile } from "node:child_process";
import { mkdtemp, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { type ZipEntry, zipLayout, zipStream } from "./zip-stream.ts";

const run = promisify(execFile);

async function entryOf(directory: string, file: string, name: string, content: string | Uint8Array): Promise<ZipEntry> {
	const path = join(directory, file);
	await writeFile(path, content);
	const info = await stat(path);
	return { name, path, size: info.size, ino: info.ino, modified: info.mtime };
}

const bytesOf = async (entries: ZipEntry[]) => Buffer.from(await new Response(zipStream(entries)).arrayBuffer());

it("writes an archive of the announced length that another program reads back", async () => {
	const directory = await mkdtemp(join(tmpdir(), "zip-"));
	const large = new Uint8Array(700_000).map((_, index) => index % 251);
	const entries = [
		await entryOf(directory, "a", "Bücher/1 - Anfang.m4a", "first"),
		await entryOf(directory, "b", "Bücher/2 - Mitte.m4a", large),
		await entryOf(directory, "c", "Bücher/3 - Leer.m4a", ""),
	];
	const bytes = await bytesOf(entries);
	expect(bytes.length).toBe(zipLayout(entries).length);
	const archive = join(directory, "book.zip");
	await writeFile(archive, bytes);
	const script =
		"import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.testzip(),[[i.filename,i.file_size] for i in z.infolist()],z.read(z.infolist()[1])==bytes(i%251 for i in range(700000))]))";
	const { stdout } = await run("python3", ["-I", "-c", script, archive]);
	expect(JSON.parse(stdout)).toEqual([
		null,
		[
			["Bücher/1 - Anfang.m4a", 5],
			["Bücher/2 - Mitte.m4a", 700_000],
			["Bücher/3 - Leer.m4a", 0],
		],
		true,
	]);
});

it("plans ZIP64 records once an offset or a size passes 4 GiB", () => {
	const entry = (size: number): ZipEntry => ({ name: "a", path: "/a", size, ino: 1, modified: new Date() });
	const overhead = (sizes: number[]) => zipLayout(sizes.map(entry)).length - sizes.reduce((sum, size) => sum + size, 0);
	const small = overhead([1, 1]);
	// The second entry's offset and the directory's: a 12-byte field and the 76-byte end records.
	expect(overhead([3e9, 3e9])).toBe(small + 76);
	expect(overhead([3e9, 3e9, 1]) - overhead([1, 1, 1])).toBe(76 + 12);
	// A large file: 20 bytes in its header, 8 more in its descriptor, 20 in the directory.
	expect(overhead([5e9]) - overhead([1])).toBe(20 + 8 + 20 + 76);
});

it("fails instead of sending another file under the same name", async () => {
	const directory = await mkdtemp(join(tmpdir(), "zip-"));
	const entry = await entryOf(directory, "a", "a.m4a", "first");
	await writeFile(join(directory, "other"), "other");
	await rename(join(directory, "other"), entry.path);
	await expect(bytesOf([entry])).rejects.toThrow("changed");
});
