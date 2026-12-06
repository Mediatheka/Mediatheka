import { eq, sql } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { runtimeValue, taskSchedule } from "../../shared/db/schema/index.ts";
import { readStoredSettings } from "./service.ts";

// Port of what backend/config/management/commands/startup.py stores in the database; Django runs it
// after its migrations on every start. Repeat-safe, so a converted Django database keeps what it has.
// The command's cache folders belong to the cache layout of shared/storage.

const SCHEDULES_MARKER = "STARTUP_SCHEDULES_INITIALIZED";

// ScheduleBuilder.SCHEDULES (task/src/config_schedule.py) for the schedules created once.
const DEFAULT_SCHEDULES = [
	{ name: "check_reindex", schedule: "0 12 *", taskConfig: { days: 90 } },
	{ name: "check_video_availability", schedule: "0 13 *", taskConfig: {} },
	{ name: "thumbnail_check", schedule: "0 17 *", taskConfig: {} },
] as const;

export type StartupDefaultsOptions = { now?: () => Date };

/**
 * The application settings row, the default schedules (once per database, even
 * if an administrator deletes them later) and STARTTIMESTAMP, as Django's startup command stores them.
 */
export async function applyStartupDefaults(
	database: Database,
	options: StartupDefaultsOptions = {},
): Promise<string[]> {
	const now = options.now ?? (() => new Date());

	await readStoredSettings(database);

	const created = await database.transaction(async ({ db }) => {
		await db.insert(runtimeValue).values({ key: SCHEDULES_MARKER, value: "" }).onConflictDoNothing();
		const [marker] = await db
			.select({ value: runtimeValue.value })
			.from(runtimeValue)
			.where(eq(runtimeValue.key, SCHEDULES_MARKER))
			.for("update");
		if (marker?.value) return [];
		const names: string[] = [];
		for (const { name, schedule, taskConfig } of DEFAULT_SCHEDULES) {
			const inserted = await db
				.insert(taskSchedule)
				.values({
					name,
					schedule,
					taskConfig: sql`${JSON.stringify(taskConfig)}::jsonb`,
					lastRunAt: now(),
				})
				.onConflictDoNothing({ target: taskSchedule.name })
				.returning({ name: taskSchedule.name });
			names.push(...inserted.map((row) => row.name));
		}
		await db.update(runtimeValue).set({ value: "1" }).where(eq(runtimeValue.key, SCHEDULES_MARKER));
		return names;
	});

	// RuntimeStore.set_message stores a plain string as it is, rounded down to ten seconds.
	const timestamp = String(Math.floor(now().getTime() / 10000) * 10);
	await database.db
		.insert(runtimeValue)
		.values({ key: "STARTTIMESTAMP", value: timestamp, expiresAt: null })
		.onConflictDoUpdate({ target: runtimeValue.key, set: { value: timestamp, expiresAt: null } });

	return [
		`default schedules: ${created.length > 0 ? `created ${created.join(", ")}` : "already initialized"}`,
		`start timestamp: ${timestamp}`,
	];
}
