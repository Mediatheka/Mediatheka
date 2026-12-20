import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../../app.ts";
import { insertAccount } from "../../../features/auth/accounts.ts";
import { findVideoRecord, videoDocuments } from "../../../features/videos/service.ts";
import { channelDocument } from "../../../features/videos/wire.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import { channel } from "../../db/schema/index.ts";
import type { Authenticate } from "../../middleware/auth.ts";

// What the channel, video and download answers say of ARD content beyond YouTube's fields, and the source filter
// of their lists. YouTube answers must not change, so their items carry none of the added keys.

// "crid://daserste.ndr.de/4867" and "organization_NDR", base64url without padding as ARD names them.
const SHOW = "ard.Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3";
const BROADCASTER = "ard.b3JnYW5pemF0aW9uX05EUg";
const EPISODE = "ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTE";
const FILM = "ard.Y3JpZDovL25kci5kZS9maWxtLTE";
const QUEUED = "ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTI";
const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_VIDEO = "aaaaaaaaaaa";
// Rows whose stored metadata holds keys of the same names as the added ones; the row's source column decides.
const YT_CLASH_CHANNEL = `UC${"b".repeat(22)}`;
const YT_CLASH_VIDEO = "ccccccccccc";
const YT_CLASH_QUEUED = "ddddddddddd";
const ARD_CLASH_VIDEO = "ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTM";
const ARD_CLASH_QUEUED = "ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTQ";
const CLASHING = {
	source: "ard",
	variant: "audio_description",
	season: 9,
	episode: 9,
	available_until: 1,
	video_url: "https://example.com/elsewhere",
	failure_reason: "geo_blocked",
};
const SOURCE_KEYS = ["source", "variant", "season", "episode", "available_until", "video_url"];

let database: Database;
let request: (path: string) => Promise<{ status: number; body: Record<string, unknown> }>;

async function channelRow(id: string, source: string, metadata: Record<string, unknown>) {
	const kind = id === SHOW ? "series" : id === BROADCASTER ? "films" : "channel";
	await database.rows(sql`
		INSERT INTO channel (kind, id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
			subscription_schedule, check_generation, check_policy)
		VALUES (${kind}, ${id}, ${source}, ${id}, '', true, false, 0, '{}', ${JSON.stringify(metadata)}::jsonb, '{}', 0, 'inherit')
	`);
}

async function videoRow(
	id: string,
	channel: string,
	fields: {
		variant?: string | null;
		season?: number | null;
		episode?: number | null;
		until?: string | null;
		metadata?: Record<string, unknown>;
	} = {},
) {
	const source = id.startsWith("ard.") ? "ard" : "youtube";
	await database.rows(sql`
		INSERT INTO video (id, source, title, description, published, last_refresh, video_type, active, duration, media_url,
			media_size, tags, metadata, channel_id, podcast, variant, season, episode, available_until)
		VALUES (${id}, ${source}, ${id}, 'about', '2026-12-01T00:00:00Z', 0, 'videos', true, 60,
			${`${channel}/${id}.mp4`}, 123, '[]', ${JSON.stringify({ streams: [], ...fields.metadata })}::jsonb, ${channel}, false, ${fields.variant ?? null},
			${fields.season ?? null}, ${fields.episode ?? null}, ${fields.until ?? null}::timestamptz)
	`);
}

async function queueRow(id: string, channel: string, metadata: Record<string, unknown>) {
	const source = id.startsWith("ard.") ? "ard" : "youtube";
	await database.rows(sql`
		INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
		VALUES (${id}, ${source}, ${channel}, ${id}, 'pending', 'videos', 1, ${JSON.stringify({
			channel_name: channel,
			channel_indexed: true,
			duration: "1:00",
			published: "2026-12-01",
			vid_thumb_url: null,
			...metadata,
		})}::jsonb)
	`);
}

