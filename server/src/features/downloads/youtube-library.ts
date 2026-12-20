import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { unstorableText } from "../../shared/lib/storable-text.ts";
import type { ParsedUrl } from "../../shared/lib/url-parser.ts";
import { videoUrl, youtube } from "../../shared/sources/index.ts";
import {
	episodeId,
	filmId,
	filmsId,
	libraryLink,
	seriesEntries,
	seriesId,
} from "../../shared/sources/youtube/library.ts";
import type { PendingDeps } from "./pending.ts";

export function checkTitle(value: unknown) {
	if (typeof value !== "string" || unstorableText(value) || /\p{Cc}/u.test(value))
		throw new Error("YouTube title contains text the archive cannot store. Set a title.");
}

export async function libraryMessage(database: Database, link: string, kind: LibraryAdd["kind"]) {
	const entry = libraryLink(link, kind);
	if (!entry) return;
	const id = kind === "series" ? seriesId(entry.url) : filmId(entry.url);
	const [row] = await database.rows(
		kind === "series"
			? sql`SELECT name FROM channel WHERE id=${id}`
			: sql`SELECT title AS name FROM video WHERE id=${id} UNION ALL SELECT title FROM download WHERE id=${id} AND status <> 'ignore' LIMIT 1`,
	);
	if (row)
		return `Already in the archive as “${row.name}”. The name and ${kind === "series" ? "season" : "year"} were kept.`;
}

const title = z
	.string()
	.trim()
	.min(1)
	.max(300)
	.regex(/^[^\p{Cc}]+$/u)
	.optional();
export const libraryAdd = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("series"), title, season: z.int().min(0).max(9999).optional() }),
	z.strictObject({ kind: z.literal("film"), title, year: z.int().min(1000).max(9999).optional() }),
]);
export type LibraryAdd = z.infer<typeof libraryAdd>;
// Keep enough of a successful extraction to queue it later if the window grows.
export const episodeDetails = z.object({
	published: z.number().nullable(),
	title: z.string().optional(),
	duration: z.string().optional(),
	vid_thumb_url: z.string().nullable().optional(),
});
type Details = z.infer<typeof episodeDetails>;
const orderSchema = z.object({
	season: z.int(),
	numbers: z.record(z.string(), z.int().positive()),
	details: z.record(z.string(), episodeDetails).default({}),
});

export function saveEpisodeDetails(db: Executor, owner: string, details: Map<string, Details>) {
	// Merge under the update lock so another scan's new numbers and dates survive.
	return db.rows(sql`UPDATE channel SET playlist_order=jsonb_set(playlist_order,'{details}',
		coalesce(playlist_order->'details','{}'::jsonb) || ${JSON.stringify(Object.fromEntries(details))}::jsonb)
		WHERE id=${owner}`);
}

// Keep the first assignment even if a later listing drops an episode or a
// retention policy removes its file. Concurrent scans append under the row lock.
export async function numberEpisodes(database: Database, owner: string, listed: string[]) {
	return database.transaction(async (tx) => {
		const [row] = await tx.rows(
			sql`SELECT playlist_order, overrides->'rolling_window_size' AS size FROM channel WHERE id=${owner} FOR UPDATE`,
		);
		// After restoring a library from MP4 tags, recover the original numbers,
		// including gaps, before assigning any new ones.
		const restored =
			row?.playlist_order == null
				? await tx.rows(sql`SELECT id,season,episode FROM video WHERE channel_id=${owner} AND episode IS NOT NULL`)
				: [];
		const order = orderSchema.parse(
			row?.playlist_order ?? {
				season: restored[0]?.season,
				numbers: Object.fromEntries(restored.map((r) => [r.id, r.episode])),
			},
		);
		const numbers = new Map(Object.entries(order.numbers));
		let last = 0;
		for (const n of numbers.values()) last = Math.max(last, n);
		for (const id of listed) if (!numbers.has(id)) numbers.set(id, ++last);
		const details = new Map(Object.entries(order.details));
		if (Object.keys(order.numbers).some((id) => !details.has(id))) {
			const stored = await tx.rows(sql`
				SELECT id, extract(epoch FROM published)::float8 AS published FROM video WHERE channel_id=${owner}
				UNION ALL SELECT id, (metadata->>'published')::float8 FROM download WHERE channel_id=${owner} AND status='pending'
			`);
			for (const { id, published } of stored) {
				if (typeof id === "string" && numbers.has(id) && !details.has(id))
					details.set(id, episodeDetails.parse({ published }));
			}
		}
		if (
			restored.length ||
			numbers.size !== Object.keys(order.numbers).length ||
			details.size !== Object.keys(order.details).length
		)
			await tx.rows(
				sql`UPDATE channel SET playlist_order=${JSON.stringify({ season: order.season, numbers: Object.fromEntries(numbers), details: Object.fromEntries(details) })}::jsonb WHERE id=${owner}`,
			);
		return {
			season: order.season,
			numbers,
			details,
			limit: z.int().positive().nullable().parse(row?.size),
		};
	});
}

