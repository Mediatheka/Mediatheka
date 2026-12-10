import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

// What the web setup stores in the cache folder: the generated application role's connection and the browser
// origins the server accepts. Never the PostgreSQL administrator's password, nor what the environment supplies.

const database = z.object({
	host: z.string().min(1),
	port: z.number().int().min(1).max(65535),
	database: z.string().min(1),
	username: z.string().min(1),
	password: z.string().min(1),
});

const storedSetup = z.object({
	version: z.literal(1),
	/** Setup did every step the environment left to it: the server starts normally. Before that a start resumes it. */
	complete: z.boolean(),
	/** The database setup created; null when the environment names the database (POSTGRES_PASSWORD) or before. */
	database: database.nullable(),
	/** Origins the host and CSRF checks accept, besides APP_HOST: the one setup ran from and those added later. */
	origins: z.array(z.string()),
	/**
	 * This installation's identifier, stored before the database step changes anything: it marks the role and the
	 * database setup creates, so a later run recognises its own and never another installation's.
	 */
	installation: z
		.string()
		.regex(/^[a-z0-9-]{8,64}$/)
		.optional(),
});

export type StoredSetup = z.infer<typeof storedSetup>;
export type StoredDatabase = z.infer<typeof database>;

export const EMPTY_SETUP: StoredSetup = { version: 1, complete: false, database: null, origins: [] };

export class SetupFileError extends Error {
	/** The server may not read the file or its folder: a folder to repair, not a broken file. */
	readonly unreadable: boolean;

	constructor(message: string, unreadable = false) {
		super(message);
		this.name = "SetupFileError";
		this.unreadable = unreadable;
	}
}

export function setupFilePath(cacheDir: string): string {
	return join(cacheDir, "config", "setup.json");
}

/** The stored setup, or null when there is none yet. A file that exists but does not parse is an error. */
export function readStoredSetup(cacheDir: string): StoredSetup | null {
	let raw: string;
	try {
		raw = readFileSync(setupFilePath(cacheDir), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		const code = error instanceof Error && "code" in error ? String(error.code) : "unreadable";
		throw new SetupFileError(`cannot read the setup file (${code})`, code === "EACCES" || code === "EPERM");
	}
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		throw new SetupFileError("the setup file is not valid JSON");
	}
	const parsed = storedSetup.safeParse(json);
	// The issues name fields, never values: the file holds a password.
	if (!parsed.success) {
		throw new SetupFileError(
			`the setup file is invalid (${parsed.error.issues.map((issue) => issue.path.join(".") || issue.message).join(", ")})`,
		);
	}
	return parsed.data;
}

/**
 * Replaces the stored setup atomically: a new file readable only by the server's user, synced, then renamed over
 * the old one, so a crash leaves either the old or the new file.
 */
export async function writeStoredSetup(cacheDir: string, setup: StoredSetup): Promise<void> {
	const target = setupFilePath(cacheDir);
	const folder = join(cacheDir, "config");
	await mkdir(folder, { recursive: true, mode: 0o700 });
	await chmod(folder, 0o700);
	const temporary = join(folder, `.setup.json.${randomUUID()}.tmp`);
	const handle = await open(temporary, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(storedSetup.parse(setup), null, "\t")}\n`);
		await handle.sync();
	} catch (error) {
		await handle.close();
		await rm(temporary, { force: true });
		throw error;
	}
	await handle.close();
	try {
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	await chmod(target, 0o600);
}
