import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { drfDateTime } from "../../shared/lib/datetime.ts";
import { PY_SPACE, pyStr, pyStrip } from "../../shared/lib/drf-fields.ts";
import { length } from "../../shared/lib/python.ts";
import { urlparse } from "../../shared/lib/url-parser.ts";
import { getSettings } from "../settings/index.ts";
import { ensureFollow } from "./channel-state.ts";
import { applyDefault, applyPreset, type Config, type Enqueue } from "./presets.ts";

// backend/channel/src/request.py and the request views of channel/views.py: accounts ask admins to add a channel;
// duplicates merge into one pending row whose requesters all follow the channel once it is indexed.

export const MAX_PENDING_PER_USER = 20;
const MAX_URL_LENGTH = 300;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const TABS = new Set(["featured", "videos", "shorts", "streams", "live", "playlists", "about"]);
const ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
// Python's \w on str: letters, digits and underscore of any script.
const HANDLE_RE = /^@[\p{L}\p{N}_.-]{3,100}$/u;
const NAME_RE = /^[\p{L}\p{N}_.%-]{1,100}$/u;
const WHITESPACE = new RegExp(`[${PY_SPACE}]`, "u");
const BASE = "https://www.youtube.com/";

export const PENDING = "pending";
export const APPROVED = "approved";
export const REJECTED = "rejected";

/** A ValueError of parse_channel_input; its message is the API's error. */
export class ChannelAddressError extends Error {}

/** A ValueError of urllib's port property. */
function portOf(hostinfo: string): number | null {
	const bracket = hostinfo.indexOf("[");
	const port =
		bracket >= 0
			? (() => {
					const rest = hostinfo.slice(bracket + 1);
					const close = rest.indexOf("]");
					const after = close >= 0 ? rest.slice(close + 1) : "";
					const colon = after.indexOf(":");
					return colon >= 0 ? after.slice(colon + 1) : "";
				})()
			: hostinfo.includes(":")
				? hostinfo.slice(hostinfo.indexOf(":") + 1)
				: "";
	if (!port) return null;
	if (!/^[0-9]+$/.test(port)) {
		throw new ChannelAddressError(`Port could not be cast to integer value as ${pyStr([port]).slice(1, -1)}`);
	}
	const value = Number(port);
	if (value > 65535) throw new ChannelAddressError("Port out of range 0-65535");
	return value;
}

/** _path_segments: a bare handle, or the path of a YouTube URL. */
function pathSegments(value: string): string[] {
	if (value.startsWith("@")) return [value];
	const parsed = urlparse(value.includes("://") ? value : `https://${value}`);
	if (parsed.scheme !== "http" && parsed.scheme !== "https") throw new ChannelAddressError("invalid channel address");
	const at = parsed.netloc.lastIndexOf("@");
	const userinfo = at >= 0 ? parsed.netloc.slice(0, at) : null;
	const hostinfo = at >= 0 ? parsed.netloc.slice(at + 1) : parsed.netloc;
	const colon = userinfo?.indexOf(":") ?? -1;
	const username = userinfo === null ? null : colon >= 0 ? userinfo.slice(0, colon) : userinfo;
	const password = userinfo !== null && colon >= 0 ? userinfo.slice(colon + 1) : null;
	if (username || password || portOf(hostinfo)) throw new ChannelAddressError("invalid channel address");
	const bracket = hostinfo.indexOf("[");
	const hostname = (bracket >= 0 ? hostinfo.slice(bracket + 1).split("]")[0] : hostinfo.split(":")[0]) ?? "";
	if (!HOSTS.has(hostname.toLowerCase())) throw new ChannelAddressError("not a YouTube channel address");
	return parsed.path.replace(/^\/+|\/+$/g, "").split("/");
}

/**
 * parse_channel_input: the canonical URL and, when the input names it, the channel ID. No network. Only YouTube
 * channel forms pass: a UC… ID, @handle, and URLs of /channel/UC…, /@handle, /c/name, /user/name with an optional tab.
 */
export function parseChannelInput(raw: string): { url: string; channelId: string | null } {
	const value = pyStrip(raw ?? "");
	if (!value || length(value) > MAX_URL_LENGTH || WHITESPACE.test(value)) {
		throw new ChannelAddressError("invalid channel address");
	}
	if (ID_RE.test(value)) return { url: `${BASE}channel/${value}`, channelId: value };
	let segments = pathSegments(value);
	if (segments.length > 1 && TABS.has(segments.at(-1) ?? "")) segments = segments.slice(0, -1);
	const [first = "", second = ""] = segments;
	if (segments.length === 1 && HANDLE_RE.test(first)) return { url: `${BASE}${first}`, channelId: null };
	if (segments.length === 2 && NAME_RE.test(second)) {
		if (first === "channel" && ID_RE.test(second)) return { url: `${BASE}channel/${second}`, channelId: second };
		if (first === "c" || first === "user") return { url: `${BASE}${first}/${second}`, channelId: null };
	}
	throw new ChannelAddressError("not a YouTube channel address");
}

