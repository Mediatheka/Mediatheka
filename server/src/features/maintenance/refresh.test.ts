import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, playlist, playlistEntry, video } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { runtimeQueue } from "../../shared/runtime/queue.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { recordedYtDlp } from "../downloads/testing.ts";
import { applyStartupDefaults } from "../settings/index.ts";
import { maintenanceJobs } from "./jobs.ts";
import { createReindex, queueOutdated, queueRefresh, REINDEX_QUEUES, type RefreshDeps } from "./refresh.ts";
import { addChannel, addPlaylist, addVideo, CH, taskContext, VID } from "./testing.ts";

// Ported from the refresh tests of django:appsettings/tests/test_video_availability.py and
// test_postgres_settings.py: channels and playlists refresh from recorded yt-dlp answers; videos are never looked up.

const PL = `PL${"a".repeat(20)}`;
const CHANNEL_URL = `https://www.youtube.com/channel/${CH}`;
const PLAYLIST_URL = `https://www.youtube.com/playlist?list=${PL}`;
const tab = (name: string) => `${CHANNEL_URL}/${name}`;

let database: PgliteDatabase;
let art: { channelId: string; urls: unknown }[];
let playlistArt: [string, string | false][];
let owners: string[];
let indexed: string[];

function refreshDeps(ytdlp: RefreshDeps["ytdlp"], overrides: Partial<RefreshDeps> = {}): RefreshDeps {
	return {
		database,
		ytdlp,
		cookieValid: async () => true,
		channelArt: async (channelId, urls) => {
			art.push({ channelId, urls });
		},
		playlistArt: async (playlistId, source) => {
			playlistArt.push([playlistId, source]);
		},
		indexChannel: async (channelId) => {
			owners.push(channelId);
		},
		indexPlaylists: async (channelId) => {
			indexed.push(channelId);
		},
		now: () => 1_800_000_000,
		sleep: async () => {},
		...overrides,
	};
}

function checkReindex(ytdlp: RefreshDeps["ytdlp"]) {
	const job = maintenanceJobs({
		database,
		storage: createStorage({ mediaDir: "/nonexistent", cacheDir: "/nonexistent" }),
		ytdlp,
		cookieValid: async () => true,
		thumbs: {
			download: async () => {},
			channelArt: async (channelId, urls) => {
				art.push({ channelId, urls });
			},
		},
		playlistArt: async (playlistId, source) => {
			playlistArt.push([playlistId, source]);
		},
		indexChannel: async (channelId) => {
			owners.push(channelId);
		},
		indexPlaylists: async (channelId) => {
			indexed.push(channelId);
		},
		sleep: async () => {},
	}).find((definition) => definition.name === "check_reindex");
	if (!job) throw new Error("no check_reindex job");
	return job;
}

async function channelRow() {
	const [row] = await database.db.select().from(channel).where(eq(channel.id, CH));
	if (!row) throw new Error("no channel");
	return row;
}

async function playlistRow() {
	const [row] = await database.db.select().from(playlist).where(eq(playlist.id, PL));
	if (!row) throw new Error("no playlist");
	return row;
}

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
	await applyStartupDefaults(database);
	art = [];
	playlistArt = [];
	owners = [];
	indexed = [];
	await addChannel(database, CH, {
		name: "Archived channel",
		description: "Archived channel description",
		metadata: { channel_thumb_url: "https://example.com/thumb.jpg", channel_tabs: ["videos"] },
	});
	await addVideo(database, VID, { title: "Archived title", lastRefresh: 1 });
});

afterEach(async () => {
	await database.close();
});

