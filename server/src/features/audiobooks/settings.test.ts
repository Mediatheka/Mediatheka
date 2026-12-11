import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { audiobook, audiobookSettings } from "../../shared/db/schema/index.ts";
import { audiobookshelfNotifier } from "./audiobookshelf.ts";
import type { BookDetail } from "./schema.ts";
import { createAudiobooksHarness, type FakeVideo } from "./testing.ts";

// The audiobooks switch and the Audiobookshelf connection.

const V1 = "aaaaaaaaaa1";
const videos: FakeVideo[] = [{ id: V1, title: "Blindsight", duration: 3600 }];
const details = {
	title: "Blindsight",
	author: "Peter Watts",
	narrator: null,
	series: null,
	volume: null,
	year: null,
	language: "en",
	description: "",
};
const create = { source_kind: "video", youtube_title: "x", parts: [{ youtube_id: V1 }], details };
const KEY = "test-key";

describe("the audiobooks switch", () => {
	it("is off by default: the API answers as unavailable and health is not degraded", async () => {
		const h = await createAudiobooksHarness({ videos, enabled: false });
		expect(await (await h.request("/api/health/features/", { as: "nobody" })).json()).toEqual({
			status: "ok",
			features: { audiobooks: { enabled: false, available: false, reason: "turned off" } },
		});
		for (const [path, method] of [
			["/api/audiobooks/", "GET"],
			["/api/audiobooks/continue/", "GET"],
			["/api/audiobooks/", "POST"],
			["/api/audiobooks/1/", "GET"],
			["/api/audiobooks/1/cover/", "GET"],
		] as const) {
			const response = await h.request(path, { method, ...(method === "POST" ? { json: create } : {}) });
			expect(response.status, path).toBe(503);
			expect(await response.json()).toMatchObject({ available: false, reason: "turned off" });
		}
		expect(await (await h.request("/api/audiobooks/settings/")).json()).toEqual({ enabled: false });
	});

	it("is for administrators only", async () => {
		const h = await createAudiobooksHarness({ enabled: false });
		expect((await h.request("/api/audiobooks/settings/", { as: "alice" })).status).toBe(403);
		const put = await h.request("/api/audiobooks/settings/", { method: "PUT", as: "alice", json: { enabled: true } });
		expect(put.status).toBe(403);
		expect((await h.request("/api/audiobooks/audiobookshelf/", { as: "alice" })).status).toBe(403);
		expect((await h.request("/api/audiobooks/audiobookshelf/test/", { method: "POST", as: "alice" })).status).toBe(403);
		expect(await h.settings.enabled()).toBe(false);
	});

	it("turned off keeps every book and stops downloads and playlist checks; turned on, all is back", async () => {
		const h = await createAudiobooksHarness({ videos });
		const book = (await (await h.request("/api/audiobooks/", { method: "POST", json: create })).json()) as BookDetail;
		const off = await h.request("/api/audiobooks/settings/", { method: "PUT", json: { enabled: false } });
		expect(await off.json()).toEqual({ enabled: false });
		// The download queued before stops at once and says why.
		await h.runQueued();
		expect(h.youtube.downloads).toEqual([]);
		const [row] = await h.database.db.select().from(audiobook).where(eq(audiobook.id, book.id));
		expect(row).toMatchObject({ status: "error", error: "Audiobooks are turned off." });
		expect(await h.downloader.checkPlaylists()).toBe("Audiobooks are turned off.");

		await h.request("/api/audiobooks/settings/", { method: "PUT", json: { enabled: true } });
		const listed = (await (await h.request("/api/audiobooks/")).json()) as { books: { id: number }[] };
		expect(listed.books.map((item) => item.id)).toEqual([book.id]);
		expect((await h.request(`/api/audiobooks/${book.id}/download/`, { method: "POST" })).status).toBe(200);
		await h.runQueued();
		expect(h.youtube.downloads).toEqual([V1]);
	});

	it("refuses anything but a boolean", async () => {
		const h = await createAudiobooksHarness();
		for (const json of [{}, { enabled: "yes" }, { enabled: true, other: 1 }]) {
			expect((await h.request("/api/audiobooks/settings/", { method: "PUT", json })).status).toBe(400);
		}
	});
});

