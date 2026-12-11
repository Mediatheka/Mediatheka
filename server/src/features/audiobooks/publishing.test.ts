import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { audiobook } from "../../shared/db/schema/index.ts";
import { audiobookshelfNotifier } from "./audiobookshelf.ts";
import { buildMetadataOpf, changeBook, type LayoutBook } from "./files.ts";
import type { BookDetail } from "./schema.ts";
import { bookOperation, bookState, loadBook, type Notify } from "./service.ts";
import { createAudiobooksHarness, type FakeVideo } from "./testing.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Unfinished books, metadata.opf, what Audiobookshelf is told per operation, and covers (after the tests with
// a real Audiobookshelf).

const V1 = "aaaaaaaaaa1";
const V2 = "aaaaaaaaaa2";
const V3 = "aaaaaaaaaa3";
const V4 = "aaaaaaaaaa4";

const videos: FakeVideo[] = [
	{ id: V1, title: "Blindsight", duration: 3600 },
	{ id: V2, title: "The Pilot", duration: 100 },
	{ id: V3, title: "The Middle", duration: 200 },
	{ id: V4, title: "The Finale", duration: 300 },
];

const details = {
	title: "Night Vale",
	author: "Peter Watts",
	narrator: null,
	series: null,
	volume: null,
	year: null,
	language: "en",
	description: "Episodes.",
};

type Harness = Awaited<ReturnType<typeof createAudiobooksHarness>>;

async function listBook(h: Harness, ids: string[], overrides: Record<string, unknown> = {}) {
	const response = await h.request("/api/audiobooks/", {
		method: "POST",
		json: {
			source_kind: "list",
			youtube_title: "x",
			parts: ids.map((id) => ({ youtube_id: id })),
			details: { ...details, ...overrides },
		},
	});
	expect(response.status).toBe(201);
	return (await response.json()) as BookDetail;
}

async function detail(h: Harness, id: number) {
	return (await (await h.request(`/api/audiobooks/${id}/`)).json()) as BookDetail;
}

const exists = (path: string) =>
	readdir(path).then(
		() => true,
		() => false,
	);

const FOLDER = "Peter Watts/Night Vale";

describe("unfinished books", () => {
	it("downloads into the work area and moves the complete folder into the library at once", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await listBook(h, [V2, V3]);
		const unfinished = join(h.root, ".youtube-archivar", "unfinished", String(book.id));
		const seen: string[][] = [];
		h.hooks.onDownload = async () => {
			seen.push([String(await exists(join(h.root, FOLDER))), ...(await readdir(unfinished).catch(() => []))]);
		};
		await h.runQueued();
		// While parts arrive, the library has nothing of the book; the first part waits in the work area.
		expect(seen).toEqual([["false"], ["false", "01 - The Pilot [aaaaaaaaaa2].m4a", "metadata.opf"]]);
		expect((await readdir(join(h.root, FOLDER))).sort()).toEqual([
			"01 - The Pilot [aaaaaaaaaa2].m4a",
			"02 - The Middle [aaaaaaaaaa3].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		expect(await exists(unfinished)).toBe(false);
		// Audiobookshelf hears of the book once, complete, and never of the work area.
		expect(h.notified.map((entry) => entry.change)).toEqual([
			{
				scan: false,
				updates: [
					{ type: "add", path: `${FOLDER}/01 - The Pilot [aaaaaaaaaa2].m4a` },
					{ type: "add", path: `${FOLDER}/02 - The Middle [aaaaaaaaaa3].m4a` },
					{ type: "add", path: `${FOLDER}/cover.jpg` },
					{ type: "add", path: `${FOLDER}/metadata.opf` },
				],
			},
		]);

		// A part added later goes straight into the published folder.
		h.notified.length = 0;
		await h.request(`/api/audiobooks/${book.id}/parts/`, { method: "POST", json: { parts: [{ youtube_id: V4 }] } });
		expect((await detail(h, book.id)).unfinished).toBe(false);
		await h.runQueued();
		expect(await readdir(join(h.root, FOLDER))).toContain("03 - The Finale [aaaaaaaaaa4].m4a");
		expect(h.notified.map((entry) => entry.change)).toEqual([
			{ scan: false, updates: [{ type: "add", path: `${FOLDER}/03 - The Finale [aaaaaaaaaa4].m4a` }] },
		]);
	});

	it("edits, reorders and deletes an unfinished book where it is, without telling Audiobookshelf", async () => {
		const flaky = videos.map((video) => (video.id === V3 ? { ...video, error: "ERROR: HTTP Error 500" } : video));
		const h = await createAudiobooksHarness({ videos: flaky });
		const book = await listBook(h, [V2, V3]);
		await h.runQueued();
		const unfinished = join(h.root, ".youtube-archivar", "unfinished", String(book.id));
		expect(await detail(h, book.id)).toMatchObject({ status: "error", unfinished: true });
		const patched = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { title: "Desert Bluffs" },
		});
		expect(await patched.json()).toMatchObject({
			unfinished: true,
			library_folder: `${h.root}/Peter Watts/Desert Bluffs`,
		});
		expect(await readFile(join(unfinished, "metadata.opf"), "utf8")).toContain("<dc:title>Desert Bluffs</dc:title>");
		const order = await h.request(`/api/audiobooks/${book.id}/order/`, {
			method: "PUT",
			json: { youtube_ids: [V3, V2] },
		});
		expect(order.status).toBe(200);
		expect(await readdir(unfinished)).toContain("02 - The Pilot [aaaaaaaaaa2].m4a");
		expect(await readdir(h.root)).toEqual([".youtube-archivar"]);
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(204);
		expect(await exists(unfinished)).toBe(false);
		expect(h.notified).toEqual([]);
	});
});

