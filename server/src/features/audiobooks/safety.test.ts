import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
	audiobook,
	audiobookLibrary,
	audiobookPart as audiobookPartTable,
	audiobookProgress,
} from "../../shared/db/schema/index.ts";
import { partRows } from "./download.ts";
import { type AudioTools, changeBook, trashBook, UnsafePathError, workPath } from "./files.ts";
import { type BookDetail, type BookSummary, MAX_PARTS, type Proposal } from "./schema.ts";
import { bookState, loadBook } from "./service.ts";
import { createAudiobooksHarness, type FakeVideo } from "./testing.ts";

// The review findings of audiobooks: folder overlaps, symbolic links, untrusted IDs, disk changes around a commit,
// decisions under the book lock, keeping a played file, read-only progress reads and stable stream URLs.

const V1 = "aaaaaaaaaa1";
const V2 = "aaaaaaaaaa2";
const V4 = "aaaaaaaaaa4";
const V5 = "aaaaaaaaaa5";
const PL = "PLaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PL2 = "PLbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PL3 = "PLcccccccccccccccccccccccccccccccc";
const FOLDER = "Peter Watts/2006 - Blindsight {Zachary Reed}";

const details = {
	title: "Blindsight",
	author: "Peter Watts",
	narrator: "Zachary Reed",
	series: null,
	volume: null,
	year: 2006,
	language: "en",
	description: "First contact.",
};
const plain = { ...details, narrator: null, year: null };

const videos: FakeVideo[] = [
	{ id: V1, title: "Blindsight", duration: 3600 },
	{ id: V2, title: "The Pilot", duration: 100 },
	{ id: V4, title: "The Finale", duration: 300 },
];

const listing = (id: string, entries: { id: string; title: string }[]) => ({
	_type: "playlist" as const,
	id,
	title: "Night Vale",
	channel: "Some Reader",
	entries: entries.map((entry) => ({ ...entry, duration: 60 })),
});

type Harness = Awaited<ReturnType<typeof createAudiobooksHarness>>;

async function create(h: Harness, json: Record<string, unknown>) {
	return h.request("/api/audiobooks/", { method: "POST", json });
}

async function videoBook(h: Harness, overrides: Record<string, unknown> = {}) {
	const response = await create(h, {
		source_kind: "video",
		youtube_title: "x",
		parts: [{ youtube_id: V1 }],
		details: { ...details, ...overrides },
	});
	expect(response.status).toBe(201);
	return (await response.json()) as BookDetail;
}

async function playlistBook(h: Harness, playlistId: string, title: string, ids: string[]) {
	const response = await create(h, {
		source_kind: "playlist",
		playlist_id: playlistId,
		youtube_title: title,
		parts: ids.map((id) => ({ youtube_id: id, title: videos.find((video) => video.id === id)?.title })),
		details: { ...plain, title },
		follow: true,
	});
	expect(response.status).toBe(201);
	return (await response.json()) as BookDetail;
}

async function exists(path: string) {
	return lstat(path).then(
		() => true,
		() => false,
	);
}

async function detail(h: Harness, id: number) {
	return (await (await h.request(`/api/audiobooks/${id}/`)).json()) as BookDetail;
}

async function stateOf(h: Harness, id: number) {
	const row = await loadBook(h.database, id);
	if (!row) throw new Error("no book");
	return bookState(h.database, row);
}

async function workFiles(h: Harness, folder: string) {
	return readdir(join(h.root, ".youtube-archivar", folder));
}

describe("folder overlaps", () => {
	it("refuses a book inside or around another book's folder, in any case", async () => {
		const h = await createAudiobooksHarness({ videos });
		await videoBook(h, { ...plain, title: "Firefall" });
		const inside = await create(h, {
			source_kind: "video",
			youtube_title: "x",
			parts: [{ youtube_id: V2 }],
			details: { ...plain, series: "Firefall", volume: "1" },
		});
		expect(inside.status).toBe(409);
		const cased = await create(h, {
			source_kind: "video",
			youtube_title: "x",
			parts: [{ youtube_id: V2 }],
			details: { ...plain, author: "peter watts", title: "firefall" },
		});
		expect(cased.status).toBe(409);

		const other = await createAudiobooksHarness({ videos });
		await videoBook(other, { ...plain, series: "Firefall", volume: "1" });
		const around = await create(other, {
			source_kind: "video",
			youtube_title: "x",
			parts: [{ youtube_id: V2 }],
			details: { ...plain, title: "Firefall" },
		});
		expect(around.status).toBe(409);
	});

	it("refuses an edit that moves a book into or around another one, and into its own folder", async () => {
		const h = await createAudiobooksHarness({ videos });
		await videoBook(h, { ...plain, title: "Firefall" });
		const book = await videoBook(h, { ...plain, title: "Echopraxia" });
		await h.runQueued();
		const into = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { series: "Firefall", volume: "2" },
		});
		expect(into.status).toBe(409);
		const nested = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { series: "Echopraxia", volume: "2" },
		});
		expect(nested.status).toBe(409);
		expect(await exists(join(h.root, "Peter Watts/Echopraxia/Echopraxia [aaaaaaaaaa1].m4a"))).toBe(true);
		expect((await detail(h, book.id)).folder).toBe(`${h.root}/Peter Watts/Echopraxia`);
	});

	it("lets only one of two overlapping books in at once", async () => {
		const h = await createAudiobooksHarness({ videos });
		const statuses = await Promise.all([
			create(h, {
				source_kind: "video",
				youtube_title: "x",
				parts: [{ youtube_id: V1 }],
				details: { ...plain, title: "Firefall" },
			}),
			create(h, {
				source_kind: "video",
				youtube_title: "x",
				parts: [{ youtube_id: V2 }],
				details: { ...plain, series: "Firefall", volume: "1" },
			}),
		]).then((responses) => responses.map((response) => response.status).sort());
		expect(statuses).toEqual([201, 409]);
	});
});

