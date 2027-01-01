import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { fromPglite, type PgBoss } from "pg-boss";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../app.ts";
import { connectPostgres, type Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, download, playlist, playlistEntry, video } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { holdTestDatabase, postgresSettingsFromUrl, resetDatabase } from "../../shared/db/testing.ts";
import {
	type BossConnection,
	createBoss,
	createTaskQueue,
	ensureQueues,
	type TaskQueue,
} from "../../shared/jobs/index.ts";
import { readJobs } from "../../shared/jobs/testing.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import type { YtDlp } from "../../shared/ytdlp/index.ts";
import { insertAccount } from "../auth/accounts.ts";
import { deleteChannel } from "../channels/service.ts";
import { createPendingList, type QueueEntry } from "../downloads/pending.ts";
import { claimRunVideos } from "../downloads/runs.ts";
import { PENDING_QUEUE } from "../downloads/service.ts";
import { lockPins, savePlaylist } from "../playlists/service.ts";
import { applyStartupDefaults } from "../settings/index.ts";
import { TASK_JOBS } from "../tasks/index.ts";
import { applyRetention, previewRetention, type RetentionDeps } from "./retention.ts";
import { pinned, reconcileWindow } from "./rolling-window.ts";
import { settingsOf } from "./subscribe.ts";

// Keep videos: the preview counts with the rolling window's rule and the save deletes exactly that count through
// the cleanup's deletion. yt-dlp is the only double; files live in a temporary media folder. Runs on PGlite and, when
// SERVER_TEST_POSTGRES_URL is set (CI), on PostgreSQL 18.