beforeAll(async () => {
	database = await createMigratedPgliteDatabase();
	const userId = await insertAccount(database.db, {
		username: "admin",
		isStaff: true,
		isSuperuser: true,
		passwordHash: null,
	});
	await channelRow(SHOW, "ard", { channel_tabs: ["videos"] });
	await channelRow(BROADCASTER, "ard", { channel_tabs: [] });
	await channelRow(YT_CHANNEL, "youtube", { channel_tabs: ["videos"] });
	await videoRow(EPISODE, SHOW, { variant: "audio_description", season: 2, episode: 5, until: "2027-01-02T03:04:05Z" });
	// A one-off film whose page named neither season nor end date.
	await videoRow(FILM, BROADCASTER, { variant: "standard" });
	await videoRow(YT_VIDEO, YT_CHANNEL);
	await queueRow(QUEUED, SHOW, {
		variant: "original_version",
		season: 1,
		episode: 3,
		available_until: 1798772645,
		failure_reason: "geo_blocked",
		message: "ARD Mediathek offers this episode only in Germany.",
	});
	// A queue row stored before ARD's details were kept, with none of them.
	await queueRow(`${QUEUED}x`, SHOW, {});
	await queueRow("bbbbbbbbbbb", YT_CHANNEL, {});
	await channelRow(YT_CLASH_CHANNEL, "youtube", {
		channel_tabs: ["videos"],
		source: "ard",
		channel_kind: "show",
		channel_url: "https://example.com/elsewhere",
	});
	await videoRow(YT_CLASH_VIDEO, YT_CLASH_CHANNEL, { metadata: CLASHING });
	await videoRow(ARD_CLASH_VIDEO, SHOW, {
		variant: "standard",
		season: 1,
		episode: 2,
		metadata: { ...CLASHING, source: "youtube" },
	});
	await queueRow(YT_CLASH_QUEUED, YT_CLASH_CHANNEL, CLASHING);
	await queueRow(ARD_CLASH_QUEUED, BROADCASTER, { ...CLASHING, source: "youtube", failure_reason: "expired" });
	for (const channelId of [SHOW, BROADCASTER, YT_CHANNEL, YT_CLASH_CHANNEL]) {
		await database.rows(sql`
			INSERT INTO channel_follow (created_at, user_id, channel_id) VALUES (now(), ${userId}, ${channelId})
		`);
	}
	const authenticate: Authenticate = async () => ({ userId, isAdmin: true });
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		channels: { database, mediaDir: "/nonexistent" },
		videos: { database, mediaDir: "/nonexistent", sponsorBlock: (async () => null) as never },
		downloads: { database, enqueue: (async () => "task") as never },
	});
	request = async (path) => {
		const response = await app.request(path);
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};
});
afterAll(async () => {
	await database.close();
});

const items = (body: Record<string, unknown>) => body.data as Record<string, unknown>[];
const byId = (list: Record<string, unknown>[], key: string) =>
	Object.fromEntries(list.map((item) => [item[key], item]));

describe("source in the channel answers", () => {
	it("includes all kinds by default in discover and followed channels", async () => {
		const kinds = async (path: string) =>
			items((await request(path)).body)
				.map((row) => row.kind)
				.sort();
		for (const path of ["/api/channel/discover/", "/api/channel/?followed=true"]) {
			expect(await kinds(path)).toEqual(["channel", "channel", "films", "series"]);
		}
		expect(await kinds("/api/channel/discover/?kind=series,films")).toEqual(["films", "series"]);
		expect((await request("/api/channel/discover/?kind=film")).status).toBe(400);
	});

	it("names the source, kind and page of an ARD channel and gives YouTube the channel default", async () => {
		const { status, body } = await request("/api/channel/");
		expect(status).toBe(200);
		const channels = byId(items(body), "channel_id");
		expect(channels[YT_CHANNEL]?.kind).toBe("channel");
		expect(channels[SHOW]).toMatchObject({
			kind: "series",
			source: "ard",
			channel_kind: "show",
			channel_url: "https://www.ardmediathek.de/sendung/Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3",
		});
		// A broadcaster has no page of its own at ARD.
		expect(channels[BROADCASTER]).toMatchObject({
			source: "ard",
			kind: "films",
			channel_kind: "broadcaster",
			channel_url: null,
		});
		for (const key of ["source", "channel_kind", "channel_url"]) expect(channels[YT_CHANNEL]).not.toHaveProperty(key);
	});

	it("filters the list by source and refuses a source that does not exist", async () => {
		const ids = async (query: string) =>
			items((await request(`/api/channel/?${query}`)).body).map((item) => item.channel_id);
		expect((await ids("source=ard")).sort()).toEqual([BROADCASTER, SHOW].sort());
		expect((await ids("source=youtube")).sort()).toEqual([YT_CHANNEL, YT_CLASH_CHANNEL].sort());
		expect(await ids("source=")).toHaveLength(4);
		expect((await ids("kind=series,films")).sort()).toEqual([BROADCASTER, SHOW].sort());
		expect(await ids("kind=series")).toEqual([SHOW]);
		expect(await ids("kind=films")).toEqual([BROADCASTER]);
		expect((await request(`/api/channel/${BROADCASTER}/`)).body.kind).toBe("films");
		expect((await request("/api/channel/?kind=series,film")).status).toBe(400);
		expect(await request("/api/channel/?source=nosuch")).toEqual({
			status: 400,
			body: { source: ['"nosuch" is not a valid choice.'] },
		});
	});
});