describe("symbolic links", () => {
	it("refuses to stream, edit or delete through a linked folder and leaves its target alone", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		await rename(join(h.root, "Peter Watts"), join(outside, "Peter Watts"));
		await symlink(join(outside, "Peter Watts"), join(h.root, "Peter Watts"));
		const url = (await detail(h, book.id)).parts[0]?.stream_url as string;
		expect((await h.request(url, { as: "alice" })).status).toBe(404);
		expect((await h.request(`/api/audiobooks/${book.id}/cover/`, { as: "alice" })).status).toBe(404);
		const edit = await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { title: "Echopraxia" } });
		expect(edit.status).toBe(409);
		expect(((await edit.json()) as { error: string }).error).toContain("symbolic link");
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(409);
		expect(await exists(join(outside, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await loadBook(h.database, book.id)).toBeDefined();
	});

	it("refuses a linked work folder", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		// Swapped for a link after the book was created (which made the real work folder).
		await rm(join(h.root, ".youtube-archivar"), { recursive: true });
		await symlink(outside, join(h.root, ".youtube-archivar"));
		await expect(h.downloader.download(book.id)).rejects.toThrow(UnsafePathError);
		expect(await readdir(outside)).toEqual([]);
	});
});

describe("video IDs from YouTube", () => {
	it("drops playlist entries whose ID is no video ID before storing them", async () => {
		const bad = [
			{ id: "../../../../tmp", title: "Escape" },
			{ id: "short", title: "Short" },
		];
		const playlists = { [PL]: listing(PL, [{ id: V2, title: "The Pilot" }, ...bad]) };
		const h = await createAudiobooksHarness({ videos, playlists });
		const proposal = (await (
			await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: PL } })
		).json()) as Proposal;
		expect(proposal.parts.map((part) => part.youtube_id)).toEqual([V2]);
		const book = await playlistBook(h, PL, "Night Vale", [V2]);
		playlists[PL] = listing(PL, [{ id: V2, title: "The Pilot" }, ...bad, { id: V4, title: "The Finale" }]);
		await h.downloader.checkPlaylists();
		expect((await detail(h, book.id)).parts.map((part) => part.youtube_id)).toEqual([V2, V4]);
	});

	it("keeps staging folders to direct children named by book and video ID", async () => {
		const root = await mkdtemp(join(tmpdir(), "audiobooks-"));
		expect(await workPath(root, 7, V1)).toBe(join(root, ".youtube-archivar", "staging", `7-${V1}`));
		for (const id of ["..", "../aaaaaaaaa", "a/aaaaaaaaa", "aaaaaaaaaaaa"]) {
			await expect(workPath(root, 7, id)).rejects.toThrow("not a YouTube video ID");
		}
		await expect(workPath(root, -1, V1)).rejects.toThrow("not a book ID");
	});
});

