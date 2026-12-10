import { eq, sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import { appSettings } from "../../shared/db/schema/index.ts";
import type { Json } from "../../shared/lib/drf-fields.ts";
import { fetchCustomTheme } from "./custom-theme.ts";
import { type AppSettings, mergeSettings, SETTINGS_DEFAULTS, type SettingsUpdate } from "./schema.ts";

type Stored = Record<string, Json>;

function asStored(sections: unknown): Stored {
	// sections is jsonb NOT NULL; Django never stores anything but an object there.
	if (typeof sections !== "object" || sections === null || Array.isArray(sections)) {
		throw new Error("app_settings.sections is not a JSON object");
	}
	return sections as Stored;
}

/** The singleton row, created with the defaults when missing (ApplicationSettings.objects.get_or_create). */
export async function readStoredSettings({ db }: Executor, { lock = false } = {}): Promise<Stored> {
	const select = async () => {
		const query = db.select({ sections: appSettings.sections }).from(appSettings).where(eq(appSettings.id, 1));
		return (lock ? await query.for("update") : await query)[0];
	};
	const row =
		(await select()) ??
		// Cast from text: postgres-js would otherwise encode the JSON a second time.
		(await db
			.insert(appSettings)
			.values({ id: 1, sections: sql`${JSON.stringify(SETTINGS_DEFAULTS)}::jsonb` })
			.onConflictDoNothing()
			.returning({ sections: appSettings.sections })
			.then(([inserted]) => inserted)) ??
		// Another start created it in between.
		(await select());
	if (!row) throw new Error("app_settings row 1 is missing after creating it");
	return asStored(row.sections);
}

/**
 * The application settings for other features, as Django's AppConfig().config hands them out:
 * the stored sections, unvalidated, created with the defaults on first access.
 */
export async function getSettings(executor: Executor): Promise<AppSettings> {
	return (await readStoredSettings(executor)) as unknown as AppSettings;
}

function detectingPodcasts(stored: Stored): boolean {
	const subscriptions = stored.subscriptions;
	if (typeof subscriptions !== "object" || subscriptions === null || Array.isArray(subscriptions)) return false;
	return Boolean(subscriptions.podcast_detection);
}

export type SettingsHooks = {
	/**
	 * Runs in the update's transaction when podcast detection turns on; Django enqueues
	 * refresh_podcasts there. The web process (server/src/index.ts) enqueues it.
	 */
	podcastDetectionEnabled?: (tx: Executor) => Promise<void>;
	themeFetch?: typeof fetch;
};

/** AppConfig.update_config: merges a validated update under a row lock, so concurrent updates of other keys survive. */
export async function updateSettings(
	database: Database,
	update: SettingsUpdate,
	hooks: SettingsHooks = {},
): Promise<Record<string, Json>> {
	const url = update.application?.theme_url;
	// Complete the import before taking a database lock. A failed import writes nothing.
	const theme = typeof url === "string" ? await fetchCustomTheme(url, hooks.themeFetch ?? fetch) : null;
	return database.transaction(async (tx) => {
		const stored = await readStoredSettings(tx, { lock: true });
		const merged = mergeSettings(stored, update);
		const application = merged.application;
		const isSection = application && typeof application === "object" && !Array.isArray(application);
		// Unlike the retired Django keys, which stay stored as Django kept them, the former Cast switch is removed on the
		// next save: nothing reads it, and keeping it would only carry it forward.
		if (isSection) delete application.enable_cast;
		if (url !== undefined && isSection) {
			delete application.theme_url;
			if (theme) application.custom_theme = theme;
			else delete application.custom_theme;
		}
		await tx.db
			.update(appSettings)
			.set({ sections: sql`${JSON.stringify(merged)}::jsonb` })
			.where(eq(appSettings.id, 1));
		if (!detectingPodcasts(stored) && detectingPodcasts(merged)) await hooks.podcastDetectionEnabled?.(tx);
		return merged;
	});
}

export type SettingsService = {
	read(): Promise<Record<string, Json>>;
	update(update: SettingsUpdate): Promise<Record<string, Json>>;
};

export function createSettingsService(database: Database, hooks: SettingsHooks = {}): SettingsService {
	return {
		read: () => readStoredSettings(database),
		update: (update) => updateSettings(database, update, hooks),
	};
}
