import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py subscribe_to). The body is ported by a later issue.
export const subscribeToData = z.object({
	url_str: z.string(),
	expected_type: z.union([z.string(), z.boolean()]).optional(),
	preset: z.string().nullable().optional(),
	keep_latest: z.number().int().nullable().optional(),
	account_id: z.number().int().nullable().optional(),
});

export const subscribeTo = defineJob("subscribe_to", subscribeToData, notPortedYet("subscribe_to"), {
	positional: ["url_str", "expected_type", "preset", "keep_latest", "account_id"],
});