describe("disk changes around the commit", () => {
	it("puts a moved folder back when the commit fails", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		// A deferred constraint fails at COMMIT, after the folder has moved.
		await h.database.rows(
			sql.raw(`
			CREATE FUNCTION refuse_boom() RETURNS trigger LANGUAGE plpgsql AS $body$
			BEGIN
				IF NEW.title = 'Boom' THEN RAISE EXCEPTION 'commit refused'; END IF;
				RETURN NULL;
			END $body$
		`),
		);
		await h.database.rows(
			sql.raw(`
			CREATE CONSTRAINT TRIGGER audiobook_boom AFTER UPDATE ON audiobook
				DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_boom()
		`),
		);
		const response = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { title: "Boom", author: "Someone Else" },
		});
		expect(response.status).toBe(500);
		expect(await readdir(h.root)).toEqual(expect.arrayContaining(["Peter Watts"]));
		expect(await exists(join(h.root, "Someone Else"))).toBe(false);
		expect(await exists(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await workFiles(h, "journal")).toEqual([]);
		expect(h.tags.get(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toMatchObject({
			title: "Blindsight",
			artist: "Peter Watts",
		});
		expect((await detail(h, book.id)).title).toBe("Blindsight");
	});

	it("puts a deleted folder back when the commit fails", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		await h.database.rows(
			sql.raw(`
			CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql AS $body$
			BEGIN RAISE EXCEPTION 'commit refused'; END $body$
		`),
		);
		await h.database.rows(
			sql.raw(`
			CREATE CONSTRAINT TRIGGER audiobook_keep AFTER DELETE ON audiobook
				DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_delete()
		`),
		);
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(500);
		expect(await exists(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await workFiles(h, "trash")).toEqual([]);
		expect(await loadBook(h.database, book.id)).toBeDefined();
	});

	it("undoes a move a stopped process left uncommitted, and keeps one that was committed", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		const before = await stateOf(h, book.id);
		const after = { ...before, book: { ...before.book, title: "Moved" } };
		// The process stops after the move: the transaction never commits and nothing settles the journal.
		await changeBook(h.root, h.tools, randomUUID(), { bookId: book.id, before, after });
		expect(await exists(join(h.root, "Peter Watts/2006 - Moved {Zachary Reed}/Moved [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await workFiles(h, "journal")).toHaveLength(1);
		await h.downloader.recover();
		expect(await readdir(join(h.root, "Peter Watts"))).toEqual(["2006 - Blindsight {Zachary Reed}"]);
		expect(await exists(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await workFiles(h, "journal")).toEqual([]);
		expect(h.tags.get(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toMatchObject({ album: "Blindsight" });

		// This time the transaction committed (disk_op names the operation) before the process stopped.
		const opId = randomUUID();
		const change = await changeBook(h.root, h.tools, opId, { bookId: book.id, before, after });
		await h.database.db
			.update(audiobook)
			.set({ title: "Moved", folder: change.folder, diskOp: opId })
			.where(eq(audiobook.id, book.id));
		// The next operation on the book settles the journal first.
		const next = await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { narrator: null } });
		expect(next.status).toBe(200);
		expect(await readdir(join(h.root, "Peter Watts"))).toEqual(["2006 - Moved"]);
		expect(await exists(join(h.root, "Peter Watts/2006 - Moved/Moved [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await workFiles(h, "journal")).toEqual([]);
	});

	it("restores a trashed folder whose book still exists and empties the trash of a deleted one", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		const other = await videoBook(h, { title: "Echopraxia" });
		await h.runQueued();
		await trashBook(h.root, randomUUID(), book.id, FOLDER);
		await trashBook(h.root, randomUUID(), other.id, "Peter Watts/2006 - Echopraxia {Zachary Reed}");
		await h.database.db.delete(audiobook).where(eq(audiobook.id, other.id));
		expect(await exists(join(h.root, FOLDER))).toBe(false);
		await h.downloader.recover();
		expect(await exists(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"))).toBe(true);
		expect(await exists(join(h.root, "Peter Watts/2006 - Echopraxia {Zachary Reed}"))).toBe(false);
		expect(await workFiles(h, "trash")).toEqual([]);
	});

	it("serves each part's own recording during an uncommitted reorder, and undoes it", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing(PL, []) } });
		const book = await playlistBook(h, PL, "Night Vale", [V2, V4]);
		await h.runQueued();
		const folder = join(h.root, "Peter Watts/Night Vale");
		const before = await stateOf(h, book.id);
		const after = { ...before, parts: before.parts.map((part) => ({ ...part, position: 3 - part.position })) };
		// Reversed on disk, but the transaction never commits.
		await changeBook(h.root, h.tools, randomUUID(), { bookId: book.id, before, after });
		expect((await readdir(folder)).filter((name) => name.endsWith(".m4a")).sort()).toEqual([
			`001 - The Finale [${V4}].m4a`,
			`002 - The Pilot [${V2}].m4a`,
		]);
		const urls = (await detail(h, book.id)).parts.map((part) => [part.youtube_id, part.stream_url as string]);
		// The database still has the old order, yet every URL finds its video's file by the ID in its name.
		for (const [youtubeId, url] of urls) {
			expect(await (await h.request(url as string, { as: "alice" })).text()).toBe(`audio of ${youtubeId}`);
		}
		await h.downloader.recover();
		expect((await readdir(folder)).filter((name) => name.endsWith(".m4a")).sort()).toEqual([
			`001 - The Pilot [${V2}].m4a`,
			`002 - The Finale [${V4}].m4a`,
		]);
		expect(h.tags.get(join(folder, `001 - The Pilot [${V2}].m4a`))?.track).toBe(1);
	});

	it("settles an operation stopped between two renames", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing(PL, []) } });
		const book = await playlistBook(h, PL, "Night Vale", [V2, V4]);
		await h.runQueued();
		const folder = "Peter Watts/Night Vale";
		const pilot = `001 - The Pilot [${V2}].m4a`;
		const finale = `002 - The Finale [${V4}].m4a`;
		// The journal lists both renames (written ahead), but the process stopped after the first.
		const opId = randomUUID();
		await writeFile(
			join(h.root, ".youtube-archivar", "journal", `${book.id}-${opId}.json`),
			JSON.stringify({
				id: opId,
				bookId: book.id,
				steps: [
					{ from: `${folder}/${pilot}`, to: `${folder}/002 - The Pilot [${V2}].m4a` },
					{ from: `${folder}/${finale}`, to: `${folder}/001 - The Finale [${V4}].m4a` },
				],
			}),
		);
		await rename(join(h.root, folder, pilot), join(h.root, folder, `002 - The Pilot [${V2}].m4a`));
		await h.downloader.recover();
		expect((await readdir(join(h.root, folder))).filter((name) => name.endsWith(".m4a")).sort()).toEqual([
			pilot,
			finale,
		]);
		expect(await readFile(join(h.root, folder, pilot), "utf8")).toBe(`audio of ${V2}`);
		expect(await readFile(join(h.root, folder, finale), "utf8")).toBe(`audio of ${V4}`);
	});

	it("retags through a copy, so a reader keeps the file it opened", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		const path = join(h.root, FOLDER, `Blindsight [${V1}].m4a`);
		const reader = await open(path, "r");
		const opened = await reader.stat();
		const patched = await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { language: "de" } });
		expect(patched.status).toBe(200);
		const now = await stat(path);
		expect(now.ino).not.toBe(opened.ino);
		expect(h.tags.get(path)).toMatchObject({ language: "de" });
		// The open file is untouched: same inode, same bytes, and the tag write never reached it.
		expect((await reader.stat()).ino).toBe(opened.ino);
		expect((await reader.readFile("utf8")).toString()).toBe(`audio of ${V1}`);
		await reader.close();
		expect(await workFiles(h, "trash")).toEqual([]);
	});

	it("tags a published part once and other parts only when their tags change", async () => {
		const h = await createAudiobooksHarness({ videos: [...videos, { id: V5, title: "Epilogue", duration: 50 }] });
		const created = await create(h, {
			source_kind: "list",
			youtube_title: "x",
			parts: [{ youtube_id: V1 }, { youtube_id: V2 }, { youtube_id: V4 }],
			details: plain,
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		// Each part is tagged in staging before it moves in; the total of three was known from the start.
		expect(h.tagged).toHaveLength(3);
		expect(h.tagged.every((path) => path.includes("/staging/"))).toBe(true);
		h.tagged.length = 0;
		await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { description: "New text" } });
		expect(h.tagged).toEqual([]);
		await h.request(`/api/audiobooks/${book.id}/parts/`, { method: "POST", json: { parts: [{ youtube_id: V5 }] } });
		await h.runQueued();
		// Tags carry no part count: only the new part is tagged, the other files stay as they are.
		expect(h.tagged).toHaveLength(1);
		expect(h.tagged[0]).toContain(`${V5}`);
		h.tagged.length = 0;
		await h.request(`/api/audiobooks/${book.id}/order/`, { method: "PUT", json: { youtube_ids: [V2, V1, V4, V5] } });
		// Only the two parts whose place changed.
		expect(h.tagged).toHaveLength(2);
	});

	it("keeps the earlier download of a part when the commit of its fresh copy fails", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		await h.database.rows(
			sql.raw(`
			CREATE FUNCTION refuse_disk_op() RETURNS trigger LANGUAGE plpgsql AS $body$
			BEGIN
				IF NEW.disk_op IS DISTINCT FROM OLD.disk_op THEN RAISE EXCEPTION 'commit refused'; END IF;
				RETURN NULL;
			END $body$
		`),
		);
		await h.database.rows(
			sql.raw(`
			CREATE CONSTRAINT TRIGGER audiobook_refuse AFTER UPDATE ON audiobook
				DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_disk_op()
		`),
		);
		await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" });
		await expect(h.runQueued()).rejects.toThrow();
		const url = (await detail(h, book.id)).parts[0]?.stream_url as string;
		expect(await (await h.request(url, { as: "alice" })).text()).toBe(`audio of ${V1}`);
		expect(await workFiles(h, "journal")).toEqual([]);
		expect(await workFiles(h, "trash")).toEqual([]);

		await h.database.rows(sql.raw("DROP TRIGGER audiobook_refuse ON audiobook"));
		await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" });
		await h.runQueued();
		expect(await (await h.request(url, { as: "alice" })).text()).toBe(`audio of ${V1} #3`);
		expect(await workFiles(h, "trash")).toEqual([]);
	});

	it("gives each operation its own journal, so one finishing never removes another's", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		const titles = ["First", "Second", "Third", "Fourth"];
		const answers = await Promise.all(
			titles.map((title) => h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { title } })),
		);
		expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
		const after = await detail(h, book.id);
		expect(await readdir(join(h.root, "Peter Watts"))).toEqual([`2006 - ${after.title} {Zachary Reed}`]);
		const url = after.parts[0]?.stream_url as string;
		expect(await (await h.request(url, { as: "alice" })).text()).toBe(`audio of ${V1}`);
		expect(await workFiles(h, "journal")).toEqual([]);
		expect(await workFiles(h, "trash")).toEqual([]);
	});

	it("removes the staged download of a book deleted while it downloads", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		// The book goes between the download and its publication, after the delete's own sweep of the staging folder.
		h.hooks.onDownload = async () => {
			await h.database.db.delete(audiobook).where(eq(audiobook.id, book.id));
		};
		expect(await h.runQueued()).toEqual(["The audiobook was deleted."]);
		expect(await workFiles(h, "staging")).toEqual([]);

		const other = await videoBook(h, { title: "Echopraxia" });
		h.hooks.onDownload = async () => {
			expect((await h.request(`/api/audiobooks/${other.id}/`, { method: "DELETE" })).status).toBe(204);
		};
		expect(await h.runQueued()).toEqual(["The audiobook was deleted."]);
		expect(await workFiles(h, "staging")).toEqual([]);
		expect(await readdir(h.root)).toEqual([".youtube-archivar"]);
	});

	it("never recreates a missing audiobooks folder while recovering", async () => {
		const h = await createAudiobooksHarness({ videos });
		await videoBook(h);
		await rm(h.root, { recursive: true });
		await h.downloader.recover();
		expect(await h.downloader.checkPlaylists()).toBeNull();
		expect(await exists(h.root)).toBe(false);
	});
});

