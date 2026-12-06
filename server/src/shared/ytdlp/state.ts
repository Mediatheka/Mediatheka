// The adapter keeps cookie state in runtime_value rows (keys below) and flips
// downloads.cookie_import in app_settings, as Django does. Both tables belong to
// other modules (shared/runtime worker recovery/download processing, features/settings the job queue), so the adapter
// asks for this narrow port and the composition root passes their realization.

/** Keys and values as Django's RuntimeStore keeps them in runtime_value. */
export type RuntimeValues = {
	/** The stored text, or null when the key is missing or expired. */
	get(key: string): Promise<string | null>;
	/** Replaces the value; null keeps it until deleted, a number expires it after that many seconds. */
	set(key: string, value: string, expiresInSeconds: number | null): Promise<void>;
	delete(key: string): Promise<void>;
};

export type CookieTransaction = RuntimeValues & {
	/** Reads a key and locks its row until the transaction ends (Django's select_for_update). */
	getForUpdate(key: string): Promise<string | null>;
	/** Sets downloads.cookie_import in the application settings (AppConfig.update_config). */
	setCookieImport(enabled: boolean): Promise<void>;
};

export type CookieStore = {
	/** Runs `work` in one database transaction and commits it when the promise resolves. */
	transaction<T>(work: (tx: CookieTransaction) => Promise<T>): Promise<T>;
};

export const KEYS = {
	cookie: "cookie",
	/** The anonymous jar yt-dlp keeps between requests while no cookie is imported. */
	cookieTemp: "cookie_temp",
	validation: "cookie:valid",
	importedAt: "cookie:imported_at",
	warning: "message:youtube-access",
} as const;

export async function getJson(values: RuntimeValues, key: string): Promise<Record<string, unknown>> {
	const text = await values.get(key);
	if (!text) return {};
	const parsed: unknown = JSON.parse(text);
	return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: {};
}

export function setJson(
	values: RuntimeValues,
	key: string,
	value: Record<string, unknown>,
	expiresInSeconds: number | null,
): Promise<void> {
	return values.set(key, JSON.stringify(value), expiresInSeconds);
}
