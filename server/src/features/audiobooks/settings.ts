import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { audiobookSettings } from "../../shared/db/schema/index.ts";
import type { AudiobookshelfConfig } from "./audiobookshelf.ts";

// The audiobooks settings: the feature switch and the Audiobookshelf connection, for administrators. The
// API key is write-only: stored encrypted with the auth secret, answered only as set or not set, never logged.

export type AudiobookshelfSettings = {
	url: string | null;
	api_key_set: boolean;
	library_id: string | null;
	/** The library's name when it was chosen, refreshed by every connection test. */
	library_name: string | null;
};

const url = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
		try {
			const parsed = new URL(value);
			return (
				(parsed.protocol === "http:" || parsed.protocol === "https:") &&
				!parsed.username &&
				!parsed.password &&
				!parsed.search &&
				!parsed.hash
			);
		} catch {
			return false;
		}
	}, "Enter the http or https address of Audiobookshelf, without a user name, query or fragment.");

export const enabledRequest = z.strictObject({ enabled: z.boolean() });

/**
 * A partial update; null clears a field. A new URL clears the stored key and library unless the request sets them.
 * library_name goes with library_id: a library set without a name, or cleared, has none.
 */
export const audiobookshelfRequest = z
	.strictObject({
		url: url.nullable().optional(),
		api_key: z.string().trim().min(1).max(4096).nullable().optional(),
		library_id: z.string().trim().min(1).max(128).nullable().optional(),
		library_name: z.string().trim().min(1).max(256).nullable().optional(),
	})
	.refine((value) => value.library_name === undefined || value.library_id !== undefined, {
		message: "library_name is sent with library_id.",
	});

export type AudiobookSettingsService = ReturnType<typeof audiobookSettingsService>;

/** secret: the auth secret, the key of the stored API key. */
export function audiobookSettingsService(database: Database, secret: () => Promise<string>) {
	const read = async (executor: Executor = database) => {
		const [row] = await executor.db.select().from(audiobookSettings).where(eq(audiobookSettings.singleton, true));
		return row ?? { enabled: false, absUrl: null, absApiKey: null, absLibraryId: null, absLibraryName: null };
	};
	const save = async (values: Partial<typeof audiobookSettings.$inferInsert>) => {
		await database.db
			.insert(audiobookSettings)
			.values({ singleton: true, ...values })
			.onConflictDoUpdate({ target: audiobookSettings.singleton, set: { ...values, updatedAt: new Date() } });
	};
	const answer = (row: Awaited<ReturnType<typeof read>>): AudiobookshelfSettings => ({
		url: row.absUrl,
		api_key_set: row.absApiKey !== null,
		library_id: row.absLibraryId,
		library_name: row.absLibraryId ? row.absLibraryName : null,
	});
	return {
		/** executor: the transaction to read in, when there is one. */
		async enabled(executor?: Executor): Promise<boolean> {
			return (await read(executor)).enabled;
		},
		async setEnabled(enabled: boolean): Promise<void> {
			await save({ enabled });
		},
		async audiobookshelf(): Promise<AudiobookshelfSettings> {
			return answer(await read());
		},
		async updateAudiobookshelf(update: z.output<typeof audiobookshelfRequest>): Promise<AudiobookshelfSettings> {
			const values: Partial<typeof audiobookSettings.$inferInsert> = {};
			if (update.url !== undefined) {
				const current = await read();
				const next = update.url?.replace(/\/+$/, "") ?? null;
				values.absUrl = next;
				// The key goes only to the server it was entered for, and the library was one of the old server's.
				if (next !== current.absUrl) {
					values.absApiKey = null;
					values.absLibraryId = null;
					values.absLibraryName = null;
				}
			}
			if (update.api_key !== undefined) {
				values.absApiKey =
					update.api_key === null ? null : await symmetricEncrypt({ key: await secret(), data: update.api_key });
				// Without a key the connection is off; the library goes too, so a new key starts from a fresh choice.
				if (update.api_key === null && update.library_id === undefined) {
					values.absLibraryId = null;
					values.absLibraryName = null;
				}
			}
			if (update.library_id !== undefined) {
				values.absLibraryId = update.library_id;
				values.absLibraryName = update.library_id === null ? null : (update.library_name ?? null);
			}
			if (Object.keys(values).length > 0) await save(values);
			return answer(await read());
		},
		/**
		 * Takes a library's current name from a connection test's list, in case it was renamed: only while the settings
		 * still name the server that was tested and the library that was chosen then, so a list of one server or the
		 * name of one library never lands on a choice made while the test ran.
		 */
		async refreshLibraryName(
			libraries: { id: string; name: string }[],
			tested: { url: string; libraryId: string | null },
		): Promise<AudiobookshelfSettings> {
			const name = libraries.find((library) => library.id === tested.libraryId)?.name.slice(0, 256);
			if (name !== undefined && tested.libraryId !== null) {
				await database.db
					.update(audiobookSettings)
					.set({ absLibraryName: name, updatedAt: new Date() })
					.where(
						and(
							eq(audiobookSettings.singleton, true),
							eq(audiobookSettings.absUrl, tested.url),
							eq(audiobookSettings.absLibraryId, tested.libraryId),
						),
					);
			}
			return answer(await read());
		},
		/** URL and key, for a connection test; null until both are set. */
		async credentials(): Promise<{ url: string; apiKey: string; libraryId: string | null } | null> {
			const row = await read();
			if (!row.absUrl || !row.absApiKey) return null;
			try {
				return {
					url: row.absUrl,
					apiKey: await symmetricDecrypt({ key: await secret(), data: row.absApiKey }),
					libraryId: row.absLibraryId,
				};
			} catch {
				// A changed auth secret: the key has to be entered again.
				console.warn("audiobooks: the stored Audiobookshelf API key cannot be decrypted; enter it again");
				return null;
			}
		},
		/** The full connection, while the feature is on and URL, key and library are set. */
		async connection(): Promise<AudiobookshelfConfig | null> {
			const row = await read();
			if (!row.enabled || !row.absLibraryId) return null;
			const credentials = await this.credentials();
			return credentials && { ...credentials, libraryId: row.absLibraryId };
		},
	};
}

/** Reads the secret once per process. */
export function memo(load: () => Promise<string>): () => Promise<string> {
	let value: Promise<string> | null = null;
	return () => {
		value ??= load().catch((error: unknown) => {
			value = null;
			throw error;
		});
		return value;
	};
}