describe("appending to a book of one part", () => {
	it("keeps both recordings when the new part's name matches the only part's", async () => {
		const appended: FakeVideo[] = [...videos, { id: V5, title: "Finale", duration: 50 }];
		const h = await createAudiobooksHarness({ videos: appended });
		const created = await create(h, {
			source_kind: "list",
			youtube_title: "x",
			parts: [{ youtube_id: V1 }],
			details: { ...plain, title: "02 - Finale" },
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		// A list of one video is numbered from the start, so the appended part renames nothing.
		expect(await readdir(join(h.root, "Peter Watts/02 - Finale"))).toContain("01 - Blindsight [aaaaaaaaaa1].m4a");
		await h.request(`/api/audiobooks/${book.id}/parts/`, { method: "POST", json: { parts: [{ youtube_id: V5 }] } });
		await h.runQueued();
		const after = await detail(h, book.id);
		expect(after.parts.map((part) => part.file_name)).toEqual([
			"01 - Blindsight [aaaaaaaaaa1].m4a",
			"02 - Finale [aaaaaaaaaa5].m4a",
		]);
		for (const part of after.parts) {
			const response = await h.request(part.stream_url as string, { as: "alice" });
			expect(await response.text()).toBe(`audio of ${part.youtube_id}`);
		}
	});
});

describe("round 4", () => {
	it("refuses to delete or move a book while the mount is gone, keeping its records", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice", method: "PUT", json: { position: 9 } });
		// The mount is gone and an empty, writable mount point is left in its place.
		const mounted = `${h.root}-mounted`;
		await rename(h.root, mounted);
		await mkdir(h.root);
		const deleted = await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" });
		expect(deleted.status).toBe(503);
		expect(await loadBook(h.database, book.id)).toBeDefined();
		expect(await h.database.db.select().from(audiobookProgress)).toHaveLength(1);
		const moved = await h.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { title: "Moved" } });
		expect(moved.status).toBe(503);
		expect(await readdir(h.root)).toEqual([]);
		// Without any folder at all the fresh probe refuses first.
		await rm(h.root, { recursive: true });
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(503);
		// Back again, the delete goes through and takes the audio with the records.
		await rename(mounted, h.root);
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(204);
		expect(await readdir(h.root)).toEqual([".youtube-archivar"]);
	});

	it("retags one copy at a time and rolls back by renaming the originals back", async () => {
		const h = await createAudiobooksHarness({ videos: [...videos, { id: V5, title: "Epilogue", duration: 50 }] });
		const created = await create(h, {
			source_kind: "list",
			youtube_title: "x",
			parts: [{ youtube_id: V1 }, { youtube_id: V2 }, { youtube_id: V4 }],
			details: plain,
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		const folder = join(h.root, "Peter Watts/Blindsight");
		const parts = async () => (await readdir(folder)).filter((name) => name.endsWith(".m4a")).sort();
		const inodes = async () => Promise.all((await parts()).map(async (name) => (await stat(join(folder, name))).ino));
		const before = await inodes();
		const trash = join(h.root, ".youtube-archivar", "trash");
		const tools = h.tools as { writeTags: AudioTools["writeTags"] };
		const writeTags = tools.writeTags;
		let calls = 0;
		tools.writeTags = async (items) => {
			calls += 1;
			// Never more than the one copy being tagged.
			const staged = (await readdir(trash, { recursive: true })).filter((name) => name.endsWith(".m4a"));
			expect(staged.filter((name) => name.includes("new"))).toHaveLength(1);
			// The disk fills up at the second copy.
			if (calls === 2) throw new Error("ENOSPC: no space left on device");
			return writeTags(items);
		};
		const failed = await h
			.request(`/api/audiobooks/${book.id}/`, { method: "PATCH", json: { language: "de" } })
			.catch((error: unknown) => error);
		expect(failed instanceof Response ? failed.status : 500).toBe(500);
		tools.writeTags = writeTags;
		// Every original is back by rename: same inodes, old tags, nothing left in the trash.
		expect(await inodes()).toEqual(before);
		for (const name of await parts()) expect(h.tags.get(join(folder, name))?.language).toBe("en");
		expect(await readdir(trash)).toEqual([]);
		expect(await workFiles(h, "journal")).toEqual([]);
	});

	it("starts listening at the first playable part", async () => {
		const h = await createAudiobooksHarness({ videos });
		const created = await create(h, {
			source_kind: "list",
			youtube_title: "x",
			parts: [{ youtube_id: "aaaaaaaaaa9", available: false }, { youtube_id: V2 }],
			details: plain,
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		const progress = (url: string) => h.request(url, { as: "alice" }).then((response) => response.json());
		const path = `/api/audiobooks/${book.id}/progress/`;
		expect(await progress(path)).toMatchObject({ youtube_id: V2, part: 2, position: 0 });
		const saved = await h.request(path, { as: "alice", method: "PUT", json: { position: 30 } });
		expect(await saved.json()).toMatchObject({ youtube_id: V2, part: 2, position: 30, listened: 30 });
	});

	it("holds every book to one part limit: create, append, follow, order and lookup", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing(PL, []) } });
		const id = (n: number) => `p${String(n).padStart(10, "0")}`;
		const full = Array.from({ length: MAX_PARTS + 1 }, (_, n) => ({ youtube_id: id(n) }));
		const tooMany = await create(h, { source_kind: "list", youtube_title: "x", parts: full, details: plain });
		expect(tooMany.status).toBe(400);
		const list = (await (
			await create(h, { source_kind: "list", youtube_title: "x", parts: full.slice(0, 2), details: plain })
		).json()) as BookDetail;
		await h.database.db
			.insert(audiobookPartTable)
			.values(partRows(list.id, full.slice(2, MAX_PARTS - 1), 3, { first: 3, step: 1 }));
		const appended = (parts: unknown[]) =>
			h.request(`/api/audiobooks/${list.id}/parts/`, { method: "POST", json: { parts } });
		expect((await appended([{ youtube_id: V1 }, { youtube_id: V2 }])).status).toBe(400);
		expect((await appended([{ youtube_id: V1 }])).status).toBe(200);
		const order = full.slice(0, MAX_PARTS - 1).map((part) => part.youtube_id);
		const reorder = (ids: string[]) =>
			h.request(`/api/audiobooks/${list.id}/order/`, { method: "PUT", json: { youtube_ids: ids } });
		expect((await reorder([...order, V1, V2])).status).toBe(400);

		// A followed playlist stops growing at the limit.
		const followed = await playlistBook(h, PL, "Night Vale", [V2]);
		await h.database.db
			.insert(audiobookPartTable)
			.values(partRows(followed.id, full.slice(0, MAX_PARTS - 2), 2, { first: 2, step: 1 }));
		h.youtube.videos.set(V4, { id: V4, title: "The Finale" });
		const playlist = listing(PL, [
			{ id: V2, title: "The Pilot" },
			{ id: V4, title: "The Finale" },
			{ id: V1, title: "Blindsight" },
		]);
		const h2 = h as unknown as { youtube: { ytdlp: { listEntries: unknown } } };
		h2.youtube.ytdlp.listEntries = async () => ({ ok: true, value: playlist });
		expect(await h.downloader.checkPlaylists()).toBe("added 1 part(s) to 1 audiobook(s)");
		expect((await detail(h, followed.id)).part_count).toBe(MAX_PARTS);

		// A lookup of a longer playlist says so before anything is created.
		h2.youtube.ytdlp.listEntries = async () => ({
			ok: true,
			value: listing(
				PL,
				full.map((part) => ({ id: part.youtube_id, title: "Episode" })),
			),
		});
		const looked = await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: PL } });
		expect(looked.status).toBe(422);
	});
});