describe("what Audiobookshelf is told", () => {
	it("renames for a moved folder, adds for new content, and a scan for a deletion", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await listBook(h, [V2, V3]);
		await h.runQueued();
		h.notified.length = 0;
		await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { series: "Welcome", volume: "1" } });
		const moved = "Peter Watts/Welcome/Vol 1 - Night Vale";
		expect(h.notified.map((entry) => entry.change)).toEqual([
			{
				scan: false,
				updates: [
					{
						type: "rename",
						path: `${moved}/01 - The Pilot [aaaaaaaaaa2].m4a`,
						oldPath: `${FOLDER}/01 - The Pilot [aaaaaaaaaa2].m4a`,
					},
					{ type: "add", path: `${moved}/01 - The Pilot [aaaaaaaaaa2].m4a` },
					{
						type: "rename",
						path: `${moved}/02 - The Middle [aaaaaaaaaa3].m4a`,
						oldPath: `${FOLDER}/02 - The Middle [aaaaaaaaaa3].m4a`,
					},
					{ type: "add", path: `${moved}/02 - The Middle [aaaaaaaaaa3].m4a` },
					{ type: "rename", path: `${moved}/cover.jpg`, oldPath: `${FOLDER}/cover.jpg` },
					// The OPF changed with the series, which makes Audiobookshelf read the details again.
					{ type: "rename", path: `${moved}/metadata.opf`, oldPath: `${FOLDER}/metadata.opf` },
					{ type: "add", path: `${moved}/metadata.opf` },
				],
			},
		]);

		// A details-only edit: the OPF is all that changes.
		h.notified.length = 0;
		await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { description: "New." } });
		expect(h.notified.map((entry) => entry.change)).toEqual([
			{ scan: false, updates: [{ type: "add", path: `${moved}/metadata.opf` }] },
		]);

		// A reorder renames both parts and retags them; a list book's OPF names its first video, so it changes too.
		h.notified.length = 0;
		await h.request(`/api/audiobooks/${book.id}/order/`, { method: "PUT", json: { youtube_ids: [V3, V2] } });
		expect(h.notified[0]?.change.updates).toEqual([
			{
				type: "rename",
				path: `${moved}/01 - The Middle [aaaaaaaaaa3].m4a`,
				oldPath: `${moved}/02 - The Middle [aaaaaaaaaa3].m4a`,
			},
			{ type: "add", path: `${moved}/01 - The Middle [aaaaaaaaaa3].m4a` },
			{
				type: "rename",
				path: `${moved}/02 - The Pilot [aaaaaaaaaa2].m4a`,
				oldPath: `${moved}/01 - The Pilot [aaaaaaaaaa2].m4a`,
			},
			{ type: "add", path: `${moved}/02 - The Pilot [aaaaaaaaaa2].m4a` },
			{ type: "add", path: `${moved}/metadata.opf` },
		]);

		h.notified.length = 0;
		await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" });
		expect(h.notified.map((entry) => entry.change)).toEqual([{ scan: true, updates: [] }]);
	});
});

