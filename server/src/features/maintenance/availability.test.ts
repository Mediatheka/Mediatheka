import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedPgliteDatabase, type PgliteDatabase } from "../../shared/db/pglite.ts";
import { channel, video } from "../../shared/db/schema/index.ts";
import { createStorage } from "../../shared/storage/index.ts";
import { fails, fixture, ok, replayedYtDlp } from "../../shared/ytdlp/testing/harness.ts";
import { keepPlaylistArt } from "../playlists/index.ts";
import { applyStartupDefaults, createSettingsService } from "../settings/index.ts";
import { type AvailabilityDeps, activeBatchSize, checkAvailability, INACTIVE_BATCH_SIZE } from "./availability.ts";
import { maintenanceJobs } from "./jobs.ts";
import { addChannel, addVideo, CH, taskContext, VID } from "./testing.ts";

// Ported from django:appsettings/tests/test_video_availability.py: the availability check through the real yt-dlp
// adapter, whose driver answers with recorded output in yt-dlp's error format.

let database: PgliteDatabase;
let lookups: string[];
let events: (string | number)[];

type Answer = object | string | ((videoId: string) => object);

/** The adapter over a replayed driver; each lookup is answered by answer(videoId) and logged in lookups. */
function ytdlpAnswering(answer: Answer): AvailabilityDeps["ytdlp"] {
	const replayed = replayedYtDlp();
	return {
		async extractInfo(url, options) {
			const videoId = url.split("=").at(-1) ?? "";
			lookups.push(videoId);
			events.push(videoId);
			const line = typeof answer === "function" ? answer(videoId) : answer;
			replayed.driver.answer(typeof line === "string" ? line : [line]);
			return replayed.ytdlp.extractInfo(url, options);
		},
	};
}

function deps(answer: Answer, overrides: Partial<AvailabilityDeps> = {}): AvailabilityDeps {
	return {
		database,
		ytdlp: ytdlpAnswering(answer),
		cookieValid: async () => true,
		sleep: async (ms) => {
			events.push(ms / 1000);
		},
		random: () => 0,
		...overrides,
	};
}

async function row(id: string) {
	const [found] = await database.db.select().from(video).where(eq(video.id, id));
	if (!found) throw new Error(`no video ${id}`);
	return found;
}

beforeEach(async () => {
	database = await createMigratedPgliteDatabase();
	await applyStartupDefaults(database);
	lookups = [];
	events = [];
	await addChannel(database);
	await addVideo(database, VID, {
		title: "Archived title",
		description: "Archived description",
		lastRefresh: 1,
		metadata: { vid_thumb_url: "https://example.com/thumbnail.jpg" },
	});
});

afterEach(async () => {
	await database.close();
});

describe("videos of a source with a catalog", () => {
	it("are neither checked through yt-dlp nor counted into the batch", async () => {
		const show = "ard.Y3JpZDovL25kci5kZS8xMDIz";
		const episode = "ard.Y3JpZDovL25kci5kZS8wNjJjZGE2My1hNTY4LTQ5YjktODUwOS0yMDJmNmY0NzJlMzc";
		await addChannel(database, show);
		await addVideo(database, episode, { channelId: show });
		await checkAvailability(deps(fails(`ERROR: [youtube] ${VID}: Private video`)));
		expect(lookups).toEqual([VID]);
		const ard = await row(episode);
		expect([ard.active, ard.availabilityCheckedAt]).toEqual([true, null]);
		expect((await row(VID)).active).toBe(false);
	});
});

