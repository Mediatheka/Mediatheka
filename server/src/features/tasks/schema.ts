import { z } from "zod";

// Response shapes of django:task/serializers.py and common/serializers.py; Django's answers stay unchanged
// (epic the server rewrite, decision 3), so these are not the stack's { data, error } envelope. TaskRuns, added later, keeps
// the same unwrapped style as its neighbours.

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

/**
 * One run in the admin task list (/api/task/runs/, channel scheduling; not a Django route). date_done is the ISO 8601 UTC
 * instant or null; progress is the fraction from 0 to 1 the run last reported, or null.
 */
export type TaskRun = {
	task_id: string;
	name: string;
	title: string;
	status: string;
	command: string | null;
	api_stop: boolean;
	messages: string[];
	progress: number | null;
	result: string | null;
	traceback: string | null;
	date_done: string | null;
};

/** One finished row contains one or more adjacent runs, newest first. */
export type FinishedRunGroup = [TaskRun, ...TaskRun[]];
export type TaskRuns = { waiting: TaskRun[]; running: TaskRun[]; finished: TaskRun[] };
export type GroupedTaskRuns = Omit<TaskRuns, "finished"> & { finished: FinishedRunGroup[] };

export const NOTIFICATION_FILTERS = ["download", "settings", "channel"] as const;
export const TASK_COMMANDS = ["stop", "kill"] as const;

export const taskRunRow = z.object({
	task_id: z.string(),
	name: z.string(),
	status: z.string(),
	command: z.string().nullable(),
	progress: z.unknown(),
	result: z.string().nullable(),
	traceback: z.string().nullable(),
	date_done: z.string().nullable(),
});

/** The progress message a run stores in task_run.progress (run.ts createContext). */
export const runProgress = z.object({
	title: z.string().optional(),
	messages: z.array(z.string()),
	progress: z.union([z.number(), z.literal(false)]).optional(),
});

export const taskRow = z.object({
	status: z.string(),
	result: z.string().nullable(),
	traceback: z.string().nullable(),
	date_done: z.string().nullable(),
	name: z.string(),
	task_id: z.string(),
});
