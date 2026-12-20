import humanFileSize, { humanRate } from '../../functions/humanFileSize.ts';

// Why an ignored row is ignored; absent means the user ignored it.
type IgnoreReason = 'rolling_window' | 'members_only' | 'title_filter' | 'global_title_filter';
const IGNORE_LABELS: Record<IgnoreReason, string> = {
  rolling_window: 'Ignored by rolling window',
  members_only: 'Members-only',
  title_filter: 'Ignored by channel filter',
  global_title_filter: 'Ignored by global filter',
};

/** A reason as the server filters and counts it: none is a person's decision or a row from before reasons. */
export type IgnoreReasonKey = IgnoreReason | 'none';

export type IgnoredSummary = {
  total: number;
  reasons: Record<IgnoreReasonKey, number>;
};

/** The ignore reasons in the order lists and counts show them, with one sentence each. */
export const IGNORE_GROUPS: readonly { reason: IgnoreReasonKey; label: string; help: string }[] = [
  {
    reason: 'none',
    label: 'By Hand',
    help: 'Ignored by someone, or before reasons were recorded. Checks and playlists skip them until they go back to the queue.',
  },
  {
    reason: 'global_title_filter',
    label: 'Global Filter',
    help: 'Their titles match the global title filter, so they are not downloaded.',
  },
  {
    reason: 'title_filter',
    label: 'Channel Filter',
    help: 'Their titles match the channel’s title filter, so they are not downloaded.',
  },
  {
    reason: 'rolling_window',
    label: 'Rolling Window',
    help: 'Fell out of the channel’s rolling window and were deleted. A subscribed playlist can queue them again; channel checks skip them.',
  },
  {
    reason: 'members_only',
    label: 'Members-Only',
    help: 'Only channel members can watch these. A later check with the YouTube cookie of a member can bring them back.',
  },
];

export function assertIgnoredSummary(response: {
  status: number;
  data?: unknown;
  error?: { error: string };
}): IgnoredSummary {
  if (response.error || response.status < 200 || response.status >= 300)
    throw new Error(response.error?.error ?? `Request failed (${response.status})`);
  const payload = response.data as Partial<IgnoredSummary> | undefined;
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  if (
    !payload ||
    !count(payload.total) ||
    !payload.reasons ||
    IGNORE_GROUPS.some(group => !count(payload.reasons?.[group.reason]))
  )
    throw new Error('Invalid ignored videos response');
  return payload as IgnoredSummary;
}
export function downloadStatusLabel(record: Pick<DownloadRecord, 'status' | 'ignore_reason'>) {
  if (record.status !== 'ignore') return 'Pending';
  return record.ignore_reason ? IGNORE_LABELS[record.ignore_reason] : 'Ignored';
}

export type DownloadRecord = {
  kind?: 'video' | 'episode' | 'film';
  auto_start?: boolean;
  channel_id: string;
  channel_indexed: boolean;
  channel_name: string;
  duration: string;
  ignore_reason?: IgnoreReason;
  message?: string;
  published: string | null;
  status?: 'pending' | 'ignore';
  timestamp: number | null;
  title: string;
  vid_thumb_url: string | null;
  vid_type: string;
  youtube_id: string;
  _index?: string;
  _score?: number;
  // Only rows of a source other than YouTube carry these, failure_reason only after a refused download.
  source?: string;
  variant?: string | null;
  season?: number | null;
  episode?: number | null;
  available_until?: number | null;
  video_url?: string;
  failure_reason?: string;
};
export type DownloadResponseType = {
  data: DownloadRecord[];
  paginate: {
    page_size: number;
    page_from: number;
    current_page: number;
    last_page: number | false;
    next_pages: number[] | null;
    prev_pages: number[] | null;
    total_hits: number;
    max_hits: boolean;
    params: string;
  };
};

/** One row of the download queue as the server sends it. */
export function isDownloadRecord(item: unknown): item is DownloadRecord {
  if (!item || typeof item !== 'object') return false;
  const record = item as Record<string, unknown>;
  return !(
    typeof record.youtube_id !== 'string' ||
    typeof record.title !== 'string' ||
    typeof record.channel_id !== 'string' ||
    typeof record.channel_name !== 'string' ||
    (record.status !== undefined && record.status !== 'pending' && record.status !== 'ignore') ||
    typeof record.vid_type !== 'string' ||
    typeof record.duration !== 'string' ||
    (record.published !== null && typeof record.published !== 'string') ||
    (record.message !== undefined && typeof record.message !== 'string') ||
    (record.ignore_reason !== undefined &&
      !Object.hasOwn(IGNORE_LABELS, String(record.ignore_reason)))
  );
}