describe("round 5", () => {
	it("never takes an empty folder of a lost mount for the library, even after recovery runs", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing(PL, []) } });
		const book = await videoBook(h);
		await h.runQueued();
		const marker = (await readFile(join(h.root, ".youtube-archivar", "library-id"), "utf8")).trim();
		const [stored] = await h.database.db.select().from(audiobookLibrary);
		expect(stored?.libraryId).toBe(marker);
		const mounted = `${h.root}-mounted`;
		await rename(h.root, mounted);
		await mkdir(h.root);
		// Worker start and the scheduled check leave the empty folder empty.
		await h.downloader.recover();
		await h.downloader.checkPlaylists();
		expect(await readdir(h.root)).toEqual([]);
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(503);
		await expect(h.downloader.download(book.id)).rejects.toThrow("library");
		// Nor is a creation there allowed to start a second library.
		const other = await create(h, {
			source_kind: "video",
			youtube_title: "x",
			parts: [{ youtube_id: V2 }],
			details: { ...details, title: "Echopraxia" },
		});
		expect(other.status).toBe(503);
		expect(await readdir(h.root)).toEqual([]);

		// Another library's folder (another marker) is refused the same way.
		await mkdir(join(h.root, ".youtube-archivar"));
		await writeFile(join(h.root, ".youtube-archivar", "library-id"), "someone-else\n");
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(503);
		expect(await loadBook(h.database, book.id)).toBeDefined();

		await rm(h.root, { recursive: true });
		await rename(mounted, h.root);
		expect((await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" })).status).toBe(204);
	});

	it("starts listening at the earliest downloaded part", async () => {
		const h = await createAudiobooksHarness({ videos });
		const created = await create(h, {
			source_kind: "list",
			youtube_title: "x",
			parts: [{ youtube_id: V1 }, { youtube_id: V2 }],
			details: plain,
		});
		const book = (await created.json()) as BookDetail;
		// Only the second part is downloaded; the first failed and waits for another try.
		await h.database.db.update(audiobookPartTable).set({ status: "error" }).where(eq(audiobookPartTable.youtubeId, V1));
		await h.database.db.update(audiobookPartTable).set({ status: "ready" }).where(eq(audiobookPartTable.youtubeId, V2));
		const path = `/api/audiobooks/${book.id}/progress/`;
		const read = async () => (await h.request(path, { as: "alice" })).json();
		expect(await read()).toMatchObject({ youtube_id: V2, part: 2 });
		await h.request(path, { as: "alice", method: "PUT", json: { position: 0 } });
		expect(await read()).toMatchObject({ youtube_id: V2, part: 2, position: 0 });
		// At its default part and position 0, the book is not one to continue yet.
		const continuing = (await (await h.request("/api/audiobooks/continue/", { as: "alice" })).json()) as {
			books: unknown[];
		};
		expect(continuing.books).toEqual([]);
	});
});

