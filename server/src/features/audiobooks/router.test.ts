import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { audiobook, audiobookPart, audiobookProgress, audiobookRemovedVideo } from "../../shared/db/schema/index.ts";
import type { BookDetail, BookSummary, Proposal } from "./schema.ts";
import { createAudiobooksHarness, type FakeVideo } from "./testing.ts";

const V1 = "aaaaaaaaaa1";
const V2 = "aaaaaaaaaa2";
const V3 = "aaaaaaaaaa3";
const V4 = "aaaaaaaaaa4";
const PL = "PLaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const details = {
	title: "Blindsight",
	author: "Peter Watts",
	narrator: "Zachary Reed",
	series: null,
	volume: null,
	year: 2006,
	language: "en",
	description: "First contact, told by a man with half a brain.",
};

const videos: FakeVideo[] = [
	{
		id: V1,
		title: "Blindsight by Peter Watts (2006) read by Zachary Reed",
		duration: 3600,
		chapters: [
			{ start_time: 0, end_time: 1800, title: "Prologue" },
			{ start_time: 1800, end_time: 3600, title: "Theseus" },
		],
	},
	// No episode numbers the order guess could read.
	{ id: V2, title: "The Pilot", duration: 100 },
	{ id: V3, title: "The Middle", duration: 200 },
	{ id: V4, title: "The Finale", duration: 300 },
];

const listing = (ids: string[]) => ({
	_type: "playlist" as const,
	id: PL,
	title: "Night Vale Season 1",
	channel: "Some Reader",
	entries: ids.map((id) =>
		id === V3
			? { id, title: "[Private video]", availability: "private" }
			: { id, title: videos.find((video) => video.id === id)?.title ?? null, duration: 60 },
	),
});

async function files(root: string, folder: string) {
	return (await readdir(join(root, folder))).sort();
}

async function exists(path: string) {
	return stat(path).then(
		() => true,
		() => false,
	);
}

async function createVideoBook(h: Awaited<ReturnType<typeof createAudiobooksHarness>>, overrides = {}) {
	const response = await h.request("/api/audiobooks/", {
		method: "POST",
		json: {
			source_kind: "video",
			youtube_title: videos[0]?.title,
			parts: [{ youtube_id: V1, title: videos[0]?.title, duration: 3600 }],
			details: { ...details, ...overrides },
		},
	});
	expect(response.status).toBe(201);
	return (await response.json()) as BookDetail;
}

describe("permissions", () => {
	it("lets every signed-in account list, stream and keep progress, and only administrators change books", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		expect((await h.request("/api/audiobooks/", { as: "nobody" })).status).toBe(403);
		expect((await h.request("/api/audiobooks/", { as: "alice" })).status).toBe(200);
		expect((await h.request(`/api/audiobooks/${book.id}/`, { as: "alice" })).status).toBe(200);
		expect((await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice" })).status).toBe(200);
		const denied = [
			["/api/audiobooks/lookup/", "POST", { links: V1 }],
			["/api/audiobooks/", "POST", {}],
			[`/api/audiobooks/${book.id}/`, "PATCH", { title: "X" }],
			[`/api/audiobooks/${book.id}/`, "DELETE", undefined],
			[`/api/audiobooks/${book.id}/download/`, "POST", undefined],
			[`/api/audiobooks/${book.id}/parts/`, "POST", { parts: [{ youtube_id: V2 }] }],
			[`/api/audiobooks/${book.id}/`, "PATCH", { follow: true }],
			[`/api/audiobooks/${book.id}/order/`, "PUT", { youtube_ids: [V1] }],
		] as const;
		for (const [path, method, json] of denied) {
			expect((await h.request(path, { as: "alice", method, json })).status, `${method} ${path}`).toBe(403);
		}
	});

	it("validates input", async () => {
		const h = await createAudiobooksHarness({ videos });
		const bad = await h.request("/api/audiobooks/", {
			method: "POST",
			json: { source_kind: "video", youtube_title: "x", parts: [{ youtube_id: "../../etc" }], details },
		});
		expect(bad.status).toBe(400);
		const two = await h.request("/api/audiobooks/", {
			method: "POST",
			json: { source_kind: "video", youtube_title: "x", parts: [{ youtube_id: V1 }, { youtube_id: V2 }], details },
		});
		expect(two.status).toBe(400);
		expect((await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: "nonsense" } })).status).toBe(
			400,
		);
	});
});

describe("lookup", () => {
	it("proposes details and parts without downloading", async () => {
		const h = await createAudiobooksHarness({
			videos: [...videos, { id: "aaaaaaaaaa9", title: "x", error: "ERROR: Video unavailable" }],
		});
		const response = await h.request("/api/audiobooks/lookup/", {
			method: "POST",
			json: { links: `https://youtu.be/${V1}` },
		});
		expect(response.status).toBe(200);
		const proposal = (await response.json()) as Proposal;
		expect(proposal.source_kind).toBe("video");
		expect(proposal.details).toMatchObject({
			title: "Blindsight",
			author: "Peter Watts",
			narrator: "Zachary Reed",
			year: 2006,
		});
		expect(proposal.needs_details).toBe(false);
		expect(proposal.parts).toEqual([
			{ youtube_id: V1, title: videos[0]?.title, duration: 3600, chapter_count: 2, available: true },
		]);
		expect(proposal.folder).toBe("Peter Watts/2006 - Blindsight {Zachary Reed}");
		expect(proposal.files).toEqual(["Blindsight [aaaaaaaaaa1].m4a"]);
		expect(h.youtube.downloads).toEqual([]);

		const list = (await (
			await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: `${V2} aaaaaaaaaa9` } })
		).json()) as Proposal;
		expect(list.source_kind).toBe("list");
		expect(list.parts.map((part) => part.available)).toEqual([true, false]);
		expect(list.files).toEqual(["01 - The Pilot [aaaaaaaaaa2].m4a", "02 - Part 2 [aaaaaaaaaa9].m4a"]);
	});

	it("reads a playlist and marks its private videos", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing([V2, V3, V4]) } });
		const proposal = (await (
			await h.request("/api/audiobooks/lookup/", {
				method: "POST",
				json: { links: `https://www.youtube.com/playlist?list=${PL}` },
			})
		).json()) as Proposal;
		expect(proposal.source_kind).toBe("playlist");
		expect(proposal.playlist_id).toBe(PL);
		expect(proposal.parts.map((part) => [part.youtube_id, part.available])).toEqual([
			[V2, true],
			[V3, false],
			[V4, true],
		]);
		expect(proposal.details.author).toBe("Some Reader");
	});
});

