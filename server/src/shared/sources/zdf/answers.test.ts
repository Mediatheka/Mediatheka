import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../../app.ts";
import { insertAccount } from "../../../features/auth/accounts.ts";
import type { Database } from "../../db/client.ts";
import { createMigratedPgliteDatabase } from "../../db/pglite.ts";
import type { Authenticate } from "../../middleware/auth.ts";

// What the channel, video and download answers say of ZDF content: the same added keys as for ARD, and the source
// filter of their lists. YouTube answers must not change, so their items carry none of the added keys.

const SHOW = "zdf.heute-show-104";
const BROADCASTER = "zdf.broadcaster_zdf";
const EPISODE = "zdf.heute-show-vom-30-januar-2026-100";
const FILM = "zdf.terra-x-history-ein-tag-im-juli-ahrtalflut-2021-100";
const QUEUED = "zdf.heute-show-vom-6-februar-2026-100";
const YT_CHANNEL = `UC${"a".repeat(22)}`;
const YT_VIDEO = "aaaaaaaaaaa";
const YT_QUEUED = "bbbbbbbbbbb";
const SOURCE_KEYS = ["source", "variant", "season", "episode", "available_until", "video_url"];

let database: Database;
let request: (path: string) => Promise<{ status: number; body: Record<string, unknown> }>;

const sourceOf = (id: string) => (id.startsWith("zdf.") ? "zdf" : "youtube");

async function channelRow(id: string, metadata: Record<string, unknown>) {
	const kind = id === SHOW ? "series" : id === BROADCASTER ? "films" : "channel";
	await database.rows(sql`
		INSERT INTO channel (kind, id, source, name, description, active, subscribed, last_refresh, overrides, metadata,
			subscription_schedule, check_generation, check_policy)
		VALUES (${kind}, ${id}, ${sourceOf(id)}, ${id}, '', true, false, 0, '{}', ${JSON.stringify(metadata)}::jsonb, '{}', 0, 'inherit')
	`);
}

async function videoRow(
	id: string,
	channel: string,
	fields: { variant?: string | null; season?: number | null; episode?: number | null; until?: string | null } = {},
) {
	await database.rows(sql`
		INSERT INTO video (id, source, title, description, published, last_refresh, video_type, active, duration, media_url,
			media_size, tags, metadata, channel_id, podcast, variant, season, episode, available_until)
		VALUES (${id}, ${sourceOf(id)}, ${id}, 'about', '2026-12-01T00:00:00Z', 0, 'videos', true, 60,
			${`${channel}/${id}.mp4`}, 123, '[]', '{"streams": []}'::jsonb, ${channel}, false, ${fields.variant ?? null},
			${fields.season ?? null}, ${fields.episode ?? null}, ${fields.until ?? null}::timestamptz)
	`);
}