describe("check_reindex", () => {
	it("refreshes only channels and playlists for manual and legacy jobs", async () => {
		const ytdlp = recordedYtDlp({
			[CHANNEL_URL]: { error: `ERROR: [youtube:tab] ${CH}: HTTP Error 429: Too Many Requests` },
		});
		const job = checkReindex(ytdlp);
		const { context, progress } = taskContext("check_reindex");

		await job.run({ data: { video: [VID], channel: [CH] }, extract_videos: true }, context);
		expect(await job.run({ data: { video: [VID] }, extract_videos: true }, context)).toBeNull();
		expect(await job.run({ data: {}, extract_videos: false }, context)).toBeNull();

		expect(ytdlp.calls).toEqual([CHANNEL_URL]);
		expect(progress[0]).toEqual(["Queue channels and playlists for refresh."]);
		expect(await runtimeQueue(database, REINDEX_QUEUES.channel).length()).toBe(0);
	});

	it("updates channel and playlist metadata and the video type only", async () => {
		await database.db
			.update(channel)
			.set({ subscribed: true, overrides: { index_playlists: true } })
			.where(eq(channel.id, CH));
		await addPlaylist(database, PL);
		const ytdlp = recordedYtDlp({
			[CHANNEL_URL]: {
				id: CH,
				uploader: "Updated channel",
				description: "Updated description",
				thumbnails: [{ url: "https://example.com/new-thumb.jpg", width: 88, height: 88 }],
			},
			[tab("videos")]: { _type: "playlist", id: CH, entries: [] },
			[tab("streams")]: { _type: "playlist", id: CH, entries: [] },
			[tab("shorts")]: { _type: "playlist", id: CH, entries: [{ id: VID }] },
			[PLAYLIST_URL]: {
				_type: "playlist",
				id: PL,
				title: "Updated playlist",
				channel: "Updated channel",
				channel_id: CH,
				thumbnails: [{ url: "https://example.com/playlist.jpg" }],
				entries: [{ id: VID, title: "Changed upstream" }],
			},
		});
		const { context, progress } = taskContext("check_reindex");

		const message = await checkReindex(ytdlp).run({ data: { channel: [CH], playlist: [PL] } }, context);

		expect(message).toBe("refreshed 1 channels, 1 playlists");
		const refreshed = await channelRow();
		expect(refreshed).toMatchObject({
			name: "Updated channel",
			description: "Updated description",
			subscribed: true,
			active: true,
			overrides: { index_playlists: true },
		});
		expect(refreshed.metadata).toMatchObject({
			channel_tabs: ["shorts"],
			channel_thumb_url: "https://example.com/new-thumb.jpg",
		});
		expect(art).toEqual([
			{ channelId: CH, urls: { thumb: "https://example.com/new-thumb.jpg", banner: undefined, tvart: undefined } },
		]);
		const updated = await playlistRow();
		expect(updated.name).toBe("Updated playlist");
		expect(updated.metadata).toMatchObject({ playlist_thumbnail: "https://example.com/playlist.jpg" });
		expect(playlistArt).toEqual([[PL, "https://example.com/playlist.jpg"]]);
		expect(owners).toEqual([CH]);
		// The refreshed channel is subscribed, so its playlists are indexed after it.
		expect(indexed).toEqual([CH]);
		const entries = await database.db.select().from(playlistEntry).where(eq(playlistEntry.playlistId, PL));
		expect(entries.map((entry) => entry.videoId)).toEqual([VID]);
		const [archived] = await database.db.select().from(video).where(eq(video.id, VID));
		expect(archived).toMatchObject({
			videoType: "shorts",
			title: "Archived title",
			lastRefresh: 1,
			availabilityCheckedAt: null,
		});
		expect(ytdlp.calls.filter((url) => url.includes("watch?v="))).toEqual([]);
		expect(progress.slice(1)).toEqual([["Refreshing channels 1/1"], ["Refreshing playlists 1/1"]]);
	});

	it("leaves custom playlists alone", async () => {
		await addPlaylist(database, PL, { type: "custom", name: "Mine" });
		const ytdlp = recordedYtDlp({});
		const message = await checkReindex(ytdlp).run({ data: { playlist: [PL] } }, taskContext("check_reindex").context);
		expect(message).toBe("");
		expect(ytdlp.calls).toEqual([]);
		expect((await playlistRow()).name).toBe("Mine");
	});

	it("does not refresh while cookie import is on and the session is invalid", async () => {
		const ytdlp = recordedYtDlp({});
		await queueRefresh(database, { channel: [CH] });
		const reindex = createReindex(refreshDeps(ytdlp, { cookieValid: async () => false }));
		await reindex.reindexAll();
		expect(ytdlp.calls).toEqual([]);
		expect(await runtimeQueue(database, REINDEX_QUEUES.channel).getAll()).toEqual([CH]);
	});
});

describe("playlist indexing after a channel refresh", () => {
	const answers = () =>
		recordedYtDlp({
			[CHANNEL_URL]: { id: CH, uploader: "Archived channel", description: "" },
			[tab("videos")]: { _type: "playlist", id: CH, entries: [] },
			[tab("streams")]: { _type: "playlist", id: CH, entries: [] },
			[tab("shorts")]: { _type: "playlist", id: CH, entries: [] },
		});

	it("is left out for a channel nobody subscribed", async () => {
		const reindex = createReindex(refreshDeps(answers()));
		await reindex.refreshChannel(CH);
		expect(reindex.processed.channels).toBe(1);
		expect(indexed).toEqual([]);
	});

	it("is left out when the channel is unsubscribed while it refreshes", async () => {
		await database.db.update(channel).set({ subscribed: true }).where(eq(channel.id, CH));
		const ytdlp = answers();
		const deps = refreshDeps({
			...ytdlp,
			listEntries: async (...args: Parameters<typeof ytdlp.listEntries>) => {
				await database.rows(sql`UPDATE channel SET subscribed = false WHERE id = ${CH}`);
				return ytdlp.listEntries(...args);
			},
		});
		await createReindex(deps).refreshChannel(CH);
		expect(indexed).toEqual([]);
	});

	it("is left out when the lookup fails", async () => {
		await database.db.update(channel).set({ subscribed: true }).where(eq(channel.id, CH));
		const error = `ERROR: [youtube:tab] ${CH}: HTTP Error 429: Too Many Requests`;
		await createReindex(refreshDeps(recordedYtDlp({ [CHANNEL_URL]: { error } }))).refreshChannel(CH);
		expect(indexed).toEqual([]);
	});
});