// Filesystem faults a runner cannot be made to produce (root ignores permissions): stat and unlink are the real
// ones unless a test names an error for a path.
type Fault = ((path: string) => Error | undefined) | null;
const faults = vi.hoisted(() => ({ stat: null as Fault, unlink: null as Fault }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const failing = (name: "stat" | "unlink") =>
		(async (path: string, ...rest: unknown[]) => {
			const fault = faults[name]?.(String(path));
			if (fault) throw fault;
			return (real[name] as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
		}) as never;
	return { ...real, stat: failing("stat"), unlink: failing("unlink") };
});
const fault = (code: string, syscall: string, path: string) =>
	Object.assign(new Error(`${code}: ${syscall} '${path}'`), { code, syscall, path });

const postgresUrl = process.env.SERVER_TEST_POSTGRES_URL;
if (process.env.CI && !postgresUrl) throw new Error("SERVER_TEST_POSTGRES_URL must be set in CI");
beforeAll(
	async () => (postgresUrl ? await holdTestDatabase(postgresSettingsFromUrl(postgresUrl)) : undefined),
	600_000,
);

type Backend = { name: string; open(): Promise<{ database: Database; connection: BossConnection }> };
const backends: Backend[] = [
	{
		name: "PGlite",
		async open() {
			const database = await createMigratedPgliteDatabase();
			return { database, connection: { db: fromPglite(database.client), backend: "pglite" } };
		},
	},
];
if (postgresUrl) {
	backends.push({
		name: "PostgreSQL",
		async open() {
			const settings = postgresSettingsFromUrl(postgresUrl);
			const database = connectPostgres(settings);
			await resetDatabase(database);
			await migrateAtStartup(database);
			return { database, connection: { settings } };
		},
	});
}

const CH = `UC${"r".repeat(22)}`;
const TAB = `https://www.youtube.com/channel/${CH}/videos`;
const SHORTS = `https://www.youtube.com/channel/${CH}/shorts`;

describe.each(backends)("Keep videos on $name", (backend) => {
	let database: Database;
	let boss: PgBoss;
	let queue: TaskQueue;
	let mediaDir: string;
	let folder: string;
	let requests: { url: string; items: string | undefined }[];
	let listing: string[] | "fails";
	let shorts: string[] | "fails" | "no_tab";

	const ytdlp: Pick<YtDlp, "listEntries"> = {
		listEntries: async (url, options = {}) => {
			requests.push({ url, items: options.playlistItems });
			const tab = url === SHORTS ? shorts : url === TAB ? listing : "fails";
			if (tab === "no_tab") return { ok: false, failure: { kind: "other", reason: "no_tab", message: "" } };
			if (tab === "fails") {
				return { ok: false, failure: { kind: "download", message: "ERROR: This channel does not exist." } } as never;
			}
			const limit = /^:(\d+):1$/.exec(options.playlistItems ?? "")?.[1];
			const ids = limit ? tab.slice(0, Number(limit)) : tab;
			const entries = ids.map((id) => ({ _type: "url", id, title: id, url: `https://www.youtube.com/watch?v=${id}` }));
			return { ok: true, value: { _type: "playlist" as const, id: url, entries } };
		},
	};

	function deps(): RetentionDeps {
		return { database, ytdlp, mediaDir, enqueue: queue.enqueue, now: () => 1_700_000_000 };
	}

	let users: Map<string, { userId: number; isAdmin: boolean }>;
	function request(user: string, method: string, path: string, body?: unknown) {
		const authenticate: Authenticate = async (c) => users.get(c.req.header("x-user") ?? "") ?? { failure: "missing" };
		const app = createApp({
			build: { version: "local", revision: "unknown" },
			start: "s1",
			authenticate,
			subscriptions: {
				database,
				enqueue: queue.enqueue,
				timeZone: "UTC",
				retention: { ytdlp, mediaDir, now: () => 1_700_000_000 },
			},
		});
		return app.request(path, {
			method,
			headers: { "x-user": user, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	async function json(response: Response, status = 200): Promise<Record<string, unknown>> {
		const text = await response.text();
		expect(response.status, text).toBe(status);
		return JSON.parse(text);
	}

	async function addChannel(fields: { subscribed?: boolean; overrides?: object } = {}) {
		await database.db.insert(channel).values({
			id: CH,
			name: "Example",
			description: "",
			active: true,
			subscribed: fields.subscribed ?? true,
			lastRefresh: 0,
			overrides: fields.overrides ?? {},
			metadata: { channel_tabs: ["videos"] },
			subscriptionSchedule: {},
			checkGeneration: 0,
			checkPolicy: "inherit",
		});
	}

	async function addVideo(id: string, published: string, type = "videos") {
		const mediaUrl = `${folder}/${CH}/${id}.mp4`;
		await database.db.insert(video).values({
			id,
			channelId: CH,
			title: `Title ${id}`,
			description: "",
			published: new Date(published),
			lastRefresh: 0,
			videoType: type,
			active: true,
			duration: 60,
			mediaUrl,
			mediaSize: 1,
			tags: [],
			metadata: {},
			podcast: false,
		});
		await mkdir(join(mediaDir, folder, CH), { recursive: true });
		await writeFile(join(mediaDir, mediaUrl), id);
	}

	async function addDownload(id: string, status: string, metadata: object = {}, type = "videos") {
		await database.db.insert(download).values({
			id,
			channelId: CH,
			title: `Title ${id}`,
			status,
			videoType: type,
			timestamp: 0,
			metadata,
		});
	}

	async function pin(videoId: string, custom = false) {
		await database.db.insert(playlist).values({
			id: "PLsubscribed",
			name: "Subscribed",
			description: "",
			channelId: CH,
			channelName: "Example",
			active: true,
			subscribed: !custom,
			sortOrder: "top",
			playlistType: custom ? "custom" : "regular",
			lastRefresh: 0,
			metadata: {},
		});
		await database.db.insert(playlistEntry).values({ playlistId: "PLsubscribed", videoId, position: 0, title: "t" });
	}

	async function videoIds() {
		return (await database.db.select({ id: video.id }).from(video).orderBy(asc(video.id))).map((row) => row.id);
	}

	async function windowSize() {
		const [row] = await database.db.select({ overrides: channel.overrides }).from(channel).where(eq(channel.id, CH));
		return (row?.overrides as Record<string, unknown> | undefined)?.rolling_window_size ?? null;
	}

	async function ignored() {
		const rows = await database.rows(sql`
			SELECT id, metadata ->> 'ignore_reason' AS reason FROM download WHERE status = 'ignore' ORDER BY id
		`);
		return rows.map((row) => `${String(row.id)}:${String(row.reason)}`);
	}

	const file = (id: string) => existsSync(join(mediaDir, folder, CH, `${id}.mp4`));

	/** Five archived regular videos, newest v5; a short; the tab lists v5..v1 and v2 sits in a subscribed playlist. */
	async function library(fields: { subscribed?: boolean; overrides?: object } = {}) {
		await addChannel(fields);
		for (const [index, id] of ["v1", "v2", "v3", "v4", "v5"].entries()) {
			await addVideo(id, `2026-0${index + 1}-01T00:00:00Z`);
		}
		await addVideo("s1", "2026-01-01T00:00:00Z", "shorts");
		await pin("v2");
		listing = ["v5", "v4", "v3", "v2", "v1"];
	}

	beforeEach(async () => {
		const opened = await backend.open();
		database = opened.database;
		await applyStartupDefaults(database);
		boss = createBoss(opened.connection, { role: "web" });
		await boss.start();
		await ensureQueues(boss, TASK_JOBS.keys());
		queue = createTaskQueue({ database, boss, jobs: TASK_JOBS });
		folder = "channels";
		mediaDir = await mkdtemp(join(tmpdir(), "retention-"));
		requests = [];
		listing = [];
		shorts = "fails";
		users = new Map();
		for (const [name, admin] of [
			["admin", true],
			["viewer", false],
		] as const) {
			const userId = await insertAccount(database.db, {
				username: name,
				isStaff: admin,
				isSuperuser: admin,
				passwordHash: null,
			});
			users.set(name, { userId, isAdmin: admin });
		}
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		faults.stat = null;
		faults.unlink = null;
		await boss.stop({ graceful: false });
		await database.close();
		await rm(mediaDir, { recursive: true, force: true });
	});

	const base = `/api/channel/${CH}/retention/`;
	const preview = async (keepLatest: number | "", status = 200) =>
		json(await request("admin", "GET", `${base}?keep_latest=${keepLatest}`), status);
	const save = async (body: unknown, status = 200) => json(await request("admin", "POST", base, body), status);

	const previewShorts = async (keep: number | "", status = 200) =>
		json(await request("admin", "GET", `${base}?type=shorts&keep_latest=${keep}`), status);

	it.each([false, true])(
		"saves each window independently and keeps running and pinned Shorts (custom %s)",
		async (custom) => {
			await addChannel();
			listing = ["v-new", "v-old"];
			shorts = ["s-new", "s-old"];
			for (const type of ["videos", "shorts"]) {
				for (const suffix of ["new", "old"]) await addVideo(`${type[0]}-${suffix}`, "2026-01-01", type);
				await addDownload(`${type[0]}-queued`, "pending", {}, type);
			}
			await addVideo("pinned", "2026-01-01", "shorts");
			await pin("pinned", custom);
			await database.db
				.insert(playlistEntry)
				.values({ playlistId: "PLsubscribed", videoId: "pin-queued", position: 1, title: "t" });
			for (const id of ["running", "pin-queued"]) await addDownload(id, "pending", {}, "shorts");
			const pending = runtimeQueue(database, PENDING_QUEUE);
			await pending.addList(["running", "s-queued", "v-queued", "pin-queued"]);
			await database.rows(
				sql`INSERT INTO task_run(task_id,name,status,interruptions) VALUES ('run','download_pending','STARTED',0)`,
			);
			await claimRunVideos(database, "run", { autoOnly: false }, { now: 0, resumed: false });
			expect((await pending.getNext())?.value).toBe("running");
			const regular = await preview(1);
			const short = await previewShorts(1);
			for (const counted of [regular, short]) expect(counted).toMatchObject({ delete_count: 1, queued_count: 1 });
			expect(await save({ type: "shorts", keep_latest: 1, confirmation: short.confirmation })).toMatchObject({
				deleted: 1,
				dequeued: 1,
			});
			expect(await pending.getAll()).toEqual(["running", "v-queued", "pin-queued"]);
			expect(await videoIds()).toEqual(["pinned", "s-new", "v-new", "v-old"]);
			expect(await windowSize()).toBeNull();
			expect(await save({ type: "videos", keep_latest: 1, confirmation: regular.confirmation })).toMatchObject({
				deleted: 1,
				dequeued: 1,
			});
			expect(await pending.renew("running")).toBe(true);
			expect(await pending.getAll()).toEqual(["running", "pin-queued"]);
			expect(await database.rows(sql`SELECT video_id FROM task_run_video ORDER BY video_id`)).toEqual([
				{ video_id: "pin-queued" },
				{ video_id: "running" },
			]);
			expect(await videoIds()).toEqual(["pinned", "s-new", "v-new"]);
			expect(await ignored()).toEqual(["s-old:rolling_window", "v-old:rolling_window"]);
			expect(await database.rows(sql`SELECT overrides FROM channel`)).toEqual([
				{ overrides: { rolling_window_size: 1, rolling_window_shorts_size: 1 } },
			]);
		},
	);

	it("saves on a Shorts-only channel and clears only Shorts without listing or queueing", async () => {
		await addChannel({ overrides: { rolling_window_size: 4 } });
		await database.rows(sql`UPDATE channel SET metadata='{"channel_tabs":["shorts"]}'`);
		listing = "fails";
		shorts = ["s"];
		const { confirmation } = await previewShorts(1);
		await save({ type: "shorts", keep_latest: 1, confirmation });
		expect((await previewShorts("")).queue_count).toBe(0);
		await save({ type: "shorts", keep_latest: null });
		expect(await database.rows(sql`SELECT overrides FROM channel`)).toEqual([
			{ overrides: { rolling_window_size: 4 } },
		]);
		expect(await readJobs(database, "extract_download")).toEqual([]);
		expect(requests).toEqual([
			{ url: SHORTS, items: ":1:1" },
			{ url: SHORTS, items: ":1:1" },
		]);
	});

	it("rejects another tab's digest even with identical empty counts and refuses unknown types", async () => {
		await addChannel();
		shorts = ["s"];
		listing = ["v"];
		const regular = await preview(1);
		const short = await previewShorts(1);
		await save({ type: "shorts", keep_latest: 1, confirmation: regular.confirmation }, 409);
		await save({ keep_latest: 1, confirmation: short.confirmation }, 409);
		for (const type of ["streams", "", null, 1]) await save({ type, keep_latest: null }, 400);
		for (const type of ["streams", "", "videos&type=shorts"])
			await json(await request("admin", "GET", `${base}?type=${type}`), 400);
		expect(await database.rows(sql`SELECT overrides FROM channel`)).toEqual([{ overrides: {} }]);
	});

	it.each(["yt_series_PLabc", "ard.example"])("refuses Shorts on %s", async (id) => {
		await addChannel();
		await database.rows(sql`UPDATE channel SET id=${id}`);
		const path = `/api/channel/${id}/retention/`;
		await json(
			await request("admin", "POST", `/api/channel/${id}/`, {
				channel_overwrites: { rolling_window_shorts_size: null },
			}),
		);
		expect(await database.rows(sql`SELECT overrides FROM channel`)).toEqual([{ overrides: {} }]);
		expect((await json(await request("admin", "GET", `${path}?type=shorts`), 400)).error).toMatch(/Shorts/);
		expect(
			(await json(await request("admin", "POST", path, { type: "shorts", keep_latest: null }), 400)).error,
		).toMatch(/Shorts/);
		expect(requests).toEqual([]);
	});

	it("refuses a failed or invalid Shorts listing and an archive change without touching the queue", async () => {
		await library();
		shorts = ["s2"];
		const { confirmation } = await previewShorts(1);
		await addDownload("waiting", "pending", {}, "shorts");
		for (const broken of ["fails", "no_tab", [""]] as const) {
			shorts = typeof broken === "string" ? broken : [...broken];
			expect((await save({ type: "shorts", keep_latest: 1, confirmation }, 502)).error).toMatch(/Shorts/);
		}
		shorts = ["s2"];
		await addVideo("late", "2025-01-01", "shorts");
		expect((await save({ type: "shorts", keep_latest: 1, confirmation }, 409)).error).toMatch(/Shorts/);
		expect(file("s1") && file("late")).toBe(true);
		expect(await database.rows(sql`SELECT id FROM download`)).toEqual([{ id: "waiting" }]);
		expect(await database.rows(sql`SELECT overrides FROM channel`)).toEqual([{ overrides: {} }]);
	});

	it("rechecks the global Shorts switch under the lock after a successful listing", async () => {
		await library();
		shorts = ["s2"];
		const { confirmation } = await previewShorts(1);
		const changed = {
			...deps(),
			ytdlp: {
				listEntries: async (url: string) => {
					const entries = await ytdlp.listEntries(url);
					await database.rows(
						sql`UPDATE app_settings SET sections=jsonb_set(sections,'{subscriptions,shorts_channel_size}','0')`,
					);
					return entries;
				},
			},
		};
		await expect(applyRetention(changed, CH, 1, confirmation as string, "shorts")).rejects.toMatchObject({
			status: 409,
		});
		expect(file("s1")).toBe(true);
		expect(await ignored()).toEqual([]);
	});

	it.each(["global", "channel", "unsubscribed"])(
		"stores the size but leaves Shorts alone when disabled (%s)",
		async (disabled) => {
			await library({
				subscribed: disabled !== "unsubscribed",
				overrides: disabled === "channel" ? { subscriptions_shorts_channel_size: 0 } : {},
			});
			if (disabled === "global")
				await database.rows(
					sql`UPDATE app_settings SET sections=jsonb_set(sections,'{subscriptions,shorts_channel_size}','0')`,
				);
			await addDownload("waiting", "pending", {}, "shorts");
			const counted = await previewShorts(1);
			expect(counted).toMatchObject({ delete_count: 0, queued_count: 0 });
			await save({ type: "shorts", keep_latest: 1, confirmation: counted.confirmation });
			await reconcileWindow(deps(), CH, await settingsOf(database), undefined, undefined, "shorts");
			expect(requests).toEqual([]);
			expect(file("s1")).toBe(true);
			expect(await database.rows(sql`SELECT id FROM download`)).toEqual([{ id: "waiting" }]);
			expect(await database.rows(sql`SELECT overrides->'rolling_window_shorts_size' AS n FROM channel`)).toEqual([
				{ n: 1 },
			]);
		},
	);

	it.each(["cleanup", "save"])(
		"rechecks a Short reclassified between planning and deletion during %s",
		async (mode) => {
			await addChannel({ overrides: { rolling_window_shorts_size: 2 } });
			shorts = ["latest"];
			for (const id of ["first", "second", "third"]) await addVideo(id, "2026-01-01", "shorts");
			// The first deletion runs after the plan and recount, before the next candidate is touched.
			await database.rows(sql`
				CREATE OR REPLACE FUNCTION reclassify_short() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN UPDATE video SET video_type = 'videos' WHERE id = 'second'; RETURN OLD; END $$
			`);
			await database.rows(sql`
				CREATE TRIGGER reclassify_short AFTER DELETE ON video FOR EACH ROW WHEN (OLD.id = 'first')
				EXECUTE FUNCTION reclassify_short()
			`);
			if (mode === "cleanup") {
				await reconcileWindow(deps(), CH, await settingsOf(database), undefined, undefined, "shorts");
				expect(await database.rows(sql`SELECT id, video_type FROM video`)).toEqual([
					{ id: "second", video_type: "videos" },
				]);
				expect(await ignored()).toEqual(["first:rolling_window", "third:rolling_window"]);
				expect([file("first"), file("second"), file("third")]).toEqual([false, true, false]);
			} else {
				const { confirmation } = await previewShorts(1);
				await save({ type: "shorts", keep_latest: 1, confirmation }, 409);
				expect(await database.rows(sql`SELECT overrides FROM channel`)).toEqual([
					{ overrides: { rolling_window_shorts_size: 2 } },
				]);
				expect(await videoIds()).toEqual(["first", "second", "third"]);
				expect(await ignored()).toEqual([]);
				expect([file("first"), file("second"), file("third")]).toEqual([true, true, true]);
			}
		},
	);

	it.skipIf(backend.name !== "PostgreSQL")("allows channel deletion beside a cleanup", async () => {
		await addChannel({ overrides: { rolling_window_shorts_size: 1 } });
		shorts = ["latest"];
		for (const id of ["old", "latest"]) await addVideo(id, "2026-01-01", "shorts");
		let deleting: Promise<boolean> | undefined;
		const cleanup: Database = {
			...database,
			transaction: (work) =>
				database.transaction(async (tx) => {
					// Hold the channel until its deletion has deleted the videos and waits for the channel.
					await lockPins(tx.db);
					await tx.rows(sql`SELECT id FROM channel WHERE id = ${CH} FOR UPDATE`);
					deleting = deleteChannel(database, mediaDir, CH);
					await vi.waitFor(async () =>
						expect(
							await tx.rows(
								sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
							),
						).not.toHaveLength(0),
					);
					return work(tx);
				}),
		};
		await reconcileWindow(
			{ ...deps(), database: cleanup },
			CH,
			await settingsOf(database),
			undefined,
			undefined,
			"shorts",
		);
		expect(await deleting).toBe(true);
		expect(await videoIds()).toEqual([]);
		expect(await ignored()).toEqual([]);
	});

	it.skipIf(backend.name !== "PostgreSQL")(
		"recounts Shorts after waiting on the channel row and refuses a late archive entry",
		async () => {
			await library();
			shorts = ["s2"];
			const counted = await previewShorts(1);
			let saving!: ReturnType<typeof applyRetention>;
			await database.transaction(async (tx) => {
				await tx.rows(sql`SELECT id FROM channel WHERE id=${CH} FOR UPDATE`);
				saving = applyRetention(deps(), CH, 1, counted.confirmation as string, "shorts");
				const settled = vi.fn();
				saving.then(settled, settled);
				await vi.waitFor(async () =>
					expect(
						await tx.rows(
							sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
						),
					).not.toHaveLength(0),
				);
				await tx.rows(sql`INSERT INTO video(id,title,channel_id,last_refresh,video_type,active,duration,media_url,media_size,tags,metadata,podcast)
				VALUES ('late','Late',${CH},0,'shorts',true,1,'late.mp4',1,'[]','{}',false)`);
				expect(settled).not.toHaveBeenCalled();
			});
			await expect(saving).rejects.toMatchObject({ status: 409 });
			expect(await videoIds()).toContain("late");
			expect(file("s1")).toBe(true);
		},
	);

	it("counts the media files outside the window that no subscribed playlist keeps", async () => {
		await library();
		const counted = await preview(2);
		expect(counted).toEqual({
			keep_latest: 2,
			delete_count: 2,
			missing_count: 0,
			confirmation: expect.stringMatching(/^[0-9a-f]{64}$/),
			queued_count: 0,
			queue_count: null,
		});
		expect(requests).toEqual([{ url: TAB, items: ":2:1" }]);
		// The preview saves and deletes nothing.
		expect(await windowSize()).toBeNull();
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
	});

	it.each(["channels", "series", "films"])("keeps the latest and deletes confirmed files in %s", async (kind) => {
		folder = kind;
		await library();
		const { confirmation } = await preview(2);
		expect(await save({ keep_latest: 2, confirmation })).toEqual({
			keep_latest: 2,
			deleted: 2,
			removed: 2,
			failed: 0,
			dequeued: 0,
		});
		expect(await windowSize()).toBe(2);
		expect(await videoIds()).toEqual(["s1", "v2", "v4", "v5"]);
		expect([file("v1"), file("v3"), file("v2"), file("s1"), file("v5")]).toEqual([false, false, true, true, true]);
		expect(await ignored()).toEqual(["v1:rolling_window", "v3:rolling_window"]);
	});

	it("agrees with the rolling-window cleanup on the same library", async () => {
		await library();
		const { delete_count } = (await previewRetention(deps(), CH, 3)) as { delete_count: number };
		await database.rows(sql`UPDATE channel SET overrides = '{"rolling_window_size": 3}'::jsonb WHERE id = ${CH}`);
		await reconcileWindow({ database, ytdlp, mediaDir }, CH, await settingsOf(database));
		const after = await videoIds();
		expect(6 - after.length).toBe(delete_count);
		expect(after).toEqual(["s1", "v2", "v3", "v4", "v5"]);
	});

	it("refuses a save whose confirmed videos changed in number and changes nothing", async () => {
		await library();
		const { confirmation } = await preview(2);
		// An older upload arrives between the confirmation and the save.
		await addVideo("v0", "2025-12-01T00:00:00Z");
		listing = ["v5", "v4", "v3", "v2", "v1", "v0"];
		const refused = await save({ keep_latest: 2, confirmation }, 409);
		expect(refused.error).toMatch(/changed since they were counted\. Nothing was saved or deleted/);
		expect(await windowSize()).toBeNull();
		expect(await videoIds()).toEqual(["s1", "v0", "v1", "v2", "v3", "v4", "v5"]);
		expect(file("v1")).toBe(true);
		expect(await ignored()).toEqual([]);
	});

	it("refuses a save whose confirmed videos were swapped for as many others", async () => {
		await library();
		const counted = await preview(2);
		expect(counted.delete_count).toBe(2);
		// v3 joins the subscribed playlist and v2 leaves it: still two deletions, but not the confirmed ones.
		await database.rows(sql`UPDATE playlist_entry SET video_id = 'v3' WHERE video_id = 'v2'`);
		expect((await preview(2)).delete_count).toBe(2);
		await save({ keep_latest: 2, confirmation: counted.confirmation }, 409);
		expect(await windowSize()).toBeNull();
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
		expect(file("v2")).toBe(true);
	});

	it("counts files, not rows, and reports a video whose file is already missing apart", async () => {
		await library();
		await rm(join(mediaDir, folder, CH, "v1.mp4"));
		const counted = await preview(2);
		expect([counted.delete_count, counted.missing_count]).toEqual([1, 1]);
		expect(await save({ keep_latest: 2, confirmation: counted.confirmation })).toEqual({
			keep_latest: 2,
			deleted: 1,
			removed: 2,
			dequeued: 0,
			failed: 0,
		});
		expect(await videoIds()).toEqual(["s1", "v2", "v4", "v5"]);
	});

	it("refuses a save when a missing file came back since the preview, and deletes nothing", async () => {
		await library();
		await rm(join(mediaDir, folder, CH, "v1.mp4"));
		const counted = await preview(2);
		expect([counted.delete_count, counted.missing_count]).toEqual([1, 1]);
		// The file is restored: the same videos, but one more file than confirmed.
		await writeFile(join(mediaDir, folder, CH, "v1.mp4"), "media");
		await save({ keep_latest: 2, confirmation: counted.confirmation }, 409);
		expect(await windowSize()).toBeNull();
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
		expect([file("v1"), file("v3")]).toEqual([true, true]);
		expect(await ignored()).toEqual([]);
	});

	it("keeps every file when the database fails on the second video", async () => {
		await library();
		await addDownload("waiting", "pending");
		const pending = runtimeQueue(database, PENDING_QUEUE);
		await pending.add("waiting");
		const counted = (await previewRetention(deps(), CH, 2)) as { confirmation: string };
		// v3 goes first (newest first), then v1 fails.
		await database.rows(sql`
			CREATE OR REPLACE FUNCTION refuse_v1() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'refused'; END $$
		`);
		await database.rows(sql`
			CREATE TRIGGER refuse_v1 BEFORE DELETE ON video FOR EACH ROW WHEN (OLD.id = 'v1') EXECUTE FUNCTION refuse_v1()
		`);
		await expect(applyRetention(deps(), CH, 2, counted.confirmation)).rejects.toThrow(
			/Failed query: delete from "video"/,
		);
		expect(await windowSize()).toBeNull();
		expect(await pending.getAll()).toEqual(["waiting"]);
		expect(await database.rows(sql`SELECT id FROM download`)).toEqual([{ id: "waiting" }]);
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
		expect([file("v1"), file("v3")]).toEqual([true, true]);
		expect(await ignored()).toEqual([]);
	});

	it("commits the rows before unlinking and leaves a logged orphan when the second unlink fails", async () => {
		await library();
		// v3 is unlinked first, then v1 fails.
		faults.unlink = (path) => (path.endsWith("v1.mp4") ? fault("EACCES", "unlink", path) : undefined);
		const counted = (await previewRetention(deps(), CH, 2)) as { confirmation: string };
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await applyRetention(deps(), CH, 2, counted.confirmation)).toEqual({
			keep_latest: 2,
			deleted: 1,
			removed: 2,
			dequeued: 0,
			failed: 1,
		});
		expect(await windowSize()).toBe(2);
		expect(await videoIds()).toEqual(["s1", "v2", "v4", "v5"]);
		expect(await ignored()).toEqual(["v1:rolling_window", "v3:rolling_window"]);
		expect(file("v3")).toBe(false);
		expect(existsSync(join(mediaDir, folder, CH, "v1.mp4"))).toBe(true);
		expect(errors.mock.calls.flat().join(" ")).toMatch(/orphan file.*v1\.mp4/);
	});

	it("never unlinks a file that appeared after the recount found it missing", async () => {
		await library();
		await rm(join(mediaDir, folder, CH, "v1.mp4"));
		const counted = (await previewRetention(deps(), CH, 2)) as { delete_count: number; confirmation: string };
		expect(counted.delete_count).toBe(1);
		// A download or restore lands after the locked recount: the clock is read while the rows are deleted.
		const now = () => {
			writeFileSync(join(mediaDir, folder, CH, "v1.mp4"), "restored");
			return 1_700_000_000;
		};
		expect(await applyRetention({ ...deps(), now }, CH, 2, counted.confirmation)).toEqual({
			keep_latest: 2,
			deleted: 1,
			removed: 2,
			dequeued: 0,
			failed: 0,
		});
		expect(await videoIds()).toEqual(["s1", "v2", "v4", "v5"]);
		expect([file("v1"), file("v3")]).toEqual([true, false]);
	});

	it("refuses the preview and the save when a media file cannot be checked, and changes nothing", async () => {
		await library();
		const counted = await preview(2);
		faults.stat = (path) => (path.endsWith("v1.mp4") ? fault("EACCES", "stat", path) : undefined);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const message = /media file of video v1 \(EACCES\)\. Nothing was saved or deleted\./;
		expect((await preview(2, 500)).error).toMatch(message);
		expect((await save({ keep_latest: 2, confirmation: counted.confirmation }, 500)).error).toMatch(message);
		expect(await windowSize()).toBeNull();
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
		expect([file("v1"), file("v3")]).toEqual([true, true]);
		expect(await ignored()).toEqual([]);
		expect(errors.mock.calls.flat().join(" ")).toMatch(/v1\.mp4/);
	});

	it("counts a media file below a path that is no folder as missing", async () => {
		await library();
		await writeFile(join(mediaDir, "blocker"), "a file");
		await database.db.update(video).set({ mediaUrl: "blocker/v1.mp4" }).where(eq(video.id, "v1"));
		const counted = await preview(2);
		expect([counted.delete_count, counted.missing_count]).toEqual([1, 1]);
		expect(await save({ keep_latest: 2, confirmation: counted.confirmation })).toMatchObject({
			removed: 2,
			failed: 0,
			dequeued: 0,
		});
		expect(existsSync(join(mediaDir, "blocker"))).toBe(true);
	});

	it.each([{ subscribed: false }, { overrides: { subscriptions_channel_size: 0 } }])(
		"leaves downloads alone when disabled by %j",
		async (fields) => {
			await library(fields);
			await addDownload("older", "pending");
			const counted = await preview(1);
			expect(counted).toMatchObject({ keep_latest: 1, delete_count: 0, missing_count: 0, queued_count: 0 });
			expect(requests).toEqual([]);
			await save({ keep_latest: 1, confirmation: "0".repeat(64) }, 409);
			expect(await save({ keep_latest: 1, confirmation: counted.confirmation })).toEqual({
				keep_latest: 1,
				deleted: 0,
				removed: 0,
				dequeued: 0,
				failed: 0,
			});
			expect(await windowSize()).toBe(1);
			expect((await videoIds()).length).toBe(6);
			expect(await database.rows(sql`SELECT id FROM download`)).toEqual([{ id: "older" }]);
		},
	);

	it("recounts the queue independently of the archive and keeps pinned and leased downloads", async () => {
		await library();
		const pending = runtimeQueue(database, PENDING_QUEUE);
		const ids = ["running", "new", "pinned", "manual", "failed", "short", "live"];
		listing = ["new", "v5", "manual", "failed", "late"];
		for (const id of ids) await addDownload(id, "pending", id === "failed" ? { message: "offline" } : {});
		await database.rows(sql`UPDATE download SET video_type = 'shorts' WHERE id = 'short'`);
		await database.rows(sql`UPDATE download SET video_type = 'streams' WHERE id = 'live'`);
		await addDownload("ignored", "ignore", { ignore_reason: "title_filter" });
		await database.db
			.insert(playlistEntry)
			.values({ playlistId: "PLsubscribed", videoId: "pinned", position: 1, title: "t" });
		await pending.addList(ids);
		await database.rows(
			sql`INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('run', 'download_pending', 'STARTED', 0)`,
		);
		await claimRunVideos(database, "run", { autoOnly: false }, { now: 0, resumed: false });
		expect((await pending.getNext())?.value).toBe("running");
		const counted = await preview(2);
		expect(counted).toMatchObject({ delete_count: 3, queued_count: 2 });
		await addDownload("late", "pending");
		await pending.add("late");
		expect(await save({ keep_latest: 2, confirmation: counted.confirmation })).toMatchObject({
			deleted: 3,
			dequeued: 3,
		});
		expect(await pending.renew("running")).toBe(true);
		const kept = ["running", "new", "pinned", "short", "live"];
		expect(await pending.getAll()).toEqual(kept);
		expect(await database.rows(sql`SELECT id FROM download WHERE status = 'pending' ORDER BY id`)).toEqual(
			kept.sort().map((id) => ({ id })),
		);
		expect(
			await database.rows(sql`SELECT video_id FROM task_run_video WHERE task_id = 'run' ORDER BY video_id`),
		).toEqual(kept.map((video_id) => ({ video_id })));
		expect(await ignored()).toEqual([
			"ignored:title_filter",
			"v1:rolling_window",
			"v3:rolling_window",
			"v4:rolling_window",
		]);
		expect((await preview("")).queue_count).toBe(3);
		await save({ keep_latest: null });
		const [job] = await readJobs(database, "extract_download");
		if (!job) throw new Error("Missing Keep Everything job");
		const urls = (job.data as { data: { youtube_ids: QueueEntry[] } }).data.youtube_ids;
		const reader = createPendingList(
			{
				database,
				ytdlp: {
					...ytdlp,
					extractInfo: async () => {
						throw new Error("Unexpected extraction");
					},
				},
				channel: async () => ({ channel_id: CH, channel_name: "Example" }),
				settings: async () => ({
					sleepInterval: null,
					sizes: { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 },
				}),
				playlist: async () => null,
				isShorts: async () => false,
				videoThumb: async () => {},
				timeZone: "UTC",
			},
			{ flat: true },
		);
		expect(await reader.parseUrlList(urls)).toBe(3);
		expect((await pending.getAll()).slice(-3)).toEqual(["manual", "failed", "late"]);
	});

	it("saves a window without removals when the Videos tab is empty", async () => {
		await library();
		await addDownload("q1", "pending");
		const pending = runtimeQueue(database, PENDING_QUEUE);
		await pending.add("q1");
		listing = [];
		const counted = await preview(2);
		expect(counted).toMatchObject({ delete_count: 0, missing_count: 0, queued_count: 0 });
		expect(await save({ keep_latest: 2, confirmation: counted.confirmation })).toMatchObject({
			deleted: 0,
			removed: 0,
			dequeued: 0,
		});
		expect(await windowSize()).toBe(2);
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
		expect(await ignored()).toEqual([]);
		expect(await database.rows(sql`SELECT id FROM download`)).toEqual([{ id: "q1" }]);
		expect(await pending.getAll()).toEqual(["q1"]);
	});

	it.each(["fails", "invalid"])("leaves the archive and queue alone when the listing is %s", async (kind) => {
		await library();
		const { confirmation } = await preview(2);
		await addDownload("q1", "pending");
		listing = kind === "fails" ? "fails" : ["v5", ""];
		await preview(2, 502);
		const failed = await save({ keep_latest: 2, confirmation }, 502);
		expect(failed.error).toMatch(/Could not list the channel's videos on YouTube .*Nothing was saved\./);
		expect(await windowSize()).toBeNull();
		expect((await videoIds()).length).toBe(6);
		expect(await database.rows(sql`SELECT id FROM download`)).toEqual([{ id: "q1" }]);
	});

	it("still refuses a series with pending episodes", async () => {
		const owner = "yt_series_PLabc";
		await addChannel();
		await database.rows(sql`UPDATE channel SET id = ${owner}, kind = 'series' WHERE id = ${CH}`);
		await addDownload("episode", "pending");
		await database.rows(sql`UPDATE download SET channel_id = ${owner}`);
		const series = {
			...deps(),
			ytdlp: {
				listEntries: async () => ({
					ok: true as const,
					value: {
						_type: "playlist" as const,
						id: "PLabc",
						entries: [{ id: "abcdefghijk", url: "https://example.com" }],
					},
				}),
			},
		};
		await expect(previewRetention(series, owner, 1)).rejects.toMatchObject({ status: 409 });
		await expect(applyRetention(series, owner, 1, null)).rejects.toMatchObject({
			status: 409,
			message: expect.stringMatching(/still queued/),
		});
	});

	it("counts the missing videos Keep everything queues, then clears the window and queues them", async () => {
		await library({ overrides: { rolling_window_size: 5 } });
		listing = ["n1", "v5", "n2", "ig", "pd", "v4"];
		await addDownload("ig", "ignore", { ignore_reason: "rolling_window" });
		await addDownload("pd", "pending");
		expect(await preview("")).toEqual({
			keep_latest: null,
			delete_count: 0,
			missing_count: 0,
			confirmation: null,
			queued_count: 0,
			queue_count: 2,
		});
		expect(requests).toEqual([{ url: TAB, items: undefined }]);
		expect(await save({ keep_latest: null })).toEqual({
			keep_latest: null,
			deleted: 0,
			removed: 0,
			failed: 0,
			dequeued: 0,
		});
		expect(await windowSize()).toBeNull();
		const jobs = (await readJobs(database, "extract_download")).map(
			(job) => (job.data as { data: Record<string, unknown> }).data,
		);
		expect(jobs).toEqual([
			{ youtube_ids: [{ type: "channel", url: CH, vid_type: "videos", limit: null }], auto_start: false },
		]);
		expect((await videoIds()).length).toBe(6);
	});

	it("binds a listing beyond PostgreSQL's 65,535 parameters as one value", async () => {
		await library();
		const many = Array.from({ length: 70_000 }, (_, index) => `n${index}`);
		listing = [...many, "v5", "v4"];
		expect((await preview("")).queue_count).toBe(70_000);
		expect(await pinned(database, new Set([...many, "v2"]))).toEqual(new Set(["v2"]));
	});

	it("validates the request and answers only administrators", async () => {
		await library();
		for (const query of ["0", "-1", "1.5", "abc", "2147483648"]) {
			await json(await request("admin", "GET", `${base}?keep_latest=${query}`), 400);
		}
		for (const body of [
			{ keep_latest: 2 },
			{ keep_latest: 0, confirmation: "x" },
			{ confirmation: "x" },
			[],
			{ keep_latest: 2, confirmation: 5 },
			{ keep_latest: 2, delete_count: 2 },
		]) {
			await save(body, 400);
		}
		await save({ keep_latest: null, extra: 1 }, 400);
		expect((await request("viewer", "GET", `${base}?keep_latest=2`)).status).toBe(403);
		expect((await request("viewer", "POST", base, { keep_latest: null })).status).toBe(403);
		await json(await request("admin", "GET", "/api/channel/UCunknown/retention/?keep_latest=2"), 404);
		await json(
			await request("admin", "POST", "/api/channel/UCunknown/retention/", { keep_latest: 2, confirmation: "x" }),
			404,
		);
		expect((await request("admin", "DELETE", base)).status).toBe(405);
		expect(requests).toEqual([]);
		expect(await windowSize()).toBeNull();
	});

	it.skipIf(backend.name !== "PostgreSQL").each([
		["worker", "videos"],
		["run", "videos"],
		["worker", "shorts"],
		["run", "shorts"],
	] as const)("respects a concurrent %s claim during a %s window save", async (claim, type) => {
		await addChannel();
		listing = ["new"];
		shorts = ["new"];
		await addDownload("old", "pending", {}, type);
		await addDownload("new", "pending", {}, type);
		const pending = runtimeQueue(database, PENDING_QUEUE);
		await pending.addList(["old", "new"]);
		await database.rows(sql`
				INSERT INTO task_run (task_id, name, status, interruptions) VALUES ('run', 'download_pending', 'STARTED', 0)
			`);
		const counted = await previewRetention(deps(), CH, 1, type);
		expect(counted?.queued_count).toBe(1);
		let saving!: ReturnType<typeof applyRetention>;
		let claiming: Promise<void> | undefined;
		await database.transaction(async (tx) => {
			// Stop the save after it locked the download and saw an unclaimed queue entry.
			await tx.rows(sql`
					SELECT 1 FROM runtime_queue_entry WHERE queue = ${PENDING_QUEUE} AND value = 'old' FOR UPDATE
				`);
			saving = applyRetention(deps(), CH, 1, counted?.confirmation ?? null, type);
			const waiting = async (blocker: number | null) => {
				const [row] = await tx.rows(sql`
						SELECT pid FROM pg_locks WHERE NOT granted
							AND coalesce(${blocker}::int, pg_backend_pid()) = ANY(pg_blocking_pids(pid))
					`);
				expect(row).toBeDefined();
				return Number(row?.pid);
			};
			const saver = await vi.waitFor(() => waiting(null));
			if (claim === "worker") {
				expect((await runtimeQueue(tx, PENDING_QUEUE).getNext())?.value).toBe("old");
			} else {
				claiming = claimRunVideos(database, "run", { autoOnly: false }, { now: 0, resumed: false });
				await vi.waitFor(() => waiting(saver));
			}
		});
		const result = await saving;
		await claiming;
		if (claim === "worker") {
			expect(result?.dequeued).toBe(0);
			expect(await pending.getAll()).toEqual(["old", "new"]);
			expect((await pending.getNext())?.value).toBe("new");
		} else {
			expect(result?.dequeued).toBe(1);
			expect(await pending.getAll()).toEqual(["new"]);
			expect(await database.rows(sql`SELECT video_id FROM task_run_video`)).toEqual([{ video_id: "new" }]);
		}
	});

	// Two connections: the save holds the channel's row lock while the cleanup, which read the old window before,
	// waits for it; under the lock the cleanup sees Keep everything and deletes nothing.
	it.skipIf(backend.name !== "PostgreSQL").each([
		["its own lookup", undefined],
		["reused entries", { entries: [{ id: "v5" }, { id: "v4" }], fetchedLimit: 2 }],
	] as const)("a cleanup with %s waits for a save of Keep everything and then deletes nothing", async (_, fetched) => {
		await library({ overrides: { rolling_window_size: 2 } });
		const other = connectPostgres(postgresSettingsFromUrl(postgresUrl as string));
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.join(" "));
		});
		let locked!: () => void;
		let release!: () => void;
		const lockTaken = new Promise<void>((resolve) => {
			locked = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		try {
			const admin = other.transaction(async (tx) => {
				await tx.rows(sql`SELECT 1 FROM channel WHERE id = ${CH} FOR UPDATE`);
				await tx.rows(sql`UPDATE channel SET overrides = overrides - 'rolling_window_size' WHERE id = ${CH}`);
				locked();
				await held;
			});
			await lockTaken;
			const cleanup = reconcileWindow(
				{ database, ytdlp, mediaDir },
				CH,
				await settingsOf(database),
				undefined,
				fetched as never,
			);
			// The cleanup read the old window and now waits on the row lock.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
			release();
			await admin;
			await cleanup;
		} finally {
			release();
			await other.close();
		}
		expect(lines.filter((line) => line.includes("rolling window"))).toContain(
			`${CH}: rolling window skipped, retention policy changed`,
		);
		expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
		expect([file("v1"), file("v3")]).toEqual([true, true]);
	});

	// Two connections: a playlist subscribed in another transaction holds the pin lock; the save waits for it and
	// then sees the new pin, so the video it keeps survives and the save is refused as changed.
	it.skipIf(backend.name !== "PostgreSQL")(
		"a save waits for a playlist subscribed meanwhile and keeps the video it pins",
		async () => {
			await library();
			const counted = (await previewRetention(deps(), CH, 2)) as { confirmation: string; delete_count: number };
			expect(counted.delete_count).toBe(2);
			const other = connectPostgres(postgresSettingsFromUrl(postgresUrl as string));
			let locked!: () => void;
			let release!: () => void;
			const lockTaken = new Promise<void>((resolve) => {
				locked = resolve;
			});
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			try {
				const subscribing = other.transaction(async ({ db }) => {
					await savePlaylist(db, {
						id: "PLlater",
						name: "Later",
						description: "",
						channelId: CH,
						channelName: "Example",
						active: true,
						subscribed: true,
						sortOrder: "top",
						type: "regular",
						lastRefresh: 0,
						entries: [{ youtube_id: "v1", title: "t", uploader: null, idx: 0, downloaded: true }],
						extra: {},
					});
					locked();
					await held;
				});
				await lockTaken;
				const saving = applyRetention(deps(), CH, 2, counted.confirmation);
				const settled = vi.fn();
				saving.then(settled, settled);
				await new Promise((resolve) => setTimeout(resolve, 300));
				expect(settled).not.toHaveBeenCalled();
				release();
				await subscribing;
				await expect(saving).rejects.toThrow(/changed since they were counted/);
			} finally {
				release();
				await other.close();
			}
			expect(await videoIds()).toEqual(["s1", "v1", "v2", "v3", "v4", "v5"]);
			expect(file("v1")).toBe(true);
			expect((await previewRetention(deps(), CH, 2))?.delete_count).toBe(1);
		},
	);
});