async function queueRow(id: string, channel: string, metadata: Record<string, unknown>) {
	await database.rows(sql`
		INSERT INTO download (id, source, channel_id, title, status, video_type, timestamp, metadata)
		VALUES (${id}, ${sourceOf(id)}, ${channel}, ${id}, 'pending', 'videos', 1, ${JSON.stringify({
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
	await channelRow(SHOW, { channel_tabs: ["videos"] });
	await channelRow(BROADCASTER, { channel_tabs: [] });
	await channelRow(YT_CHANNEL, { channel_tabs: ["videos"] });
	await videoRow(EPISODE, SHOW, { variant: "standard", season: 2026, episode: 1, until: "2027-01-30T22:00:00Z" });
	// A one-off film: no season, no episode number.
	await videoRow(FILM, BROADCASTER, { variant: "standard", until: "2031-05-14T21:59:00Z" });
	await videoRow(YT_VIDEO, YT_CHANNEL);
	await queueRow(QUEUED, SHOW, { variant: "standard", season: 2026, episode: 2, available_until: 1802037600 });
	await queueRow(YT_QUEUED, YT_CHANNEL, {});
	for (const channelId of [SHOW, BROADCASTER, YT_CHANNEL]) {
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

describe("ZDF in the channel, video and download answers", () => {
	it("names the source, kind and page of a ZDF channel and gives YouTube the channel default", async () => {
		const channels = byId(items((await request("/api/channel/")).body), "channel_id");
		expect(channels[YT_CHANNEL]?.kind).toBe("channel");
		expect(channels[SHOW]).toMatchObject({
			kind: "series",
			source: "zdf",
			channel_kind: "show",
			channel_url: "https://www.zdf.de/heute-show-104",
		});
		// The broadcaster has no page of its own at ZDF.
		expect(channels[BROADCASTER]).toMatchObject({
			source: "zdf",
			kind: "films",
			channel_kind: "broadcaster",
			channel_url: null,
		});
		for (const key of ["source", "channel_kind", "channel_url"]) expect(channels[YT_CHANNEL]).not.toHaveProperty(key);
		expect((await request(`/api/channel/${SHOW}/`)).body).toMatchObject({ source: "zdf", channel_kind: "show" });
	});

	it("gives a ZDF episode and film their season, episode, end date and page", async () => {
		expect((await request(`/api/video/${EPISODE}/`)).body).toMatchObject({
			kind: "episode",
			source: "zdf",
			variant: "standard",
			season: 2026,
			episode: 1,
			available_until: Date.parse("2027-01-30T22:00:00Z") / 1000,
			video_url: "https://www.zdf.de/video/heute-show-vom-30-januar-2026-100",
			channel: { source: "zdf", channel_kind: "show" },
		});
		expect((await request(`/api/video/${FILM}/`)).body).toMatchObject({
			kind: "film",
			source: "zdf",
			season: null,
			episode: null,
			channel: { source: "zdf", channel_kind: "broadcaster" },
		});
		const youtube = (await request(`/api/video/${YT_VIDEO}/`)).body;
		expect(youtube.kind).toBe("video");
		for (const key of SOURCE_KEYS) expect(youtube).not.toHaveProperty(key);
		expect(youtube.channel).not.toHaveProperty("source");
	});

	it("gives a ZDF queue row its details and leaves YouTube's as it was", async () => {
		const rows = byId(items((await request("/api/download/")).body), "youtube_id");
		expect(rows[YT_QUEUED]?.kind).toBe("video");
		expect(rows[QUEUED]).toMatchObject({
			kind: "episode",
			source: "zdf",
			variant: "standard",
			season: 2026,
			episode: 2,
			available_until: 1802037600,
			video_url: "https://www.zdf.de/video/heute-show-vom-6-februar-2026-100",
		});
		for (const key of [...SOURCE_KEYS, "failure_reason"]) expect(rows[YT_QUEUED]).not.toHaveProperty(key);
	});

	it("filters every list by source zdf", async () => {
		const ids = async (path: string, key: string) =>
			items((await request(path)).body)
				.map((item) => item[key])
				.sort();
		expect(await ids("/api/channel/?source=zdf", "channel_id")).toEqual([BROADCASTER, SHOW].sort());
		expect(await ids("/api/video/?source=zdf", "youtube_id")).toEqual([EPISODE, FILM].sort());
		expect(await ids("/api/download/?source=zdf", "youtube_id")).toEqual([QUEUED]);
		expect(await ids("/api/channel/?source=youtube", "channel_id")).toEqual([YT_CHANNEL]);
	});

	it("filters every list by several sources, separated by commas, and refuses an unknown one", async () => {
		const ids = async (path: string, key: string) =>
			items((await request(path)).body)
				.map((item) => item[key])
				.sort();
		for (const both of ["youtube,zdf", "zdf,youtube", "zdf,ard,youtube", "zdf,zdf,youtube"]) {
			expect(await ids(`/api/channel/?source=${both}`, "channel_id")).toEqual([BROADCASTER, SHOW, YT_CHANNEL].sort());
			expect(await ids(`/api/video/?source=${both}`, "youtube_id")).toEqual([EPISODE, FILM, YT_VIDEO].sort());
			expect(await ids(`/api/download/?source=${both}`, "youtube_id")).toEqual([QUEUED, YT_QUEUED].sort());
		}
		expect(await ids("/api/video/?source=ard", "youtube_id")).toEqual([]);
		for (const path of ["/api/channel/", "/api/video/", "/api/download/"]) {
			for (const [value, invalid] of [
				["vimeo", "vimeo"],
				["zdf,vimeo", "vimeo"],
				["zdf,", ""],
			]) {
				const answer = await request(`${path}?source=${value}`);
				expect(answer.status).toBe(400);
				expect(answer.body).toEqual({ source: [`"${invalid}" is not a valid choice.`] });
			}
		}
	});
});