describe("failed lookups need a clear answer", () => {
	const cases = [
		["This channel does not exist.", false],
		["YouTube said: The playlist does not exist.", false],
		["This account has been terminated for a violation.", false],
		["HTTP Error 429: Too Many Requests", true],
		["Unable to download API page: timed out", true],
		["This playlist is private", true],
		[null, true],
	] as const;

	it.each(cases)("channel: %s keeps active %s", async (message, active) => {
		const error = message === null ? "yt-dlp returned an incomplete result" : `ERROR: [youtube:tab] ${CH}: ${message}`;
		const reindex = createReindex(refreshDeps(recordedYtDlp({ [CHANNEL_URL]: { error } })));
		await reindex.refreshChannel(CH);
		const after = await channelRow();
		expect(after.active).toBe(active);
		// A refresh that returns nothing keeps the stored name, description and artwork.
		expect(after).toMatchObject({ name: "Archived channel", description: "Archived channel description" });
		expect(after.metadata).toMatchObject({ channel_thumb_url: "https://example.com/thumb.jpg" });
		expect(art).toEqual([]);
		// An uncertain item must not block the ones behind it.
		expect(after.lastRefresh).toBe(active ? reindex.now : 0);
	});

	it.each(cases)("playlist: %s keeps active %s", async (message, active) => {
		await addPlaylist(database, PL, { name: "Kept", metadata: { playlist_thumbnail: "https://example.com/kept.jpg" } });
		const error = message === null ? "yt-dlp returned an incomplete result" : `ERROR: [youtube:tab] ${PL}: ${message}`;
		const reindex = createReindex(refreshDeps(recordedYtDlp({ [PLAYLIST_URL]: { error } })));
		await reindex.refreshPlaylist(PL);
		const after = await playlistRow();
		expect(after.active).toBe(active);
		expect(after.name).toBe("Kept");
		expect(after.metadata).toMatchObject({ playlist_thumbnail: "https://example.com/kept.jpg" });
		expect(playlistArt).toEqual([]);
		expect(after.lastRefresh).toBe(active ? reindex.now : 0);
	});

	it("does not take another item's answer", async () => {
		const reindex = createReindex(
			refreshDeps(
				recordedYtDlp({ [CHANNEL_URL]: { error: "ERROR: [youtube:tab] UCother: This channel does not exist." } }),
			),
		);
		await reindex.refreshChannel(CH);
		expect((await channelRow()).active).toBe(true);
	});
});

describe("queues", () => {
	it("queues manual IDs per kind and refuses unknown kinds", async () => {
		await addPlaylist(database, PL);
		await queueRefresh(database, { channel: [CH], playlist: [PL] });
		expect(await runtimeQueue(database, REINDEX_QUEUES.channel).getAll()).toEqual([CH]);
		expect(await runtimeQueue(database, REINDEX_QUEUES.playlist).getAll()).toEqual([PL]);
		expect(await runtimeQueue(database, "reindex:video").length()).toBe(0);
		await expect(queueRefresh(database, { video: [VID] })).rejects.toThrow("unknown reindex kind");
	});

	it("queues outdated active items up to the daily share of the schedule's interval", async () => {
		await addPlaylist(database, PL);
		await addPlaylist(database, `PL${"b".repeat(20)}`, { active: false });
		await addChannel(database, `UC${"b".repeat(22)}`, { lastRefresh: 24 * 60 * 60 + 10 });
		await database.rows(sql`
			INSERT INTO task_schedule (name, schedule, task_config) VALUES ('check_reindex', '0 12 *', '{"days": 1}')
			ON CONFLICT (name) DO UPDATE SET task_config = EXCLUDED.task_config
		`);
		await queueOutdated(database, 24 * 60 * 60 + 10);
		// The second channel was refreshed within the interval.
		expect(await runtimeQueue(database, REINDEX_QUEUES.channel).getAll()).toEqual([CH]);
		expect(await runtimeQueue(database, REINDEX_QUEUES.playlist).getAll()).toEqual([PL]);
	});

	it("uses 90 days without a configured interval", async () => {
		await database.rows(sql`DELETE FROM task_schedule WHERE name = 'check_reindex'`);
		await addChannel(database, `UC${"b".repeat(22)}`, { lastRefresh: 100 * 24 * 60 * 60 });
		await queueOutdated(database, 100 * 24 * 60 * 60);
		expect(await runtimeQueue(database, REINDEX_QUEUES.channel).getAll()).toEqual([CH]);
	});
});
