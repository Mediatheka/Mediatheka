import { mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { allocate, libraryName, safeName, stem, writeLibrary } from "../../shared/storage/library.ts";
import { createStorage } from "../../shared/storage/storage.ts";
import { deleteChannel } from "../channels/service.ts";
import { recoverTitleFilterFiles } from "../downloads/title-filter-files.ts";
import { hasLibrary } from "../setup/service.ts";
import { reconcileWindow } from "../subscriptions/rolling-window.ts";
import { deleteVideo } from "../videos/service.ts";
import { moveLibrary } from "./move-library.ts";
import { addChannel, addVideo, CH, VID } from "./testing.ts";

// Root can remove directories even under a read-only parent.
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return { ...real, rmdir: vi.fn(real.rmdir) };
});

const item = {
	channel: { channel_id: CH, kind: "series" },
	youtube_id: VID,
	published: "2026-03-01",
	title: '.. Ä/ö:*?"<>| ß. ',
};
it("uses daily dates, broadcaster numbers, versions and UTF-8 limits", () => {
	expect(safeName("CON")).toBe("_CON");
	expect(libraryName({ ...item, season: 1 }, "Köln")).toBe("series/Köln/Season 01/Köln - 2026-03-01 - Ä ö ß.mp4");
	expect(libraryName({ ...item, title: "", episode: 33 }, "Köln")).toBe("series/Köln/Season 2026/Köln - S2026E33.mp4");
	expect(
		libraryName(
			{
				...item,
				title: "Grün (Audiodeskription)",
				season: 1,
				episode: 6,
				variant: "audio_description",
				youtube_id: "ard.test",
			},
			"Köln",
		),
	).toBe("series/Köln/Season 01/Köln - S01E06 - Grün - Audiodeskription.mp4");
	const long = libraryName({ ...item, title: "ü".repeat(300), episode: 101 }, safeName("🌍".repeat(200)), true);
	expect(long).toContain("S2026E101");
	expect(long).not.toContain("�");
	for (const part of long.split("/")) expect(Buffer.byteLength(part)).toBeLessThan(200);
});

it("uses the scheduler zone across local midnight and New Year", () => {
	vi.stubEnv("TZ", "Europe/Berlin");
	try {
		expect(libraryName({ ...item, published: "2025-12-31T23:30:00Z" }, "Show")).toContain(
			"Season 2026/Show - 2026-01-01",
		);
		expect(libraryName({ ...item, published: "2026-06-02T22:30:00Z", season: 2 }, "Show")).toContain(
			"Season 02/Show - 2026-06-03",
		);
	} finally {
		vi.unstubAllEnvs();
	}
});

