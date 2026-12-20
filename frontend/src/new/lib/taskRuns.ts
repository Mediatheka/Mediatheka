import { isoDateTime } from './settingsApplication';
import { requestJson } from './settings';
import { isDownloadRecord, type DownloadRecord } from './download';
import { countOf } from './plural';
import { scheduleAnchor } from './settingsSchedule';
import NewRoutes from '../routes';
import updateDownloadQueueStatusById from '../../api/actions/updateDownloadQueueStatusById';
import { assertResponse } from '../videoMetadata';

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
  /** Unfinished download runs: the videos the run has and how many it worked on. */
  videos?: RunVideos;
};

type RunVideos = { total: number; done: number };

/**
 * The next run of a scheduled task, as the dispatcher fires it; scheduled_at is UTC. The download run ("scheduled") lists the pending videos no waiting run takes; channel_checks
 * counts the channels due on the next channel pass.
 */
export type ScheduledRun = {
  task_id: string;
  name: string;
  title: string;
  scheduled_at: string;
  videos?: RunVideos;
  channels?: number;
};

type FinishedRunGroup = [TaskRun, ...TaskRun[]];
export type TaskRuns = {
  waiting: TaskRun[];
  running: TaskRun[];
  finished: FinishedRunGroup[];
  /** Soonest first. */
  scheduled?: ScheduledRun[];
};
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

const count = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function isRunVideos(value: unknown): value is RunVideos {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const videos = value as Record<string, unknown>;
  return count(videos.total) && count(videos.done);
}

function isScheduledRun(value: unknown): value is ScheduledRun {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const run = value as Record<string, unknown>;
  return (
    typeof run.task_id === 'string' &&
    typeof run.name === 'string' &&
    typeof run.title === 'string' &&
    typeof run.scheduled_at === 'string' &&
    (run.videos === undefined || isRunVideos(run.videos)) &&
    (run.channels === undefined || count(run.channels))
  );
}

const isScheduled = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.every(isScheduledRun));

function isRun(item: unknown): item is TaskRun {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const run = item as Record<string, unknown>;
  return (
    (run.videos === undefined || isRunVideos(run.videos)) &&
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
    !record.finished.every(isFinishedGroup) ||
    !isScheduled(record.scheduled)
  )
    throw new Error('Invalid task list returned by server.');
  return record as TaskRuns;
}

/** How TaskItem shows a task, by icon and text. */
export type TaskItemState =
  | 'scheduled'
  | 'waiting'
  | 'running'
  | 'stopping'
  | 'succeeded'
  | 'failed'
  | 'stopped';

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

/** A download run lists its videos. */
export function isDownloadRun(run: Pick<TaskRun, 'name'>): boolean {
  return run.name === 'download_pending';
}

const number = new Intl.NumberFormat();

/**
 * "37 videos" for a run still to come, "12/37 videos" for a running one, from "0/37 videos" on, or one that worked on
 * some; counts read n/m like the tasks' own messages.
 */
export function runVideosLabel(videos: RunVideos, running = false): string {
  const total = countOf(videos.total, 'video', 'videos');
  return running || videos.done > 0 ? `${number.format(videos.done)}/${total}` : total;
}

/**
 * What the expanded list of a run is loaded for: a new revision, a retry, the downloader moving to another video,
 * or the run's own counts. The counts change when a video finishes, while the notification may still name it during
 * the downloader's pause, so its row stops reading Running right away.
 */
export function runVideosKey(
  task: string,
  revision: number,
  refresh: number,
  advanced: number,
  videos?: RunVideos,
): string {
  return [task, revision, refresh, advanced, videos ? `${videos.done}/${videos.total}` : ''].join(
    ':',
  );
}

/** One channel of the next channel pass (/api/task/scheduled/channels/); last_checked is UTC or null. */
export type DueChannel = {
  kind?: 'series' | 'films';
  channel_id: string;
  channel_name: string;
  last_checked: string | null;
};