describe("source in the video answers", () => {
	it("gives an ARD episode its variant, season, episode, end date and page, null where ARD said nothing", async () => {
		const episode = (await request(`/api/video/${EPISODE}/`)).body;
		expect(episode).toMatchObject({
			kind: "episode",
			source: "ard",
			variant: "audio_description",
			season: 2,
			episode: 5,
			available_until: Math.trunc(Date.parse("2027-01-02T03:04:05Z") / 1000),
			video_url: "https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTE",
		});
		expect(episode.channel).toMatchObject({ source: "ard", channel_kind: "show" });
		expect((await request(`/api/video/${FILM}/`)).body).toMatchObject({
			kind: "film",
			source: "ard",
			variant: "standard",
			season: null,
			episode: null,
			available_until: null,
		});
		const youtube = (await request(`/api/video/${YT_VIDEO}/`)).body;
		expect(youtube.kind).toBe("video");
		for (const key of SOURCE_KEYS) expect(youtube).not.toHaveProperty(key);
		expect(youtube.channel).not.toHaveProperty("source");
	});

	it("filters the list by source", async () => {
		const ids = async (query: string) =>
			items((await request(`/api/video/?${query}`)).body).map((item) => item.youtube_id);
		expect((await ids("source=ard")).sort()).toEqual([EPISODE, FILM, ARD_CLASH_VIDEO].sort());
		expect((await ids("source=youtube")).sort()).toEqual([YT_VIDEO, YT_CLASH_VIDEO].sort());
		expect(await ids("")).toHaveLength(5);
		expect(await ids("kind=film")).toEqual([FILM]);
		expect((await ids("source=ard&kind=episode,film")).sort()).toEqual([EPISODE, FILM, ARD_CLASH_VIDEO].sort());
		expect((await request("/api/video/?kind=series")).status).toBe(400);
		expect((await request("/api/video/?source=nosuch")).status).toBe(400);
	});
});

describe("source in the download answers", () => {
	it("gives an ARD queue row its details and failure reason, null where its metadata has none", async () => {
		const rows = byId(items((await request("/api/download/")).body), "youtube_id");
		expect(rows[QUEUED]).toMatchObject({
			kind: "episode",
			source: "ard",
			variant: "original_version",
			season: 1,
			episode: 3,
			available_until: 1798772645,
			failure_reason: "geo_blocked",
			video_url: "https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTI",
		});
		expect(rows[`${QUEUED}x`]).toMatchObject({
			source: "ard",
			variant: null,
			season: null,
			episode: null,
			available_until: null,
		});
		expect(rows[`${QUEUED}x`]).not.toHaveProperty("failure_reason");
		for (const key of [...SOURCE_KEYS, "failure_reason"]) expect(rows.bbbbbbbbbbb).not.toHaveProperty(key);
	});

	it("filters the queue by one or several video kinds", async () => {
		const ids = async (query: string) =>
			items((await request(`/api/download/?${query}`)).body)
				.map((item) => item.youtube_id)
				.sort();
		expect(await ids("kind=video")).toEqual(["bbbbbbbbbbb", YT_CLASH_QUEUED]);
		expect(await ids("kind=episode")).toEqual([QUEUED, `${QUEUED}x`].sort());
		expect(await ids("kind=film")).toEqual([ARD_CLASH_QUEUED]);
		expect(await ids("kind=episode,film")).toEqual([ARD_CLASH_QUEUED, QUEUED, `${QUEUED}x`].sort());
		expect(await ids("kind=video,film&source=ard")).toEqual([ARD_CLASH_QUEUED]);
		expect(await request("/api/download/?kind=film,series")).toEqual({
			status: 400,
			body: { kind: ['"series" is not a valid choice.'] },
		});
	});

	it("filters the queue by source", async () => {
		const ids = async (query: string) =>
			items((await request(`/api/download/?${query}`)).body).map((item) => item.youtube_id);
		expect((await ids("source=youtube")).sort()).toEqual(["bbbbbbbbbbb", YT_CLASH_QUEUED]);
		expect(await ids("source=ard")).toHaveLength(3);
		expect((await request("/api/download/?source=nosuch")).status).toBe(400);
	});
});

