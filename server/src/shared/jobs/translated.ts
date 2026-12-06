import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { Database } from "../db/client.ts";
import { isTaskName } from "./catalog.ts";
import { type JobRegistry, sendJob } from "./queue.ts";
import { setStatus } from "./run.ts";

// The cutover translated outstanding Procrastinate jobs into task_run.payload (the server migration design
// "Procrastinate"). The worker queues each exactly once: the row is locked, the job sent and the payload cleared
// in one transaction, so a second worker starting at the same time skips or no longer sees it.

const row = z.object({ task_id: z.string(), name: z.string(), payload: z.unknown() });
const payload = z.object({
	task_name: z.string(),
	args: z.array(z.unknown()),
	kwargs: z.record(z.string(), z.unknown()),
});

export type TranslatedReport = { queued: string[]; failed: string[] };

/** Django's call task(*args, **kwargs) as the job's data object: positional arguments get their parameter names. */
export function translateArguments(
	positional: readonly string[],
	{ args, kwargs }: { args: readonly unknown[]; kwargs: Readonly<Record<string, unknown>> },
): Record<string, unknown> | string {
	if (args.length > positional.length)
		return `${args.length} positional arguments, expected at most ${positional.length}`;
	const data: Record<string, unknown> = {};
	for (const [index, value] of args.entries()) data[positional[index] as string] = value;
	for (const [key, value] of Object.entries(kwargs)) {
		if (Object.hasOwn(data, key)) return `argument ${key} given twice`;
		data[key] = value;
	}
	return data;
}

export async function enqueueTranslatedJobs({
	database,
	boss,
	jobs,
	log = () => {},
}: {
	database: Database;
	boss: PgBoss;
	jobs: JobRegistry;
	log?: (line: string) => void;
}): Promise<TranslatedReport> {
	const report: TranslatedReport = { queued: [], failed: [] };
	for (;;) {
		const done = await database.transaction(async (tx) => {
			const [found] = await tx.rows(sql`
				SELECT task_id, name, payload FROM task_run WHERE payload IS NOT NULL
				ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
			`);
			if (found === undefined) return true;
			const { task_id: taskId, name } = row.parse(found);
			const problem = (() => {
				const parsed = payload.safeParse(found.payload);
				if (!parsed.success) return "unreadable payload";
				if (!isTaskName(parsed.data.task_name) || parsed.data.task_name !== name) {
					return `payload of task ${parsed.data.task_name} on a ${name} run`;
				}
				const definition = jobs.get(parsed.data.task_name);
				if (!definition) return `unknown task ${parsed.data.task_name}`;
				const data = translateArguments(definition.positional, parsed.data);
				if (typeof data === "string") return data;
				const valid = definition.schema.safeParse(data);
				if (!valid.success) return z.prettifyError(valid.error);
				return { name: definition.name, data: valid.data };
			})();
			if (typeof problem === "string") {
				await setStatus(tx, taskId, "FAILURE", { result: `Outstanding job could not be queued: ${problem}` });
				report.failed.push(taskId);
				log(`outstanding task ${taskId} (${name}) failed: ${problem}`);
			} else {
				await sendJob(boss, tx, problem.name, { task_id: taskId, data: problem.data });
				await tx.rows(sql`UPDATE task_run SET status = 'PENDING' WHERE task_id = ${taskId}`);
				report.queued.push(taskId);
				log(`outstanding task ${taskId} (${name}) queued`);
			}
			await tx.rows(sql`UPDATE task_run SET payload = NULL WHERE task_id = ${taskId}`);
			return false;
		});
		if (done) return report;
	}
}
