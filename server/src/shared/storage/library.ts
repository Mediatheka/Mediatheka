import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sql } from "drizzle-orm";
import type { Executor } from "../db/client.ts";
import { wallClock } from "../jobs/crontab.ts";
import { configuredTimeZone } from "../lib/env.ts";
import { mediaFile, newMediaUrl, type Storage, StorageKeyError } from "./storage.ts";

const variants: Record<string, string> = {
	audio_description: "Audiodeskription",
	original_version: "OV",
	original_with_subtitles: "OmU",
	sign_language: "Gebärdensprache",
};
const pad = (n: unknown) => String(n).padStart(2, "0");
const suffix = (id: string) => ` [${createHash("sha256").update(id).digest("hex").slice(0, 10)}]`;

export function safeName(value: string, limit = 80) {
	let result = "";
	for (const c of value
		.normalize("NFC")
		.replace(/[\\/:*?"<>|\p{Cc}]/gu, " ")
		.replace(/\s+/gu, " ")
		.replace(/^[. ]+/, "")) {
		if (Buffer.byteLength(result + c) > limit) break;
		result += c;
	}
	result = result.replace(/[. ]+$/, "");
	return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(result) ? `_${result}` : result;
}

type Item = {
	youtube_id: string;
	channel: { channel_id: string; kind?: unknown };
	title?: unknown;
	published?: unknown;
	season?: unknown;
	episode?: unknown;
	variant?: unknown;
	film_year?: unknown;
};
function dateOf(value: unknown) {
	if (value == null) throw new Error("Missing publication date");
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
	const { year, month, day } = wallClock(
		typeof value === "number" ? value * 1000 : Date.parse(String(value)),
		configuredTimeZone(),
	);
	return `${year}-${pad(month)}-${pad(day)}`;
}
export function libraryName(item: Item, show: string, collision = false) {
	const date = dateOf(item.published),
		year = date.slice(0, 4);
	const extra = collision ? suffix(item.youtube_id) : "";
	let title = String(item.title ?? "");
	if (item.channel.kind === "films") {
		const base = `${safeName(title, 145) || "Untitled"} (${item.film_year ?? year})${extra}`;
		return `films/${base}/${base}.mp4`;
	}
	const label = item.youtube_id.startsWith("ard.") ? variants[String(item.variant)] : undefined;
	if (label) title = title.replace(/\s*\((Audiodeskription|OV|OmU|mit Gebärdensprache)\)\s*$/i, "");
	const season = pad(item.season ?? year);
	const number = item.episode == null ? date : `S${season}E${pad(item.episode)}`;
	const base = [safeName(show.replace(/ \[[a-f0-9]{10}\]$/, ""), 68), number, safeName(title, 72), label]
		.filter(Boolean)
		.join(" - ");
	return `series/${show}/Season ${season}/${base}${extra}.mp4`;
}

export async function info(path: string) {
	return lstat(path).catch((e: NodeJS.ErrnoException) => {
		if (e.code !== "ENOENT") throw e;
		return undefined;
	});
}
export async function checkParents(root: string, url: string) {
	let dir = root;
	for (const part of url.split("/").slice(0, -1)) {
		if (!part || part === "." || part === ".." || part.includes("\\"))
			throw new StorageKeyError("Invalid media directory");
		dir = join(dir, part);
		const entry = await info(dir);
		if (entry && !entry.isDirectory()) throw new StorageKeyError("Expected a real media directory");
	}
}
export function readable(url: string) {
	const parts = url.split("/");
	return (
		(parts.length === 4 && parts[0] === "series" && /^Season \d+$/.test(parts[2] ?? "")) ||
		(parts.length === 3 && parts[0] === "films" && parts[2] === `${parts[1]}.mp4`)
	);
}
export const stem = (url: string) => url.replace(/\.[^./]+$/, "");
export async function companions(root: string, url: string) {
	if (!readable(url)) return [];
	await checkParents(root, url);
	const dir = dirname(url),
		base = stem(url);
	const files = await readdir(mediaFile(root, dir)).catch((e: NodeJS.ErrnoException) => {
		if (e.code !== "ENOENT") throw e;
		return [];
	});
	return files
		.map((file) => `${dir}/${file}`)
		.filter(
			(file) =>
				file.startsWith(`${base}.`) && /^\.(nfo|jpg|png|webp|[a-zA-Z0-9_-]{1,32}\.vtt)$/.test(file.slice(base.length)),
		);
}

export async function removeEmptyFilm(root: string, url: string) {
	if (!url.startsWith("films/") || !readable(url)) return;
	try {
		await checkParents(root, url);
		await rmdir(dirname(mediaFile(root, url)));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST")
			console.warn(`Could not remove film folder for ${url}`, error);
	}
}

export async function lockDestination(tx: Executor, url: string) {
	await tx.rows(sql`SELECT pg_advisory_xact_lock(hashtext(lower(${url})))`);
}

// Allocate under the owner's lock. The unique column also protects shows with identical names.
export async function allocate(tx: Executor, root: string, item: Item) {
	const legacy = newMediaUrl(item.channel, item.youtube_id);
	if (legacy.startsWith("channels/")) return legacy;
	const id = item.channel.channel_id;
	const [owner] = await tx.rows(sql`SELECT name,show_folder FROM channel WHERE id=${id} FOR UPDATE`);
	if (!owner) throw new Error("Missing archive owner");
	let show = String(owner.show_folder ?? "");
	if (show && (/[\\/]/.test(show) || show === "." || show === "..")) throw new StorageKeyError("Invalid show folder");
	if (!show && item.channel.kind === "series") {
		const name = safeName(String(owner.name)) || "Untitled";
		await tx.rows(sql`SELECT pg_advisory_xact_lock(hashtext(lower(${`series/${name}`})))`);
		for (const candidate of [name, name + suffix(id)]) {
			await checkParents(root, `series/${candidate}`);
			if (await info(mediaFile(root, `series/${candidate}`))) continue;
			if ((await tx.rows(sql`SELECT 1 FROM channel WHERE lower(show_folder)=lower(${candidate})`)).length) continue;
			show = candidate;
			await tx.rows(sql`UPDATE channel SET show_folder=${show} WHERE id=${id}`);
			break;
		}
		if (!show) throw new Error("Show folder already occupied");
	}
	for (const collision of [false, true]) {
		const url = libraryName(item, show, collision);
		await lockDestination(tx, url);
		const folderPrefix = item.channel.kind === "films" ? `${dirname(url)}/` : null;
		// A durable plan reserves its destination between transactions and across restarts.
		if (
			(
				await tx.rows(
					sql`SELECT 1 FROM (SELECT CASE WHEN starts_with(key,'move-library:') THEN value::jsonb->>'to' END AS target FROM runtime_value) plans
					WHERE lower(target)=lower(${url}) OR starts_with(lower(target),lower(${folderPrefix}))`,
				)
			).length
		)
			continue;
		await checkParents(root, url);
		if (item.channel.kind === "films") {
			const folder = mediaFile(root, dirname(url));
			// Artwork for this stem is checked by companions. Leave unrelated artwork and Finder files alone.
			if (
				(await info(folder)) &&
				(await readdir(folder)).some(
					(name) => !name.startsWith("._") && /\.(mp4|mkv|webm|mov|avi|m4v|nfo|vtt|srt)$/i.test(name),
				)
			)
				continue;
		} else if (await info(mediaFile(root, url))) continue;
		if ((await companions(root, url)).length) continue;
		if (
			!(
				await tx.rows(
					sql`SELECT 1 FROM video WHERE lower(media_url)=lower(${url}) OR starts_with(lower(media_url),lower(${folderPrefix}))`,
				)
			).length
		)
			return url;
	}
	throw new Error("Media destination already occupied");
}

function xml(value: unknown) {
	return String(value ?? "")
		.replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}
export function nfo(type: string, fields: Record<string, unknown>, id?: unknown) {
	const tags = Object.entries(fields)
		.filter(([, v]) => v != null)
		.map(([k, v]) => `<${k}>${xml(v)}</${k}>`);
	if (id) tags.push(`<uniqueid type="mediatheka" default="true">${xml(id)}</uniqueid>`);
	return ['<?xml version="1.0" encoding="UTF-8"?>', `<${type}>`, ...tags, `</${type}>`, ""].join("\n");
}

export async function tryWriteLibrary(tx: Executor, storage: Storage, id: string, replace = true) {
	try {
		await writeLibrary(tx, storage, id, replace);
	} catch (error) {
		console.warn(`Library sidecars failed for ${id}`, error);
	}
}

export async function writeLibrary(tx: Executor, storage: Storage, id: string, replace = true) {
	const [row] = await tx.rows(
		sql`SELECT v.id,v.media_url,v.title,v.description,v.published,v.duration,v.season,v.episode,v.channel_id,c.name,c.show_folder,c.description AS plot,c.source,c.metadata->'channel_publisher'->>'name' AS publisher FROM video v JOIN channel c ON c.id=v.channel_id WHERE v.id=${id}`,
	);
	if (!row || !readable(String(row.media_url))) return;
	const url = String(row.media_url);
	await checkParents(storage.mediaDir, url);
	const path = mediaFile(storage.mediaDir, url);
	if (!(await info(path))?.isFile()) return;
	const day = row.published == null ? undefined : dateOf(row.published);
	const studio = row.publisher || (url.startsWith("films/") ? row.name : String(row.source).toUpperCase());
	const fields = {
		title: row.title,
		plot: row.description,
		studio,
		runtime:
			Number.isFinite(row.duration) && Number(row.duration) > 0 ? Math.round(Number(row.duration) / 60) : undefined,
	};
	async function save(file: string, data: string | Buffer) {
		if (!replace) {
			const existing = await info(file);
			if (existing && !existing.isFile()) throw new StorageKeyError("Expected a regular library sidecar");
			if (existing) return;
		}
		if (!replace) return writeFile(file, data, { flag: "wx" });
		const tmp = join(dirname(file), `.${randomUUID()}`);
		await writeFile(tmp, data, { flag: "wx" });
		try {
			await rename(tmp, file);
		} catch (error) {
			await unlink(tmp);
			throw error;
		}
	}
	async function art(file: string, source: string) {
		if (!replace && (await info(file))?.isFile()) return;
		if ((await info(source))?.isFile()) await save(file, await readFile(source));
	}
	const channelId = String(row.channel_id);
	if (url.startsWith("series/")) {
		if (url.split("/")[1] !== row.show_folder) throw new StorageKeyError("Inconsistent show folder");
		const folder = dirname(dirname(path)),
			season = Number(url.split("/")[2]?.slice(7));
		await save(join(folder, "tvshow.nfo"), nfo("tvshow", { title: row.name, plot: row.plot, studio }, channelId));
		await save(join(dirname(path), "season.nfo"), nfo("season", { seasonnumber: season, title: `Season ${season}` }));
		await save(
			`${stem(path)}.nfo`,
			nfo("episodedetails", { ...fields, showtitle: row.name, season, episode: row.episode, aired: day }, id),
		);
		for (const [name, artType] of [
			["poster", "thumb"],
			["fanart", "banner"],
		] as const)
			await art(join(folder, `${name}.jpg`), storage.cachePath({ kind: "channel-art", channelId, artType }));
	} else {
		// A chosen film year belongs to the fixed name. Keep the upload date only when it agrees.
		const year = /\((\d{4})\)(?: \[\w+\])?\.mp4$/.exec(url)?.[1] ?? day?.slice(0, 4);
		await save(
			`${stem(path)}.nfo`,
			nfo("movie", { ...fields, year, premiered: year === day?.slice(0, 4) ? day : undefined }, id),
		);
	}
	await art(`${stem(path)}.jpg`, storage.cachePath({ kind: "video-thumb", videoId: id }));
}