function fakeAudiobookshelf(type = "admin") {
	const calls: { url: string; auth: string | null }[] = [];
	const request = (async (url: string, init: RequestInit) => {
		calls.push({ url, auth: new Headers(init.headers).get("authorization") });
		if (new Headers(init.headers).get("authorization") !== `Bearer ${KEY}`) return new Response(null, { status: 401 });
		if (url.endsWith("/api/me")) return Response.json({ id: "u1", username: "root", type });
		if (url.endsWith("/api/libraries")) {
			return Response.json({
				libraries: [
					{ id: "lib-books", name: "YouTube Audiobooks", mediaType: "book", folders: [] },
					{ id: "lib-pods", name: "Podcasts", mediaType: "podcast", folders: [] },
				],
			});
		}
		return new Response(null, { status: 404 });
	}) as unknown as typeof fetch;
	return { calls, request };
}

describe("the Audiobookshelf connection", () => {
	it("stores the key encrypted and never answers it", async () => {
		const h = await createAudiobooksHarness();
		expect(await (await h.request("/api/audiobooks/audiobookshelf/")).json()).toEqual({
			url: null,
			api_key_set: false,
			library_id: null,
			library_name: null,
		});
		const saved = await h.request("/api/audiobooks/audiobookshelf/", {
			method: "PUT",
			json: { url: "https://abs.example.com/", api_key: KEY, library_id: "lib-books", library_name: "Books" },
		});
		const text = await saved.text();
		expect(text).not.toContain(KEY);
		expect(JSON.parse(text)).toEqual({
			url: "https://abs.example.com",
			api_key_set: true,
			library_id: "lib-books",
			library_name: "Books",
		});
		const [row] = await h.database.db.select().from(audiobookSettings);
		expect(row?.absApiKey).toBeTruthy();
		expect(row?.absApiKey).not.toContain(KEY);
		expect(JSON.stringify(await h.database.rows(sql`SELECT * FROM audiobook_settings`))).not.toContain(KEY);
		expect(await h.settings.connection()).toEqual({
			url: "https://abs.example.com",
			apiKey: KEY,
			libraryId: "lib-books",
		});

		// A new URL drops key and library, so neither goes to another server; it notifies again once both are set.
		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { url: "https://other.example.com" } });
		expect(await (await h.request("/api/audiobooks/audiobookshelf/")).json()).toEqual({
			url: "https://other.example.com",
			api_key_set: false,
			library_id: null,
			library_name: null,
		});
		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { api_key: KEY } });
		expect(await h.settings.connection()).toBeNull();
		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { library_id: "lib-other" } });
		expect(await h.settings.connection()).toEqual({
			url: "https://other.example.com",
			apiKey: KEY,
			libraryId: "lib-other",
		});
		// Clearing the key on its own switches the connection off: the library goes with it, the URL stays.
		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { api_key: KEY } });
		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { api_key: null } });
		expect(await (await h.request("/api/audiobooks/audiobookshelf/")).json()).toMatchObject({
			url: "https://other.example.com",
			api_key_set: false,
			library_id: null,
			library_name: null,
		});
		expect(await h.settings.connection()).toBeNull();
	});

	it("refuses URLs that are not plain http or https addresses", async () => {
		const h = await createAudiobooksHarness();
		for (const url of ["ftp://abs.example.com", "https://user:pw@abs.example.com", "abs.example.com", "javascript:x"]) {
			const response = await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { url } });
			expect(response.status, url).toBe(400);
		}
	});

	it("tests the connection: an administrator's key lists the book libraries", async () => {
		const abs = fakeAudiobookshelf();
		const h = await createAudiobooksHarness({ audiobookshelf: abs.request });
		const unset = await h.request("/api/audiobooks/audiobookshelf/test/", { method: "POST" });
		expect(unset.status).toBe(400);
		await h.request("/api/audiobooks/audiobookshelf/", {
			method: "PUT",
			json: { url: "https://abs.example.com", api_key: KEY },
		});
		const tested = await h.request("/api/audiobooks/audiobookshelf/test/", { method: "POST" });
		expect(tested.status).toBe(200);
		expect(await tested.json()).toEqual({
			libraries: [{ id: "lib-books", name: "YouTube Audiobooks" }],
			settings: { url: "https://abs.example.com", api_key_set: true, library_id: null, library_name: null },
		});
		expect(abs.calls.map((call) => call.url)).toEqual([
			"https://abs.example.com/api/me",
			"https://abs.example.com/api/libraries",
		]);

		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { api_key: "wrong" } });
		const rejected = await h.request("/api/audiobooks/audiobookshelf/test/", { method: "POST" });
		expect(rejected.status).toBe(502);
		expect(await rejected.json()).toEqual({
			error: "Audiobookshelf rejected the API key; use an administrator's API key.",
		});
	});

	it("keeps the library's name with its ID and takes a new name from a connection test", async () => {
		const abs = fakeAudiobookshelf();
		const h = await createAudiobooksHarness({ audiobookshelf: abs.request });
		const put = (json: object) => h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json });
		const current = async () => await (await h.request("/api/audiobooks/audiobookshelf/")).json();
		await put({ url: "https://abs.example.com", api_key: KEY, library_id: "lib-books", library_name: "Old name" });
		expect(await current()).toMatchObject({ library_id: "lib-books", library_name: "Old name" });
		// Audiobookshelf calls it "YouTube Audiobooks" now.
		const tested = await h.request("/api/audiobooks/audiobookshelf/test/", { method: "POST" });
		expect(((await tested.json()) as { settings: unknown }).settings).toMatchObject({
			library_name: "YouTube Audiobooks",
		});
		expect(await current()).toMatchObject({ library_name: "YouTube Audiobooks" });
		// Another library without a name has none; clearing the library clears the name.
		await put({ library_id: "lib-other" });
		expect(await current()).toMatchObject({ library_id: "lib-other", library_name: null });
		await put({ library_id: "lib-books", library_name: "Books" });
		await put({ library_id: null });
		expect(await current()).toMatchObject({ library_id: null, library_name: null });
		// A test answered after the choice changed names only the library it was made for.
		await put({ library_id: "lib-books", library_name: "Books" });
		const libraries = [{ id: "lib-books", name: "Renamed" }];
		expect(
			await h.settings.refreshLibraryName(libraries, { url: "https://abs.example.com", libraryId: "lib-other" }),
		).toMatchObject({ library_id: "lib-books", library_name: "Books" });
		expect(
			await h.settings.refreshLibraryName(libraries, { url: "https://other.example.com", libraryId: "lib-books" }),
		).toMatchObject({ library_name: "Books" });
		expect(
			await h.settings.refreshLibraryName(libraries, { url: "https://abs.example.com", libraryId: "lib-books" }),
		).toMatchObject({ library_name: "Renamed" });
		// A name alone names nothing.
		expect((await put({ library_name: "Books" })).status).toBe(400);
		// A new address drops the name with the library.
		await put({ library_id: "lib-books", library_name: "Books" });
		await put({ url: "https://other.example.com" });
		expect(await current()).toMatchObject({ library_id: null, library_name: null });
	});

	it("refuses a key without administrator rights, which watcher updates need", async () => {
		const abs = fakeAudiobookshelf("user");
		const h = await createAudiobooksHarness({ audiobookshelf: abs.request });
		await h.request("/api/audiobooks/audiobookshelf/", {
			method: "PUT",
			json: { url: "https://abs.example.com", api_key: KEY },
		});
		const tested = await h.request("/api/audiobooks/audiobookshelf/test/", { method: "POST" });
		expect(tested.status).toBe(502);
		expect(((await tested.json()) as { error: string }).error).toContain("without administrator rights");
	});

	it("feeds the notifier only while the feature is on and the library is chosen", async () => {
		const h = await createAudiobooksHarness();
		const calls: string[] = [];
		const request = (async (url: string) => {
			calls.push(url);
			return Response.json({ folders: [{ fullPath: "/audiobooks" }], settings: {} });
		}) as unknown as typeof fetch;
		const notify = audiobookshelfNotifier(() => h.settings.connection(), { request, log: () => {} });
		const change = { scan: false, updates: [{ type: "add" as const, path: "A/B/metadata.opf" }] };
		await h.request("/api/audiobooks/audiobookshelf/", {
			method: "PUT",
			json: { url: "https://abs.example.com", api_key: KEY },
		});
		await notify("x", change);
		expect(calls).toEqual([]);
		await h.request("/api/audiobooks/audiobookshelf/", { method: "PUT", json: { library_id: "lib-books" } });
		await notify("x", change);
		expect(calls).toEqual([
			"https://abs.example.com/api/libraries/lib-books",
			"https://abs.example.com/api/watcher/update",
		]);
		calls.length = 0;
		await h.settings.setEnabled(false);
		await notify("x", change);
		expect(calls).toEqual([]);
	});
});
