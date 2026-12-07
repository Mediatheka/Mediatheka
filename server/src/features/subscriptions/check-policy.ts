import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../shared/db/client.ts";
import { CHANNEL_CHECKS } from "../../shared/jobs/index.ts";
import { drfDateTime } from "../../shared/lib/datetime.ts";
import { length, strip } from "../../shared/lib/python.ts";
import { ScheduleRuleError, validateCron } from "../tasks/index.ts";
import { lockGlobalPolicy, nextCheck } from "./channel-state.ts";

// backend/channel/src/check_schedule.py: the global channel check policy (the channel_checks row of task_schedule,
// "auto" when missing) and each channel's own policy or "inherit". "auto" follows the adaptive plan, "off" never
// checks, a fixed policy is a "minute hour day_of_week" schedule in the TZ zone.

/** validate_policy rejected the value; the message is Django's. */
export class PolicyError extends Error {}

/** The effective policy of channel c: its own, or the global one when it inherits (effective_policy_expression). */
export const EFFECTIVE_POLICY = sql.raw(`CASE WHEN c.check_policy = 'inherit' THEN COALESCE(
	(SELECT s.schedule FROM task_schedule s WHERE s.name = '${CHANNEL_CHECKS}'), 'auto'
) ELSE c.check_policy END`);

/** global_policy */
export async function globalPolicy(database: Database): Promise<string> {
	const [row] = await database.rows(sql`SELECT schedule FROM task_schedule WHERE name = ${CHANNEL_CHECKS}`);
	return row ? z.string().parse(row.schedule) : "auto";
}

/** validate_policy: a stripped policy, or PolicyError. "inherit" is a channel's only. */
export function validatePolicy(value: unknown, { channel }: { channel: boolean }): string {
	if (typeof value !== "string" || !strip(value) || length(value) > 128)
		throw new PolicyError("Enter a valid schedule.");
	const policy = strip(value);
	if (channel && policy === "inherit") return policy;
	try {
		validateCron(policy);
	} catch (error) {
		if (error instanceof ScheduleRuleError) throw new PolicyError(error.message);
		throw error;
	}
	return policy;
}

/** The channel to change does not exist (Channel.DoesNotExist). */
export class UnknownChannelError extends Error {}

/**
 * save_policy: the global policy without channelId, else the channel's. A change replans every affected channel
 * from now: the next fixed check, or none under "auto" and "off", and bumps check_generation so a check in flight
 * cannot restore the old plan. Both lock the global row, which serializes them.
 */
export async function savePolicy(
	database: Database,
	{
		policy,
		channelId,
		timeZone,
		now = new Date(),
	}: { policy: string; channelId?: string; timeZone: string; now?: Date },
): Promise<void> {
	await database.transaction(async (tx) => {
		const current = await lockGlobalPolicy(tx);
		if (channelId === undefined) {
			if (current === policy) return;
			const next = nextCheck(policy, now, timeZone);
			await tx.rows(sql`UPDATE task_schedule SET schedule = ${policy} WHERE name = ${CHANNEL_CHECKS}`);
			await tx.rows(sql`
				UPDATE channel SET next_subscription_check = ${next?.toISOString() ?? null}::timestamptz,
					subscription_schedule = '{}'::jsonb, check_generation = check_generation + 1
				WHERE check_policy = 'inherit'
			`);
			return;
		}
		const [found] = await tx.rows(sql`SELECT check_policy FROM channel WHERE id = ${channelId} FOR UPDATE`);
		if (!found) throw new UnknownChannelError(channelId);
		if (found.check_policy === policy) return;
		const next = nextCheck(policy === "inherit" ? current : policy, now, timeZone);
		await tx.rows(sql`
			UPDATE channel SET check_policy = ${policy}, next_subscription_check = ${next?.toISOString() ?? null}::timestamptz,
				subscription_schedule = '{}'::jsonb, check_generation = check_generation + 1
			WHERE id = ${channelId}
		`);
	});
}

export type GlobalPolicy = { schedule: string; timezone: string };
export type ChannelPolicy = {
	schedule: string;
	effective: string;
	source: "global" | "channel";
	subscribed: boolean;
	next_due: string | null;
	last_check: unknown;
	reason: unknown;
	timezone: string;
};

const channelRow = z.object({
	check_policy: z.string(),
	effective: z.string(),
	subscribed: z.boolean(),
	due: z.string().nullable(),
	state: z.unknown(),
});

/** Python's dict.get on the stored plan, None for anything that is not a dict. */
function stateValue(state: unknown, key: string): unknown {
	if (typeof state !== "object" || state === null || Array.isArray(state)) return null;
	return Object.hasOwn(state, key) ? (state as Record<string, unknown>)[key] : null;
}

/** describe_policy of the global policy. */
export async function describeGlobalPolicy(database: Database, timeZone: string): Promise<GlobalPolicy> {
	return { schedule: await globalPolicy(database), timezone: timeZone };
}

/**
 * describe_policy of one channel, null when it does not exist. next_due is isoformat() in the TZ zone; the result of
 * the last check shows while the channel is subscribed and checked, the plan's reason only under "auto".
 */
export async function describeChannelPolicy(
	database: Database,
	channelId: string,
	timeZone: string,
): Promise<ChannelPolicy | null> {
	const [row] = await database.rows(sql`
		SELECT c.check_policy, ${EFFECTIVE_POLICY} AS effective, c.subscribed, c.subscription_schedule AS state,
			to_char(c.next_subscription_check AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS due
		FROM channel c WHERE c.id = ${channelId}
	`);
	if (!row) return null;
	const channel = channelRow.parse(row);
	const policy = channel.effective;
	const due = channel.subscribed ? channel.due : null;
	const checked = channel.subscribed && policy !== "off";
	return {
		schedule: channel.check_policy,
		effective: policy,
		source: channel.check_policy === "inherit" ? "global" : "channel",
		subscribed: channel.subscribed,
		// datetime.isoformat() writes UTC as +00:00, DRF's fields as Z.
		next_due: due && policy !== "off" ? drfDateTime(due, timeZone).replace(/Z$/, "+00:00") : null,
		last_check: checked ? stateValue(channel.state, "last_check") : null,
		reason: due && policy === "auto" ? stateValue(channel.state, "reason") : null,
		timezone: timeZone,
	};
}