it.each(["series", "films"])("moves %s once, keeps names stable and isolates deletion", async (kind) => {
	const database = await createMigratedPgliteDatabase();
	const mediaDir = await mkdtemp(join(tmpdir(), "library-"));
	const storage = createStorage({ mediaDir, cacheDir: join(mediaDir, "cache") });
	try {
		await addChannel(database, CH, {
			name: "Köln & Bonn",
			description: "A < B",
			metadata: { channel_publisher: { name: "WDR" } },
		});
		await database.rows(sql`UPDATE channel SET kind=${kind},subscribed=true,overrides='{"rolling_window_size":1}'`);
		const next = "zzzzzzzzzzz";
		await mkdir(join(mediaDir, kind, CH), { recursive: true });
		for (const id of [VID, next]) {
			const base = `${kind}/${CH}/${id}`;
			await addVideo(database, id, {
				title: "Grün",
				description: "A & B",
				metadata: { subtitles: [{ lang: "de", media_url: `${base}.de.vtt` }] },
			});
			await database.rows(
				sql`UPDATE video SET media_url=${`${base}.mp4`},duration=180,published='2026-03-01',episode=2,season=1 WHERE id=${id}`,
			);
			for (const ext of [".mp4", ".de.vtt", ".jpg"]) await writeFile(join(mediaDir, base + ext), id);
		}
		const messages: string[] = [];
		const run = () => moveLibrary(database, storage, (line) => messages.push(line));
		const transaction = database.transaction.bind(database);
		let calls = 0;
		database.transaction = async (work) => {
			const result = await transaction(work);
			if (++calls === 2) throw new Error("lost commit acknowledgment");
			return result;
		};
		expect(await run(), messages.join()).toBe(0);
		expect(messages[0]).toContain("commit confirmed");
		expect(await run()).toBe(0);
		expect(await hasLibrary(mediaDir)).toBe(true);
		expect(messages.filter((m) => m.includes("already named"))).toHaveLength(2);
		const paths = await database.rows(
			sql`SELECT media_url,metadata->'subtitles'->0->>'media_url' AS track FROM video ORDER BY id`,
		);
		const [first, second] = paths.map((row) => String(row.media_url)) as [string, string];
		expect(first).toBe(
			kind === "films"
				? "films/Grün (2026)/Grün (2026).mp4"
				: "series/Köln & Bonn/Season 01/Köln & Bonn - S01E02 - Grün.mp4",
		);
		expect(second).toContain("[");
		expect(paths[0]?.track).toBe(`${stem(first)}.de.vtt`);
		const read = (path: string) => readFile(join(mediaDir, path), "utf8");
		const xml = await read(`${stem(first)}.nfo`);
		expect(xml).toContain("A &amp; B");
		expect(xml).toContain("<studio>WDR</studio>");
		expect(xml).toContain(`>${VID}</uniqueid>`);
		expect(xml).toContain(kind === "films" ? "<premiered>2026-03-01</premiered>" : "<episode>2</episode>");
		await database.rows(sql`UPDATE channel SET name='Changed'`);
		await writeLibrary(database, storage, VID);
		if (kind === "series") {
			expect(await read("series/Köln & Bonn/tvshow.nfo")).toContain("<title>Changed</title>");
			expect(await read(`${dirname(first)}/season.nfo`)).toContain("<seasonnumber>1</seasonnumber>");
			expect(await allocate(database, mediaDir, item)).toMatch(/^series\/Köln & Bonn\//);
		}
		await reconcileWindow(
			{
				database,
				mediaDir,
				ytdlp: {
					listEntries: async () => {
						throw new Error("unexpected lookup");
					},
				},
			},
			CH,
			{ subscriptions: { channel_size: 10 } },
			undefined,
			{ entries: [{ id: next }], fetchedLimit: 1 },
		);
		for (const ext of [".mp4", ".de.vtt", ".jpg", ".nfo"]) {
			await expect(read(stem(first) + ext)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await read(stem(second) + ext)).toContain(next);
		}
		if (kind === "series") {
			expect(await deleteVideo(database, mediaDir, next)).toBe(true);
			expect(await readdir(join(mediaDir, dirname(first)))).toEqual(["season.nfo"]);
		}
		if (kind === "films") {
			await expect(readdir(join(mediaDir, dirname(first)))).rejects.toMatchObject({ code: "ENOENT" });
			expect(await deleteVideo(database, mediaDir, next)).toBe(true);
			await expect(readdir(join(mediaDir, dirname(second)))).rejects.toMatchObject({ code: "ENOENT" });
			await mkdir(join(mediaDir, dirname(first)));
			expect(await allocate(database, mediaDir, { ...item, title: "Grün", channel: { channel_id: CH, kind } })).toBe(
				first,
			);
		}
		expect(await deleteChannel(database, mediaDir, CH)).toBe(true);
		await expect(read(second)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readdir(join(mediaDir, kind))).toContain(CH);
	} finally {
		await database.close();
		await rm(mediaDir, { recursive: true, force: true });
	}
});

it.each(["Tatort", "tatort"])("disambiguates %s only in the show folder", async (name) => {
	const database = await createMigratedPgliteDatabase();
	const root = await mkdtemp(join(tmpdir(), "shows-"));
	try {
		const other = `UC${"b".repeat(22)}`;
		await addChannel(database, CH, { name: "Tatort" });
		await addChannel(database, other, { name });
		await database.rows(sql`UPDATE channel SET kind='series'`);
		expect(await allocate(database, root, item)).toContain("series/Tatort/");
		const url = await allocate(database, root, { ...item, channel: { ...item.channel, channel_id: other } });
		expect(url.split("/")[1]).toMatch(/^Tatort \[[a-f0-9]{10}\]$/i);
		expect(url.split("/")[3]).toBe(`${name} - 2026-03-01 - Ä ö ß.mp4`);
	} finally {
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("leaves occupied names and missing originals untouched", async () => {
	const database = await createMigratedPgliteDatabase();
	const mediaDir = await mkdtemp(join(tmpdir(), "library-"));
	try {
		await addChannel(database);
		await addVideo(database, VID, { title: "Grün" });
		await database.rows(sql`UPDATE channel SET kind='films'`);
		const source = `films/${CH}/${VID}.mp4`;
		await database.rows(sql`UPDATE video SET media_url=${source},published='2026-03-01'`);
		const messages: string[] = [];
		const run = () =>
			moveLibrary(database, createStorage({ mediaDir, cacheDir: mediaDir }), (line) => messages.push(line));
		await mkdir(join(mediaDir, "films", CH), { recursive: true });
		for (const [name, status] of [
			["download_pending", "STARTED"],
			["rescan_filesystem", "PENDING"],
			["update_subscribed", "STARTED"],
			["check_reindex", "RETRY"],
		]) {
			await database.rows(
				sql`INSERT INTO task_run(task_id,name,status,interruptions)VALUES(gen_random_uuid(),${name},${status},0)`,
			);
			await expect(run()).rejects.toThrow("idle queue");
			await database.rows(sql`DELETE FROM task_run`);
		}
		await database.rows(sql`INSERT INTO runtime_value(key,value) VALUES ('title-filter-files:test','{}')`);
		await expect(run()).rejects.toThrow("idle queue");
		await database.rows(sql`DELETE FROM runtime_value WHERE key='title-filter-files:test'`);
		expect(await run()).toBe(1);
		expect(messages[0]).toContain("media file missing");
		const occupied = join(mediaDir, "films/Grün (2026)/Grün (2026).mp4");
		await mkdir(dirname(occupied));
		await writeFile(occupied, "other");
		await writeFile(join(mediaDir, source), "original");
		const transaction = database.transaction.bind(database);
		database.transaction = async (work) => {
			await transaction(work);
			throw new Error("interrupted after recording the plan");
		};
		expect(await run()).toBe(1);
		database.transaction = transaction;
		await expect(
			allocate(database, mediaDir, { ...item, title: "Grün", channel: { channel_id: CH, kind: "films" } }),
		).rejects.toThrow("occupied");
		expect(await run()).toBe(0);
		expect(await database.rows(sql`SELECT key FROM runtime_value WHERE key LIKE 'move-library:%'`)).toEqual([]);
		expect(await readFile(occupied, "utf8")).toBe("other");
		const [row] = await database.rows(sql`SELECT media_url FROM video`);
		expect(String(row?.media_url)).toContain("[");
		expect(await readFile(join(mediaDir, String(row?.media_url)), "utf8")).toBe("original");
	} finally {
		await database.close();
		await rm(mediaDir, { recursive: true, force: true });
	}
});

it.each(["changed", "occupied", "subtitle", "ack", "sidecar"])("resumes a recorded move with %s", async (scenario) => {
	const database = await createMigratedPgliteDatabase();
	const mediaDir = await mkdtemp(join(tmpdir(), "resume-"));
	const storage = createStorage({ mediaDir, cacheDir: mediaDir });
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await addChannel(database);
		await addVideo(database, VID, { title: "Film" });
		const from = `films/${CH}/${VID}.mp4`,
			to = "films/Film (2026)/Film (2026).mp4";
		const source = join(mediaDir, from),
			target = join(mediaDir, to);
		await database.rows(sql`UPDATE channel SET kind='films'`);
		await database.rows(sql`UPDATE video SET media_url=${from},published='2026-03-01'`);
		await mkdir(dirname(source), { recursive: true });
		await writeFile(source, "movie");
		const run = () => moveLibrary(database, storage, () => {});
		const transaction = database.transaction.bind(database);
		database.transaction = async (work) => {
			await transaction(work);
			throw new Error("interrupted");
		};
		expect(await run()).toBe(1);
		expect(await database.rows(sql`SELECT key FROM runtime_value WHERE starts_with(key,'move-library:')`)).toHaveLength(
			1,
		);
		database.transaction = transaction;
		await mkdir(dirname(target));
		if (scenario === "changed") await writeFile(source, "changed");
		if (scenario === "occupied") await writeFile(target, "foreign");
		if (scenario === "ack" || scenario === "subtitle") await rename(source, target);
		if (scenario === "ack")
			database.transaction = async (work) => {
				await transaction(work);
				throw new Error("lost acknowledgment");
			};
		if (scenario === "subtitle") {
			await writeFile(`${stem(source)}.de.vtt`, "subtitle");
			await database.rows(
				sql`UPDATE video SET metadata=${JSON.stringify({ subtitles: [{ media_url: `${stem(from)}.de.vtt` }] })}::jsonb`,
			);
		}
		if (scenario === "sidecar") {
			// Fail artwork after the NFO has been written.
			vi.spyOn(storage, "cachePath").mockImplementation(() => {
				throw new Error("cache unavailable");
			});
		}
		expect(await run()).toBe(0);
		const [row] = await database.rows(sql`SELECT media_url,metadata->'subtitles'->0->>'media_url' AS track FROM video`);
		const url = String(row?.media_url);
		if (scenario === "occupied") expect(await readFile(target, "utf8")).toBe("foreign");
		else expect(url).toBe(to);
		expect(await readFile(join(mediaDir, url), "utf8")).toBe(scenario === "changed" ? "changed" : "movie");
		if (scenario === "subtitle") expect(await readFile(join(mediaDir, String(row?.track)), "utf8")).toBe("subtitle");
		if (scenario === "sidecar") expect(warn).toHaveBeenCalled();
		expect(await database.rows(sql`SELECT key FROM runtime_value WHERE starts_with(key,'move-library:')`)).toEqual([]);
	} finally {
		vi.restoreAllMocks();
		await database.close();
		await rm(mediaDir, { recursive: true, force: true });
	}
});

it("finishes title-filter recovery even when the film directory cannot be removed", async () => {
	const database = await createMigratedPgliteDatabase();
	const root = await mkdtemp(join(tmpdir(), "cleanup-"));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await mkdir(join(root, "films"));
		await mkdir(join(root, "films", "Film"));
		vi.mocked(rmdir).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
		await database.rows(
			sql`INSERT INTO runtime_value(key,value) VALUES ('title-filter-files:test',${JSON.stringify({ id: crypto.randomUUID(), files: ["films/Film/Film.mp4"], committed: true })})`,
		);
		await recoverTitleFilterFiles(database, root);
		expect(warn).toHaveBeenCalled();
		expect(await database.rows(sql`SELECT key FROM runtime_value WHERE key='title-filter-files:test'`)).toEqual([]);
	} finally {
		warn.mockRestore();
		vi.mocked(rmdir).mockReset();
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});