describe("lookup failures", () => {
	it("fails on a passing YouTube error instead of storing the video as unavailable", async () => {
		const flaky: FakeVideo[] = [
			{ id: V1, title: "Blindsight", error: "ERROR: HTTP Error 500: Internal Server Error" },
			{ id: V2, title: "Gone", error: "ERROR: Video unavailable" },
			{ id: V4, title: "The Finale" },
		];
		const h = await createAudiobooksHarness({ videos: flaky });
		const failed = await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: `${V4} ${V1}` } });
		expect(failed.status).toBe(422);
		expect(((await failed.json()) as { error: string }).error).toContain("try the lookup again");
		const gone = (await (
			await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: `${V4} ${V2}` } })
		).json()) as Proposal;
		expect(gone.parts.map((part) => part.available)).toEqual([true, false]);
	});
});

describe("serving files", () => {
	it("refuses a part file that is itself a link", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		await writeFile(join(outside, "secret.m4a"), "secret");
		await rm(join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"));
		await symlink(join(outside, "secret.m4a"), join(h.root, FOLDER, "Blindsight [aaaaaaaaaa1].m4a"));
		const url = (await detail(h, book.id)).parts[0]?.stream_url as string;
		expect((await h.request(url, { as: "alice" })).status).toBe(404);
	});
});

