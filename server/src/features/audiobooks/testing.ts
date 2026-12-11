import { existsSync, statSync } from "node:fs";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../app.ts";
import type { Database } from "../../shared/db/client.ts";
import { createPgliteDatabase } from "../../shared/db/pglite.ts";
import { migrateAtStartup } from "../../shared/db/startup.ts";
import type { M4aTags } from "../../shared/media-tools/m4a.ts";
import type { Authenticate } from "../../shared/middleware/auth.ts";
import { failure } from "../../shared/ytdlp/errors.ts";
import type { Info, Listing, Result, YtDlp } from "../../shared/ytdlp/index.ts";
import { insertAccount } from "../auth/accounts.ts";
import { loadAuthSecret } from "../auth/secret.ts";
import { createAudiobookDownloader } from "./download.ts";
import { type AudioTools, audiobooksAvailability } from "./files.ts";
import type { Notify } from "./service.ts";
import { audiobookSettingsService, memo } from "./settings.ts";

// Stand-ins for the two outside boundaries of audiobooks: YouTube through yt-dlp, and ffmpeg and mutagen. The
// database, the folder layout and the filesystem are real.

export type FakeVideo = {
	id: string;
	title: string;
	duration?: number;
	chapters?: { start_time: number; end_time: number; title: string }[];
	/** yt-dlp's message for a video it cannot get; "Video unavailable" reads as unavailable. */
	error?: string;
};

export type FakeHooks = {
	onList?: (playlistId: string) => Promise<void>;
	/** Runs once a download has written its file, before yt-dlp reports it. */
	onDownload?: (videoId: string) => Promise<void>;
};

export function fakeYtdlp(videos: FakeVideo[], playlists: Record<string, Listing> = {}, hooks: FakeHooks = {}) {
	const byId = new Map(videos.map((video) => [video.id, video]));
	const downloads: string[] = [];
	const ytdlp: Pick<YtDlp, "extractInfo" | "listEntries" | "downloadAudio"> = {
		async extractInfo(id): Promise<Result<Info>> {
			const video = byId.get(id);
			if (!video || video.error) return { ok: false, failure: failure(video?.error ?? "ERROR: Video unavailable") };
			return { ok: true, value: { channel: "Narrator Channel", description: "", language: "en", ...video } };
		},
		async listEntries(url): Promise<Result<Listing>> {
			const id = new URL(url).searchParams.get("list") ?? "";
			await hooks.onList?.(id);
			const listing = playlists[id];
			return listing
				? { ok: true, value: listing }
				: { ok: false, failure: failure("ERROR: The playlist does not exist.") };
		},
		async downloadAudio(id, directory): Promise<Result<Info>> {
			downloads.push(id);
			const video = byId.get(id);
			if (!video || video.error) return { ok: false, failure: failure(video?.error ?? "ERROR: Video unavailable") };
			const path = join(directory, `${id}.m4a`);
			// A second download of a video brings other bytes, so tests can tell which copy is served.
			const copies = downloads.filter((entry) => entry === id).length;
			await writeFile(path, copies > 1 ? `audio of ${id} #${copies}` : `audio of ${id}`);
			await hooks.onDownload?.(id);
			return {
				ok: true,
				value: {
					...video,
					// As YouTube lists them: the biggest first by preference, whether it exists or not.
					thumbnails: [
						{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, preference: -1 },
						{ url: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, preference: 1 },
					],
					requested_downloads: [{ filepath: path }],
				},
			};
		},
	};
	return { ytdlp, downloads, videos: byId };
}

/**
 * Copies instead of remuxing and keeps the tags it was asked to write by file (inode), as tags inside the file would
 * be: a rename keeps them, a copy does not. written lists every path it tagged.
 */
export function fakeTools() {
	const byFile = new Map<string, M4aTags>();
	const key = (path: string) => {
		const info = statSync(path);
		return `${info.dev}:${info.ino}`;
	};
	const written: string[] = [];
	const tags = {
		get: (path: string) => (existsSync(path) ? byFile.get(key(path)) : undefined),
	};
	const tools: AudioTools = {
		async remux(source, output) {
			await copyFile(source, output);
		},
		async writeTags(items) {
			for (const item of items) {
				byFile.set(key(item.path), item.tags);
				written.push(item.path);
			}
		},
		async coverJpeg(bytes) {
			return bytes;
		},
	};
	return { tools, tags, written };
}

/** Thumbnails: a JPEG for every URL except the missing ones, which answer 404; fetched lists every request. */
export function fakeCovers() {
	const missing = new Set<string>();
	const fetched: string[] = [];
	const hooks: { onFetch?: (url: string) => Promise<void> } = {};
	const fetch = async (url: string) => {
		fetched.push(url);
		await hooks.onFetch?.(url);
		return missing.has(url)
			? new Response("not found", { status: 404 })
			: new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
	};
	return { missing, fetched, fetch, hooks };
}