describe("availability needs an explicit reason", () => {
	it.each([
		["Private video. Sign in if you've been granted access", false],
		["This video has been removed by the uploader", false],
		[
			"Video unavailable. This video is no longer available because the YouTube account associated with this video has been terminated.",
			false,
		],
		["Video unavailable", true],
		["This video is available to this channel's members only", true],
		["Sign in to confirm your age", true],
		["Cookies are no longer valid", true],
		["This video is not available in your country", true],
		["HTTP Error 429: Too Many Requests", true],
		["The read operation timed out", true],
		["Requested format is not available", true],
		["Signature extraction failed", true],
		["HTTP Error 403: https://example.com/Private video", true],
		[null, true],
	] as const)("%s keeps active %s", async (message, active) => {
		await checkAvailability(deps(message === null ? ok(null) : fails(`ERROR: [youtube] ${VID}: ${message}`)));
		const after = await row(VID);
		expect(after.active).toBe(active);
		expect([after.title, after.description]).toEqual(["Archived title", "Archived description"]);
		expect(after.lastRefresh).toBe(1);
		expect(after.availabilityCheckedAt).not.toBeNull();
	});

	it("reads the recorded answer of a removed video as uncertain", async () => {
		// yt-dlp's own words for a video it cannot show: no reason that proves the video is gone.
		const recorded = fixture("unavailable.jsonl").replaceAll("aaaaaaaaaaa", VID);
		await checkAvailability(deps(recorded));
		expect((await row(VID)).active).toBe(true);
	});

	it("does not apply another video's unavailability", async () => {
		await checkAvailability(deps(fails("ERROR: [youtube] differentID: Private video")));
		expect((await row(VID)).active).toBe(true);
	});

	it("preserves availability when the lookup aborts", async () => {
		const check = checkAvailability(deps(fails(`ERROR: [youtube] ${VID}: Temporary failure in name resolution`)));
		await expect(check).rejects.toThrow("lost the internet");
		const after = await row(VID);
		expect(after.active).toBe(true);
		expect(after.availabilityCheckedAt).toBeNull();
	});

	it("looks nothing up when cookie import is on and the session is invalid", async () => {
		expect(await checkAvailability(deps(ok({ id: VID }), { cookieValid: async () => false }))).toBe(0);
		expect(lookups).toEqual([]);
	});
});