/** The channels of the next channel pass, by name. */
export function validateDueChannels(value: unknown): {
  scheduled_at: string | null;
  channels: DueChannel[];
} {
  const record = value as Record<string, unknown> | null;
  if (
    !record ||
    typeof record !== 'object' ||
    !nullableString(record.scheduled_at) ||
    !Array.isArray(record.channels) ||
    !record.channels.every(item => {
      const channel = item as Record<string, unknown> | null;
      return (
        !!channel &&
        typeof channel.channel_id === 'string' &&
        typeof channel.channel_name === 'string' &&
        nullableString(channel.last_checked)
      );
    })
  )
    throw new Error('Invalid due channels returned by server.');
  return record as { scheduled_at: string | null; channels: DueChannel[] };
}

/** When a due channel was last checked, in local time. */
export function lastCheckedLabel(channel: Pick<DueChannel, 'last_checked'>): string {
  return channel.last_checked
    ? `last checked ${isoDateTime(channel.last_checked)}`
    : 'never checked';
}

/** When the next scheduled run starts, in local time. */
function scheduledLabel(run: Pick<ScheduledRun, 'scheduled_at'>): string {
  return isoDateTime(run.scheduled_at);
}

/** A scheduled row's line: its time, then the videos it downloads or the channels due on the channel pass. */
export function scheduledMessage(run: ScheduledRun): string {
  if (run.videos) return `${scheduledLabel(run)} · ${runVideosLabel(run.videos)}`;
  if (run.channels !== undefined)
    return `${scheduledLabel(run)} · ${countOf(run.channels, 'channel', 'channels')} due`;
  return scheduledLabel(run);
}

// Where each schedule is set: the settings topic whose row edits it.
const SCHEDULE_TOPICS: Record<string, string> = {
  channel_checks: 'sources',
  update_subscribed: 'sources',
  download_pending: 'sources',
  check_reindex: 'system',
  check_video_availability: 'system',
  thumbnail_check: 'system',
  run_backup: 'system',
  check_audiobooks: 'audio',
};

export function scheduleTopic(name: string): string | undefined {
  return Object.hasOwn(SCHEDULE_TOPICS, name) ? SCHEDULE_TOPICS[name] : undefined;
}

/** The settings row that edits a task's schedule, or undefined when no row does. */
export function scheduleSettingsPath(name: string): string | undefined {
  const topic = scheduleTopic(name);
  return topic && `${NewRoutes.SettingsTopic(topic)}#${scheduleAnchor(name)}`;
}

/**
 * Downloads a failed video of a run again: it moves to the front of the queue. The client resolves error
 * answers too, so one that is not a success throws instead of passing for a retry.
 */
export async function retryRunVideo(
  id: string,
  request: typeof updateDownloadQueueStatusById = updateDownloadQueueStatusById,
): Promise<void> {
  assertResponse(await request(id, 'priority'));
}

/** Starts a failed run's task again with the same data; answers the new run's ID. */
export async function retryTaskRun(taskId: string): Promise<string> {
  const started = await requestJson<{ task_id?: unknown }>(
    `/api/task/runs/${encodeURIComponent(taskId)}/retry/`,
    { method: 'POST' },
  );
  if (typeof started?.task_id !== 'string') throw new Error('Invalid retry answer from server.');
  return started.task_id;
}

/** One video a download run worked on (/api/task/runs/<id>/videos/). */
export type FinishedVideo = {
  youtube_id: string;
  title: string;
  channel_id: string;
  outcome: 'downloaded' | 'ignored' | 'failed' | 'waiting' | 'removed';
  message: string | null;
  finished_at: string;
};

const OUTCOMES = ['downloaded', 'ignored', 'failed', 'waiting', 'removed'];

/** Every video of a download run: what it worked on, in that order, then what is still to come. */
export function validateRunVideos(value: unknown): {
  done: FinishedVideo[];
  pending: DownloadRecord[];
} {
  const record = value as Record<string, unknown> | null;
  if (
    !record ||
    !Array.isArray(record.done) ||
    !record.done.every(item => {
      const video = item as Record<string, unknown> | null;
      return (
        !!video &&
        typeof video.youtube_id === 'string' &&
        typeof video.title === 'string' &&
        typeof video.channel_id === 'string' &&
        OUTCOMES.includes(video.outcome as string) &&
        nullableString(video.message) &&
        typeof video.finished_at === 'string'
      );
    }) ||
    !Array.isArray(record.pending) ||
    !record.pending.every(isDownloadRecord)
  )
    throw new Error('Invalid run videos returned by server.');
  return { done: record.done as FinishedVideo[], pending: record.pending as DownloadRecord[] };
}
