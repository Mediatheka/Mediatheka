import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, like, lte } from "drizzle-orm";
import type { Context } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { runtimeValue } from "../../shared/db/schema/index.ts";
import { isChannelId } from "../../shared/sources/index.ts";

const PREFIX = "firefox-write:";
const EXTENSION = /^moz-extension:\/\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const FOLLOW = /^(?:POST|DELETE) \/api\/channel\/([^/]+)\/follow\/$/;
const ACTIONS = new Set(["POST /api/user/logout/", "POST /api/channel/request/"]);
const ADMIN = new Set(["POST /api/channel/", "POST /api/download/", "PUT /api/appsettings/cookie/"]);

type Session = { id: string; userId: string };

/** A follow or unfollow of a channel ID of any source. */
function isFollow(operation: string): boolean {
	const channelId = FOLLOW.exec(operation)?.[1];
	return channelId !== undefined && isChannelId(channelId);
}

// Store only a digest. A single conditional DELETE consumes the grant across web processes.
function key(c: Context, session: Session, operation: string, proof: string) {
	const binding = [session.id, session.userId, c.req.header("origin"), operation, proof];
	return PREFIX + createHash("sha256").update(JSON.stringify(binding)).digest("hex");
}

export function firefoxWrites({ db }: Database) {
	return {
		async issue(c: Context, session: Session, admin: boolean) {
			const operation = c.req.header("X-YTA-Operation") ?? "";
			if (
				!EXTENSION.test(c.req.header("origin") ?? "") ||
				c.req.header("X-YTA-Account") !== String(session.userId) ||
				!(ACTIONS.has(operation) || isFollow(operation) || (admin && ADMIN.has(operation)))
			)
				return null;
			const proof = randomBytes(32).toString("hex");
			const now = Date.now();
			await db
				.delete(runtimeValue)
				.where(and(like(runtimeValue.key, `${PREFIX}%`), lte(runtimeValue.expiresAt, new Date(now))));
			await db
				.insert(runtimeValue)
				.values({ key: key(c, session, operation, proof), value: "", expiresAt: new Date(now + 30_000) });
			return proof;
		},
		async consume(c: Context, session: Session, proof: string) {
			if (!/^[0-9a-f]{64}$/.test(proof) || c.req.url.includes("?")) return false;
			const operation = `${c.req.method} ${c.req.path}`;
			const rows = await db
				.delete(runtimeValue)
				.where(and(eq(runtimeValue.key, key(c, session, operation, proof)), gt(runtimeValue.expiresAt, new Date())))
				.returning({ key: runtimeValue.key });
			return rows.length === 1;
		},
	};
}