describe("stored metadata with the names of the added keys", () => {
	const ARD_KEYS = { source: "ard", channel_kind: "show", channel_url: "https://example.com/elsewhere" };

	it("never gives a YouTube channel the added keys", async () => {
		const channels = byId(items((await request("/api/channel/")).body), "channel_id");
		for (const key of Object.keys(ARD_KEYS)) expect(channels[YT_CLASH_CHANNEL]).not.toHaveProperty(key);
		expect((await request(`/api/channel/${YT_CLASH_CHANNEL}/`)).body).not.toHaveProperty("source");
		// The channel document of search and of processed videos spreads the stored metadata.
		const [row] = await database.db.select().from(channel).where(eq(channel.id, YT_CLASH_CHANNEL));
		if (!row) throw new Error("channel row missing");
		for (const key of Object.keys(ARD_KEYS)) expect(channelDocument(row)).not.toHaveProperty(key);
	});

	it("never gives a YouTube video the added keys, and takes an ARD video's from its columns", async () => {
		const youtube = (await request(`/api/video/${YT_CLASH_VIDEO}/`)).body;
		for (const key of [...SOURCE_KEYS, "failure_reason"]) expect(youtube).not.toHaveProperty(key);
		expect(youtube.channel).not.toHaveProperty("source");
		const listed = byId(items((await request("/api/video/")).body), "youtube_id");
		for (const key of [...SOURCE_KEYS, "failure_reason"]) expect(listed[YT_CLASH_VIDEO]).not.toHaveProperty(key);
		const ard = (await request(`/api/video/${ARD_CLASH_VIDEO}/`)).body;
		expect(ard).toMatchObject({
			source: "ard",
			variant: "standard",
			season: 1,
			episode: 2,
			available_until: null,
			video_url: "https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTM",
		});
		// Search answers the processed documents themselves.
		const records = await Promise.all([YT_CLASH_VIDEO, ARD_CLASH_VIDEO].map((id) => findVideoRecord(database.db, id)));
		const [document, ardDocument] = await videoDocuments(
			database,
			1,
			records.map((entry) => {
				if (!entry) throw new Error("video row missing");
				return entry;
			}),
		);
		for (const key of [...SOURCE_KEYS, "failure_reason"]) expect(document).not.toHaveProperty(key);
		expect(document?.channel).not.toHaveProperty("source");
		expect(ardDocument).toMatchObject({ season: 1, video_url: ard.video_url, available_until: null });
		// A video answer has no failure reason of any source; only queue rows do.
		expect(ardDocument).not.toHaveProperty("failure_reason");
	});

	it("never gives a YouTube queue row the added keys, and names an ARD row's source and page from the row", async () => {
		const rows = byId(items((await request("/api/download/")).body), "youtube_id");
		for (const key of [...SOURCE_KEYS, "failure_reason"]) expect(rows[YT_CLASH_QUEUED]).not.toHaveProperty(key);
		expect(rows[ARD_CLASH_QUEUED]).toMatchObject({
			kind: "film",
			source: "ard",
			failure_reason: "expired",
			video_url: "https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTQ",
		});
	});
});

it("orders numbered seasons and episodes before year groups", async () => {
	await videoRow("ard.earlier", SHOW, { season: 2, episode: 1 });
	await videoRow("ard.first", SHOW, { season: 1, episode: 9 });
	await videoRow("ard.dated", SHOW);
	const path = `/api/video/?channel=${SHOW}&sort=season&order=asc`;
	const ids = items((await request(path)).body).map((row) => row.youtube_id);
	expect(ids).toEqual([ARD_CLASH_VIDEO, "ard.first", "ard.earlier", EPISODE, "ard.dated"]);
});