describe("download", () => {
	it("downloads a single-video book into the Audiobookshelf layout with tags and text files", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		expect(book.status).toBe("queued");
		expect(h.queued).toEqual([{ name: "download_audiobook", data: { book_id: book.id } }]);
		await h.runQueued();
		const folder = "Peter Watts/2006 - Blindsight {Zachary Reed}";
		expect(await files(h.root, folder)).toEqual(["Blindsight [aaaaaaaaaa1].m4a", "cover.jpg", "metadata.opf"]);
		const opf = await readFile(join(h.root, folder, "metadata.opf"), "utf8");
		expect(opf).toContain(`<dc:identifier id="yta" opf:scheme="yta">${V1}</dc:identifier>`);
		expect(opf).toContain("<dc:title>Blindsight</dc:title>");
		expect(opf).toContain('<dc:creator opf:role="aut">Peter Watts</dc:creator>');
		expect(opf).toContain('<dc:creator opf:role="nrt">Zachary Reed</dc:creator>');
		expect(opf).toContain("<dc:date>2006</dc:date>");
		expect(opf).toContain(`<dc:description>${details.description}</dc:description>`);
		expect(h.tags.get(join(h.root, folder, "Blindsight [aaaaaaaaaa1].m4a"))).toEqual({
			title: "Blindsight",
			artist: "Peter Watts",
			albumArtist: "Peter Watts",
			album: "Blindsight",
			composer: "Zachary Reed",
			track: 1,
			series: null,
			seriesPart: null,
			year: "2006",
			language: "en",
		});
		// The work folder holds nothing once the part is in its book, and Audiobookshelf skips it.
		expect((await readdir(join(h.root, ".youtube-archivar"))).sort()).toEqual([
			".ignore",
			"journal",
			"library-id",
			"staging",
			"trash",
			"unfinished",
		]);
		for (const folder of ["journal", "staging", "trash", "unfinished"]) {
			expect(await readdir(join(h.root, ".youtube-archivar", folder))).toEqual([]);
		}
		const detail = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(detail.status).toBe("ready");
		expect(detail.folder).toBe(`${h.root}/${folder}`);
		expect(detail.parts[0]).toMatchObject({
			status: "ready",
			file_name: "Blindsight [aaaaaaaaaa1].m4a",
			chapters: [
				{ start: 0, end: 1800, title: "Prologue" },
				{ start: 1800, end: 3600, title: "Theseus" },
			],
			stream_url: `/api/audiobooks/${book.id}/parts/${V1}/audio/`,
		});
		expect(detail.chapter_count).toBe(2);
	});

	it("orders playlist parts, skips unavailable videos and appends new ones with stable numbers", async () => {
		const playlists = { [PL]: listing([V4, V3, V2]) };
		const h = await createAudiobooksHarness({ videos, playlists });
		const proposal = (await (
			await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: PL } })
		).json()) as Proposal;
		expect(proposal.part_order).toBe("playlist");
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "playlist",
				playlist_id: PL,
				youtube_title: proposal.youtube_title,
				channel_name: proposal.channel_name,
				parts: proposal.parts,
				details: { ...details, narrator: null, year: null, title: "Night Vale" },
				part_order: "reversed",
				follow: true,
			},
		});
		expect(created.status).toBe(201);
		const book = (await created.json()) as BookDetail;
		expect(h.schedules).toEqual(["check_audiobooks"]);
		expect(book.parts.map((part) => [part.position, part.youtube_id, part.status, part.source_position])).toEqual([
			[1, V2, "pending", 3],
			[2, V3, "skipped_unavailable", 2],
			[3, V4, "pending", 1],
		]);
		await h.runQueued();
		expect(h.youtube.downloads).toEqual([V2, V4]);
		const folder = "Peter Watts/Night Vale";
		expect(await files(h.root, folder)).toEqual([
			"001 - The Pilot [aaaaaaaaaa2].m4a",
			"003 - The Finale [aaaaaaaaaa4].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		expect(h.tags.get(join(h.root, folder, "003 - The Finale [aaaaaaaaaa4].m4a"))?.track).toBe(3);
		const ready = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(ready).toMatchObject({ status: "ready", skipped_parts: 1, ready_parts: 2, part_count: 3, duration: 400 });

		// The playlist grows at its top (newest first); the check appends at the end of the book.
		playlists[PL] = listing([V1, V4, V3, V2]);
		expect(await h.downloader.checkPlaylists()).toBe("added 1 part to 1 audiobook");
		expect(h.queued).toHaveLength(1);
		await h.runQueued();
		expect(await files(h.root, folder)).toEqual([
			"001 - The Pilot [aaaaaaaaaa2].m4a",
			"003 - The Finale [aaaaaaaaaa4].m4a",
			"004 - Blindsight by Peter Watts (2006) read by Zachary Reed [aaaaaaaaaa1].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		expect(h.tags.get(join(h.root, folder, "001 - The Pilot [aaaaaaaaaa2].m4a"))?.track).toBe(1);
		expect(await h.downloader.checkPlaylists()).toBeNull();
		// The new video sits above the others in the playlist: the source places follow the playlist as read.
		const grown = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(grown.parts.map((part) => [part.youtube_id, part.source_position])).toEqual([
			[V2, 4],
			[V3, 3],
			[V4, 2],
			[V1, 1],
		]);
		// A manual order changes the reading order only; the source order stays for "as in the playlist".
		const manual = await h.request(`/api/audiobooks/${book.id}/order/`, {
			method: "PUT",
			json: { youtube_ids: [V4, V2, V1, V3] },
		});
		expect(((await manual.json()) as BookDetail).parts.map((part) => [part.youtube_id, part.source_position])).toEqual([
			[V4, 2],
			[V2, 4],
			[V1, 1],
			[V3, 3],
		]);
	});

	it("numbers the source places of a playlist that grows in the middle by the playlist, appending to the reading", async () => {
		const playlists = { [PL]: listing([V2, V4]) };
		const h = await createAudiobooksHarness({ videos, playlists });
		const proposal = (await (
			await h.request("/api/audiobooks/lookup/", { method: "POST", json: { links: PL } })
		).json()) as Proposal;
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "playlist",
				playlist_id: PL,
				youtube_title: proposal.youtube_title,
				channel_name: proposal.channel_name,
				parts: proposal.parts,
				details: { ...details, narrator: null, year: null, title: "Night Vale" },
				follow: true,
			},
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		playlists[PL] = listing([V2, V3, V4]);
		expect(await h.downloader.checkPlaylists()).toBe("added 1 part to 1 audiobook");
		const grown = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		// Read at the end, filed in the playlist's middle.
		expect(grown.parts.map((part) => [part.position, part.youtube_id, part.source_position])).toEqual([
			[1, V2, 1],
			[2, V4, 3],
			[3, V3, 2],
		]);
	});

	it("marks failed parts, resumes with only the missing ones and keeps unavailable videos out of the way", async () => {
		const flaky = videos.map((video) => (video.id === V3 ? { ...video, error: "ERROR: HTTP Error 500" } : video));
		const h = await createAudiobooksHarness({ videos: flaky });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "list",
				youtube_title: "Episodes",
				parts: [{ youtube_id: V2 }, { youtube_id: V3 }, { youtube_id: "aaaaaaaaaa9" }],
				details: { ...details, narrator: null, year: null, description: "" },
			},
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		let detail = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(detail.status).toBe("error");
		expect(detail.parts.map((part) => part.status)).toEqual(["ready", "error", "skipped_unavailable"]);
		// Not complete: it waits in the work area, out of Audiobookshelf's sight.
		expect(detail.unfinished).toBe(true);
		expect(detail.folder).toBe(`${h.root}/.youtube-archivar/unfinished/${book.id}`);
		expect(detail.library_folder).toBe(`${h.root}/Peter Watts/Blindsight`);
		expect(await exists(join(h.root, "Peter Watts"))).toBe(false);
		expect(await files(h.root, `.youtube-archivar/unfinished/${book.id}`)).toEqual([
			"01 - The Pilot [aaaaaaaaaa2].m4a",
			"cover.jpg",
			"metadata.opf",
		]);

		// The video works again: a rerun of the job fetches only the failed part.
		h.youtube.videos.set(V3, { id: V3, title: "The Middle", duration: 200 });
		h.youtube.downloads.length = 0;
		await h.downloader.download(book.id);
		expect(h.youtube.downloads).toEqual([V3]);
		detail = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(detail.status).toBe("ready");
		expect(detail.unfinished).toBe(false);
		expect(await readdir(join(h.root, ".youtube-archivar", "unfinished"))).toEqual([]);

		// Download again fetches everything anew, the unavailable video too.
		h.youtube.downloads.length = 0;
		const again = await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" });
		expect(again.status).toBe(200);
		await h.runQueued();
		expect(h.youtube.downloads).toEqual([V2, V3, "aaaaaaaaaa9"]);
		expect(await files(h.root, "Peter Watts/Blindsight")).toEqual([
			"01 - The Pilot [aaaaaaaaaa2].m4a",
			"02 - The Middle [aaaaaaaaaa3].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
	});

	it("appends videos to a list book", async () => {
		const h = await createAudiobooksHarness({ videos });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: { source_kind: "list", youtube_title: "E", parts: [{ youtube_id: V2 }, { youtube_id: V3 }], details },
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		const appended = await h.request(`/api/audiobooks/${book.id}/parts/`, {
			method: "POST",
			json: { parts: [{ youtube_id: V3 }, { youtube_id: V4 }] },
		});
		expect(appended.status).toBe(200);
		expect(
			((await appended.json()) as BookDetail).parts.map((part) => [
				part.position,
				part.youtube_id,
				part.source_position,
			]),
		).toEqual([
			[1, V2, 1],
			[2, V3, 2],
			[3, V4, 3],
		]);
		await h.runQueued();
		expect(h.youtube.downloads).toEqual([V2, V3, V4]);
		const video = await createVideoBook(h, { title: "Other" });
		expect(
			(await h.request(`/api/audiobooks/${video.id}/parts/`, { method: "POST", json: { parts: [{ youtube_id: V4 }] } }))
				.status,
		).toBe(400);
	});

	it("keeps a book without an author unfinished until its details are set", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h, { author: null, narrator: null, year: null });
		await h.runQueued();
		const detail = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(detail).toMatchObject({ status: "needs_details", needs_details: true, unfinished: true });
		expect(detail.library_folder).toBe(`${h.root}/Unknown author/Blindsight`);
		expect(await exists(join(h.root, "Unknown author"))).toBe(false);
		expect(await exists(join(h.root, `.youtube-archivar/unfinished/${book.id}/Blindsight [aaaaaaaaaa1].m4a`))).toBe(
			true,
		);
		const patched = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { author: "Peter Watts" },
		});
		expect(await patched.json()).toMatchObject({ status: "ready", unfinished: false });
		expect(await exists(join(h.root, "Unknown author"))).toBe(false);
		expect(await files(h.root, "Peter Watts/Blindsight")).toEqual([
			"Blindsight [aaaaaaaaaa1].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		expect(await exists(join(h.root, "Peter Watts/Blindsight/Blindsight [aaaaaaaaaa1].m4a"))).toBe(true);
	});
});