export function assertDownloadResponse(response: {
  status: number;
  data?: unknown;
  error?: { error: string };
}): DownloadResponseType {
  if (response.error || response.status < 200 || response.status >= 300)
    throw new Error(response.error?.error ?? `Request failed (${response.status})`);
  const payload: unknown = response.data;
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('data' in payload) ||
    !Array.isArray(payload.data)
  )
    throw new Error('Invalid download queue response');
  if (!payload.data.every(isDownloadRecord)) throw new Error('Invalid download queue item');
  if (!('paginate' in payload)) throw new Error('Invalid download pagination response');
  const pagination: unknown = payload.paginate;
  if (!pagination || typeof pagination !== 'object')
    throw new Error('Invalid download pagination response');
  const page = pagination as Record<string, unknown>;
  const validPages = (value: unknown) =>
    value === null ||
    (Array.isArray(value) && value.every(number => Number.isSafeInteger(number) && number > 0));
  if (
    !Number.isSafeInteger(page.current_page) ||
    (page.current_page as number) < 0 ||
    (page.last_page !== false &&
      (!Number.isSafeInteger(page.last_page) || (page.last_page as number) < 0)) ||
    !Number.isSafeInteger(page.page_size) ||
    (page.page_size as number) <= 0 ||
    !Number.isSafeInteger(page.page_from) ||
    (page.page_from as number) < 0 ||
    !Number.isSafeInteger(page.total_hits) ||
    (page.total_hits as number) < 0 ||
    typeof page.max_hits !== 'boolean' ||
    typeof page.params !== 'string' ||
    !validPages(page.next_pages) ||
    !validPages(page.prev_pages)
  )
    throw new Error('Invalid download pagination response');
  return payload as DownloadResponseType;
}

export function assertTaskNotifications(
  value: unknown,
): import('../../api/loader/loadNotifications').NotificationResponseType {
  if (
    !Array.isArray(value) ||
    value.some(item => {
      if (!item || typeof item !== 'object') return true;
      const task = item as Record<string, unknown>;
      return (
        typeof task.id !== 'string' ||
        typeof task.title !== 'string' ||
        (task.progress !== undefined &&
          (typeof task.progress !== 'number' || !Number.isFinite(task.progress))) ||
        !Array.isArray(task.messages) ||
        task.messages.some((message: unknown) => typeof message !== 'string') ||
        typeof task.api_stop !== 'boolean' ||
        (task.level !== 'info' && task.level !== 'error') ||
        (task.command !== undefined &&
          task.command !== null &&
          typeof task.command !== 'boolean' &&
          task.command !== 'STOP' &&
          task.command !== 'KILL') ||
        (task.youtube_id !== undefined && typeof task.youtube_id !== 'string')
      );
    })
  )
    throw new Error('Invalid task notification response');
  return value as import('../../api/loader/loadNotifications').NotificationResponseType;
}

type NotifiedTask = { group?: string; youtube_id?: string };

/**
 * A download run working on a video, as /api/notification/ lists it. Audiobook downloads name the video of
 * their part too, so the group tells them apart.
 */
export function isRunDownload(task: NotifiedTask): boolean {
  return task.group === 'download:run' && !!task.youtube_id;
}

/** The notification of one download run (its task ID) while it works on a video. */
export function runDownloadTask<T extends NotifiedTask & { id: string }>(
  tasks: T[],
  runId: string,
): T | undefined {
  return tasks.find(item => item.id === runId && isRunDownload(item));
}

// finished: every task ended. advanced: finished, or the video a download run works on changed.
export function taskTransition(
  previous: NotifiedTask[],
  next: NotifiedTask[],
): { finished: boolean; advanced: boolean } {
  const finished = previous.length > 0 && next.length === 0;
  const before = previous.find(isRunDownload)?.youtube_id;
  const after = next.find(isRunDownload)?.youtube_id;
  return { finished, advanced: finished || (before !== undefined && before !== after) };
}