describe("metadata.opf", () => {
	const book: LayoutBook = {
		title: 'Gav & Bob <"Vol"> \u0007',
		author: "A Vox in the Void",
		narrator: "Gav's Friend",
		series: "Warhammer 40K Stories",
		volume: "1",
		year: 2024,
		sourceKind: "playlist",
		folder: "x/y",
		published: true,
		playlistId: "PL1234567890",
		description: "Line one\n\nline <two> & three",
		language: "en",
	};

	it("escapes and strips what XML cannot carry and names author, narrator and series", () => {
		const opf = buildMetadataOpf(book, "PL1234567890");
		expect(opf).toContain('<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="yta">');
		expect(opf).toContain('<dc:identifier id="yta" opf:scheme="yta">PL1234567890</dc:identifier>');
		expect(opf).toContain("<dc:title>Gav &amp; Bob &lt;&quot;Vol&quot;&gt;</dc:title>");
		expect(opf).toContain('<dc:creator opf:role="aut">A Vox in the Void</dc:creator>');
		expect(opf).toContain('<dc:creator opf:role="nrt">Gav&apos;s Friend</dc:creator>');
		expect(opf).toContain("<dc:date>2024</dc:date>");
		expect(opf).toContain("<dc:language>en</dc:language>");
		expect(opf).toContain("<dc:description>Line one line &lt;two&gt; &amp; three</dc:description>");
		expect(opf).toContain('<meta name="calibre:series" content="Warhammer 40K Stories"/>');
		expect(opf).toContain('<meta name="calibre:series_index" content="1"/>');
		expect(opf).not.toContain("\u0007");
		const long = "word ".repeat(3000).trim();
		expect(long.length).toBeGreaterThan(8192);
		expect(buildMetadataOpf({ ...book, description: long }, "x")).toContain(`<dc:description>${long}</dc:description>`);
		const bare = buildMetadataOpf({ ...book, narrator: null, series: null, year: null, description: "" }, "x");
		expect(bare).not.toContain("nrt");
		expect(bare).not.toContain("calibre:series");
		expect(bare).not.toContain("dc:date");
		expect(bare).not.toContain("dc:description");
	});
});

describe("covers", () => {
	it("falls back to the next thumbnail when the biggest is missing, and gives up after a few", async () => {
		const h = await createAudiobooksHarness({ videos });
		h.covers.missing.add(`https://i.ytimg.com/vi/${V2}/maxresdefault.jpg`);
		await listBook(h, [V2]);
		await h.runQueued();
		expect(h.covers.fetched).toEqual([
			`https://i.ytimg.com/vi/${V2}/maxresdefault.jpg`,
			`https://i.ytimg.com/vi/${V2}/hqdefault.jpg`,
		]);
		expect(await readdir(join(h.root, FOLDER))).toContain("cover.jpg");

		const none = await createAudiobooksHarness({ videos });
		none.covers.missing.add(`https://i.ytimg.com/vi/${V3}/maxresdefault.jpg`);
		none.covers.missing.add(`https://i.ytimg.com/vi/${V3}/hqdefault.jpg`);
		await listBook(none, [V3]);
		await none.runQueued();
		expect(none.covers.fetched).toHaveLength(2);
		expect(await readdir(join(none.root, FOLDER))).not.toContain("cover.jpg");
	});
});