describe("edit and delete", () => {
	it("moves the folder, renames and retags the files, and rewrites the text files", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		await h.runQueued();
		const response = await h.request(`/api/audiobooks/${book.id}/`, {
			method: "PATCH",
			json: { title: "Echopraxia", series: "Firefall", volume: "2", narrator: null, year: 2014 },
		});
		expect(response.status).toBe(200);
		const moved = (await response.json()) as BookDetail;
		const folder = "Peter Watts/Firefall/Vol 2 - 2014 - Echopraxia";
		expect(moved.folder).toBe(`${h.root}/${folder}`);
		expect(await files(h.root, folder)).toEqual(["Echopraxia [aaaaaaaaaa1].m4a", "cover.jpg", "metadata.opf"]);
		expect(await readdir(join(h.root, "Peter Watts"))).toEqual(["Firefall"]);
		expect(h.tags.get(join(h.root, folder, "Echopraxia [aaaaaaaaaa1].m4a"))).toMatchObject({
			title: "Echopraxia",
			album: "Echopraxia",
			composer: null,
			series: "Firefall",
			seriesPart: "2",
			year: "2014",
		});
		expect(moved.parts[0]?.file_name).toBe("Echopraxia [aaaaaaaaaa1].m4a");
	});

	it("refuses a move onto another book's folder and leaves both in place", async () => {
		const h = await createAudiobooksHarness({ videos });
		const first = await createVideoBook(h);
		const second = await createVideoBook(h, { title: "Echopraxia" });
		await h.runQueued();
		const clash = await h.request(`/api/audiobooks/${second.id}/`, { method: "PATCH", json: { title: "Blindsight" } });
		expect(clash.status).toBe(409);
		expect(await readdir(join(h.root, "Peter Watts"))).toEqual([
			"2006 - Blindsight {Zachary Reed}",
			"2006 - Echopraxia {Zachary Reed}",
		]);
		// A folder made by hand counts as taken too.
		await writeFile(join(h.root, "Peter Watts", "2006 - Starfish {Zachary Reed}"), "");
		const handmade = await h.request(`/api/audiobooks/${first.id}/`, { method: "PATCH", json: { title: "Starfish" } });
		expect(handmade.status).toBe(409);
		expect(
			await exists(join(h.root, "Peter Watts/2006 - Blindsight {Zachary Reed}/Blindsight [aaaaaaaaaa1].m4a")),
		).toBe(true);
	});

	it("reverses the part order of a playlist book, renaming its files and keeping listeners on their part", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing([V2, V4]) } });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "playlist",
				playlist_id: PL,
				youtube_title: "N",
				parts: [
					{ youtube_id: V2, title: "The Pilot" },
					{ youtube_id: V4, title: "The Finale" },
				],
				details: { ...details, narrator: null, year: null },
			},
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		await h.request(`/api/audiobooks/${book.id}/progress/`, {
			as: "alice",
			method: "PUT",
			json: { youtube_id: V4, position: 5 },
		});
		const order = (json: unknown) => h.request(`/api/audiobooks/${book.id}/order/`, { method: "PUT", json });
		// Every part exactly once, or nothing changes.
		expect((await order({ youtube_ids: [V4] })).status).toBe(400);
		expect((await order({ youtube_ids: [V4, V4] })).status).toBe(400);
		expect((await order({ youtube_ids: [V4, V1] })).status).toBe(400);
		const reversed = await order({ youtube_ids: [V4, V2], part_order: "reversed" });
		expect(reversed.status).toBe(200);
		expect(((await reversed.clone().json()) as BookDetail).part_order).toBe("reversed");
		expect(
			((await reversed.json()) as BookDetail).parts.map((part) => [part.position, part.youtube_id, part.file_name]),
		).toEqual([
			[1, V4, "001 - The Finale [aaaaaaaaaa4].m4a"],
			[2, V2, "002 - The Pilot [aaaaaaaaaa2].m4a"],
		]);
		expect(await files(h.root, "Peter Watts/Blindsight")).toEqual([
			"001 - The Finale [aaaaaaaaaa4].m4a",
			"002 - The Pilot [aaaaaaaaaa2].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		const progress = await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice" })).json();
		expect(progress).toMatchObject({ youtube_id: V4, part: 1, position: 5 });
		// Only the number and the track change: each file still holds its video, tagged with its new place.
		expect(h.tags.get(join(h.root, "Peter Watts/Blindsight/001 - The Finale [aaaaaaaaaa4].m4a"))?.track).toBe(1);
		const pilot = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		const url = pilot.parts.find((part) => part.youtube_id === V2)?.stream_url as string;
		expect(url).toBe(`/api/audiobooks/${book.id}/parts/${V2}/audio/`);
		expect(await (await h.request(url, { as: "alice" })).text()).toBe(`audio of ${V2}`);
	});

	it("deletes the folder, the empty author folder and the records", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		await h.runQueued();
		await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice", method: "PUT", json: { position: 12 } });
		const response = await h.request(`/api/audiobooks/${book.id}/`, { method: "DELETE" });
		expect(response.status).toBe(204);
		expect(h.stopped).toEqual(["task-1"]);
		expect(await readdir(h.root)).toEqual([".youtube-archivar"]);
		expect(await h.database.db.select().from(audiobook)).toEqual([]);
		expect(await h.database.db.select().from(audiobookPart)).toEqual([]);
		expect(await h.database.db.select().from(audiobookProgress)).toEqual([]);
		expect((await h.request(`/api/audiobooks/${book.id}/`)).status).toBe(404);
		// A queued download of the deleted book ends quietly.
		expect(await h.downloader.download(book.id)).toBe("The audiobook was deleted.");
	});
});