/** The account reached the cap of pending requests. */
export class TooManyRequestsError extends Error {}

/** request_wire: what the requester sees, plus requested_by and the requester count for admins. */
export type RequestWire = {
	id: number;
	url: string;
	channel_id: string | null;
	status: string;
	reason: string;
	created_at: string;
	decided_at: string | null;
	requested_by?: string;
	requesters?: number;
};

const wireRow = z.object({
	id: z.coerce.number(),
	url: z.string(),
	channel_id: z.string().nullable(),
	status: z.string(),
	reason: z.string(),
	created_at: z.string(),
	decided_at: z.string().nullable(),
	requested_by: z.string(),
	requesters: z.coerce.number(),
});

const WIRE_COLUMNS = sql`
	r.id, r.url, r.channel_id, r.status, r.reason,
	to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS created_at,
	to_char(r.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS decided_at,
	(SELECT u.username FROM app_user u WHERE u.id = r.requested_by_id) AS requested_by,
	(SELECT count(*) FROM channel_request_requester m WHERE m.request_id = r.id) AS requesters
`;

function toWire(row: Record<string, unknown>, timeZone: string, admin: boolean): RequestWire {
	const item = wireRow.parse(row);
	return {
		id: item.id,
		url: item.url,
		channel_id: item.channel_id,
		status: item.status,
		reason: item.reason,
		created_at: drfDateTime(item.created_at, timeZone),
		decided_at: item.decided_at === null ? null : drfDateTime(item.decided_at, timeZone),
		...(admin ? { requested_by: item.requested_by, requesters: item.requesters } : {}),
	};
}

export async function requestWire(
	executor: Executor,
	requestId: number,
	timeZone: string,
	admin: boolean,
): Promise<RequestWire> {
	const [row] = await executor.rows(sql`SELECT ${WIRE_COLUMNS} FROM channel_request r WHERE r.id = ${requestId}`);
	if (!row) throw new Error(`channel request ${requestId} disappeared`);
	return toWire(row, timeZone, admin);
}

/** The account's own requests, newest first, at most 100; never anyone else's. */
export async function ownRequests(executor: Executor, userId: number, timeZone: string): Promise<RequestWire[]> {
	const rows = await executor.rows(sql`
		SELECT ${WIRE_COLUMNS} FROM channel_request r
		WHERE r.id IN (SELECT request_id FROM channel_request_requester WHERE user_id = ${userId})
		ORDER BY r.created_at DESC, r.id DESC LIMIT 100
	`);
	return rows.map((row) => toWire(row, timeZone, false));
}

/** Every pending request, oldest first, at most 500, as admins see them. */
export async function pendingRequests(executor: Executor, timeZone: string): Promise<RequestWire[]> {
	const rows = await executor.rows(sql`
		SELECT ${WIRE_COLUMNS} FROM channel_request r WHERE r.status = ${PENDING}
		ORDER BY r.created_at, r.id LIMIT 500
	`);
	return rows.map((row) => toWire(row, timeZone, true));
}

export type CreatedRequest =
	| { kind: "indexed"; channelId: string }
	| { kind: "merged" | "created"; requestId: number; channelId: string | null };

const idRow = z.object({ id: z.coerce.number() });

async function create(
	database: Database,
	userId: number,
	url: string,
	channelId: string | null,
): Promise<CreatedRequest> {
	if (channelId) {
		const [indexed] = await database.rows(sql`SELECT 1 FROM channel WHERE id = ${channelId}`);
		if (indexed) {
			await ensureFollow(database, userId, channelId);
			return { kind: "indexed", channelId };
		}
	}
	return database.transaction(async (tx) => {
		const match = channelId ? sql`channel_id = ${channelId}` : sql`upper(url) = upper(${url})`;
		const [existingRow] = await tx.rows(sql`
			SELECT id, channel_id FROM channel_request WHERE ${match} AND status = ${PENDING} ORDER BY created_at, id LIMIT 1
		`);
		const existing = existingRow ? idRow.parse(existingRow).id : null;
		const existingChannel = (existingRow?.channel_id as string | null | undefined) ?? null;
		if (existing !== null) {
			const [member] = await tx.rows(sql`
				SELECT 1 FROM channel_request_requester WHERE request_id = ${existing} AND user_id = ${userId}
			`);
			if (member) return { kind: "merged", requestId: existing, channelId: existingChannel };
		}
		const [pending] = await tx.rows(sql`
			SELECT count(*) AS count FROM channel_request r
			JOIN channel_request_requester m ON m.request_id = r.id
			WHERE r.status = ${PENDING} AND m.user_id = ${userId}
		`);
		if (Number(pending?.count ?? 0) >= MAX_PENDING_PER_USER) throw new TooManyRequestsError();
		if (existing !== null) {
			await tx.rows(sql`INSERT INTO channel_request_requester (request_id, user_id) VALUES (${existing}, ${userId})`);
			return { kind: "merged", requestId: existing, channelId: existingChannel };
		}
		const [created] = await tx.rows(sql`
			INSERT INTO channel_request (channel_id, url, status, reason, created_at, requested_by_id)
			VALUES (${channelId}, ${url}, ${PENDING}, '', now(), ${userId}) RETURNING id
		`);
		const requestId = idRow.parse(created).id;
		await tx.rows(sql`INSERT INTO channel_request_requester (request_id, user_id) VALUES (${requestId}, ${userId})`);
		return { kind: "created", requestId, channelId };
	});
}

