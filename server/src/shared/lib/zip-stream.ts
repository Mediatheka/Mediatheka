import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { crc32 } from "node:zlib";

// A ZIP of files as they are (stored, not compressed: audio does not shrink), written while it is sent. Nothing is
// staged on disk and memory stays at one chunk. Each checksum follows its file in a data descriptor, so no file is
// read twice. ZIP64 records appear only where a size, an offset or the count needs them.

export type ZipEntry = {
	/** "/"-joined path inside the archive. */
	name: string;
	path: string;
	size: number;
	/** The file's identity when it was listed: another file under the same path ends the archive with an error. */
	ino: number;
	modified: Date;
};

const CHUNK_BYTES = 256 * 1024;
const MAX_32 = 0xffffffff;
const MAX_16 = 0xffff;
// Checksum and sizes follow the data; names are UTF-8.
const FLAGS = 0x0808;

const needs64 = (value: number) => value >= MAX_32;
const capped = (value: number) => Math.min(value, MAX_32);

function dosTime(date: Date): [time: number, day: number] {
	const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
	return [
		(date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
		((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
	];
}

function localHeader(entry: ZipEntry): Buffer {
	const name = Buffer.from(entry.name);
	const large = needs64(entry.size);
	const extra = Buffer.alloc(large ? 20 : 0);
	if (large) {
		// Zero sizes here; the field tells readers that the descriptor carries 64-bit sizes.
		extra.writeUInt16LE(1, 0);
		extra.writeUInt16LE(16, 2);
	}
	const [time, day] = dosTime(entry.modified);
	const head = Buffer.alloc(30);
	head.writeUInt32LE(0x04034b50, 0);
	head.writeUInt16LE(large ? 45 : 20, 4);
	head.writeUInt16LE(FLAGS, 6);
	head.writeUInt16LE(time, 10);
	head.writeUInt16LE(day, 12);
	if (large) {
		head.writeUInt32LE(MAX_32, 18);
		head.writeUInt32LE(MAX_32, 22);
	}
	head.writeUInt16LE(name.length, 26);
	head.writeUInt16LE(extra.length, 28);
	return Buffer.concat([head, name, extra]);
}

function descriptor(size: number, crc: number): Buffer {
	const large = needs64(size);
	const out = Buffer.alloc(large ? 24 : 16);
	out.writeUInt32LE(0x08074b50, 0);
	out.writeUInt32LE(crc, 4);
	if (large) {
		out.writeBigUInt64LE(BigInt(size), 8);
		out.writeBigUInt64LE(BigInt(size), 16);
	} else {
		out.writeUInt32LE(size, 8);
		out.writeUInt32LE(size, 12);
	}
	return out;
}

function centralHeader(entry: ZipEntry, crc: number, offset: number): Buffer {
	const name = Buffer.from(entry.name);
	const wide = [...(needs64(entry.size) ? [entry.size, entry.size] : []), ...(needs64(offset) ? [offset] : [])];
	const extra = Buffer.alloc(wide.length > 0 ? 4 + wide.length * 8 : 0);
	if (wide.length > 0) {
		extra.writeUInt16LE(1, 0);
		extra.writeUInt16LE(wide.length * 8, 2);
		wide.forEach((value, index) => {
			extra.writeBigUInt64LE(BigInt(value), 4 + index * 8);
		});
	}
	const [time, day] = dosTime(entry.modified);
	const version = wide.length > 0 ? 45 : 20;
	const head = Buffer.alloc(46);
	head.writeUInt32LE(0x02014b50, 0);
	head.writeUInt16LE(version, 4);
	head.writeUInt16LE(version, 6);
	head.writeUInt16LE(FLAGS, 8);
	head.writeUInt16LE(time, 12);
	head.writeUInt16LE(day, 14);
	head.writeUInt32LE(crc, 16);
	head.writeUInt32LE(capped(entry.size), 20);
	head.writeUInt32LE(capped(entry.size), 24);
	head.writeUInt16LE(name.length, 28);
	head.writeUInt16LE(extra.length, 30);
	head.writeUInt32LE(capped(offset), 42);
	return Buffer.concat([head, name, extra]);
}

function endRecords(count: number, size: number, offset: number): Buffer {
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(Math.min(count, MAX_16), 8);
	end.writeUInt16LE(Math.min(count, MAX_16), 10);
	end.writeUInt32LE(capped(size), 12);
	end.writeUInt32LE(capped(offset), 16);
	if (count < MAX_16 && !needs64(size) && !needs64(offset)) return end;
	const wide = Buffer.alloc(76);
	wide.writeUInt32LE(0x06064b50, 0);
	wide.writeBigUInt64LE(44n, 4);
	wide.writeUInt16LE(45, 12);
	wide.writeUInt16LE(45, 14);
	wide.writeBigUInt64LE(BigInt(count), 24);
	wide.writeBigUInt64LE(BigInt(count), 32);
	wide.writeBigUInt64LE(BigInt(size), 40);
	wide.writeBigUInt64LE(BigInt(offset), 48);
	// The locator of the record above.
	wide.writeUInt32LE(0x07064b50, 56);
	wide.writeBigUInt64LE(BigInt(offset + size), 64);
	wide.writeUInt32LE(1, 72);
	return Buffer.concat([wide, end]);
}

/** Where each entry starts and the exact length of the archive, from the same records the archive is made of. */
export function zipLayout(entries: readonly ZipEntry[]): { offsets: number[]; directory: number; length: number } {
	const offsets: number[] = [];
	let at = 0;
	for (const entry of entries) {
		offsets.push(at);
		at += localHeader(entry).length + entry.size + descriptor(entry.size, 0).length;
	}
	const size = entries.reduce((sum, entry, i) => sum + centralHeader(entry, 0, offsets[i] as number).length, 0);
	return { offsets, directory: at, length: at + size + endRecords(entries.length, size, at).length };
}

async function* zipChunks(entries: readonly ZipEntry[]): AsyncGenerator<Uint8Array> {
	const { offsets, directory } = zipLayout(entries);
	const central: Buffer[] = [];
	for (const [index, entry] of entries.entries()) {
		const handle = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const info = await handle.stat();
			if (!info.isFile() || info.ino !== entry.ino || info.size !== entry.size)
				throw new Error("a file changed while its archive was sent");
			yield localHeader(entry);
			let crc = 0;
			let position = 0;
			while (position < entry.size) {
				const buffer = new Uint8Array(Math.min(CHUNK_BYTES, entry.size - position));
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
				if (bytesRead === 0) throw new Error("a file ended early while its archive was sent");
				const chunk = buffer.subarray(0, bytesRead);
				crc = crc32(chunk, crc);
				position += bytesRead;
				yield chunk;
			}
			yield descriptor(entry.size, crc);
			central.push(centralHeader(entry, crc, offsets[index] as number));
		} finally {
			await handle.close();
		}
	}
	const records = Buffer.concat(central);
	yield records;
	yield endRecords(entries.length, records.length, directory);
}

/** The archive, read only on demand; a client that goes away closes the open file. */
export function zipStream(entries: readonly ZipEntry[]): ReadableStream<Uint8Array> {
	const chunks = zipChunks(entries);
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				const { value, done } = await chunks.next();
				if (done) controller.close();
				else controller.enqueue(value);
			},
			async cancel() {
				await chunks.return(undefined);
			},
		},
		{ highWaterMark: 0 },
	);
}