describe("removing a part", () => {
	// Fall of Civilizations lists the Bronze Age Collapse twice, as two different videos.
	const ROME = "fallofrome1";
	const BRONZE = "B965f8AcNbw";
	const BRONZE_AGAIN = "prlK8iY7blk";
	const MAYA = "fallofmaya1";
	const FALL = "PLfallofcivilizationsaaaaaaaaaaaaa";
	const episodes: FakeVideo[] = [
		{ id: ROME, title: "1. Roman Britain", duration: 100 },
		{ id: BRONZE, title: "2. The Bronze Age Collapse", duration: 200 },
		{ id: BRONZE_AGAIN, title: "2. The Bronze Age Collapse", duration: 200 },
		{ id: MAYA, title: "3. The Maya", duration: 300 },
	];
	const fall = (ids: string[]) => ({
		_type: "playlist" as const,
		id: FALL,
		title: "Fall of Civilizations",
		channel: "Fall of Civilizations",
		entries: ids.map((id) => ({ id, title: episodes.find((video) => video.id === id)?.title ?? null, duration: 60 })),
	});
	const folder = "Paul Cooper/Fall of Civilizations";

	async function fallBook() {
		const playlists = { [FALL]: fall([ROME, BRONZE, BRONZE_AGAIN, MAYA]) };
		const h = await createAudiobooksHarness({ videos: episodes, playlists });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "playlist",
				playlist_id: FALL,
				youtube_title: "Fall of Civilizations",
				parts: episodes.map((video) => ({ youtube_id: video.id, title: video.title })),
				details: { ...details, author: "Paul Cooper", title: "Fall of Civilizations", narrator: null, year: null },
				follow: true,
			},
		});
		expect(created.status).toBe(201);
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		return { h, book, playlists };
	}

	it("removes a duplicate part, moves the later ones up and never takes it back from the playlist", async () => {
		const { h, book } = await fallBook();
		await h.request(`/api/audiobooks/${book.id}/progress/`, {
			as: "alice",
			method: "PUT",
			json: { youtube_id: BRONZE, position: 50 },
		});
		await h.request(`/api/audiobooks/${book.id}/progress/`, {
			as: "bob",
			method: "PUT",
			json: { youtube_id: MAYA, position: 70 },
		});
		const tagged = h.tagged.length;
		h.notified.length = 0;
		const remove = (id: string, as: "admin" | "alice" = "admin") =>
			h.request(`/api/audiobooks/${book.id}/parts/${id}/`, { as, method: "DELETE" });
		expect((await remove(BRONZE, "alice")).status).toBe(403);
		const response = await remove(BRONZE);
		expect(response.status).toBe(200);
		const after = (await response.json()) as BookDetail;
		expect(after).toMatchObject({ status: "ready", part_count: 3, duration: 600 });
		expect(after.parts.map((part) => [part.position, part.youtube_id, part.file_name])).toEqual([
			[1, ROME, "001 - 1. Roman Britain [fallofrome1].m4a"],
			[2, BRONZE_AGAIN, "002 - 2. The Bronze Age Collapse [prlK8iY7blk].m4a"],
			[3, MAYA, "003 - 3. The Maya [fallofmaya1].m4a"],
		]);
		expect(await files(h.root, folder)).toEqual([
			"001 - 1. Roman Britain [fallofrome1].m4a",
			"002 - 2. The Bronze Age Collapse [prlK8iY7blk].m4a",
			"003 - 3. The Maya [fallofmaya1].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		// Only the parts that moved get new tags; the first keeps its file as it was.
		expect(h.tagged.slice(tagged).map((path) => path.split("/").at(-1))).toEqual([
			"002 - 2. The Bronze Age Collapse [prlK8iY7blk].m4a",
			"003 - 3. The Maya [fallofmaya1].m4a",
		]);
		expect(h.tags.get(join(h.root, folder, "003 - 3. The Maya [fallofmaya1].m4a"))?.track).toBe(3);
		// Audiobookshelf hears of the renames and of the deletion.
		expect(h.notified).toHaveLength(1);
		expect(h.notified[0]?.change.scan).toBe(true);
		expect(h.notified[0]?.change.updates).toContainEqual({
			type: "rename",
			path: `${folder}/003 - 3. The Maya [fallofmaya1].m4a`,
			oldPath: `${folder}/004 - 3. The Maya [fallofmaya1].m4a`,
		});
		// A listener on the removed part goes on with the next one, from its start; others stay where they are.
		expect(await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice" })).json()).toMatchObject({
			youtube_id: BRONZE_AGAIN,
			part: 2,
			position: 0,
		});
		expect(await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "bob" })).json()).toMatchObject({
			youtube_id: MAYA,
			part: 3,
			position: 70,
		});
		// The playlist still lists it, and the check leaves it out.
		expect(await h.downloader.checkPlaylists()).toBeNull();
		expect(h.queued).toEqual([]);
		const checked = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(checked.parts.map((part) => part.youtube_id)).toEqual([ROME, BRONZE_AGAIN, MAYA]);
		expect((await remove(BRONZE)).status).toBe(404);
	});

	it("moves a listener on the removed last part to the one before, and refuses removing the only part", async () => {
		const { h, book } = await fallBook();
		await h.request(`/api/audiobooks/${book.id}/progress/`, {
			as: "alice",
			method: "PUT",
			json: { youtube_id: MAYA, position: 70 },
		});
		expect((await h.request(`/api/audiobooks/${book.id}/parts/${MAYA}/`, { method: "DELETE" })).status).toBe(200);
		expect(await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice" })).json()).toMatchObject({
			youtube_id: BRONZE_AGAIN,
			part: 3,
			position: 0,
		});
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "video",
				youtube_title: "1. Roman Britain",
				parts: [{ youtube_id: ROME, title: "1. Roman Britain" }],
				details: { ...details, author: "Paul Cooper", title: "Roman Britain", narrator: null, year: null },
			},
		});
		const single = (await created.json()) as BookDetail;
		await h.runQueued();
		const refused = await h.request(`/api/audiobooks/${single.id}/parts/${ROME}/`, { method: "DELETE" });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({ error: "A book keeps at least one part; delete the book instead." });
		expect(await files(h.root, "Paul Cooper/Roman Britain")).toContain("Roman Britain [fallofrome1].m4a");
	});

	it("settles a book whose failed part is removed and lets a list book take a removed video back", async () => {
		const broken = { id: V4, title: "The Finale", error: "ERROR: HTTP Error 500" };
		const h = await createAudiobooksHarness({ videos: [...videos.filter((video) => video.id !== V4), broken] });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "list",
				youtube_title: "Night Vale",
				parts: [
					{ youtube_id: V2, title: "The Pilot" },
					{ youtube_id: V4, title: "The Finale" },
				],
				details: { ...details, narrator: null, year: null },
			},
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		expect((await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail).toMatchObject({
			status: "error",
			unfinished: true,
		});
		const removed = await h.request(`/api/audiobooks/${book.id}/parts/${V4}/`, { method: "DELETE" });
		expect((await removed.json()) as BookDetail).toMatchObject({ status: "ready", error: null, unfinished: false });
		expect(await files(h.root, "Peter Watts/Blindsight")).toEqual([
			"01 - The Pilot [aaaaaaaaaa2].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		const appended = await h.request(`/api/audiobooks/${book.id}/parts/`, {
			method: "POST",
			json: { parts: [{ youtube_id: V4, title: "The Finale" }] },
		});
		expect(((await appended.json()) as BookDetail).parts.map((part) => part.youtube_id)).toEqual([V2, V4]);
		expect(await h.database.db.select().from(audiobookRemovedVideo)).toEqual([]);
	});

	it("never saves progress on a part removed between checking and saving it", async () => {
		const { h, book } = await fallBook();
		const removal = () => h.request(`/api/audiobooks/${book.id}/parts/${BRONZE}/`, { method: "DELETE" });
		// A scheduling hook: a save that checks the part outside the book's lock runs the removal right before it
		// writes. A save under the lock uses its transaction, never reaches this, and the removal follows it.
		let removed: Promise<Response> | null = null;
		const db = h.database.db as unknown as { insert: (table: unknown) => unknown };
		const insert = db.insert.bind(db);
		const delayed = (target: object): object =>
			new Proxy(target, {
				get(object, key) {
					const value = Reflect.get(object, key);
					if (key === "then") {
						return (resolve: (value: unknown) => void, reject: (error: unknown) => void) => {
							removed = removal();
							return removed.then(() =>
								(value as (this: object, ...args: unknown[]) => unknown).call(object, resolve, reject),
							);
						};
					}
					if (typeof value !== "function") return value;
					return (...args: unknown[]) => {
						const result = value.apply(object, args);
						return result && typeof result === "object" ? delayed(result) : result;
					};
				},
			});
		db.insert = (table) => {
			const builder = insert(table) as object;
			return table === audiobookProgress && !removed ? delayed(builder) : builder;
		};
		const saved = await h.request(`/api/audiobooks/${book.id}/progress/`, {
			as: "alice",
			method: "PUT",
			json: { youtube_id: BRONZE, position: 50 },
		});
		expect(saved.status).toBe(200);
		expect((await (removed ?? removal())).status).toBe(200);
		expect(await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice" })).json()).toMatchObject({
			youtube_id: BRONZE_AGAIN,
			part: 2,
			position: 0,
		});
	});

	it("removes a removed part's download at once unless a run writes it, and a later run removes what is left", async () => {
		const { h, book } = await fallBook();
		const staged = (id: string) => join(h.root, ".youtube-archivar/staging", `${book.id}-${id}`);
		const leave = async (id: string) => {
			await mkdir(staged(id), { recursive: true });
			await writeFile(join(staged(id), "partial.m4a.part"), "half");
		};
		// A retry is queued, not running: nothing writes its parts yet.
		expect((await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" })).status).toBe(200);
		await leave(BRONZE);
		expect((await h.request(`/api/audiobooks/${book.id}/parts/${BRONZE}/`, { method: "DELETE" })).status).toBe(200);
		expect(await exists(staged(BRONZE))).toBe(false);
		// Left by a run that stopped while it wrote a part removed meanwhile: the book's next run removes it.
		await leave("aaaaaaaaaa9");
		await leave(ROME);
		await h.runQueued();
		expect(await exists(staged("aaaaaaaaaa9"))).toBe(false);
		expect(await readdir(join(h.root, ".youtube-archivar/staging"))).toEqual([]);
	});

	it("skips a part removed while the book downloads", async () => {
		const h = await createAudiobooksHarness({ videos });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "list",
				youtube_title: "Night Vale",
				parts: [
					{ youtube_id: V2, title: "The Pilot" },
					{ youtube_id: V3, title: "The Middle" },
					{ youtube_id: V4, title: "The Finale" },
				],
				details: { ...details, narrator: null, year: null },
			},
		});
		const book = (await created.json()) as BookDetail;
		h.hooks.onDownload = async (id) => {
			if (id !== V2) return;
			// One part mid-download, one still waiting.
			for (const gone of [V2, V3]) {
				const response = await h.request(`/api/audiobooks/${book.id}/parts/${gone}/`, { method: "DELETE" });
				expect(response.status).toBe(200);
			}
		};
		await h.runQueued();
		expect(h.youtube.downloads).toEqual([V2, V4]);
		const done = (await (await h.request(`/api/audiobooks/${book.id}/`)).json()) as BookDetail;
		expect(done).toMatchObject({ status: "ready", part_count: 1, unfinished: false });
		expect(await files(h.root, "Peter Watts/Blindsight")).toEqual([
			"01 - The Finale [aaaaaaaaaa4].m4a",
			"cover.jpg",
			"metadata.opf",
		]);
		expect(await readdir(join(h.root, ".youtube-archivar/staging"))).toEqual([]);
	});
});