function isUniqueViolation(error: unknown): boolean {
	for (let cause: unknown = error; cause; cause = (cause as { cause?: unknown }).cause) {
		if (typeof cause === "object" && (cause as { code?: unknown }).code === "23505") return true;
	}
	return false;
}

/**
 * create_request: an indexed channel is followed at once, no request; otherwise the account joins the pending request
 * for the channel or creates one. Throws ChannelAddressError and TooManyRequestsError.
 */
export async function createRequest(database: Database, userId: number, raw: string): Promise<CreatedRequest> {
	const { url, channelId } = parseChannelInput(raw);
	try {
		return await create(database, userId, url, channelId);
	} catch (error) {
		// Lost a race on the one-pending-per-channel index: merge into the winner.
		if (!isUniqueViolation(error)) throw error;
		return create(database, userId, url, channelId);
	}
}

const decisionRow = z.object({
	id: z.coerce.number(),
	status: z.string(),
	channel_id: z.string().nullable(),
	url: z.string(),
});
export type LockedRequest = z.infer<typeof decisionRow>;

/** The request row locked for a decision, or undefined. */
export async function lockRequest(tx: Executor, requestId: number): Promise<LockedRequest | undefined> {
	const [row] = await tx.rows(
		sql`SELECT id, status, channel_id, url FROM channel_request WHERE id = ${requestId} FOR UPDATE`,
	);
	return row ? decisionRow.parse(row) : undefined;
}

/** decide: records an admin's decision; only an approval keeps a preset. */
export async function decide(
	tx: Executor,
	requestId: number,
	adminId: number,
	decision: { approved: boolean; reason: string; preset?: string; keepLatest?: number },
): Promise<void> {
	const { approved } = decision;
	await tx.rows(sql`
		UPDATE channel_request SET status = ${approved ? APPROVED : REJECTED}, reason = ${decision.reason},
			preset = ${approved ? (decision.preset ?? null) : null},
			preset_size = ${approved ? (decision.keepLatest ?? null) : null},
			decided_at = now(), decided_by_id = ${adminId}
		WHERE id = ${requestId}
	`);
}

const approvedRow = z.object({
	id: z.coerce.number(),
	followed: z.boolean(),
	preset: z.string().nullable(),
	preset_size: z.number().nullable(),
});

/**
 * fulfil_requests: every approved request for the channel that has not been fulfilled gets its preset (or the global
 * default) applied and its requesters follow the channel, once. source, the address subscribe_to started with,
 * resolves requests whose channel ID was unknown. The row lock serialises the approve view and the subscribe task;
 * preset, queued job, follows and followed_at commit together. Answers whether an approved request exists, i.e.
 * whether approval already decided the preset.
 */
export async function fulfilRequests(
	deps: Readonly<{ database: Database; enqueue: Enqueue }>,
	channelId: string,
	source?: string,
): Promise<boolean> {
	return deps.database.transaction(async (tx) => {
		const bySource = source ? sql` OR (channel_id IS NULL AND upper(url) = upper(${source}))` : sql``;
		const rows = await tx.rows(sql`
			SELECT id, followed_at IS NOT NULL AS followed, preset, preset_size FROM channel_request
			WHERE (channel_id = ${channelId}${bySource}) AND status = ${APPROVED}
			ORDER BY id FOR UPDATE
		`);
		for (const item of rows.map((row) => approvedRow.parse(row))) {
			if (item.followed) continue;
			const context = { executor: tx, enqueue: deps.enqueue, config: (await getSettings(tx)) as unknown as Config };
			if (item.preset) await applyPreset(context, channelId, item.preset, item.preset_size);
			else await applyDefault(context, channelId);
			await tx.rows(sql`
				INSERT INTO channel_follow (user_id, channel_id, created_at)
				SELECT user_id, ${channelId}, now() FROM channel_request_requester WHERE request_id = ${item.id} ORDER BY id
				ON CONFLICT (user_id, channel_id) DO NOTHING
			`);
			await tx.rows(
				sql`UPDATE channel_request SET channel_id = ${channelId}, followed_at = now() WHERE id = ${item.id}`,
			);
		}
		return rows.length > 0;
	});
}