export async function tempRoot(): Promise<string> {
	return mkdtemp(join(tmpdir(), "audiobooks-"));
}

export type Who = "admin" | "alice" | "bob" | "nobody";

/**
 * A migrated in-memory database, a temporary audiobooks folder, the app with the audiobooks routes, and the
 * download job wired to the same fakes. Jobs the routes queue run when the test calls runQueued().
 */
export async function createAudiobooksHarness({
	videos = [] as FakeVideo[],
	playlists = {} as Record<string, Listing>,
	root: givenRoot,
	enabled = true,
	audiobookshelf,
}: {
	videos?: FakeVideo[];
	playlists?: Record<string, Listing>;
	root?: string;
	/** The feature switch; the harness turns it on unless told otherwise. */
	enabled?: boolean;
	/** fetch for the Audiobookshelf connection test. */
	audiobookshelf?: typeof fetch;
} = {}) {
	const database: Database = await createPgliteDatabase();
	await migrateAtStartup(database);
	const root = givenRoot ?? (await tempRoot());
	const ids = {
		admin: await insertAccount(database.db, {
			username: "admin",
			passwordHash: null,
			isStaff: true,
			isSuperuser: true,
		}),
		alice: await insertAccount(database.db, {
			username: "alice",
			passwordHash: null,
			isStaff: false,
			isSuperuser: false,
		}),
		bob: await insertAccount(database.db, { username: "bob", passwordHash: null, isStaff: false, isSuperuser: false }),
	};
	const authenticate: Authenticate = async (c) => {
		const who = c.req.header("x-user") as Who | undefined;
		if (who === "admin") return { userId: ids.admin, isAdmin: true };
		if (who === "alice" || who === "bob") return { userId: ids[who], isAdmin: false };
		return { failure: "missing" };
	};
	const hooks: FakeHooks = {};
	const youtube = fakeYtdlp(videos, playlists, hooks);
	const { tools, tags, written } = fakeTools();
	const queued: { name: string; data: { book_id: number } }[] = [];
	const schedules: string[] = [];
	const stopped: string[] = [];
	let taskNumber = 0;
	const enqueue = async (name: "download_audiobook", data: { book_id: number }) => {
		queued.push({ name, data });
		taskNumber += 1;
		return `task-${taskNumber}`;
	};
	const settings = audiobookSettingsService(
		database,
		memo(() => loadAuthSecret(database)),
	);
	if (enabled) await settings.setEnabled(true);
	const covers = fakeCovers();
	/** What the operations told Audiobookshelf, in order. */
	const notified: { reason: string; change: Parameters<Notify>[1] }[] = [];
	const notify: Notify = async (reason, change) => {
		notified.push({ reason, change });
	};
	const downloader = createAudiobookDownloader({
		database,
		root,
		ytdlp: youtube.ytdlp,
		tools,
		enqueue,
		fetch: covers.fetch,
		notify,
		enabled: (executor) => settings.enabled(executor),
	});
	const app = createApp({
		build: { version: "local", revision: "unknown" },
		start: "s1",
		authenticate,
		audiobooks: {
			database,
			root,
			enqueue,
			stopTask: async (taskId) => {
				stopped.push(taskId);
			},
			ytdlp: youtube.ytdlp,
			tools,
			followSchedule: async () => {
				schedules.push("check_audiobooks");
			},
			availability: () => audiobooksAvailability(root),
			notify,
			settings,
			...(audiobookshelf ? { request: audiobookshelf } : {}),
		},
	});
	const request = (path: string, { as = "admin", json, ...init }: RequestInit & { as?: Who; json?: unknown } = {}) => {
		const headers = new Headers(init.headers);
		if (as !== "nobody") headers.set("x-user", as);
		if (json !== undefined) headers.set("Content-Type", "application/json");
		return Promise.resolve(
			app.request(path, { ...init, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) }),
		);
	};
	return {
		database,
		root,
		ids,
		request,
		tags,
		/** Every path the tools tagged, in order. */
		tagged: written,
		youtube,
		queued,
		schedules,
		stopped,
		downloader,
		hooks,
		covers,
		notified,
		settings,
		tools,
		/** Runs the queued downloads in order, as the worker would. */
		async runQueued() {
			const results: (string | null)[] = [];
			while (queued.length > 0) {
				const job = queued.shift();
				if (job) results.push(await downloader.download(job.data.book_id));
			}
			return results;
		},
	};
}