describe("listening", () => {
	it("keeps progress per account and lists books to continue", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		const other = await createVideoBook(h, { title: "Echopraxia" });
		await h.runQueued();
		const empty = await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice" })).json();
		expect(empty).toEqual({
			youtube_id: V1,
			part: 1,
			position: 0,
			finished: false,
			listened: 0,
			updated_at: null,
		});
		const put = await h.request(`/api/audiobooks/${book.id}/progress/`, {
			as: "alice",
			method: "PUT",
			json: { position: 125.5 },
		});
		expect(put.status).toBe(200);
		expect(await put.json()).toMatchObject({ part: 1, position: 125.5, finished: false, listened: 125.5 });
		await h.request(`/api/audiobooks/${other.id}/progress/`, { as: "alice", method: "PUT", json: { position: 1 } });
		expect(
			(
				await h.request(`/api/audiobooks/${book.id}/progress/`, {
					as: "alice",
					method: "PUT",
					json: { youtube_id: "zzzzzzzzzzz" },
				})
			).status,
		).toBe(400);
		expect(
			(await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "alice", method: "PUT", json: { position: -1 } }))
				.status,
		).toBe(400);

		const bobs = await (await h.request(`/api/audiobooks/${book.id}/progress/`, { as: "bob" })).json();
		expect(bobs).toMatchObject({ position: 0, updated_at: null });
		const listed = (await (await h.request("/api/audiobooks/", { as: "bob" })).json()) as { books: BookSummary[] };
		expect(listed.books.every((entry) => entry.progress === null)).toBe(true);

		const continuing = async (as: "alice" | "bob") =>
			((await (await h.request("/api/audiobooks/continue/", { as })).json()) as { books: BookSummary[] }).books.map(
				(entry) => entry.id,
			);
		expect(await continuing("alice")).toEqual([other.id, book.id]);
		expect(await continuing("bob")).toEqual([]);
		await h.request(`/api/audiobooks/${other.id}/progress/`, { as: "alice", method: "PUT", json: { finished: true } });
		expect(await continuing("alice")).toEqual([book.id]);
		await h.request(`/api/audiobooks/${other.id}/progress/`, { as: "alice", method: "PUT", json: { finished: false } });
		expect(await continuing("alice")).toEqual([other.id, book.id]);
		// The finished flag keeps the place, so "unfinished" resumes where it was.
		const kept = await (await h.request(`/api/audiobooks/${other.id}/progress/`, { as: "alice" })).json();
		expect(kept).toMatchObject({ position: 1, finished: false });
	});

	it("streams parts with byte ranges and the cover", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		const before = await h.request(`/api/audiobooks/${book.id}/parts/${book.parts[0]?.youtube_id}/audio/`, {
			as: "alice",
		});
		expect(before.status).toBe(404);
		await h.runQueued();
		const whole = await h.request(`/api/audiobooks/${book.id}/parts/${book.parts[0]?.youtube_id}/audio/`, {
			as: "alice",
		});
		expect(whole.status).toBe(200);
		expect(whole.headers.get("Content-Type")).toBe("audio/mp4");
		expect(whole.headers.get("Accept-Ranges")).toBe("bytes");
		expect(await whole.text()).toBe(`audio of ${V1}`);
		const part = await h.request(`/api/audiobooks/${book.id}/parts/${book.parts[0]?.youtube_id}/audio/`, {
			as: "alice",
			headers: { Range: "bytes=6-7" },
		});
		expect(part.status).toBe(206);
		expect(part.headers.get("Content-Range")).toBe("bytes 6-7/20");
		expect(await part.text()).toBe("of");
		const beyond = await h.request(`/api/audiobooks/${book.id}/parts/${book.parts[0]?.youtube_id}/audio/`, {
			as: "alice",
			headers: { Range: "bytes=99-" },
		});
		expect(beyond.status).toBe(416);
		expect(
			(await h.request(`/api/audiobooks/${book.id}/parts/${book.parts[0]?.youtube_id}/audio/`, { as: "nobody" }))
				.status,
		).toBe(403);
		const cover = await h.request(`/api/audiobooks/${book.id}/cover/`, { as: "alice" });
		expect(cover.status).toBe(200);
		expect(cover.headers.get("Content-Type")).toBe("image/jpeg");
		expect((await cover.arrayBuffer()).byteLength).toBe(Number(cover.headers.get("Content-Length")));
	});
});

