import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createMigratedPgliteDatabase } from "../../shared/db/pglite.ts";
import {
	channel,
	channelFollow,
	download,
	playlist,
	playlistEntry,
	video,
	videoWatch,
} from "../../shared/db/schema/index.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { insertAccount } from "../auth/accounts.ts";
import { downloadHistory } from "./service.ts";

// Ported from django:stats/tests: the statistics answers and their follow scoping (common/src/visibility.py).

const CH_A = `UC${"a".repeat(22)}`;
const CH_B = `UC${"b".repeat(22)}`;

type Harness = {
	database: Database;
	users: Map<string, { id: number; isAdmin: boolean }>;
	as(name: string | null, path: string, init?: RequestInit): Promise<Response>;
};

async function addChannel(
	database: Database,
	id: string,
	name: string,
	flags: { active: boolean; subscribed: boolean },
) {
	await database.db.insert(channel).values({
		id,
		name,
		description: "",
		...flags,
		lastRefresh: 0,
		overrides: {},
		metadata: {},
		subscriptionSchedule: {},
		checkGeneration: 0,
		checkPolicy: "inherit",
	});
}

async function addVideo(
	database: Database,
	id: string,
	channelId: string,
	values: { type: string; duration: number; size: number; active?: boolean; downloadedAt?: Date },
) {
	await database.db.insert(video).values({
		id,
		channelId,
		title: id,
		lastRefresh: 0,
		videoType: values.type,
		active: values.active ?? true,
		duration: values.duration,
		mediaUrl: `${channelId}/${id}.mp4`,
		mediaSize: values.size,
		downloadedAt: values.downloadedAt ?? null,
		tags: [],
		metadata: {},
		podcast: false,
	});
}

async function createHarness(): Promise<Harness> {
	const database = await createMigratedPgliteDatabase();
	const users = new Map<string, { id: number; isAdmin: boolean }>();
	const authenticate: Authenticate = async (c) => {
		const name = c.req.header("x-user");
		const user = name === undefined ? undefined : users.get(name);
		return user ? { userId: user.id, isAdmin: user.isAdmin } : { failure: "missing" };
	};
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		stats: { database },
	});
	const { db } = database;

	await addChannel(database, CH_A, "Alpha", { active: true, subscribed: true });
	await addChannel(database, CH_B, "Bravo", { active: false, subscribed: false });
	await addVideo(database, "a1", CH_A, { type: "videos", duration: 100.9, size: 1000 });
	await addVideo(database, "a2", CH_A, { type: "shorts", duration: 30, size: 200 });
	await addVideo(database, "a3", CH_A, { type: "videos", duration: 60, size: 300, active: false });
	await addVideo(database, "b1", CH_B, { type: "streams", duration: 3725, size: 5000 });

	for (const [id, owner, active, subscribed, entries] of [
		["PLa", CH_A, true, true, ["a1"]],
		["PLb", CH_B, true, false, ["b1"]],
		// ownerless: visible to whoever follows the channel of one of its videos
		["PLcustomB", "", false, false, ["b1", "gone"]],
	] as const) {
		await db.insert(playlist).values({
			id,
			name: id,
			channelId: owner,
			channelName: "",
			active,
			subscribed,
			sortOrder: "top",
			playlistType: owner ? "regular" : "custom",
			lastRefresh: 0,
			metadata: {},
		});
		for (const [position, videoId] of entries.entries()) {
			await db.insert(playlistEntry).values({ playlistId: id, videoId, position, title: "" });
		}
	}

	for (const [id, channelId, status, videoType] of [
		["qa1", CH_A, "pending", "videos"],
		["qa2", CH_A, "ignore", "videos"],
		["qb1", CH_B, "pending", "shorts"],
		["qb2", CH_B, "pending", "streams"],
		["qz1", `UC${"z".repeat(22)}`, "pending", "videos"],
	] as const) {
		await db.insert(download).values({ id, channelId, title: "", status, videoType, timestamp: 0, metadata: {} });
	}

	for (const [name, admin, follows] of [
		["viewer", false, [CH_A]],
		["boss", true, [CH_B]],
		["nobody", false, []],
	] as const) {
		const id = await insertAccount(db, { username: name, passwordHash: null, isStaff: admin, isSuperuser: admin });
		users.set(name, { id, isAdmin: admin });
		for (const channelId of follows)
			await db.insert(channelFollow).values({ userId: id, channelId, createdAt: new Date() });
	}
	await db.insert(videoWatch).values({ userId: users.get("viewer")?.id ?? 0, videoId: "a2", watchedAt: 0 });

	return {
		database,
		users,
		as: async (name, path, init = {}) =>
			app.request(path, { ...init, headers: { ...(name === null ? {} : { "x-user": name }), ...init.headers } }),
	};
}

