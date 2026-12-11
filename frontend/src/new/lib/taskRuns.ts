import { isoDateTime } from './settingsApplication';

/** One run of /api/task/runs/; date_done is an ISO 8601 UTC instant. */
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

type FinishedRunGroup = [TaskRun, ...TaskRun[]];
export type TaskRuns = { waiting: TaskRun[]; running: TaskRun[]; finished: FinishedRunGroup[] };
type FinishedRow = { key: number; runs: FinishedRunGroup };

export function keyFinishedGroups(groups: FinishedRunGroup[], previous: FinishedRow[] = []) {
  const keysByRun = new Map<string, number>();
  const availableKeys = new Set<number>();
  let lastKey = 0;
  for (const { key, runs } of previous) {
    availableKeys.add(key);
    lastKey = Math.max(lastKey, key);
    for (const run of runs) keysByRun.set(run.task_id, key);
  }
  return groups.map((runs): FinishedRow => {
    // Either end of a group can change as new runs enter the bounded history.
    for (const run of runs) {
      const key = keysByRun.get(run.task_id);
      if (key !== undefined && availableKeys.delete(key)) return { key, runs };
    }
    return { key: ++lastKey, runs };
  });
}

export const FINISHED_GROUP_LIMIT = 50;

const nullableString = (value: unknown) => value === null || typeof value === 'string';

function isRun(item: unknown): item is TaskRun {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const run = item as Record<string, unknown>;
  return (
    typeof run.task_id === 'string' &&
    typeof run.name === 'string' &&
    typeof run.title === 'string' &&
    typeof run.status === 'string' &&
    nullableString(run.command) &&
    typeof run.api_stop === 'boolean' &&
    Array.isArray(run.messages) &&
    run.messages.every(message => typeof message === 'string') &&
    (run.progress === null ||
      (typeof run.progress === 'number' && Number.isFinite(run.progress))) &&
    nullableString(run.result) &&
    nullableString(run.traceback) &&
    nullableString(run.date_done)
  );
}

function isFinishedGroup(item: unknown): item is FinishedRunGroup {
  if (!Array.isArray(item) || !item.length || !item.every(isRun)) return false;
  const [latest] = item;
  return (
    item.length === 1 ||
    (latest.status !== 'FAILURE' &&
      item.every(run => run.name === latest.name && run.status === latest.status))
  );
}

/** The open errors of /api/task/errors/: one failed run per task, newest first. */
export function validateTaskErrors(value: unknown): TaskRun[] {
  if (!Array.isArray(value) || !value.every(run => isRun(run) && run.status === 'FAILURE'))
    throw new Error('Invalid task errors returned by server.');
  return value;
}

export function validateTaskRuns(value: unknown): TaskRuns {
  const record = value as Record<string, unknown> | null;
  if (
    !record ||
    typeof record !== 'object' ||
    !(['waiting', 'running'] as const).every(
      key => Array.isArray(record[key]) && (record[key] as unknown[]).every(isRun),
    ) ||
    !Array.isArray(record.finished) ||
    record.finished.length > FINISHED_GROUP_LIMIT ||
    !record.finished.every(isFinishedGroup)
  )
    throw new Error('Invalid task list returned by server.');
  return record as TaskRuns;
}

/** How TaskItem shows a task, by icon and text. */
export type TaskItemState = 'waiting' | 'running' | 'stopping' | 'succeeded' | 'failed' | 'stopped';

// task_run statuses (server/src/shared/jobs/run.ts) as TaskItem shows them.
const runStates: Record<string, TaskItemState> = {
  PENDING: 'waiting',
  RETRY: 'waiting',
  STARTED: 'running',
  SUCCESS: 'succeeded',
  FAILURE: 'failed',
  REVOKED: 'stopped',
};

export function runState(run: Pick<TaskRun, 'status' | 'command'>): TaskItemState {
  if (run.command === 'STOP' && (run.status === 'PENDING' || run.status === 'STARTED'))
    return 'stopping';
  // A status this UI does not know yet looks finished without claiming success or failure.
  return runStates[run.status] ?? 'stopped';
}

/** Whether a run offers Stop: it can stop cooperatively and nobody asked it to yet. */
export function runStoppable(run: Pick<TaskRun, 'api_stop' | 'command'>): boolean {
  return run.api_stop && run.command !== 'STOP' && run.command !== 'KILL';
}

export function runFinishedAt(run: Pick<TaskRun, 'date_done'>): string {
  return run.date_done ? isoDateTime(run.date_done) : 'Unknown';
}