describe("downloading a copy", () => {
	it("hands out a one-part book as its recording, named after the title", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h, { title: "Über: uns" });
		const path = `/api/audiobooks/${book.id}/file/`;
		expect((await h.request(path, { as: "alice" })).status).toBe(409);
		await h.runQueued();
		const response = await h.request(path, { as: "alice" });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("audio/mp4");
		expect(response.headers.get("Content-Disposition")).toBe(
			"attachment; filename=\"_ber uns.m4a\"; filename*=UTF-8''%C3%9Cber%20uns.m4a",
		);
		expect(await response.text()).toBe(`audio of ${V1}`);
		expect((await h.request(path, { as: "nobody" })).status).toBe(403);
		expect((await h.request("/api/audiobooks/99/file/")).status).toBe(404);
	});

	it("hands out a book of several parts as a ZIP in reading order, without its unavailable ones", async () => {
		const h = await createAudiobooksHarness({ videos, playlists: { [PL]: listing([V4, V3, V2]) } });
		const created = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "playlist",
				playlist_id: PL,
				youtube_title: "Night Vale Season 1",
				parts: [
					{ youtube_id: V4, title: "The Finale" },
					{ youtube_id: V3, title: null, available: false },
					{ youtube_id: V2, title: "The Pilot" },
				],
				details: { ...details, title: "Night Vale" },
			},
		});
		const book = (await created.json()) as BookDetail;
		await h.runQueued();
		const path = `/api/audiobooks/${book.id}/file/`;
		const response = await h.request(path, { as: "alice" });
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/zip");
		expect(response.headers.get("Content-Disposition")).toContain('filename="Night Vale.zip"');
		const bytes = Buffer.from(await response.arrayBuffer());
		expect(Number(response.headers.get("Content-Length"))).toBe(bytes.length);
		const head = await h.request(path, { as: "alice", method: "HEAD" });
		expect(head.headers.get("Content-Length")).toBe(String(bytes.length));
		// Stored, not compressed: names and recordings are in it as they are.
		const text = bytes.toString("latin1");
		const places = [
			"Night Vale/cover.jpg",
			"Night Vale/001 - The Finale.m4a",
			`audio of ${V4}`,
			"Night Vale/003 - The Pilot.m4a",
			`audio of ${V2}`,
		].map((part) => text.indexOf(part));
		expect(places).not.toContain(-1);
		expect(places).toEqual([...places].sort((a, b) => a - b));
		expect(text).not.toContain(V3);
	});
});

