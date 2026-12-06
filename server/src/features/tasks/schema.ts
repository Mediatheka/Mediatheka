import { z } from "zod";

// Response shapes of backend/task/serializers.py and common/serializers.py; Django's answers stay unchanged
// (epic the server rewrite, decision 3), so these are not the stack's { data, error } envelope.

/** TaskResultSerializer: date_done is the ISO time in UTC, or the string "False" for a run not done yet. */
export type TaskResult = {
	status: string;
	result: string | null;
	traceback: string | null;
	date_done: string;
	name: string;
	task_id: string;
};

/** AsyncTaskResponseSerializer for a started task. */
export type StartedTask = { task_id: string; status: "PENDING" };

/** NotificationSerializer: an in-app task notification (Apprise notifications are dropped, decision 6). */
export type Notification = Record<string, unknown>;

export const NOTIFICATION_FILTERS = ["download", "settings", "channel"] as const;
export const TASK_COMMANDS = ["stop", "kill"] as const;

export const taskRow = z.object({
	status: z.string(),
	result: z.string().nullable(),
	traceback: z.string().nullable(),
	date_done: z.string().nullable(),
	name: z.string(),
	task_id: z.string(),
});