describe("batches", () => {
	it("paces the one-time inactive backlog across seven daily runs, then resumes the ordinary cap", async () => {
		const alreadyChecked = new Date("2026-11-30T00:00:00+01:00");
		await database.db
			.update(video)
			.set({ active: false, availabilityCheckedAt: alreadyChecked })
			.where(eq(video.id, VID));
		const archived = await row(VID);
		const backlog = Array.from({ length: 314 }, (_, i) => `backlog${String(i).padStart(4, "0")}`);
		await database.db.insert(video).values(
			backlog.map((id, i) => ({
				...archived,
				id,
				mediaUrl: `${CH}/${id}.mp4`,
				availabilityCheckedAt: i === 0 ? new Date(alreadyChecked.getTime() - 1) : null,
			})),
		);
		let now = new Date("2026-12-07T12:00:00Z");
		const availability = deps(ok(null), { now: () => now });
		const checksPerRun = [];
		for (let day = 0; day < 7; day += 1) {
			checksPerRun.push(await checkAvailability(availability));
			now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
		}

		expect(checksPerRun).toEqual([50, 50, 50, 50, 50, 50, 14]);
		expect([...lookups].sort()).toEqual(backlog);
		expect(events).toEqual(lookups.flatMap((id) => [id, 5]));
		expect(await row(VID)).toMatchObject({ active: false, availabilityCheckedAt: alreadyChecked });
		expect(await checkAvailability(availability)).toBe(0);

		now = new Date("2027-03-15T12:00:00Z");
		expect(await checkAvailability(availability)).toBe(INACTIVE_BATCH_SIZE);
		expect(lookups[314]).toBe(VID);
	});

	it("bounds inactive checks and preserves archived metadata", async () => {
		const lastRefresh = Math.trunc(Date.now() / 1000);
		await database.db.update(channel).set({ lastRefresh }).where(eq(channel.id, CH));
		await database.db.update(video).set({ active: false, lastRefresh }).where(eq(video.id, VID));
		const older = "bcdefghijkl";
		const newest = "cdefghijklm";
		await addVideo(database, older, { active: false });
		await addVideo(database, newest, { active: false });
		let now = new Date("2026-11-30T12:00:00Z");
		let answer = (videoId: string): object => {
			if (videoId === VID) return ok({ id: videoId, title: "Changed upstream" });
			if (videoId === older) return fails(`ERROR: [youtube] ${videoId}: HTTP Error 429`);
			return ok({ id: "differentID", title: "Unexpected redirect" });
		};
		let pauses = 0;
		const jobs = Object.fromEntries(
			maintenanceJobs({
				database,
				storage: createStorage({ mediaDir: "/nonexistent", cacheDir: "/nonexistent" }),
				ytdlp: {
					...ytdlpAnswering((videoId) => answer(videoId)),
					listEntries: async () => {
						throw new Error("unexpected listing");
					},
				},
				cookieValid: async () => true,
				thumbs: { download: async () => {}, channelArt: async () => {} },
				playlistArt: keepPlaylistArt,
				indexChannel: async () => {},
				clock: () => now,
				sleep: async () => {
					pauses += 1;
				},
				random: () => 0,
				availability: { inactiveBatchSize: 2 },
			}).map((job) => [job.name, job]),
		);
		const run = async (name: "check_reindex" | "check_video_availability") =>
			jobs[name]?.run({}, taskContext(name).context);

		await run("check_reindex");
		expect(lookups).toEqual([]);

		await run("check_video_availability");
		expect(lookups).toHaveLength(2);
		expect(pauses).toBe(2);
		const archived = await row(VID);
		expect(archived.active).toBe(true);
		expect([archived.title, archived.description, archived.lastRefresh]).toEqual([
			"Archived title",
			"Archived description",
			lastRefresh,
		]);
		expect(archived.availabilityCheckedAt).toEqual(now);
		expect(await row(older)).toMatchObject({ active: false, availabilityCheckedAt: now });
		expect((await row(newest)).availabilityCheckedAt).toBeNull();

		now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
		await run("check_video_availability");
		expect(lookups).toHaveLength(3);
		expect(await row(newest)).toMatchObject({ active: false, availabilityCheckedAt: now });

		await run("check_video_availability");
		expect(lookups).toHaveLength(3);

		now = new Date(now.getTime() + 89 * 24 * 60 * 60 * 1000);
		answer = (videoId) => ok({ id: videoId });
		await run("check_video_availability");
		expect(lookups.slice(3)).toEqual([VID, older]);
		expect(await row(VID)).toMatchObject({ availabilityCheckedAt: now, title: "Archived title" });
		expect(await row(older)).toMatchObject({ active: true, availabilityCheckedAt: now });
	});

	it.each([
		[0, 1],
		[1, 1],
		[10, 5],
	])("spaces lookups with sleep_interval %i by %i seconds", async (interval, delay) => {
		await database.db.update(video).set({ active: false }).where(eq(video.id, VID));
		const second = "bcdefghijkl";
		await addVideo(database, second, { active: false });
		await createSettingsService(database).update({ downloads: { sleep_interval: interval } } as never);
		await checkAvailability(deps(ok(null)));
		expect(events.slice(0, 3)).toEqual([VID, delay, second]);
	});

	it("gives active and inactive first checks separate paced batches", async () => {
		const secondActive = "bcdefghijkl";
		const inactive = "cdefghijklm";
		const secondInactive = "defghijklmn";
		await addVideo(database, secondActive);
		await addVideo(database, inactive, { active: false });
		await addVideo(database, secondInactive, { active: false });
		const answer = (videoId: string) =>
			videoId === VID
				? fails(`ERROR: [youtube] ${videoId}: Private video`)
				: ok({ id: videoId, title: "Changed upstream", duration: 123 });
		const availability = deps(answer, {
			sleep: async () => {
				events.push("pause");
			},
			activeMaxBatchSize: 1,
			inactiveBatchSize: 1,
		});
		const job = maintenanceJobs({
			database,
			storage: createStorage({ mediaDir: "/nonexistent", cacheDir: "/nonexistent" }),
			ytdlp: { ...availability.ytdlp, listEntries: async () => ({ ok: false, failure: fails("x") as never }) },
			cookieValid: async () => true,
			thumbs: { download: async () => {}, channelArt: async () => {} },
			playlistArt: keepPlaylistArt,
			indexChannel: async () => {},
			sleep: availability.sleep,
			random: () => 0,
			availability: { activeMaxBatchSize: 1, inactiveBatchSize: 1 },
		}).find((definition) => definition.name === "check_video_availability");
		if (!job) throw new Error("no check_video_availability job");
		const before = await row(VID);

		const { context } = taskContext("check_video_availability");
		expect(await job.run({}, context)).toBe("Checked availability for 2 videos.");
		expect(events).toEqual([VID, "pause", inactive, "pause"]);
		const after = await row(VID);
		expect(after.availabilityCheckedAt).not.toBeNull();
		expect(after.active).toBe(false);
		expect({ ...after, availabilityCheckedAt: null, active: true }).toEqual({
			...before,
			availabilityCheckedAt: null,
			active: true,
		});

		await job.run({}, context);
		expect(events.slice(4)).toEqual([secondActive, "pause", secondInactive, "pause"]);
		expect(await job.run({}, context)).toBeNull();
		expect(events).toHaveLength(8);
	});

	it("stops between lookups when the task is stopped", async () => {
		await addVideo(database, "bcdefghijkl");
		const { context } = taskContext("check_video_availability", 1);
		expect(await checkAvailability(deps(ok(null)), context)).toBe(1);
		expect(lookups).toEqual([VID]);
	});

	it("takes the daily share at archive scale", () => {
		const batch = activeBatchSize(12069);
		expect(batch).toBe(162);
		expect(Math.ceil(12069 / batch)).toBe(75);
		expect(activeBatchSize(0)).toBe(0);
		expect(activeBatchSize(1_000_000)).toBe(9999);
		expect(INACTIVE_BATCH_SIZE).toBe(10);
	});
});