describe("Audiobookshelf notifier", () => {
	const config = { url: "https://abs.example.com/", apiKey: "secret-key", libraryId: "lib1" };
	function server(answers: { library?: unknown; watcher?: number[]; scan?: number } = {}) {
		const calls: { method: string; url: string; body: unknown; auth: string | null }[] = [];
		const logs: string[] = [];
		const watcher = [...(answers.watcher ?? [])];
		const request = (async (url: string, init: RequestInit) => {
			const headers = new Headers(init.headers);
			calls.push({
				method: init.method ?? "GET",
				url,
				body: init.body ? JSON.parse(String(init.body)) : null,
				auth: headers.get("authorization"),
			});
			if (url.endsWith("/api/libraries/lib1")) {
				return Response.json(answers.library ?? { folders: [{ fullPath: "/audiobooks" }], settings: {} });
			}
			if (url.endsWith("/api/watcher/update")) return new Response(null, { status: watcher.shift() ?? 200 });
			return new Response(null, { status: answers.scan ?? 200 });
		}) as unknown as typeof fetch;
		const log = (_level: string, message: string) => {
			logs.push(message);
		};
		return { calls, logs, request, log };
	}
	const change = {
		scan: false,
		updates: [
			{ type: "rename" as const, path: "A/New/01.m4a", oldPath: "A/Old/01.m4a" },
			{ type: "add" as const, path: "A/New/metadata.opf" },
		],
	};

	it("maps paths into the library folder and sends one watcher update per file", async () => {
		const abs = server();
		await audiobookshelfNotifier(async () => config, abs)("an edit", change);
		expect(abs.calls.map((call) => [call.method, call.url, call.body])).toEqual([
			["GET", "https://abs.example.com/api/libraries/lib1", null],
			[
				"POST",
				"https://abs.example.com/api/watcher/update",
				{ libraryId: "lib1", type: "rename", path: "/audiobooks/A/New/01.m4a", oldPath: "/audiobooks/A/Old/01.m4a" },
			],
			[
				"POST",
				"https://abs.example.com/api/watcher/update",
				{ libraryId: "lib1", type: "add", path: "/audiobooks/A/New/metadata.opf" },
			],
		]);
		expect(abs.calls.every((call) => call.auth === "Bearer secret-key")).toBe(true);
		expect(abs.logs.join("\n")).not.toContain("secret-key");
	});

	it("scans instead for deletions, a disabled watcher, several folders, and a failing first update", async () => {
		const scanUrl = "https://abs.example.com/api/libraries/lib1/scan";
		const scans = async (abs: ReturnType<typeof server>, sent = change) => {
			await audiobookshelfNotifier(async () => config, abs)("a change", sent);
			return abs.calls.filter((call) => call.url === scanUrl).length;
		};
		expect(await scans(server(), { scan: true, updates: [] })).toBe(1);
		expect(
			await scans(server({ library: { folders: [{ fullPath: "/a" }], settings: { disableWatcher: true } } })),
		).toBe(1);
		expect(await scans(server({ library: { folders: [{ fullPath: "/a" }, { fullPath: "/b" }] } }))).toBe(1);
		expect(await scans(server({ watcher: [500] }))).toBe(1);
		// After an accepted update, a later failure is only logged: a scan could race the queued events.
		const partial = server({ watcher: [200, 500] });
		expect(await scans(partial)).toBe(0);
		expect(partial.logs.at(-1)).toContain("failed");
		const many = {
			scan: false,
			updates: Array.from({ length: 1001 }, (_, index) => ({ type: "add" as const, path: `A/${index}` })),
		};
		expect(await scans(server(), many)).toBe(1);
	});

	it("never throws and does nothing without a connection", async () => {
		const down = (async () => {
			throw new TypeError("connect ECONNREFUSED");
		}) as unknown as typeof fetch;
		const logs: string[] = [];
		await expect(
			audiobookshelfNotifier(async () => config, { request: down, log: (_l, m) => logs.push(m) })("x", change),
		).resolves.toBeUndefined();
		expect(logs.at(-1)).toContain("Could not reach Audiobookshelf");
		const none = server();
		await audiobookshelfNotifier(async () => null, none)("x", change);
		expect(none.calls).toEqual([]);
	});
});

