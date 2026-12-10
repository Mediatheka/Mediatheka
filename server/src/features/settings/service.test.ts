import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { appSettings, runtimeValue, taskSchedule } from "../../shared/db/schema/index.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import { SETTINGS_DEFAULTS } from "./schema.ts";
import { getSettings, updateSettings } from "./service.ts";
import { applyStartupDefaults } from "./startup.ts";

const NOW = new Date("2026-12-06T21:02:25.481Z");

let database: Database;

beforeEach(async () => {
	database = await createPgliteDatabase();
	await migrateAtStartup(database);
});

afterEach(() => database.close());

const storedSections = async () =>
	(await database.db.select().from(appSettings).where(eq(appSettings.id, 1)))[0]?.sections;

const schedules = () =>
	database.db
		.select({
			name: taskSchedule.name,
			schedule: taskSchedule.schedule,
			config: taskSchedule.taskConfig,
			lastRunAt: taskSchedule.lastRunAt,
		})
		.from(taskSchedule)
		.orderBy(asc(taskSchedule.name));

const runtime = async (key: string) =>
	(await database.db.select().from(runtimeValue).where(eq(runtimeValue.key, key)))[0];

describe("first start on an empty database", () => {
	it("stores what Django's startup command stores", async () => {
		expect(await storedSections()).toBeUndefined();
		const lines = await applyStartupDefaults(database, { now: () => NOW });

		// The contract records exactly these defaults from Django (contract/cases/20-admin-reads.json, config-admin).
		expect(await storedSections()).toEqual(SETTINGS_DEFAULTS);
		expect(await schedules()).toEqual([
			{ name: "check_reindex", schedule: "0 12 *", config: { days: 90 }, lastRunAt: NOW },
			{ name: "check_video_availability", schedule: "0 13 *", config: {}, lastRunAt: NOW },
			{ name: "thumbnail_check", schedule: "0 17 *", config: {}, lastRunAt: NOW },
		]);
		expect(await runtime("STARTUP_SCHEDULES_INITIALIZED")).toEqual({
			key: "STARTUP_SCHEDULES_INITIALIZED",
			value: "1",
			expiresAt: null,
		});
		// 1796590945.481 seconds, rounded down to ten as Django does.
		expect(await runtime("STARTTIMESTAMP")).toEqual({ key: "STARTTIMESTAMP", value: "1796590940", expiresAt: null });
		expect(lines).toEqual([
			"default schedules: created check_reindex, check_video_availability, thumbnail_check",
			"start timestamp: 1796590940",
		]);
	});

	it("keeps settings, deleted schedules and edits on every later start", async () => {
		await applyStartupDefaults(database, { now: () => NOW });
		await updateSettings(database, { downloads: { limit_speed: 5 } });
		await database.db.delete(taskSchedule).where(eq(taskSchedule.name, "thumbnail_check"));
		const later = new Date(NOW.getTime() + 60_000);

		const lines = await applyStartupDefaults(database, { now: () => later });

		expect(lines[0]).toBe("default schedules: already initialized");
		expect((await schedules()).map((row) => row.name)).toEqual(["check_reindex", "check_video_availability"]);
		expect((await schedules())[0]?.lastRunAt).toEqual(NOW);
		expect(await storedSections()).toEqual({
			...SETTINGS_DEFAULTS,
			downloads: { ...SETTINGS_DEFAULTS.downloads, limit_speed: 5 },
		});
		expect((await runtime("STARTTIMESTAMP"))?.value).toBe("1796591000");
	});

	it("leaves the schedules of a converted Django database alone", async () => {
		await database.db.insert(runtimeValue).values({ key: "STARTUP_SCHEDULES_INITIALIZED", value: "1" });
		await applyStartupDefaults(database, { now: () => NOW });
		expect(await schedules()).toEqual([]);
	});
});

describe("stored settings", () => {
	const migrated = {
		...SETTINGS_DEFAULTS,
		downloads: { ...SETTINGS_DEFAULTS.downloads, extractor_lang: "de", limit_speed: 7 },
		scheduler: { retired: true },
	};

	beforeEach(async () => {
		await database.db.insert(appSettings).values({ id: 1, sections: sql`${JSON.stringify(migrated)}::jsonb` });
	});

	it("are handed to other features as stored, retired keys included, as AppConfig().config", async () => {
		expect(await getSettings(database)).toEqual(migrated);
	});

	it("merge updates without losing earlier ones or stored keys", async () => {
		await updateSettings(database, { subscriptions: { channel_size: 17 } });
		await updateSettings(database, { downloads: { limit_speed: 100 } });
		expect(await storedSections()).toEqual({
			...migrated,
			subscriptions: { ...migrated.subscriptions, channel_size: 17 },
			downloads: { ...migrated.downloads, limit_speed: 100 },
		});
	});

	it("serialize concurrent updates under the row lock", async () => {
		await Promise.all([
			updateSettings(database, { subscriptions: { channel_size: 1 } }),
			updateSettings(database, { downloads: { sleep_interval: 2 } }),
			updateSettings(database, { subscriptions: { auto_start: true } }),
		]);
		const sections = (await storedSections()) as typeof SETTINGS_DEFAULTS;
		expect(sections.subscriptions.channel_size).toBe(1);
		expect(sections.downloads.sleep_interval).toBe(2);
		expect(sections.subscriptions.auto_start).toBe(true);
	});

	it("drop a stored application.enable_cast with the next update (#152)", async () => {
		await database.db
			.update(appSettings)
			.set({ sections: sql`${JSON.stringify({ ...migrated, application: { enable_cast: false } })}::jsonb` });
		await updateSettings(database, { downloads: { limit_speed: 100 } });
		expect(((await storedSections()) as Record<string, unknown>).application).toEqual({});
	});
});

describe("podcast detection", () => {
	it("asks for the refresh in the update's transaction only when it turns on", async () => {
		const enabled = vi.fn(async () => {});
		await updateSettings(
			database,
			{ subscriptions: { podcast_detection: false } },
			{ podcastDetectionEnabled: enabled },
		);
		expect(enabled).not.toHaveBeenCalled();
		await updateSettings(
			database,
			{ subscriptions: { podcast_detection: true } },
			{ podcastDetectionEnabled: enabled },
		);
		await updateSettings(
			database,
			{ subscriptions: { podcast_detection: true } },
			{ podcastDetectionEnabled: enabled },
		);
		expect(enabled).toHaveBeenCalledTimes(1);
	});

	it("keeps detection off when the refresh cannot be queued", async () => {
		await getSettings(database);
		const failing = async () => {
			throw new Error("queue down");
		};
		await expect(
			updateSettings(database, { subscriptions: { podcast_detection: true } }, { podcastDetectionEnabled: failing }),
		).rejects.toThrow("queue down");
		expect(((await storedSections()) as typeof SETTINGS_DEFAULTS).subscriptions.podcast_detection).toBe(false);
	});
});
