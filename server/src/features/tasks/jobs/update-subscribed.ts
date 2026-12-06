import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py update_subscribed; automatic is "channels" or "playlists" when a schedule starts it). The body is ported by a later issue.
export const updateSubscribedData = z.object({ automatic: z.string().nullable().optional() });

export const updateSubscribed = defineJob("update_subscribed", updateSubscribedData, notPortedYet("update_subscribed"));