// Flat playlist listings lack reliable dates. Rank the extracted dates with
// archived and queued episodes, even those no longer on the playlist.
export async function latestEpisodes(
	database: Database,
	owner: string,
	limit: number,
	candidates: readonly Record<string, unknown>[],
) {
	const dates = candidates.map(({ youtube_id: id, published, episode }) => ({ id, published, episode }));
	const rows = await database.rows(sql`
		SELECT id FROM (
			SELECT id, extract(epoch FROM published) AS published, episode
			FROM video WHERE channel_id=${owner} AND episode IS NOT NULL
			UNION ALL
			SELECT id, (metadata->>'published')::numeric, (metadata->>'episode')::int
			FROM download WHERE channel_id=${owner} AND status='pending'
			UNION ALL
			SELECT id, published, episode FROM jsonb_to_recordset(${JSON.stringify(dates)}::jsonb)
				AS candidate(id text, published numeric, episode int)
		) episodes ORDER BY published DESC NULLS LAST, episode DESC LIMIT ${limit}
	`);
	return new Set(rows.map((row) => row.id));
}

export async function prepareLibrary(deps: PendingDeps, entry: ParsedUrl, options: LibraryAdd) {
	const series = options.kind === "series";
	if (
		series
			? entry.type !== "playlist" || !/^[\w-]{2,128}$/.test(entry.url)
			: entry.type !== "video" || !/^[\w-]{11}$/.test(entry.url)
	)
		throw new Error("Expected one YouTube link of the selected kind");
	const owner = series ? seriesId(entry.url) : filmsId;
	let name = "YouTube";
	let order = null;
	let exists = false;
	let firstInfo: Awaited<ReturnType<PendingDeps["ytdlp"]["extractInfo"]>> | undefined;
	let entries: { id: string; vid_type: string }[] | undefined;
	if (series) {
		const result = await deps.ytdlp.listEntries(youtube.playlistUrl(entry.url));
		if (!result.ok || result.value.id !== entry.url) throw new Error("Cannot read YouTube playlist");
		name = options.title ?? String(result.value.title ?? entry.url);
		entries = seriesEntries(owner, result.value.entries);
		const first = entries[0];
		if (!first) throw new Error("Playlist has no videos");
		const [existing] = await deps.database.rows(
			sql`SELECT name, playlist_order->'season' AS season FROM channel WHERE id=${owner}`,
		);
		exists = !!existing;
		if (existing) name = String(existing.name);
		checkTitle(name);
		let season = typeof existing?.season === "number" ? existing.season : options.season;
		if (season === undefined) {
			const info = await deps.ytdlp.extractInfo(videoUrl(first.id));
			if (!info.ok || episodeId(owner, info.value.id) !== first.id)
				throw new Error("Cannot read first episode. Set a season number.");
			firstInfo = info;
			season =
				Number(String(info.value.upload_date ?? "").slice(0, 4)) ||
				new Date(Number(info.value.timestamp) * 1000).getUTCFullYear();
			if (!Number.isInteger(season)) throw new Error("Missing first publication year. Set a season number.");
		}
		order = { season, numbers: Object.fromEntries(entries.map((e, i) => [e.id, i + 1])) };
	}
	const insert = sql`
		INSERT INTO channel(id,source,kind,name,active,subscribed,last_refresh,overrides,metadata,
			subscription_schedule,check_generation,check_policy,playlist_order)
		VALUES(${owner},'youtube',${series ? "series" : "films"},${name},true,false,${Math.floor(Date.now() / 1000)},
			'{}','{"channel_tabs":["videos"]}','{}',0,'inherit',${order ? JSON.stringify(order) : null}::jsonb)
		ON CONFLICT(id) DO NOTHING RETURNING id
	`;
	if (!series) await deps.database.rows(insert);
	const fresh =
		order && !exists
			? {
					insert,
					channel: { channel_id: owner, channel_name: name },
					numbering: {
						season: order.season,
						numbers: new Map(Object.entries(order.numbers)),
						details: new Map<string, Details>(),
						limit: null,
					},
				}
			: null;
	const target: ParsedUrl = {
		type: series ? "channel" : "video",
		url: series ? owner : filmId(entry.url),
		vid_type: "videos",
	};
	return { target, entries, firstInfo, fresh };
}
