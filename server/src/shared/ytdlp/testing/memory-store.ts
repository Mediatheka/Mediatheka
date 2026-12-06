import { DOWNLOAD_SETTINGS_DEFAULTS, type DownloadSettings } from "../options.ts";
import type { CookieStore, CookieTransaction } from "../state.ts";

// Test-only realization of the cookie state port. The real one, on runtime_value
// and app_settings, arrives with shared/runtime (worker recovery/download processing) and features/settings
//; until then the tests use this, and its rows mirror Django's RuntimeValue.

export type MemoryRow = { value: string; expiresAt: number | null };

export function memoryCookieStore(initial: Partial<DownloadSettings> = {}) {
	const rows = new Map<string, MemoryRow>();
	const settings: { downloads: DownloadSettings } = { downloads: { ...DOWNLOAD_SETTINGS_DEFAULTS, ...initial } };
	let clock = () => Date.now();
	let queue: Promise<unknown> = Promise.resolve();

	const read = (key: string): string | null => {
		const row = rows.get(key);
		if (!row) return null;
		if (row.expiresAt !== null && row.expiresAt <= clock()) return null;
		return row.value;
	};

	const tx: CookieTransaction = {
		get: async (key) => read(key),
		getForUpdate: async (key) => read(key),
		set: async (key, value, expiresInSeconds) => {
			rows.set(key, { value, expiresAt: expiresInSeconds === null ? null : clock() + expiresInSeconds * 1000 });
		},
		delete: async (key) => {
			rows.delete(key);
		},
		setCookieImport: async (enabled) => {
			settings.downloads = { ...settings.downloads, cookie_import: enabled };
		},
	};

	const store: CookieStore = {
		// Serialized like row locks; a failing transaction is rolled back.
		transaction<T>(work: (tx: CookieTransaction) => Promise<T>): Promise<T> {
			const run = queue.then(async () => {
				const snapshot = new Map(rows);
				const before = settings.downloads;
				try {
					return await work(tx);
				} catch (error) {
					rows.clear();
					for (const [key, row] of snapshot) rows.set(key, row);
					settings.downloads = before;
					throw error;
				}
			});
			queue = run.catch(() => undefined);
			return run;
		},
	};

	return {
		store,
		rows,
		settings: async () => settings.downloads,
		update(values: Partial<DownloadSettings>) {
			settings.downloads = { ...settings.downloads, ...values };
		},
		get: read,
		getJson(key: string): Record<string, unknown> {
			const value = read(key);
			return value ? (JSON.parse(value) as Record<string, unknown>) : {};
		},
		setClock(next: () => number) {
			clock = next;
		},
	};
}