describe("decisions under the lock", () => {
	it("reverses a playlist book once when two requests ask at the same time", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing(PL, []) } });
		const book = await playlistBook(h, PL, "Night Vale", [V2, V4]);
		await h.runQueued();
		const responses = await Promise.all(
			[1, 2].map(() =>
				h.request(`/api/audiobooks/${book.id}/order/`, {
					method: "PUT",
					json: { youtube_ids: [V4, V2], part_order: "reversed" },
				}),
			),
		);
		expect(responses.map((response) => response.status)).toEqual([200, 200]);
		const after = await detail(h, book.id);
		expect(after.part_order).toBe("reversed");
		expect(after.parts.map((part) => [part.position, part.youtube_id])).toEqual([
			[1, V4],
			[2, V2],
		]);
	});

	it("skips books deleted or unfollowed during the playlist check and checks the rest", async () => {
		const playlists: Record<string, ReturnType<typeof listing>> = {
			[PL]: listing(PL, [{ id: V2, title: "The Pilot" }]),
			[PL2]: listing(PL2, [{ id: V2, title: "The Pilot" }]),
		};
		const h = await createAudiobooksHarness({ videos, playlists });
		const gone = await playlistBook(h, PL, "Night Vale", [V2]);
		const kept = await playlistBook(h, PL2, "Welcome", [V2]);
		const third = await create(h, {
			source_kind: "playlist",
			playlist_id: PL3,
			youtube_title: "Third",
			parts: [{ youtube_id: V2 }],
			details: { ...plain, title: "Third" },
			follow: true,
		});
		const unfollowed = (await third.json()) as BookDetail;
		playlists.PLcccccccccccccccccccccccccccccccc = listing(PL3, [
			{ id: V2, title: "The Pilot" },
			{ id: V4, title: "The Finale" },
		]);
		playlists[PL] = listing(PL, [
			{ id: V2, title: "The Pilot" },
			{ id: V4, title: "The Finale" },
		]);
		playlists[PL2] = listing(PL2, [
			{ id: V2, title: "The Pilot" },
			{ id: V4, title: "The Finale" },
		]);
		h.hooks.onList = async (playlistId) => {
			if (playlistId === PL) await h.database.db.delete(audiobook).where(eq(audiobook.id, gone.id));
			if (playlistId === PL3) {
				await h.database.db.update(audiobook).set({ follow: false }).where(eq(audiobook.id, unfollowed.id));
			}
		};
		h.queued.length = 0;
		expect(await h.downloader.checkPlaylists()).toBe("added 1 part(s) to 1 audiobook(s)");
		expect((await detail(h, kept.id)).parts.map((part) => part.youtube_id)).toEqual([V2, V4]);
		expect((await detail(h, unfollowed.id)).parts.map((part) => part.youtube_id)).toEqual([V2]);
		expect(h.queued).toEqual([{ name: "download_audiobook", data: { book_id: kept.id } }]);
	});
});