const SIZE_PREFIXES = ['', 'k', 'm', 'g', 't'];

/**
 * The bytes a size names, from "120.5 MB" or yt-dlp's binary "120.5MiB", "~" marking an estimate; undefined for
 * "N/A" and anything else that names no size.
 */
function sizeBytes(value: string): { bytes: number; estimate: string } | undefined {
  const size = /^(~?)\s*(\d+(?:\.\d+)?)\s*([kKMGT]?)(i?)B$/.exec(value.trim());
  if (!size) return undefined;
  const base = size[4] ? 1024 : 1000;
  return {
    bytes: Number(size[2]) * base ** SIZE_PREFIXES.indexOf(size[3].toLowerCase()),
    estimate: size[1],
  };
}

/**
 * What a download is doing, from downloader.ts's two task lines: "Processing Video: <title>" and a step, or, while
 * yt-dlp downloads, the title and "45.3% of 120.5 MB at 3.2 MB/s - time left: 00:30" from client.ts progress(). The
 * title is already on the row; sizes and rates read in decimal SI units, parts yt-dlp does not know stay out.
 */
export function downloadStep(messages: string[]): string {
  const [first = '', second = ''] = messages;
  if (/^Processing \w+: /.test(first)) return second;
  const transfer = /^\s*[\d.]+%\s+of\s+(.+?)\s+at\s+(.+?)\s+-\s+time left:\s+(.+)$/.exec(second);
  if (!transfer) return 'Downloading';
  const total = sizeBytes(transfer[1]);
  const size = total && `${total.estimate}${humanFileSize(total.bytes)}`;
  const speed = transfer[2].trim().endsWith('/s')
    ? sizeBytes(transfer[2].trim().slice(0, -2))
    : undefined;
  const rate = speed && humanRate(speed.bytes);
  const left = /^[\d:]+$/.test(transfer[3].trim()) ? transfer[3].trim() : undefined;
  return [
    ['Downloading', size].filter(Boolean).join(' '),
    rate && ` at ${rate}`,
    left && `, ${left} left`,
  ]
    .filter(Boolean)
    .join('');
}

export function taskPercent(progress: number | undefined): number {
  return Math.round(Math.min(1, Math.max(0, progress ?? 0)) * 100);
}

export function pollWhileActive<T>(
  request: () => Promise<T>,
  consume: (value: T) => boolean,
  interval: (busy: boolean) => number,
  onError: (error: unknown) => void,
  schedule: (callback: () => void, delay: number) => ReturnType<typeof setTimeout> = setTimeout,
  cancel: (timer: ReturnType<typeof setTimeout>) => void = clearTimeout,
): () => void {
  let active = true;
  let busy = false;
  let timer: ReturnType<typeof setTimeout>;
  const poll = async () => {
    if (!active) return;
    try {
      const value = await request();
      if (active) busy = consume(value);
    } catch (error) {
      if (active) onError(error);
    } finally {
      if (active) timer = schedule(poll, interval(busy));
    }
  };
  void poll();
  return () => {
    active = false;
    cancel(timer);
  };
}

/** Only a single YouTube link offers a library copy. */
export function libraryKind(text: string) {
  if (/\s/.test(text.trim())) return;
  try {
    const url = new URL(text.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return;
    const short = url.host === 'youtu.be';
    if (!short && !/^(?:(?:www|m|music)\.)?youtube\.com$/.test(url.host)) return;
    const video = short
      ? url.pathname.slice(1)
      : (url.searchParams.get('v') ?? /^\/(?:shorts|live)\/([\w-]+)$/.exec(url.pathname)?.[1]);
    if (video) return /^[\w-]{11}$/.test(video) ? 'film' : undefined;
    if (
      !short &&
      url.pathname === '/playlist' &&
      /^[\w-]{2,128}$/.test(url.searchParams.get('list') ?? '')
    )
      return 'series';
  } catch {
    return;
  }
}
export type LibraryAdd = {
  kind: 'series' | 'film';
  title?: string;
  year?: number;
  season?: number;
};
export function queueRequest(
  text: string,
  force: boolean,
  autostart: boolean,
  library?: LibraryAdd,
) {
  return {
    youtubeIdStrings: text.trim(),
    flat: false,
    force,
    autostart,
    ...(library ? { library } : {}),
  };
}
