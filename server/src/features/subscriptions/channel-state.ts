import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database, Executor } from "../../shared/db/client.ts";
import { nextOccurrence } from "../../shared/jobs/crontab.ts";
import { CHANNEL_CHECKS } from "../../shared/jobs/index.ts";
import { scheduleCrontab } from "../../shared/jobs/schedules.ts";
import { subscriptionRefusal } from "../../shared/sources/index.ts";

// django:channel/src/index.py YoutubeChannel.change_subscribe and channel_overwrites, with the check-plan seeding of
// channel/src/check_schedule.py they need. The policies are check-policy.ts', the adaptive plan check-plan.ts'.

/**
 * YoutubeChannel.build_json(upload=True): makes sure the channel is indexed, from yt-dlp with its artwork when it is
 * not. features/channels' indexChannel implements it; it throws when the channel cannot be built.
 */
export type IndexChannel = (channelId: string) => Promise<void>;

/** Until the channel indexer is wired: a channel that is not indexed cannot be built, as Django fails without yt-dlp. */
export const cannotIndexChannel: IndexChannel = async (channelId) => {
	throw new Error(`${channelId}: channel indexing from YouTube is not available in this process`);
};

/** check_schedule.next_check: no planned check under "auto" (the adaptive plan decides) or "off". */
export function nextCheck(policy: string, at: Date, timeZone: string): Date | null {
	if (policy === "auto" || policy === "off") return null;
	const cron = scheduleCrontab(policy);
	// next_fixed_check unpacks exactly three fields and fails on anything else.
	if (!cron) throw new Error(`not a channel check schedule: ${policy}`);
	const next = nextOccurrence(cron, at.getTime(), timeZone);
	if (next === null) throw new Error(`channel check schedule ${policy} never occurs`);
	return new Date(next);
}

const scheduleRow = z.object({ schedule: z.string() });

/** lock_global_policy: the channel_checks row, created as "auto" when missing, locked until the transaction ends. */
export async function lockGlobalPolicy(tx: Executor): Promise<string> {
	await tx.rows(sql`
		INSERT INTO task_schedule (name, schedule, task_config) VALUES (${CHANNEL_CHECKS}, 'auto', '{}'::jsonb)
		ON CONFLICT (name) DO NOTHING
	`);
	const [row] = await tx.rows(sql`SELECT schedule FROM task_schedule WHERE name = ${CHANNEL_CHECKS} FOR UPDATE`);
	return scheduleRow.parse(row).schedule;
}

const channelRow = z.object({ subscribed: z.boolean(), check_policy: z.string() });

export type SubscribeDeps = Readonly<{ database: Database; indexChannel: IndexChannel; timeZone: string }>;

/** The channel's source does not let it be subscribed; the message says why and is meant for the person asking. */
export class SubscriptionRefusedError extends Error {
	override name = "SubscriptionRefusedError";
}

/** Throws SubscriptionRefusedError for a channel its source does not let anyone subscribe to. */
export function refuseUnsubscribable(channelId: string): void {
	const refusal = subscriptionRefusal(channelId);
	if (refusal) throw new SubscriptionRefusedError(refusal);
}

/**
 * change_subscribe: indexes the channel when needed, then sets its subscription. Unsubscribing drops the check plan
 * and bumps check_generation, so a scan in flight cannot restore it; a new subscription seeds the next fixed check
 * of its own or the inherited policy.
 */
export async function changeChannelSubscribe(
	deps: SubscribeDeps,
	channelId: string,
	subscribed: boolean,
	now: () => Date = () => new Date(),
): Promise<void> {
	if (subscribed) refuseUnsubscribable(channelId);
	await deps.indexChannel(channelId);
	await deps.database.transaction(async (tx) => {
		const globalPolicy = subscribed ? await lockGlobalPolicy(tx) : null;
		const [found] = await tx.rows(sql`SELECT subscribed, check_policy FROM channel WHERE id = ${channelId} FOR UPDATE`);
		if (!found) throw new Error(`channel ${channelId} disappeared during the subscription change`);
		const before = channelRow.parse(found);
		if (!subscribed) {
			await tx.rows(sql`
				UPDATE channel SET subscribed = false, next_subscription_check = NULL, subscription_schedule = '{}'::jsonb,
					check_generation = check_generation + 1
				WHERE id = ${channelId}
			`);
		} else if (!before.subscribed) {
			const policy = before.check_policy === "inherit" ? (globalPolicy ?? "auto") : before.check_policy;
			const next = nextCheck(policy, now(), deps.timeZone);
			await tx.rows(sql`
				UPDATE channel SET subscribed = true, next_subscription_check = ${next?.toISOString() ?? null}::timestamptz
				WHERE id = ${channelId}
			`);
		}
	});
}

/** Every key ChannelOverwriteSerializer accepts (set_overwrites' valid_keys). */
export const OVERWRITE_KEYS = [
	"auto_ignore_filter",
	"rolling_window_size",
	"rolling_window_shorts_size",
	"download_format",
	"index_playlists",
	"integrate_sponsorblock",
	"subscriptions_channel_size",
	"subscriptions_live_channel_size",
	"subscriptions_shorts_channel_size",
	"subscriptions_variants",
	"download_audio_description",
] as const;

/**
 * channel_overwrites: merges validated overrides into the channel's; null unsets a key and is never stored. The
 * retired autodelete_days goes on every write.
 */
export async function setOverwrites(
	deps: Pick<SubscribeDeps, "database" | "indexChannel">,
	channelId: string,
	overwrites: Record<string, unknown>,
): Promise<void> {
	await deps.indexChannel(channelId);
	const unset = ["autodelete_days", ...Object.keys(overwrites).filter((key) => overwrites[key] === null)];
	const set = Object.fromEntries(Object.entries(overwrites).filter(([, value]) => value !== null));
	await deps.database.rows(sql`
		UPDATE channel
		SET overrides = (overrides - ARRAY[${sql.join(
			unset.map((key) => sql`${key}`),
			sql`, `,
		)}]::text[]) || ${JSON.stringify(set)}::jsonb
		WHERE id = ${channelId}
	`);
}

/** Follows a channel for an account; following twice changes nothing (ChannelFollow get_or_create). */
export async function ensureFollow(executor: Executor, userId: number, channelId: string): Promise<void> {
	await executor.rows(sql`
		INSERT INTO channel_follow (user_id, channel_id, created_at) VALUES (${userId}, ${channelId}, now())
		ON CONFLICT (user_id, channel_id) DO NOTHING
	`);
}