describe("round 6", () => {
	it("writes tags, cover and metadata.opf inside the unfinished folder and moves it into the library last", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await listBook(h, [V2, V3], { author: null });
		await h.runQueued();
		expect((await detail(h, book.id)).unfinished).toBe(true);
		const seen: boolean[] = [];
		const writeTags = h.tools.writeTags;
		Object.assign(h.tools, {
			writeTags: async (items: Parameters<typeof writeTags>[0]) => {
				seen.push(await exists(join(h.root, "Peter Watts")));
				return writeTags(items);
			},
		});
		const patched = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { author: "Peter Watts" },
		});
		expect(await patched.json()).toMatchObject({ unfinished: false });
		// Both parts were retagged with the author while the library had nothing of the book.
		expect(seen).toEqual([false, false]);
		expect(await readFile(join(h.root, FOLDER, "metadata.opf"), "utf8")).toContain(
			'<dc:creator opf:role="aut">Peter Watts</dc:creator>',
		);
		// Audiobookshelf hears of complete files only: each one added once, after the move.
		expect(h.notified.at(-1)?.change.updates.every((update) => update.type === "add")).toBe(true);
	});

	it("stops between parts when the feature is turned off and resumes from there later", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await listBook(h, [V2, V3]);
		h.hooks.onDownload = async (id) => {
			if (id === V2) await h.settings.setEnabled(false);
		};
		await h.runQueued();
		// The part downloaded while it was turned off was not published; nothing reached the library.
		expect(await exists(join(h.root, "Peter Watts"))).toBe(false);
		let row = (await h.database.db.select().from(audiobook).where(eq(audiobook.id, book.id)))[0];
		expect(row).toMatchObject({ status: "error", error: "Audiobooks are turned off." });
		expect(h.youtube.downloads).toEqual([V2]);
		h.hooks.onDownload = undefined;
		await h.settings.setEnabled(true);
		await h.downloader.download(book.id);
		row = (await h.database.db.select().from(audiobook).where(eq(audiobook.id, book.id)))[0];
		expect(row).toMatchObject({ status: "ready", published: true });
		expect((await readdir(join(h.root, FOLDER))).filter((name) => name.endsWith(".m4a"))).toHaveLength(2);
	});

	it("reads what an operation changed before the next operation on the book can settle it", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await listBook(h, [V2]);
		await h.runQueued();
		const notified: Parameters<Notify>[1][] = [];
		let next: Promise<unknown> | null = null;
		// The operation waiting for the lock gets it the moment this one commits and settles its journal.
		const database: Database = {
			...h.database,
			transaction: async (work) => {
				const result = await h.database.transaction(work);
				if (!next) next = bookOperation({ database: h.database, root: h.root }, book.id, async () => {});
				await next;
				return result;
			},
		};
		const ctx = {
			database,
			root: h.root,
			notify: async (_reason: string, change: Parameters<Notify>[1]) => {
				notified.push(change);
			},
		};
		await bookOperation(ctx, book.id, async (tx, opId) => {
			const row = await loadBook(tx, book.id);
			if (!row) throw new Error("no book");
			const before = await bookState(tx, row);
			const [renamed] = await tx.db
				.update(audiobook)
				.set({ title: "Desert Bluffs" })
				.where(eq(audiobook.id, book.id))
				.returning();
			if (!renamed) throw new Error("no book");
			const after = await bookState(tx, renamed);
			const { folder, published } = await changeBook(h.root, h.tools, opId, { bookId: book.id, before, after });
			await tx.db.update(audiobook).set({ folder, published, diskOp: opId }).where(eq(audiobook.id, book.id));
		});
		await sleep(0);
		expect(notified).toHaveLength(1);
		expect(notified[0]?.updates).toContainEqual({
			type: "rename",
			path: "Peter Watts/Desert Bluffs/01 - The Pilot [aaaaaaaaaa2].m4a",
			oldPath: `${FOLDER}/01 - The Pilot [aaaaaaaaaa2].m4a`,
		});
	});

	it("leaves publishing to the running download, so the book arrives with its cover", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await listBook(h, [V2], { author: null });
		let edited: BookDetail | null = null;
		// The part is in, the cover is being fetched: the details arrive now.
		h.covers.hooks.onFetch = async () => {
			h.covers.hooks.onFetch = undefined;
			const patched = await h.request(`/api/audiobooks/${book.id}/`, {
				method: "PATCH",
				json: { author: "Peter Watts" },
			});
			edited = (await patched.json()) as BookDetail;
			expect(await exists(join(h.root, "Peter Watts"))).toBe(false);
		};
		await h.runQueued();
		expect(edited).toMatchObject({ unfinished: true });
		expect(await detail(h, book.id)).toMatchObject({ status: "ready", unfinished: false });
		expect((await readdir(join(h.root, FOLDER))).sort()).toEqual([
			"01 - The Pilot [aaaaaaaaaa2].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
	});

	it("stops the playlist check when the feature is turned off during a lookup", async () => {
		const PL1 = "PLaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
		const PL2 = "PLaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
		const listing = (id: string, ids: string[]) => ({
			_type: "playlist" as const,
			id,
			title: id,
			channel: "Some Reader",
			entries: ids.map((entry) => ({ id: entry, title: entry, duration: 60 })),
		});
		const playlists = { [PL1]: listing(PL1, [V2]), [PL2]: listing(PL2, [V3]) };
		const h = await createAudiobooksHarness({ videos, playlists });
		const ids: number[] = [];
		for (const [playlist, part, title] of [
			[PL1, V2, "One"],
			[PL2, V3, "Two"],
		] as const) {
			const created = await h.request("/api/audiobooks/", {
				method: "POST",
				json: {
					source_kind: "playlist",
					playlist_id: playlist,
					youtube_title: title,
					parts: [{ youtube_id: part }],
					details: { ...details, title },
					follow: true,
				},
			});
			ids.push(((await created.json()) as BookDetail).id);
		}
		await h.runQueued();
		playlists[PL1] = listing(PL1, [V2, V4]);
		playlists[PL2] = listing(PL2, [V3, V1]);
		const looked: string[] = [];
		h.hooks.onList = async (id) => {
			looked.push(id);
			await h.settings.setEnabled(false);
		};
		expect(await h.downloader.checkPlaylists()).toBe("Audiobooks are turned off.");
		// The lookup in flight changed nothing, and no further playlist was read.
		expect(looked).toHaveLength(1);
		expect(h.queued).toEqual([]);
		for (const id of ids) {
			const parts = await h.database.rows(sql`SELECT youtube_id FROM audiobook_part WHERE book_id = ${id}`);
			expect(parts).toHaveLength(1);
		}
	});

	it("refuses a new library folder for an unfinished book when that folder is taken on disk", async () => {
		const flaky = videos.map((video) => (video.id === V3 ? { ...video, error: "ERROR: HTTP Error 500" } : video));
		const h = await createAudiobooksHarness({ videos: flaky });
		const book = await listBook(h, [V2, V3]);
		await h.runQueued();
		// A part failed: the book stays unfinished, its library folder only reserved.
		expect(await detail(h, book.id)).toMatchObject({ status: "error", unfinished: true });
		await mkdir(join(h.root, "Peter Watts", "Desert Bluffs"), { recursive: true });
		const taken = await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { title: "Desert Bluffs" } });
		expect(taken.status).toBe(409);
		expect(await detail(h, book.id)).toMatchObject({ unfinished: true, library_folder: `${h.root}/${FOLDER}` });
		const free = await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { title: "Welcome" } });
		expect(free.status).toBe(200);
	});

	it("marks every book from before the upgrade published", async () => {
		const h = await createAudiobooksHarness({ videos });
		const done = await listBook(h, [V2]);
		await h.runQueued();
		const never = await listBook(h, [V3], { title: "Never Started" });
		await h.database.rows(sql`UPDATE audiobook SET published = false`);
		// Migration 0010 as it runs on an existing database.
		const migration = await readFile(
			new URL("../../shared/db/migrations/0010_audiobooks_published.sql", import.meta.url),
			"utf8",
		);
		await h.database.rows(sql.raw(migration));
		const rows = await h.database.db.select({ id: audiobook.id, published: audiobook.published }).from(audiobook);
		expect(rows.sort((a, b) => a.id - b.id)).toEqual([
			{ id: done.id, published: true },
			{ id: never.id, published: true },
		]);
	});

	it("takes the reading order of parts from before source positions as their source order", async () => {
		const h = await createAudiobooksHarness({ videos });
		const forward = await listBook(h, [V2, V3]);
		const backward = await listBook(h, [V3, V2], { title: "Backward" });
		// A book read in reverse: its last part is first in its source.
		await h.database.rows(sql`UPDATE audiobook SET part_order = 'reversed' WHERE id = ${backward.id}`);
		await h.database.rows(sql`UPDATE audiobook_part SET source_position = 99`);
		// Migration 0013 as it runs on an existing database.
		const migration = await readFile(
			new URL("../../shared/db/migrations/0013_audiobook_source_order_backfill.sql", import.meta.url),
			"utf8",
		);
		await h.database.rows(sql.raw(migration));
		const rows = (await h.database.rows(
			sql`SELECT book_id, youtube_id, source_position FROM audiobook_part ORDER BY book_id, position`,
		)) as { book_id: number; youtube_id: string; source_position: number }[];
		expect(rows.map((row) => [Number(row.book_id), row.youtube_id, row.source_position])).toEqual([
			[forward.id, V2, 1],
			[forward.id, V3, 2],
			[backward.id, V3, 2],
			[backward.id, V2, 1],
		]);
	});
});