describe("download again", () => {
	it("keeps a ready part playable when its video is gone and records the failed attempt", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		h.youtube.videos.set(V1, { id: V1, title: "Blindsight", error: "ERROR: Video unavailable" });
		expect((await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" })).status).toBe(200);
		const during = await detail(h, book.id);
		expect(during.parts[0]?.status).toBe("ready");
		expect(await (await h.request(during.parts[0]?.stream_url as string, { as: "alice" })).text()).toBe(
			`audio of ${V1}`,
		);
		await h.runQueued();
		const after = await detail(h, book.id);
		expect(after.status).toBe("ready");
		expect(after.error).toContain("could not be downloaded again");
		expect(after.parts[0]).toMatchObject({ status: "ready", file_name: "Blindsight [aaaaaaaaaa1].m4a" });
		expect(after.parts[0]?.error).toContain("unavailable");
		const stream = await h.request(after.parts[0]?.stream_url as string, { as: "alice" });
		expect(await stream.text()).toBe(`audio of ${V1}`);

		// Back on YouTube: the next attempt replaces the file and clears the error.
		h.youtube.videos.set(V1, { id: V1, title: "Blindsight", duration: 3600 });
		await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" });
		await h.runQueued();
		const fixed = await detail(h, book.id);
		expect(fixed.error).toBeNull();
		expect(fixed.parts[0]).toMatchObject({ status: "ready", error: null });
	});
});

describe("progress", () => {
	it("reads without touching the listening order and merges concurrent changes", async () => {
		const h = await createAudiobooksHarness({ videos });
		const first = await videoBook(h);
		const second = await videoBook(h, { title: "Echopraxia" });
		const put = (id: number, json: Record<string, unknown>) =>
			h.request(`/api/audiobooks/${id}/progress/`, { as: "alice", method: "PUT", json });
		await put(first.id, { position: 10 });
		await put(second.id, { position: 20 });
		const before = (await (await h.request(`/api/audiobooks/${first.id}/progress/`, { as: "alice" })).json()) as {
			updated_at: string;
		};
		await new Promise((resolve) => setTimeout(resolve, 5));
		const again = (await (await h.request(`/api/audiobooks/${first.id}/progress/`, { as: "alice" })).json()) as {
			updated_at: string;
		};
		expect(again.updated_at).toBe(before.updated_at);
		const order = (await (await h.request("/api/audiobooks/continue/", { as: "alice" })).json()) as {
			books: BookSummary[];
		};
		expect(order.books.map((book) => book.id)).toEqual([second.id, first.id]);

		await Promise.all([put(first.id, { position: 42 }), put(first.id, { finished: true })]);
		const merged = await (await h.request(`/api/audiobooks/${first.id}/progress/`, { as: "alice" })).json();
		expect(merged).toMatchObject({ part: 1, position: 42, finished: true });
	});
});

describe("stream URLs", () => {
	it("name the part, not its place, and make clients revalidate", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing(PL, []) } });
		const book = await playlistBook(h, PL, "Night Vale", [V2, V4]);
		await h.runQueued();
		const pilot = (await detail(h, book.id)).parts.find((part) => part.youtube_id === V2);
		const url = pilot?.stream_url as string;
		const first = await h.request(url, { as: "alice" });
		expect(first.headers.get("Cache-Control")).toBe("private, no-cache");
		const etag = first.headers.get("ETag") as string;
		expect(etag).toMatch(/^".+"$/);
		expect(await first.text()).toBe(`audio of ${V2}`);
		await h.request(`/api/audiobooks/${book.id}/order/`, { method: "PUT", json: { youtube_ids: [V4, V2] } });
		const reversed = await detail(h, book.id);
		expect(reversed.parts.find((part) => part.youtube_id === V2)?.position).toBe(2);
		expect(reversed.parts.find((part) => part.youtube_id === V2)?.stream_url).toBe(url);
		const after = await h.request(url, { as: "alice" });
		expect(await after.text()).toBe(`audio of ${V2}`);
		// Its track tag changed, so the file is another one now: a client's copy is stale.
		expect(after.headers.get("ETag")).not.toBe(etag);
		const stalePage = await h.request(url, { as: "alice", headers: { "If-None-Match": etag } });
		expect(stalePage.status).toBe(200);
		expect(await stalePage.text()).toBe(`audio of ${V2}`);
		const current = after.headers.get("ETag") as string;
		expect((await h.request(url, { as: "alice", headers: { "If-None-Match": current } })).status).toBe(304);
		const stale = await h.request(url, { as: "alice", headers: { Range: "bytes=0-4", "If-Range": '"other"' } });
		expect(stale.status).toBe(200);
		expect(await stale.text()).toBe(`audio of ${V2}`);
		const fresh = await h.request(url, { as: "alice", headers: { Range: "bytes=0-4", "If-Range": current } });
		expect(fresh.status).toBe(206);
		// Length, range and bytes all come from the one opened file.
		expect(fresh.headers.get("Content-Length")).toBe("5");
		expect(await fresh.text()).toBe("audio");
	});
});

describe("work folder", () => {
	it("carries the .ignore that keeps Audiobookshelf out", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await videoBook(h);
		await h.runQueued();
		expect((await stat(join(h.root, ".youtube-archivar", ".ignore"))).isFile()).toBe(true);
		expect(await readFile(join(h.root, ".youtube-archivar", ".ignore"), "utf8")).toBe("");
		expect(book.id).toBeGreaterThan(0);
	});
});
