import { sql } from "drizzle-orm";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import type { Database } from "../db/client.ts";
import { isTaskName } from "./catalog.ts";
import { bossDb } from "./claim.ts";
import type { JobRegistry } from "./queue.ts";
import { setStatus } from "./run.ts";

// The cutover translated outstanding Procrastinate jobs into task_run.payload of PENDING runs (the database migration,
// the server migration design "Procrastinate"). The worker queues each exactly once: the row is locked, the job sent
// and the payload cleared in one transaction. A second worker starting at the same time waits for a locked row
// rather than skipping it, so a worker lost before its commit cannot leave a payload behind, and every worker returns
// only once no PENDING payload is left. The job's data is built from the payload inside PostgreSQL: JavaScript only
// validates it, so no JSON number loses precision on its way into the queue.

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
		const found = await database.transaction(async (tx) => {
			// Without SKIP LOCKED: a row another worker holds is waited for, then seen without its payload or taken over.
			const [locked] = await tx.rows(sql`
				SELECT task_id, name, payload FROM task_run WHERE payload IS NOT NULL AND status = 'PENDING'
				ORDER BY id LIMIT 1 FOR UPDATE
			`);
			if (locked === undefined) return false;
			const { task_id: taskId, name } = row.parse(locked);
			const problem = (() => {
				const parsed = payload.safeParse(locked.payload);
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
				return definition;
			})();
			if (typeof problem === "string") {
				await setStatus(tx, taskId, "FAILURE", { result: `Outstanding job could not be queued: ${problem}` });
				report.failed.push(taskId);
				log(`outstanding task ${taskId} (${name}) failed: ${problem}`);
			} else {
				const id = await boss.send(problem.name, {}, { db: bossDb(tx) });
				if (id === null) throw new Error(`pg-boss did not accept outstanding task ${taskId}`);
				// Django's call task(*args, **kwargs) as the job's data, as translateArguments builds it, on the jsonb values.
				await tx.rows(sql`
					UPDATE pgboss.job j SET data = jsonb_build_object('task_id', t.task_id, 'data',
						COALESCE((
							SELECT jsonb_object_agg(p.name, t.payload -> 'args' -> (p.ord::int - 1))
							FROM jsonb_array_elements_text(${JSON.stringify(problem.positional)}::jsonb) WITH ORDINALITY AS p(name, ord)
							WHERE p.ord <= jsonb_array_length(t.payload -> 'args')
						), '{}'::jsonb) || (t.payload -> 'kwargs'))
					FROM task_run t WHERE j.name = ${problem.name} AND j.id = ${id}::uuid AND t.task_id = ${taskId}
				`);
				report.queued.push(taskId);
				log(`outstanding task ${taskId} (${name}) queued`);
			}
			await tx.rows(sql`UPDATE task_run SET payload = NULL WHERE task_id = ${taskId}`);
			return true;
		});
		if (found) continue;
		// A locked row that was rechecked away can hide another one behind it: return only once none is visible.
		const [left] = await database.rows(
			sql`SELECT 1 FROM task_run WHERE payload IS NOT NULL AND status = 'PENDING' LIMIT 1`,
		);
		if (left === undefined) return report;
	}
}