async function get(h: Harness, name: string, path: string): Promise<unknown> {
	const response = await h.as(name, path);
	expect(response.status).toBe(200);
	return response.json();
}

const NONE = { doc_count: 0, media_size: 0, duration: 0, duration_str: "NA" };

describe("statistics", () => {
	let h: Harness;

	beforeEach(async () => {
		h = await createHarness();
	});

	afterEach(async () => {
		await h.database.close();
	});

	it("needs a signed-in account and answers only GET", async () => {
		const anonymous = await h.as(null, "/api/stats/video/");
		expect(anonymous.status).toBe(403);
		expect(await anonymous.json()).toEqual({ detail: "Authentication credentials were not provided." });
		const post = await h.as("viewer", "/api/stats/watch/", { method: "POST" });
		expect(post.status).toBe(405);
		expect(post.headers.get("Allow")).toBe("GET, HEAD, OPTIONS");
		expect(await post.json()).toEqual({ detail: 'Method "POST" not allowed.' });
	});

	it("counts the videos of followed channels by type and active state, durations truncated", async () => {
		expect(await get(h, "viewer", "/api/stats/video/")).toEqual({
			doc_count: 3,
			media_size: 1500,
			duration: 190,
			duration_str: "3m 10s",
			type_videos: { doc_count: 2, media_size: 1300, duration: 160, duration_str: "2m 40s" },
			type_shorts: { doc_count: 1, media_size: 200, duration: 30, duration_str: "30s" },
			type_streams: NONE,
			active_true: { doc_count: 2, media_size: 1200, duration: 130, duration_str: "2m 10s" },
			active_false: { doc_count: 1, media_size: 300, duration: 60, duration_str: "1m" },
		});
		// Admins are follow-scoped too.
		expect(await get(h, "boss", "/api/stats/video/")).toMatchObject({
			doc_count: 1,
			duration_str: "1h 02m 05s",
			type_streams: { doc_count: 1, media_size: 5000, duration: 3725, duration_str: "1h 02m 05s" },
		});
		expect(await get(h, "nobody", "/api/stats/video/")).toEqual({
			...NONE,
			type_videos: NONE,
			type_shorts: NONE,
			type_streams: NONE,
			active_true: NONE,
			active_false: NONE,
		});
	});

	it("counts followed channels and the playlists of the library", async () => {
		expect(await get(h, "viewer", "/api/stats/channel/")).toEqual({
			doc_count: 1,
			active_true: 1,
			active_false: 0,
			subscribed_true: 1,
			subscribed_false: 0,
		});
		expect(await get(h, "boss", "/api/stats/channel/")).toEqual({
			doc_count: 1,
			active_true: 0,
			active_false: 1,
			subscribed_true: 0,
			subscribed_false: 1,
		});
		expect(await get(h, "viewer", "/api/stats/playlist/")).toEqual({
			doc_count: 1,
			active_true: 1,
			active_false: 0,
			subscribed_false: 0,
			subscribed_true: 1,
		});
		// The owned playlist of B and the custom playlist holding a video of B.
		expect(await get(h, "boss", "/api/stats/playlist/")).toEqual({
			doc_count: 2,
			active_true: 1,
			active_false: 1,
			subscribed_false: 2,
			subscribed_true: 0,
		});
	});

	it("shows admins the whole download queue and others the queue of followed channels", async () => {
		expect(await get(h, "boss", "/api/stats/download/")).toEqual({
			pending: 4,
			ignore: 1,
			pending_videos: 2,
			pending_shorts: 1,
			pending_streams: 1,
		});
		expect(await get(h, "viewer", "/api/stats/download/")).toEqual({
			pending: 1,
			ignore: 1,
			pending_videos: 1,
			pending_shorts: 0,
			pending_streams: 0,
		});
		expect(await get(h, "nobody", "/api/stats/download/")).toEqual({
			pending: 0,
			ignore: 0,
			pending_videos: 0,
			pending_shorts: 0,
			pending_streams: 0,
		});
	});

	it("splits the library duration into the account's own watched and unwatched videos", async () => {
		expect(await get(h, "viewer", "/api/stats/watch/")).toEqual({
			total: { duration: 190, duration_str: "3m 10s", items: 3 },
			unwatched: { duration: 160, duration_str: "2m 40s", progress: 160 / 190, items: 2 },
			watched: { duration: 30, duration_str: "30s", progress: 30 / 190, items: 1 },
		});
		expect(await get(h, "nobody", "/api/stats/watch/")).toEqual({
			total: { duration: 0, duration_str: "NA", items: 0 },
			unwatched: { duration: 0, duration_str: "NA", progress: 0, items: 0 },
			watched: { duration: 0, duration_str: "NA", progress: 0, items: 0 },
		});
	});

	it("histograms the downloads of the last week by local date, newest first", async () => {
		const { db } = h.database;
		const now = new Date("2026-03-10T12:00:00Z");
		for (const [id, at] of [
			["h1", "2026-03-10T08:00:00Z"],
			["h2", "2026-03-10T09:00:00Z"],
			// 2026-03-03 00:30 in Berlin, the first day counted there; 2026-03-02 and too early in UTC
			["h3", "2026-03-02T23:30:00Z"],
			["h4", "2026-03-02T12:00:00Z"],
		] as const) {
			await addVideo(h.database, id, CH_A, { type: "videos", duration: 1, size: 10, downloadedAt: new Date(at) });
		}
		const viewer = h.users.get("viewer")?.id ?? 0;
		expect(await downloadHistory(db, viewer, "UTC", now)).toEqual([{ date: "2026-03-10", count: 2, media_size: 20 }]);
		expect(await downloadHistory(db, viewer, "Europe/Berlin", now)).toEqual([
			{ date: "2026-03-10", count: 2, media_size: 20 },
			{ date: "2026-03-03", count: 1, media_size: 10 },
		]);
		expect(await downloadHistory(db, h.users.get("boss")?.id ?? 0, "UTC", now)).toEqual([]);
		expect(await get(h, "viewer", "/api/stats/downloadhist/")).toEqual([]);
		// Further back on request: 2026-03-02 is the 8th day before 2026-03-10.
		expect(await downloadHistory(db, viewer, "UTC", now, 8)).toEqual([
			{ date: "2026-03-10", count: 2, media_size: 20 },
			{ date: "2026-03-02", count: 2, media_size: 20 },
		]);
		// Every day, newest first, starting with today where the server counts days: Berlin is past midnight already.
		const late = new Date("2026-03-10T23:30:00Z");
		expect(await downloadHistory(db, viewer, "Europe/Berlin", late, 8, true)).toEqual([
			{ date: "2026-03-11", count: 0, media_size: 0 },
			{ date: "2026-03-10", count: 2, media_size: 20 },
			...["09", "08", "07", "06", "05", "04"].map((day) => ({ date: `2026-03-${day}`, count: 0, media_size: 0 })),
			{ date: "2026-03-03", count: 1, media_size: 10 },
		]);
		const asked = (await get(h, "viewer", "/api/stats/downloadhist/?days=13")) as { date: string; count: number }[];
		expect(asked).toHaveLength(14);
		expect(asked.every((row) => row.count === 0)).toBe(true);
		for (const days of ["0", "91", "x", "1.5", "-3"])
			expect((await h.as("viewer", `/api/stats/downloadhist/?days=${days}`)).status, days).toBe(400);
	});

	it("counts unfollowed films as videos and followed series as owners in stats and storage", async () => {
		const db = h.database.db;
		await db.update(channel).set({ kind: "films" }).where(eq(channel.id, CH_A));
		await db.update(channel).set({ kind: "series" }).where(eq(channel.id, CH_B));
		expect(await get(h, "boss", "/api/stats/video/")).toMatchObject({ doc_count: 4 });
		expect(await get(h, "nobody", "/api/stats/video/")).toMatchObject({ doc_count: 3 });
		expect(await get(h, "boss", "/api/stats/channel/")).toMatchObject({ doc_count: 1 });
		expect(await get(h, "viewer", "/api/stats/channel/")).toMatchObject({ doc_count: 0 });
		expect(await get(h, "boss", "/api/stats/biggestchannels/?page=1")).toMatchObject({
			total: 1,
			data: [{ id: CH_B, kind: "series", media_size: 5000 }],
		});
	});

	it("ranks the library's channels and pages them on request", async () => {
		await addVideo(h.database, "b2", CH_B, { type: "videos", duration: 1, size: 1 });
		await h.database.db
			.insert(channelFollow)
			.values({ userId: h.users.get("viewer")?.id ?? 0, channelId: CH_B, createdAt: new Date() });
		const alpha = { id: CH_A, name: "Alpha", doc_count: 3, duration: 190, duration_str: "3m 10s", media_size: 1500 };
		const bravo = {
			id: CH_B,
			name: "Bravo",
			doc_count: 2,
			duration: 3726,
			duration_str: "1h 02m 06s",
			media_size: 5001,
		};
		expect(await get(h, "viewer", "/api/stats/biggestchannels/")).toEqual([alpha, bravo]);
		expect(await get(h, "viewer", "/api/stats/biggestchannels/?order=duration")).toEqual([bravo, alpha]);
		expect(await get(h, "viewer", "/api/stats/biggestchannels/?order=name&direction=asc")).toEqual([alpha, bravo]);
		expect(await get(h, "viewer", "/api/stats/biggestchannels/?order=media_size&direction=asc&page=")).toEqual([
			alpha,
			bravo,
		]);
		expect(await get(h, "viewer", "/api/stats/biggestchannels/?page=1")).toEqual({
			data: [alpha, bravo],
			total: 2,
			page_size: 30,
		});
		expect(await get(h, "viewer", "/api/stats/biggestchannels/?page=2")).toEqual({ data: [], total: 2, page_size: 30 });
		expect(await get(h, "nobody", "/api/stats/biggestchannels/")).toEqual([]);
	});

	it("answers invalid ranking queries with DRF's field errors", async () => {
		const response = await h.as("viewer", "/api/stats/biggestchannels/?order=size&direction=up&page=0");
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			order: ['"size" is not a valid choice.'],
			direction: ['"up" is not a valid choice.'],
			page: ["Ensure this value is greater than or equal to 1."],
		});
		const huge = await h.as("viewer", "/api/stats/biggestchannels/?page=2147483648");
		expect(await huge.json()).toEqual({ page: ["Ensure this value is less than or equal to 2147483647."] });
		const word = await h.as("viewer", "/api/stats/biggestchannels/?page=two");
		expect(await word.json()).toEqual({ page: ["A valid integer is required."] });
	});
});