describe("without the audiobooks folder", () => {
	it("starts, reports the feature degraded and refuses changes with a clear error", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = await createVideoBook(h);
		await rm(h.root, { recursive: true });
		expect(await (await h.request("/api/health/", { as: "nobody" })).json()).toBe("OK");
		const health = await h.request("/api/health/features/", { as: "nobody" });
		expect(await health.json()).toEqual({
			status: "degraded",
			features: { audiobooks: { enabled: true, available: false, reason: "missing" } },
		});
		const listed = await (await h.request("/api/audiobooks/", { as: "alice" })).json();
		expect(listed).toMatchObject({ available: false, reason: "missing" });
		const refused = await h.request("/api/audiobooks/", {
			method: "POST",
			json: {
				source_kind: "video",
				youtube_title: "x",
				parts: [{ youtube_id: V2 }],
				details: { ...details, title: "New" },
			},
		});
		expect(refused.status).toBe(503);
		expect(((await refused.json()) as { error: string }).error).toContain("is not available (missing)");
		expect((await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" })).status).toBe(503);
		await expect(h.downloader.download(book.id)).rejects.toThrow("is not available");
		const [row] = await h.database.db.select().from(audiobook).where(eq(audiobook.id, book.id));
		expect(row?.status).toBe("error");
	});

	it("reports ok when the folder is writable", async () => {
		const h = await createAudiobooksHarness();
		expect(await (await h.request("/api/health/features/", { as: "nobody" })).json()).toEqual({
			status: "ok",
			features: { audiobooks: { enabled: true, available: true, reason: null } },
		});
	});
});

describe("source order after a playlist check", () => {
	it("follows the playlist and keeps parts it no longer lists behind their former neighbour", async () => {
		const { sourceOrder } = await import("./download.ts");
		expect([...sourceOrder(["a", "x", "c", "y"], ["c", "b", "a"])]).toEqual([
			["c", 1],
			["y", 2],
			["a", 3],
			["x", 4],
		]);
		// A part gone before every listed one stays first; playlist entries that are no parts are skipped.
		expect([...sourceOrder(["x", "a"], ["z", "a"])]).toEqual([
			["x", 1],
			["a", 2],
		]);
	});
});
