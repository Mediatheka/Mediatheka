import { parseCollection, progressValues } from '../src/new/lib/collectionQuery.ts';
import { searchFilters } from '../src/new/lib/searchFilters.ts';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTitleMatcher } from '../../server/src/shared/lib/title-match.ts';
import { previewData, ids } from './fixtures/preview-data.mjs';

// PREVIEW_TASKS=all also gives the fixtures realistic, invented names and IDs, so a look at the page reads like real use.
const realistic = process.env.PREVIEW_TASKS === 'all';
const REAL_IDS = realistic
  ? {
      'local-second': 'r4TnB8vEc1Y',
      'local-pending': 'Zp5Qw0JxK3a',
      'local-error': 'mL8dV2sHq6E',
      'local-ignored': 'Ty9cR1bNf7U',
    }
  : {};
const rid = id => REAL_IDS[id] ?? id;
if (realistic) Object.assign(ids, { channel: 'UCq3Fm8vR2kLtN0pWzYb5xHd', video: 'Hx7Kp2LmQ9w' });
const REAL_TEXT = [
  ['Local fixture channel', 'Northlight Workshop'],
  ['Local fixture video', 'Restoring a 1962 medium format camera, part 3'],
  ['Local second video', 'Building a darkroom in a closet'],
  ['Local pending download', 'How film cameras meter light, explained'],
  ['Local failed download', 'Live: lens questions and answers'],
  ['Local ignored download', 'The lens cap trick nobody tells you'],
  ...Object.entries(REAL_IDS),
];
const realText = value =>
  realistic
    ? JSON.parse(
        REAL_TEXT.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(value)),
      )
    : value;

const matchChannelTitles = createTitleMatcher(() => import('pcre2-wasm'));
const defaultDist = fileURLToPath(new URL('../dist/', import.meta.url));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.vtt': 'text/vtt',
};
const routes = [
  ['ping', /^\/api\/ping\/$/, ['GET']],
  ['login', /^\/api\/user\/login\/$/, ['POST']],
  ['logout', /^\/api\/user\/logout\/$/, ['POST']],
  ['account', /^\/api\/user\/account\/$/, ['GET']],
  ['extension-key', /^\/api\/user\/extension-key\/$/, ['GET']],
  ['extension-key-item', /^\/api\/user\/extension-key\/(\d+)\/$/, ['DELETE']],
  ['user', /^\/api\/user\/me\/$/, ['GET', 'POST']],
  ['config', /^\/api\/appsettings\/config\/$/, ['GET', 'POST']],
  ['video-list', /^\/api\/video\/$/, ['GET']],
  ['video', /^\/api\/video\/([\w-]+)\/$/, ['GET', 'DELETE']],
  ['video-extra', /^\/api\/video\/([\w-]+)\/(progress|nav|similar)\/$/, ['GET', 'POST', 'DELETE']],
  ['channel-pending', /^\/api\/channel\/request\/pending\/$/, ['GET']],
  ['channel-list', /^\/api\/channel\/$/, ['GET', 'POST']],
  ['channel', /^\/api\/channel\/([\w-]+)\/$/, ['GET', 'POST', 'DELETE']],
  ['channel-extra', /^\/api\/channel\/([\w-]+)\/(nav|aggs)\/$/, ['GET']],
  ['channel-schedule', /^\/api\/channel\/([\w-]+)\/schedule\/$/, ['GET', 'POST']],
  ['channel-retention', /^\/api\/channel\/([\w-]+)\/retention\/$/, ['GET', 'POST']],
  // Without the channel part: the global filter over every channel.
  ['title-filter-titles', /^\/api\/(?:channel\/([\w-]+)\/)?title-filter\/titles\/$/, ['POST']],
  ['title-filter-apply', /^\/api\/(?:channel\/([\w-]+)\/)?title-filter\/apply\/$/, ['POST']],
  ['playlist-list', /^\/api\/playlist\/$/, ['GET', 'POST']],
  ['custom-create', /^\/api\/playlist\/custom\/$/, ['POST']],
  ['custom', /^\/api\/playlist\/custom\/([\w-]+)\/$/, ['POST']],
  ['playlist', /^\/api\/playlist\/([\w-]+)\/$/, ['GET', 'POST', 'DELETE']],
  ['queue', /^\/api\/download\/$/, ['GET', 'POST', 'PATCH', 'DELETE']],
  ['queue-aggs', /^\/api\/download\/aggs\/$/, ['GET']],
  ['queue-ignored', /^\/api\/download\/ignored\/$/, ['GET']],
  ['queue-item', /^\/api\/download\/([\w-]+)\/$/, ['GET', 'POST', 'DELETE']],
  ['search', /^\/api\/search\/$/, ['GET']],
  ['watched', /^\/api\/watched\/$/, ['POST']],
  ['notification', /^\/api\/notification\/$/, ['GET']],
  ['refresh', /^\/api\/refresh\/$/, ['GET', 'POST']],
  [
    'stats',
    /^\/api\/stats\/(video|channel|playlist|download|watch|downloadhist|biggestchannels)\/$/,
    ['GET'],
  ],
  ['channel-checks', /^\/api\/task\/channel-checks\/$/, ['GET', 'POST']],
  ['schedule', /^\/api\/task\/schedule\/$/, ['GET']],
  ['audiobooks-settings', /^\/api\/audiobooks\/settings\/$/, ['GET', 'PUT']],
  ['audiobookshelf', /^\/api\/audiobooks\/audiobookshelf\/$/, ['GET', 'PUT']],
  ['audiobookshelf-test', /^\/api\/audiobooks\/audiobookshelf\/test\/$/, ['POST']],
  ['health-features', /^\/api\/health\/features\/$/, ['GET']],
  ['audiobooks', /^\/api\/audiobooks\/$/, ['GET', 'POST']],
  ['audiobook-lookup', /^\/api\/audiobooks\/lookup\/$/, ['POST']],
  ['audiobook-preview', /^\/api\/audiobooks\/preview\/$/, ['POST']],
  ['audiobook', /^\/api\/audiobooks\/(\d+)\/$/, ['GET', 'PATCH', 'DELETE']],
  ['audiobook-order', /^\/api\/audiobooks\/(\d+)\/order\/$/, ['PUT']],
  ['audiobook-parts', /^\/api\/audiobooks\/(\d+)\/parts\/$/, ['POST']],
  ['audiobook-part', /^\/api\/audiobooks\/(\d+)\/parts\/([\w-]{11})\/$/, ['DELETE']],
  ['audiobook-download', /^\/api\/audiobooks\/(\d+)\/download\/$/, ['POST']],
  ['audiobook-cover', /^\/api\/audiobooks\/(\d+)\/cover\/$/, ['GET']],
  ['audiobooks-continue', /^\/api\/audiobooks\/continue\/$/, ['GET']],
  ['audiobook-progress', /^\/api\/audiobooks\/(\d+)\/progress\/$/, ['GET', 'PUT']],
  ['audiobook-audio', /^\/api\/audiobooks\/(\d+)\/parts\/([\w-]{11})\/audio\/$/, ['GET']],
  ['schedule-item', /^\/api\/task\/schedule\/([\w-]+)\/$/, ['POST', 'DELETE']],
  ['task', /^\/api\/task\/(by-name|by-id)\/([\w-]+)\/$/, ['GET', 'POST']],
  ['task-runs', /^\/api\/task\/runs\/$/, ['GET']],
  ['task-run-videos', /^\/api\/task\/runs\/([\w-]+)\/videos\/$/, ['GET']],
  ['task-run-retry', /^\/api\/task\/runs\/([\w-]+)\/retry\/$/, ['POST']],
  ['task-scheduled-channels', /^\/api\/task\/scheduled\/channels\/$/, ['GET']],
  ['task-errors', /^\/api\/task\/errors\/$/, ['GET']],
  ['task-error-dismiss', /^\/api\/task\/errors\/([\w-]+)\/dismiss\/$/, ['POST']],
  ['cookie', /^\/api\/appsettings\/cookie\/$/, ['GET', 'POST', 'PUT', 'DELETE']],
  ['token', /^\/api\/appsettings\/token\/$/, ['GET', 'DELETE']],
  ['backup', /^\/api\/appsettings\/backup\/$/, ['GET', 'POST']],
  ['backup-download', /^\/api\/appsettings\/backup\/([\w.-]+)\/download\/$/, ['GET', 'HEAD']],
  ['backup-item', /^\/api\/appsettings\/backup\/([\w.-]+)\/$/, ['POST', 'DELETE']],
  ['maintenance', /^\/api\/appsettings\/(manual-import|rescan-filesystem)\/$/, ['POST']],
];

async function bodyOf(request) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (Buffer.byteLength(text) > 65536) throw new Error('Body too large');
  }
  const body = text ? JSON.parse(text) : {};
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('Expected object');
  return body;
}
const copy = value => structuredClone(value);
const safeFields = new Set([
  'id',
  'is_watched',
  'position',
  'status',
  'action',
  'video_id',
  'channel_id',
  'channel_subscribed',
  'playlist_id',
  'playlist_subscribed',
  'playlist_name',
  'playlist_sort_order',
  'schedule',
  'task_name',
  'command',
  'ignore_error',
  'days',
  'rotate',
  'auto_ignore_filter',
  'rolling_window_size',
  'rolling_window_shorts_size',
  'keep_latest',
  'confirmation',
  'download_format',
  'index_playlists',
  'integrate_sponsorblock',
  'subscriptions_channel_size',
  'subscriptions_live_channel_size',
  'subscriptions_shorts_channel_size',
  ...Object.keys(previewData().user),
  ...Object.keys(previewData().config.subscriptions),
  ...Object.keys(previewData().config.downloads),
  ...Object.keys(previewData().config.application),
]);
// Keep only named noncredential fields; strings bounded to avoid accidental diagnostic dumps.
function safePayload(body) {
  const result = {};
  for (const [key, value] of Object.entries(body)) {
    if (
      [
        'data',
        'channel_overwrites',
        'subscriptions',
        'downloads',
        'application',
        'config',
      ].includes(key)
    ) {
      if (Array.isArray(value)) result[key] = value.slice(0, 20).map(safePayload);
      else if (value && typeof value === 'object') result[key] = safePayload(value);
    } else if (
      safeFields.has(key) &&
      !['pot_provider_url'].includes(key) &&
      (value === null || ['string', 'boolean', 'number'].includes(typeof value))
    )
      result[key] = typeof value === 'string' ? value.slice(0, 256) : value;
  }
  return result;
}
// The search of the ignored lists: titles, and across channels also channel names.
const ignoredSearch = url => {
  const needle = (url.searchParams.get('search') ?? '').toLowerCase();
  const oneChannel = url.searchParams.has('channel') || url.searchParams.has('channel_unknown');
  return item =>
    !needle ||
    item.title.toLowerCase().includes(needle) ||
    (!oneChannel && (item.channel_name ?? '').toLowerCase().includes(needle));
};
const merge = (target, patch) => {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(patch, key)) continue;
    if (target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
      if (patch[key] && typeof patch[key] === 'object' && !Array.isArray(patch[key]))
        merge(target[key], patch[key]);
    } else target[key] = patch[key];
  }
  return target;
};

const designTitles = [
  'Short title',
  'A regular length title for a regular video about something',
  'An unusually long title that keeps going well past the point where any reasonable card would have room for it, to show how wrapping and truncation behave',
  'UPPERCASE TITLE WITH NUMBERS 2026 AND SYMBOLS #42 — PART 3/7',
  'Überlänge mit Umlauten: Größenverhältnisse für Fußgängerübergänge',
  'Q&A',
];

function designVideo(data, index) {
  const base = data.videos[0];
  const seconds = [47, 312, 754, 1578, 3600, 9245][index % 6];
  const clock = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map(part => String(part).padStart(2, '0'))
    .join(':');
  const watched = index % 5 === 1;
  const progress = index % 5 === 3 ? 40 : 0;
  const day = new Date(Date.UTC(2026, 0, 12) - index * 9 * 86400000).toISOString().slice(0, 10);
  return {
    ...structuredClone(base),
    youtube_id: `local-design-${index}`,
    title:
      index === 1
        ? 'Warhammer · Painting a Space Marine'
        : index === 6
          ? 'Warhammer · Necron army'
          : designTitles[index % designTitles.length],
    published: day,
    vid_type: index % 11 === 7 ? 'streams' : index % 13 === 9 ? 'shorts' : 'videos',
    player: {
      watched,
      duration: seconds,
      duration_str: clock,
      progress,
      position: Math.round((seconds * progress) / 100),
      last_played_at: progress ? Date.UTC(2026, 0, 1, index) : 0,
    },
    playlist: [],
  };
}

/** Local fixtures only. Never fetches/proxies any request or loads application credentials. */
// PREVIEW_TASKS=all: the current video walks through the steps downloader.ts reports, one every 3 seconds, with the
// progress the server sends for each: a step without a fraction stores false, which the notification serializes as 0.
export const PREVIEW_DOWNLOAD_STEPS = [
  [['Processing Video: Local pending download', 'Validate download format'], 0],
  [['Local pending download', 'processing'], 0],
  [['Local pending download', '45.3% of 120.5 MB at 3.2 MB/s - time left: 00:30'], 0.453],
  [['Processing Video: Local pending download', 'Add video metadata to index'], 1],
  [['Processing Video: Local pending download', 'Move downloaded file to archive'], 0],
  [['Processing Video: Local pending download', 'Auto-ignored by the title filter'], 0],
  [
    [
      'Processing Video: Local pending download',
      'Check the title filter, then retry this video. It matches "trailer".',
    ],
    0,
  ],
];

/** The running download task as /api/notification/ answers while it is at a step. */
export function previewDownloadNotification([messages, progress], youtubeId, level = 'info') {
  return {
    id: 'local-task',
    title: 'Local fixture task',
    group: 'download:run',
    youtube_id: youtubeId,
    progress,
    messages,
    api_stop: true,
    level,
    command: null,
  };
}

export function createPreviewServer({
  dist = defaultDist,
  fixtureMedia,
  videoCount = 0,
  snapshot,
} = {}) {
  if (!Number.isInteger(videoCount) || videoCount < 0 || videoCount > 500)
    throw new Error('Invalid fixture video count');
  if (fixtureMedia && resolve(fixtureMedia) !== '/tmp/example-fixtures/flower.mp4')
    throw new Error('Only approved local CC0 fixture media path allowed');
  let data, state, actions, apiReads;
  const reset = () => {
    data = realText(previewData());
    if (realistic)
      data.queue.push(
        {
          ...data.queue[0],
          youtube_id: 'Wq2Lp7Rz4Ns',
          title: 'Choosing a first enlarger',
          published: '2026-11-30',
          duration: '18:42',
          vid_type: 'videos',
        },
        {
          ...data.queue[0],
          youtube_id: 'Bv6Yc1Tk8Jm',
          title: 'Darkroom timer build in 60 seconds',
          published: '2026-12-10',
          duration: '0:58',
          vid_type: 'shorts',
          auto_start: true,
        },
      );
    // Design work needs a populated channel: synthetic videos with varied titles, lengths, types
    // and watch states. Off by default, so the checks keep their one-record pages.
    for (let index = 0; index < videoCount; index += 1) data.videos.push(designVideo(data, index));
    // Representative text lengths for the populated channel layout.
    if (videoCount && !snapshot) {
      data.audiobooksEnabled = true;
      const { subscriptions } = data.config;
      subscriptions.live_channel_size = subscriptions.channel_size;
      subscriptions.shorts_channel_size = subscriptions.channel_size;
      Object.assign(data.channel, {
        channel_name: 'Example Technology Reviews',
        channel_description:
          'Weekly reviews of consumer electronics, video equipment and everyday technology.\n\nbusiness@example.com\n\nNYC',
        channel_tags: ['Technology', 'Reviews', 'Cameras', 'Electronics'],
        channel_last_refresh: '2026-12-02T10:56:41+00:00',
      });
    }
    // A channel copied by tests/fixtures/snapshot-channel.mjs replaces the synthetic one.
    if (snapshot) {
      const copy = structuredClone(snapshot);
      data.channel = copy.channel;
      data.videos = copy.videos;
      data.queue = copy.queue;
    }
    if (fixtureMedia)
      for (const video of data.videos) {
        video.media_url = '/media/fixture.mp4';
        video.player.duration = 5.055;
        video.player.duration_str = '00:00:05';
        video.player.position = 1;
      }
    state = {
      account: 'admin',
      mode: 'success',
      delay: 0,
      mutationStatus: 200,
      failurePath: '',
      delayPath: '',
      taskMode: process.env.PREVIEW_TASKS === 'all' ? 'running' : 'idle',
      channelCount: 1,
      extensionKeys: [
        {
          id: 2,
          name: 'Safari on iPhone',
          created: '2026-01-10T08:05:00.000Z',
          last_used: '2026-01-12T10:00:00.000Z',
        },
        { id: 1, name: 'Firefox on Mac', created: '2026-01-02T18:30:00.000Z', last_used: null },
      ],
    };
    actions = [];
    apiReads = [];
  };
  reset();
  // Task runs: a running download run owns the first pending video while a task runs; every other pending
  // video waits for the next scheduled run. A finished failure offers Retry.
  const fixtureRun = overrides => ({
    task_id: 'local-run',
    name: 'download_pending',
    title: 'Downloading',
    status: 'PENDING',
    command: null,
    api_stop: true,
    messages: [],
    progress: null,
    result: null,
    traceback: null,
    date_done: null,
    ...overrides,
  });
  const failedRun = fixtureRun({
    task_id: 'local-failed',
    name: 'update_subscribed',
    title: 'Check Subscriptions',
    status: 'FAILURE',
    api_stop: false,
    result: 'Synthetic subscription failure',
    date_done: '2026-12-11T09:00:00.000Z',
  });
  const runOf = video =>
    state.taskMode !== 'idle' && video.youtube_id === rid('local-pending')
      ? 'local-task'
      : 'scheduled';
  // PREVIEW_TASKS=all: every state a task row can show, for a look at the Activity page.
  /** The next time of day hour:minute UTC from now, as a schedule's next run. */
  const nextAt = (hour, minute = 0) => {
    const next = new Date();
    next.setUTCHours(hour, minute, 0, 0);
    if (next <= new Date()) next.setUTCDate(next.getUTCDate() + 1);
    return next.toISOString();
  };
  // The channels of the next channel pass under PREVIEW_TASKS=all: the fixture channel, checked two days ago, and two
  // more, one never checked; the Scheduled row counts the same list.
  const dueChannels = () => {
    if (process.env.PREVIEW_TASKS !== 'all' || !data.channel)
      return { scheduled_at: null, channels: [] };
    const checked = new Date(Date.parse(nextAt(9, 30)) - 2 * 86_400_000).toISOString();
    return {
      scheduled_at: nextAt(9, 30),
      channels: [
        {
          channel_id: data.channel.channel_id,
          channel_name: data.channel.channel_name,
          last_checked: checked,
        },
        {
          channel_id: `${ids.channel}-2`,
          channel_name: 'Preview channel 3',
          last_checked: checked,
        },
        {
          channel_id: `${ids.channel}-1`,
          channel_name: `Long channel ${'UnbrokenTitle'.repeat(20)}`,
          last_checked: null,
        },
      ].sort((a, b) => a.channel_name.localeCompare(b.channel_name)),
    };
  };
  const allTaskStates = base => ({
    ...base,
    running: [
      ...base.running,
      fixtureRun({
        task_id: 'local-rescan-running',
        name: 'rescan_filesystem',
        title: 'Rescan Filesystem',
        status: 'STARTED',
        api_stop: false,
        messages: ['Index or repair video Hx7Kp2LmQ9w, 120/480'],
        progress: 0.25,
      }),
      fixtureRun({
        task_id: 'local-stopping',
        name: 'update_subscribed',
        title: 'Check Subscriptions',
        status: 'STARTED',
        command: 'STOP',
        messages: ['Extracting URL 3/9'],
        progress: 0.33,
      }),
    ],
    waiting: [
      ...base.waiting,
      fixtureRun({
        task_id: 'local-retry-wait',
        name: 'update_subscribed',
        title: 'Check Subscriptions',
        status: 'RETRY',
      }),
      fixtureRun({
        task_id: 'local-stop-wait',
        name: 'thumbnail_check',
        title: 'Check Thumbnails',
        command: 'STOP',
      }),
    ],
    // Every task the server can schedule, titled as its task registry, soonest first like the server sorts them.
    scheduled: [
      ...base.scheduled,
      ...[
        ['check_audiobooks', 'Check Audiobook Playlists', 6],
        ['update_subscribed', 'Check Subscriptions', 8],
        ['check_reindex', 'Refresh Channels and Playlists', 12],
        ['check_video_availability', 'Check Video Availability', 13],
        ['thumbnail_check', 'Check Thumbnails', 17],
        ['run_backup', 'Database Backup', 18],
      ].map(([name, title, hour]) => ({
        task_id: `scheduled:${name}`,
        name,
        title,
        scheduled_at: nextAt(hour),
      })),
      {
        task_id: 'scheduled:channel_checks',
        name: 'channel_checks',
        title: 'Channel Checks',
        scheduled_at: nextAt(9, 30),
        channels: dueChannels().channels.length,
      },
    ].sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at)),
    finished: [
      ...base.finished,
      [
        fixtureRun({
          task_id: 'local-revoked',
          name: 'resync_thumbs',
          title: 'Sync thumbnails',
          status: 'REVOKED',
          result: 'stopped',
          date_done: '2026-12-11T07:00:00.000Z',
        }),
      ],
      [
        fixtureRun({
          task_id: 'local-dl-failed',
          status: 'FAILURE',
          result: `ERROR: [youtube] ${rid('local-error')}: Video unavailable`,
          date_done: '2026-12-11T06:00:00.000Z',
        }),
      ],
    ],
  });
  const downloadStepNow = () =>
    realText(PREVIEW_DOWNLOAD_STEPS)[Math.floor(Date.now() / 3000) % PREVIEW_DOWNLOAD_STEPS.length];
  // One membership per run: the counts on its row and the videos it expands to come from here.
  const runMembers = taskId => {
    const empty = state.mode === 'empty';
    const finished = (rows, channelId) =>
      rows.map(([youtube_id, title, outcome, message]) => ({
        youtube_id,
        title,
        channel_id: channelId,
        outcome,
        message,
        finished_at: '2026-12-11T14:58:00.000Z',
      }));
    const done =
      taskId !== 'local-task' || empty
        ? []
        : realistic
          ? // PREVIEW_TASKS=all: one finished row per outcome a run can record.
            // The downloaded and failed rows are real fixture videos, so Finished opens one and Retry finds the other.
            finished(
              [
                [data.videos[0], 'downloaded', null],
                [
                  data.queue.find(video => video.youtube_id === rid('local-error')),
                  'failed',
                  `ERROR: [youtube] ${rid('local-error')}: This live event has ended.`,
                ],
                [
                  data.queue.find(video => video.youtube_id === rid('local-ignored')),
                  'ignored',
                  null,
                ],
                [
                  { youtube_id: 'Fin3Ab3dE9x', title: 'Scanning negatives with a digital camera' },
                  'waiting',
                  null,
                ],
                [{ youtube_id: 'Fin4Ab3dE9x', title: 'Old channel trailer' }, 'removed', null],
              ]
                .filter(([video]) => video)
                .map(([video, outcome, message]) => [
                  video.youtube_id,
                  video.title,
                  outcome,
                  message,
                ]),
              ids.channel,
            )
          : data.videos[0]
            ? finished(
                [[data.videos[0].youtube_id, data.videos[0].title, 'downloaded', null]],
                data.videos[0].channel?.channel_id ?? '',
              )
            : [];
    const pending = empty
      ? []
      : data.queue.filter(video => video.status === 'pending' && runOf(video) === taskId);
    return { done, pending };
  };
  const taskRuns = () =>
    process.env.PREVIEW_TASKS === 'all' ? allTaskStates(taskRunsBase()) : taskRunsBase();
  const taskRunsBase = () => {
    const running = runMembers('local-task');
    const scheduled = runMembers('scheduled');
    return {
      running:
        state.taskMode === 'idle'
          ? []
          : [
              fixtureRun({
                task_id: 'local-task',
                status: 'STARTED',
                messages: ['Processing Video: Local pending download', '50.0%'],
                progress: 0.5,
                videos: {
                  total: running.done.length + running.pending.length,
                  done: running.done.length,
                },
              }),
            ],
      waiting: [
        fixtureRun({
          task_id: 'local-rescan',
          name: 'rescan_filesystem',
          title: 'Rescan Filesystem',
          api_stop: false,
        }),
        ...(data.retried
          ? [
              fixtureRun({
                task_id: 'local-retry',
                name: 'update_subscribed',
                title: 'Check Subscriptions',
              }),
            ]
          : []),
      ],
      finished: [
        [failedRun],
        [
          fixtureRun({
            task_id: 'local-done',
            status: 'SUCCESS',
            result: 'downloaded 3 videos.',
            date_done: '2026-12-11T08:00:00.000Z',
          }),
        ],
      ],
      scheduled: [
        {
          task_id: 'scheduled',
          name: 'download_pending',
          title: 'Downloading',
          scheduled_at: nextAt(16),
          videos: { total: scheduled.pending.length, done: 0 },
        },
      ],
    };
  };
  const server = createServer(async (request, response) => {
    response.setHeader('X-Preview-Data', 'LOCAL FIXTURES ONLY');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'",
    );
    const send = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    try {
      const localHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
      if (!localHost.test(request.headers.host || ''))
        return send(403, { error: 'Local host only' });
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`)
        return send(403, { error: 'Local same-origin only' });
      const rawPath = (request.url || '/').split('?')[0];
      const decoded = decodeURIComponent(rawPath);
      if (
        decoded.includes('\\') ||
        decoded.includes('\0') ||
        decoded.split('/').some(part => part === '..' || part === '.')
      )
        return send(403, { error: 'Unsafe path' });
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (path === '/media/fixture.mp4' && ['GET', 'HEAD'].includes(request.method)) {
        if (!fixtureMedia)
          return send(404, { error: 'Approved local fixture media not configured' });
        const media = await readFile(fixtureMedia);
        if (
          media.length !== 1128375 ||
          createHash('sha256').update(media).digest('hex') !==
            '0cd83d944a6ca7822b4a8306cecc60a36e859b041f6702c6a1ad9ead78924451' ||
          media.toString('ascii', 4, 8) !== 'ftyp'
        )
          return send(500, { error: 'Approved local fixture media verification failed' });
        const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        if (request.headers.range && !range) {
          response.writeHead(416, { 'Content-Range': `bytes */${media.length}` });
          return response.end();
        }
        const start = range ? Number(range[1]) : 0,
          end = range && range[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start > end ||
          start >= media.length
        ) {
          response.writeHead(416, { 'Content-Range': `bytes */${media.length}` });
          return response.end();
        }
        response.writeHead(range ? 206 : 200, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          ...(range ? { 'Content-Range': `bytes ${start}-${end}/${media.length}` } : {}),
        });
        return response.end(request.method === 'HEAD' ? undefined : media.subarray(start, end + 1));
      }
      if (path.startsWith('/__preview__/')) {
        if (path === '/__preview__/frame' && request.method === 'GET') {
          const width = Number(url.searchParams.get('width') || 320);
          if (![320, 390, 1280].includes(width))
            return send(400, { error: 'Unsupported frame width' });
          response.setHeader(
            'Content-Security-Policy',
            "default-src 'self'; frame-src 'self'; style-src 'unsafe-inline'; object-src 'none'; base-uri 'self'",
          );
          response.writeHead(200, { 'Content-Type': mime['.html'] });
          return response.end(
            `<!doctype html><title>LOCAL FIXTURES ONLY</title><p>LOCAL FIXTURES ONLY · ${width}px</p><iframe title="Local modern UI" src="/" style="width:${width}px;height:850px;border:1px solid"></iframe>`,
          );
        }
        if (path === '/__preview__/reset' && request.method === 'POST') {
          reset();
          return send(200, state);
        }
        if (path === '/__preview__/state' && request.method === 'GET')
          return send(200, { ...state, actions, apiReads });
        if (path === '/__preview__/state' && request.method === 'POST') {
          const body = await bodyOf(request);
          if (
            body.account !== undefined &&
            !['admin', 'ordinary', 'anonymous'].includes(body.account)
          )
            return send(400, { error: 'Invalid account' });
          if (body.mode !== undefined && !['success', 'empty', 'error'].includes(body.mode))
            return send(400, { error: 'Invalid mode' });
          if (body.taskMode !== undefined && !['idle', 'running', 'error'].includes(body.taskMode))
            return send(400, { error: 'Invalid task mode' });
          if (
            body.delay !== undefined &&
            (!Number.isInteger(body.delay) || body.delay < 0 || body.delay > 5000)
          )
            return send(400, { error: 'Invalid delay' });
          if (
            body.mutationStatus !== undefined &&
            ![200, 400, 401, 403, 500].includes(body.mutationStatus)
          )
            return send(400, { error: 'Invalid mutation status' });
          if (
            body.failurePath !== undefined &&
            (typeof body.failurePath !== 'string' ||
              (body.failurePath !== '' && !routes.some(([, re]) => re.test(body.failurePath))))
          )
            return send(400, { error: 'Invalid failure path' });
          if (
            body.delayPath !== undefined &&
            (typeof body.delayPath !== 'string' ||
              (body.delayPath !== '' && !routes.some(([, re]) => re.test(body.delayPath))))
          )
            return send(400, { error: 'Invalid delay path' });
          if (
            body.channelCount !== undefined &&
            (!Number.isInteger(body.channelCount) ||
              body.channelCount < 1 ||
              body.channelCount > 24)
          )
            return send(400, { error: 'Invalid channel count' });
          merge(state, body);
          return send(200, state);
        }
        if (path === '/__preview__/image.svg' && request.method === 'GET') {
          response.writeHead(200, { 'Content-Type': mime['.svg'] });
          return response.end(
            '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#153f48"/><text x="40" y="180" fill="white" font-size="32">LOCAL FIXTURE ONLY</text></svg>',
          );
        }
        // Generated silent PCM WAV: seek/resume/end test seam, not visual video/codec coverage.
        if (path === '/__preview__/sample.wav' && ['GET', 'HEAD'].includes(request.method)) {
          const sampleRate = 8000,
            seconds = 12,
            bytes = sampleRate * seconds * 2;
          const wav = Buffer.alloc(44 + bytes);
          wav.write('RIFF', 0);
          wav.writeUInt32LE(36 + bytes, 4);
          wav.write('WAVEfmt ', 8);
          wav.writeUInt32LE(16, 16);
          wav.writeUInt16LE(1, 20);
          wav.writeUInt16LE(1, 22);
          wav.writeUInt32LE(sampleRate, 24);
          wav.writeUInt32LE(sampleRate * 2, 28);
          wav.writeUInt16LE(2, 32);
          wav.writeUInt16LE(16, 34);
          wav.write('data', 36);
          wav.writeUInt32LE(bytes, 40);
          const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
          const start = range ? Number(range[1]) : 0,
            end = range && range[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
          if (start > end || start >= wav.length) {
            response.writeHead(416, { 'Content-Range': `bytes */${wav.length}` });
            return response.end();
          }
          response.writeHead(range ? 206 : 200, {
            'Content-Type': 'audio/wav',
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            ...(range ? { 'Content-Range': `bytes ${start}-${end}/${wav.length}` } : {}),
          });
          return response.end(request.method === 'HEAD' ? undefined : wav.subarray(start, end + 1));
        }
        if (path === '/__preview__/subtitle.vtt' && request.method === 'GET') {
          response.writeHead(200, { 'Content-Type': mime['.vtt'] });
          return response.end('WEBVTT\n\n00:00.000 --> 00:05.000\nLocal fixture subtitle.\n');
        }
        return send(404, { error: 'No fixture media: playback not covered' });
      }
      if (path.startsWith('/api/')) {
        const route = routes.find(
          ([, re, methods]) => methods.includes(request.method) && re.test(path),
        );
        if (!route) return send(501, { error: 'Unhandled local API fixture' });
        const [name, pattern] = route;
        const match = path.match(pattern);
        const write = request.method !== 'GET';
        if (!write) {
          const query = new URLSearchParams();
          const enums = {
            filter: [
              'pending',
              'ignore',
              'subscribed',
              'unsubscribed',
              'download',
              'settings',
              'channel',
              'all',
            ],
            type: ['videos', 'shorts', 'streams', 'regular', 'custom'],
            vid_type: ['videos', 'shorts', 'streams'],
            watch: ['watched', 'unwatched', 'continue'],
            order: ['asc', 'desc', 'doc_count', 'duration', 'media_size'],
            sort: ['published', 'downloaded', 'duration', 'mediasize', 'width', 'height'],
            subscribed: ['true', 'false'],
            error: ['true', 'false'],
          };
          for (const [key, values] of Object.entries(enums))
            if (values.includes(url.searchParams.get(key)))
              query.set(key, url.searchParams.get(key));
          for (const key of ['page', 'height'])
            if (/^\d{1,5}$/.test(url.searchParams.get(key) || ''))
              query.set(key, url.searchParams.get(key));
          for (const key of ['channel', 'playlist'])
            if ([ids.channel, ids.playlist, ids.custom].includes(url.searchParams.get(key)))
              query.set(key, url.searchParams.get(key));
          const safePath = path.replace(/[\w.-]+(?=\/)/g, segment =>
            [
              'api',
              'user',
              'appsettings',
              'video',
              'channel',
              'playlist',
              'download',
              'stats',
              'task',
              'ping',
              'account',
              'extension-key',
              'extension-key-item',
              'me',
              'config',
              'aggs',
              'nav',
              'progress',
              'similar',
              'search',
              'notification',
              'refresh',
              'schedule',
              'retention',
              'token',
              'cookie',
              'backup',
              'by-name',
              'by-id',
              'runs',
              'scheduled',
              'channels',
              'errors',
              'videos',
              'profile',
              'sync',
              'watch',
              'downloadhist',
              'biggestchannels',
              ids.channel,
              ids.video,
              ids.playlist,
              ids.custom,
              rid('local-second'),
              rid('local-pending'),
              rid('local-error'),
              rid('local-ignored'),
            ].includes(segment)
              ? segment
              : ':fixture-id',
          );
          apiReads.push({ route: name, method: 'GET', path: safePath, query: query.toString() });
          if (apiReads.length > 500) apiReads.shift();
        }
        if (state.delay && (!state.delayPath || path === state.delayPath))
          await new Promise(resolveDelay => setTimeout(resolveDelay, state.delay));
        if (name !== 'login' && state.account === 'anonymous')
          return send(401, { error: 'Synthetic unauthenticated account' });
        const adminRead = [
          'title-filter-titles',
          'queue',
          'queue-aggs',
          'queue-ignored',
          'queue-item',
          'channel-checks',
          'channel-schedule',
          'schedule',
          'schedule-item',
          'audiobooks-settings',
          'audiobookshelf',
          'audiobookshelf-test',
          'task',
          'task-runs',
          'task-run-videos',
          'task-run-retry',
          'task-scheduled-channels',
          'task-errors',
          'task-error-dismiss',
          'refresh',
          'cookie',
          'token',
          'backup',
          'backup-item',
          'backup-download',
          'maintenance',
        ];
        const ordinaryWrite = ['login', 'logout', 'user', 'watched', 'video-extra'];
        if (
          state.account === 'ordinary' &&
          (adminRead.includes(name) || (write && !ordinaryWrite.includes(name)))
        )
          return send(403, { error: 'Synthetic admin permission required' });
        if (
          (state.mode === 'error' && (!state.failurePath || path === state.failurePath)) ||
          (write && state.mutationStatus !== 200)
        )
          return send(write ? (state.mutationStatus === 200 ? 500 : state.mutationStatus) : 500, {
            error: 'Synthetic local fixture failure',
          });
        const body = write ? await bodyOf(request) : {};
        // Never log headers, login body, cookies, tokens or notification URLs.
        if (write) {
          const query = new URLSearchParams();
          for (const key of [
            'filter',
            'channel',
            'vid_type',
            'error',
            'delete_videos',
            'autostart',
            'flat',
            'force',
          ])
            if (url.searchParams.has(key)) query.set(key, url.searchParams.get(key).slice(0, 256));
          actions.push({
            route: name,
            method: request.method,
            path,
            query: query.toString(),
            payload: ['login', 'cookie', 'token'].includes(name) ? {} : safePayload(body),
          });
        }
        const empty = state.mode === 'empty';
        const params = url.searchParams;
        const archive = parseCollection(params.get('query') ?? '', 'archive', [
          ['relevance', 'Relevance', 'desc'],
          ['title', 'Title', 'asc'],
        ]);
        const search = searchFilters(archive.terms);
        const status = params.get('status') ?? archive.status;
        const words =
          (params.get('q') ?? (videoCount ? search.clear() : ''))
            .toLowerCase()
            .match(/[+-]?"[^"]*"?|\S+/g) ?? [];
        const matches = text =>
          words.every(
            word =>
              text.toLowerCase().includes(word.replace(/^[+-]/, '').replaceAll('"', '')) !==
              word.startsWith('-'),
          );
        const progressOf = v =>
          v.player.watched ? 'finished' : v.player.position > 0 ? 'progress' : 'new';
        const include = value => !status || progressValues(status).includes(value);
        const matchesVideo = v => include(progressOf(v)) && matches(v.title + ' ' + v.description);
        const previewLists = () =>
          data.playlists
            .map(p => {
              if (!status && !params.has('progress')) return p;
              const states = data.videos
                .filter(v => p.playlist_entries.some(e => e.youtube_id === v.youtube_id))
                .map(progressOf);
              return {
                ...p,
                progress_status: !states.length
                  ? null
                  : states.every(s => s === 'finished')
                    ? 'finished'
                    : states.every(s => s === 'new')
                      ? 'new'
                      : 'progress',
              };
            })
            .filter(p => include(p.progress_status) && matches(p.playlist_name));
        const list = rows => {
          const page = Number(url.searchParams.get('page') || 0),
            size =
              route[0] === 'channel-list'
                ? state.channelCount
                : videoCount && route[0] === 'video-list'
                  ? 24
                  : 1;
          const from = page > 1 ? (page - 1) * size : 0;
          if (!Number.isInteger(page) || page < 0 || from >= 10000)
            throw new Error('Invalid fixture page');
          const count = empty ? 0 : rows.length,
            last = Math.ceil(Math.min(count, 10000) / size);
          const params = new URLSearchParams(url.searchParams);
          params.delete('page');
          return {
            data: empty ? [] : rows.slice(from, from + size),
            config: { ...data.config.application, downloads: data.config.downloads },
            paginate: {
              current_page: page,
              page_size: size,
              page_from: from,
              total_hits: count,
              last_page: page < last && last > 1 ? last : 0,
              prev_pages:
                page <= 1
                  ? null
                  : Array.from({ length: 5 }, (_, i) => page - 1 - i)
                      .filter(i => i > 1)
                      .reverse(),
              next_pages: Array.from({ length: 5 }, (_, i) => page + 1 + i).filter(
                i => i > 1 && i < last,
              ),
              max_hits: count >= 10000,
              params: params.toString(),
            },
          };
        };
        const ok = () =>
          send(200, {
            success: true,
            message: 'Local fixture mutation only',
            task_id: 'local-task',
          });
        // As the real server: a tab exists when the channel holds something for it and checks do not
        // skip the type (the channel's override, else the setting, is 0).
        const channelNav = () => {
          const overrides = data.channel.channel_overwrites ?? {};
          const on = (override, setting) =>
            (overrides[override] ?? data.config.subscriptions[setting]) !== 0;
          const holds = type =>
            (!snapshot && !videoCount) || data.videos.some(video => video.vid_type === type);
          return {
            videos_on: on('subscriptions_channel_size', 'channel_size'),
            has_videos: on('subscriptions_channel_size', 'channel_size') && holds('videos'),
            has_streams:
              on('subscriptions_live_channel_size', 'live_channel_size') && holds('streams'),
            has_shorts:
              on('subscriptions_shorts_channel_size', 'shorts_channel_size') && holds('shorts'),
            has_playlists: !snapshot,
            has_pending: !snapshot || data.queue.some(item => item.status === 'pending'),
            has_ignored: !snapshot || data.queue.some(item => item.status === 'ignore'),
          };
        };
        switch (name) {
          case 'ping':
            return send(200, {
              response: 'pong',
              user: 1,
              version: 'LOCAL FIXTURE',
              update: false,
            });
          case 'login':
            if (
              !['admin', 'ordinary'].includes(body.username) ||
              body.password !== 'LOCAL_FIXTURE_PASSWORD'
            )
              return send(400, { error: 'Invalid credentials' });
            state.account = body.username;
            response.writeHead(204);
            return response.end();
          case 'logout':
            state.account = 'anonymous';
            response.writeHead(204);
            return response.end();
          case 'account':
            return send(200, {
              id: 1,
              name: state.account === 'admin' ? 'Local admin' : 'Local ordinary user',
              is_staff: state.account === 'admin',
              can_manage_app: state.account === 'admin',
              can_administer: state.account === 'admin',
              is_superuser: false,
              groups: [],
              user_permissions: [],
              last_login: '2026-01-12T10:00:00Z',
              extension_keys: 1,
            });
          case 'extension-key':
            return send(200, { data: empty ? [] : state.extensionKeys });
          case 'extension-key-item': {
            const id = Number(match[1]);
            if (!state.extensionKeys.some(key => key.id === id))
              return send(404, { detail: 'Not found.' });
            state.extensionKeys = state.extensionKeys.filter(key => key.id !== id);
            response.writeHead(204);
            return response.end();
          }
          case 'user':
            if (write) {
              for (const field of [
                'view_style_home',
                'view_style_channel',
                'view_style_playlist',
                'view_style_downloads',
              ]) {
                const choices =
                  field === 'view_style_downloads' ? ['grid', 'list'] : ['grid', 'list', 'table'];
                if (Object.hasOwn(body, field) && !choices.includes(body[field]))
                  return send(400, { error: `Invalid ${field}` });
              }
            }
            return send(200, write ? merge(data.user, body) : data.user);
          case 'config': {
            if (write && body.downloads && Object.hasOwn(body.downloads, 'title_filter')) {
              const pattern = body.downloads.title_filter;
              if (pattern !== null && typeof pattern !== 'string')
                return send(400, { downloads: { title_filter: ['Not a valid string.'] } });
              try {
                if (pattern) await matchChannelTitles(pattern, []);
              } catch (error) {
                return send(400, {
                  downloads: { title_filter: [`Invalid regular expression: ${error.message}`] },
                });
              }
              // No pattern at all is no filter.
              if (pattern === '') body.downloads.title_filter = null;
            }
            if (write && body.application && Object.hasOwn(body.application, 'theme_url')) {
              const { theme_url: themeUrl } = body.application;
              if (themeUrl === null) delete data.config.application.custom_theme;
              else {
                const match =
                  typeof themeUrl === 'string' &&
                  /^https:\/\/tweakcn\.com\/themes\/([a-z0-9_-]{1,80})\/?(?:[?#][^\s]*)?$/.exec(
                    themeUrl,
                  );
                if (!match || match[0] !== themeUrl)
                  return send(400, {
                    error: 'Enter a tweakcn theme URL starting with https://tweakcn.com/themes/.',
                  });
                // Deterministic local preview. The fixture never contacts tweakcn.
                data.config.application.custom_theme = {
                  url: `https://tweakcn.com/themes/${match[1]}`,
                  name: 'Local fixture theme',
                  light: { primary: '#234d39', 'primary-foreground': '#ffffff' },
                  dark: { primary: '#a5e5bb', 'primary-foreground': '#1a3022' },
                };
              }
            }
            return send(200, write ? merge(data.config, body) : data.config);
          }
          case 'video-list':
            return send(
              200,
              list(
                data.videos
                  .filter(
                    v =>
                      matchesVideo(v) &&
                      (!videoCount ||
                        !params.has('playlist') ||
                        v.playlist.includes(params.get('playlist'))) &&
                      (!url.searchParams.has('type') ||
                        params.get('type').split(',').includes(v.vid_type)) &&
                      (!url.searchParams.has('watch') ||
                        (url.searchParams.get('watch') === 'watched'
                          ? v.player.watched
                          : url.searchParams.get('watch') === 'unwatched'
                            ? !v.player.watched
                            : !v.player.watched && v.player.position > 0)),
                  )
                  .sort((a, b) => {
                    const key = params.get('playlist_sort') ?? params.get('sort');
                    if (!key && params.get('watch') === 'continue')
                      return (b.player.last_played_at ?? 0) - (a.player.last_played_at ?? 0);
                    if (!videoCount || !key) return 0;
                    const value = v =>
                      ({
                        title: v.title,
                        published: v.published,
                        downloaded: v.date_downloaded,
                        duration: v.player.duration,
                        mediasize: v.media_size,
                        height: v.streams?.[0]?.height,
                        position: data.videos.indexOf(v),
                      })[key];
                    return (
                      (params.get('order') === 'asc' ? 1 : -1) *
                      String(value(a)).localeCompare(String(value(b)), undefined, { numeric: true })
                    );
                  }),
              ),
            );
          case 'video': {
            const video = data.videos.find(v => v.youtube_id === match[1]);
            if (!video) return send(404, { error: 'No fixture video' });
            if (write) {
              data.videos = data.videos.filter(v => v !== video);
              return ok();
            }
            return send(200, video);
          }
          case 'video-extra': {
            const video = data.videos.find(v => v.youtube_id === match[1]);
            if (!video) return send(404, { error: 'No fixture video' });
            if (match[2] === 'progress') {
              if (request.method === 'POST') {
                if (!Number.isFinite(body.position) || body.position < 0)
                  return send(400, { error: 'Invalid position' });
                video.player.position = body.position;
                video.player.last_played_at = Date.now();
              }
              if (request.method === 'DELETE') video.player.position = 0;
              return send(200, { ...video.player, youtube_id: video.youtube_id, watched_date: 0 });
            }
            if (write) return send(501, { error: 'Unhandled local API method' });
            if (match[2] === 'similar')
              return send(200, empty ? [] : data.videos.filter(v => v.youtube_id !== match[1]));
            return send(
              200,
              empty
                ? []
                : [
                    {
                      playlist_meta: {
                        current_idx: 0,
                        playlist_id: ids.playlist,
                        playlist_name: data.playlists[0]?.playlist_name,
                        playlist_channel: data.channel.channel_name,
                      },
                      playlist_previous:
                        match[1] === rid('local-second')
                          ? data.playlists[0].playlist_entries[0]
                          : null,
                      playlist_next:
                        match[1] === ids.video ? data.playlists[0].playlist_entries[1] : null,
                    },
                  ],
            );
          }
          case 'channel-pending':
            return send(200, { data: [] });
          case 'channel-list':
            if (write) {
              if (!Array.isArray(body.data)) return send(400, { error: 'Channel data required' });
              for (const item of body.data) {
                if (item.channel_id !== data.channel.channel_id)
                  return send(501, { error: 'Only fixture channel subscription supported' });
                data.channel.channel_subscribed = Boolean(item.channel_subscribed);
              }
              return ok();
            }
            return send(
              200,
              list(
                (data.channel
                  ? Array.from({ length: state.channelCount }, (_, i) =>
                      i === 0
                        ? data.channel
                        : {
                            ...data.channel,
                            channel_id: `${ids.channel}-${i}`,
                            channel_name:
                              i === 1
                                ? `Long channel ${'UnbrokenTitle'.repeat(20)}`
                                : `Preview channel ${i + 1}`,
                            channel_subscribed: i % 2 === 0,
                          },
                    )
                  : []
                ).filter(
                  channel =>
                    matches(channel.channel_name) &&
                    (!params.has('followed') || channel.channel_followed) &&
                    (!url.searchParams.has('filter') ||
                      channel.channel_subscribed ===
                        (url.searchParams.get('filter') === 'subscribed')),
                ),
              ),
            );
          case 'channel':
            if (!data.channel || match[1] !== data.channel.channel_id)
              return send(404, { error: 'No fixture channel' });
            if (request.method === 'DELETE') {
              data.channel = null;
              return ok();
            }
            return send(200, write ? merge(data.channel, body) : data.channel);
          case 'title-filter-titles': {
            const inScope = id => match[1] === undefined || id === match[1];
            const archived = data.videos.filter(video => inScope(video.channel.channel_id));
            const archivedIds = new Set(archived.map(video => video.youtube_id));
            const day = value =>
              value == null
                ? null
                : /^\d{4}-\d{2}-\d{2}/.test(String(value))
                  ? String(value).slice(0, 10)
                  : new Date(Number(value) * 1000).toISOString().slice(0, 10);
            const rows = [
              ...archived.map(video => ({
                ...video,
                status: 'archived',
                channel_id: video.channel.channel_id,
                channel_name: video.channel.channel_name,
                channel_indexed: true,
              })),
              ...data.queue.filter(
                item => inScope(item.channel_id) && !archivedIds.has(item.youtube_id),
              ),
            ]
              .map(item => ({
                id: item.youtube_id,
                title: item.title,
                published: day(item.published),
                status: item.status,
                ignore_reason: item.ignore_reason ?? null,
                channel_id: item.channel_id,
                channel_name: item.channel_name || null,
                channel_indexed: Boolean(item.channel_indexed),
              }))
              .sort(
                (a, b) =>
                  (b.published ?? '').localeCompare(a.published ?? '') || a.id.localeCompare(b.id),
              );
            if (
              typeof body.pattern !== 'string' ||
              (body.page !== undefined && !(Number.isSafeInteger(body.page) && body.page >= 1))
            )
              return send(400, { error: 'pattern must be a string' });
            try {
              const spans = body.pattern
                ? await matchChannelTitles(
                    body.pattern,
                    rows.map(row => row.title),
                  )
                : [];
              const marked = rows.map((row, i) => ({ ...row, match: spans[i] ?? null }));
              const matches = marked.filter(row => row.match);
              const doomed = matches.filter(row => row.status === 'archived');
              const needle = String(body.search ?? '')
                .trim()
                .toLowerCase();
              const found = marked.filter(
                row =>
                  (!body.only_matching || row.match) &&
                  (!needle ||
                    row.title.toLowerCase().includes(needle) ||
                    (match[1] === undefined &&
                      (row.channel_name ?? '').toLowerCase().includes(needle))),
              );
              const size = 50;
              const page = Math.min(body.page ?? 1, Math.max(1, Math.ceil(found.length / size)));
              return send(200, {
                rows: found.slice((page - 1) * size, page * size),
                page,
                page_size: size,
                found: found.length,
                total: marked.length,
                matches: matches.length,
                archived_matches: doomed.length,
                channels: new Set(marked.map(row => row.channel_id)).size,
                matching_channels: new Set(matches.map(row => row.channel_id)).size,
                ...(body.targets
                  ? {
                      targets: doomed
                        .slice(0, 10000)
                        .map(({ id, title, published, channel_name }) => ({
                          id,
                          title,
                          published,
                          channel_name,
                        })),
                    }
                  : {}),
              });
            } catch (error) {
              return send(400, { error: `Invalid pattern: ${error.message}` });
            }
          }
          case 'title-filter-apply': {
            const everywhere = match[1] === undefined;
            const channel = data.channel;
            if (!everywhere && (!channel || channel.channel_id !== match[1]))
              return send(404, { error: 'channel not found' });
            const storedPattern = () =>
              everywhere
                ? data.config.downloads.title_filter
                : data.channel?.channel_overwrites?.auto_ignore_filter;
            const reason = everywhere ? 'global_title_filter' : 'title_filter';
            const pattern = storedPattern();
            if (typeof pattern !== 'string' || !pattern)
              return send(400, {
                error: everywhere
                  ? 'there is no global title filter'
                  : 'channel has no title filter',
              });
            const { videos } = body;
            if (
              typeof body.pattern !== 'string' ||
              !body.pattern ||
              !Array.isArray(videos) ||
              !videos.length ||
              videos.length > 1000 ||
              !videos.every(
                video =>
                  video &&
                  typeof video.title === 'string' &&
                  typeof video.id === 'string' &&
                  /^[-a-zA-Z0-9_]{1,32}$/.test(video.id),
              ) ||
              new Set(videos.map(video => video.id)).size !== videos.length
            )
              return send(400, {
                error: 'Confirm the pattern and 1 to 1000 distinct videos with their titles.',
              });
            const ids = videos.map(video => video.id);
            if (pattern !== body.pattern) return send(200, { deleted: 0, skipped: ids });
            const targets = videos.map(({ id }) =>
              data.videos.find(
                video =>
                  (everywhere || video.channel.channel_id === match[1]) && video.youtube_id === id,
              ),
            );
            if (targets.some(video => !video))
              return send(400, { error: 'videos are not of this channel' });
            const titles = videos.map(video => video.title);
            try {
              if ((await matchChannelTitles(pattern, titles)).some(span => !span))
                return send(400, { error: 'videos do not match the stored title filter' });
            } catch (error) {
              return send(error instanceof SyntaxError ? 400 : 500, { error: error.message });
            }
            if ((!everywhere && data.channel !== channel) || storedPattern() !== pattern)
              return send(200, { deleted: 0, skipped: ids });
            const eligible = targets.filter(
              (video, index) => data.videos.includes(video) && video.title === titles[index],
            );
            const skipped = targets
              .filter(video => !eligible.includes(video))
              .map(video => video.youtube_id);
            data.videos = data.videos.filter(video => !eligible.includes(video));
            for (const video of eligible) {
              const existing = data.queue.find(item => item.youtube_id === video.youtube_id);
              if (existing?.status === 'ignore') {
                if (existing.ignore_reason === 'rolling_window') existing.ignore_reason = reason;
                continue;
              }
              data.queue = data.queue.filter(item => item.youtube_id !== video.youtube_id);
              data.queue.push({
                youtube_id: video.youtube_id,
                title: video.title,
                channel_id: video.channel.channel_id,
                channel_name: video.channel.channel_name,
                channel_indexed: true,
                duration: video.player.duration_str,
                published: video.published,
                status: 'ignore',
                ignore_reason: reason,
                timestamp: 0,
                auto_start: false,
                vid_thumb_url: video.vid_thumb_url,
                vid_type: video.vid_type,
              });
            }
            return send(200, { deleted: eligible.length, ...(skipped.length ? { skipped } : {}) });
          }
          // Retention: fixture uploads of the selected type beyond the newest N count as deletions, as the
          // server's rolling-window rule does without playlists; the save checks the confirmed IDs.
          case 'channel-retention': {
            if (!data.channel || match[1] !== data.channel.channel_id)
              return send(404, { error: 'No fixture channel' });
            const raw = write ? body.keep_latest : url.searchParams.get('keep_latest') || null;
            const keep = raw === null ? null : Number(raw);
            if (keep !== null && !(Number.isSafeInteger(keep) && keep >= 1))
              return send(400, { error: 'keep_latest must be a whole number from 1' });
            const type = (write ? body.type : url.searchParams.get('type')) ?? 'videos';
            if (!['videos', 'shorts'].includes(type)) return send(400, { error: 'Invalid type' });
            const key = type === 'shorts' ? 'rolling_window_shorts_size' : 'rolling_window_size';
            const uploads = data.videos
              .filter(video => video.vid_type === type)
              .sort((a, b) => String(b.published).localeCompare(String(a.published)));
            const stale =
              keep === null || !data.channel.channel_subscribed ? [] : uploads.slice(keep);
            const confirmation =
              keep === null
                ? null
                : JSON.stringify([type, keep, stale.map(video => video.youtube_id).sort()]);
            if (!write)
              return send(200, {
                keep_latest: keep,
                delete_count: stale.length,
                missing_count: 0,
                confirmation,
                queue_count: keep === null ? (type === 'shorts' ? 0 : 3) : null,
                queued_count: 0,
              });
            if (keep !== null && body.confirmation !== confirmation)
              return send(409, {
                error: `The ${type === 'shorts' ? 'Shorts' : 'videos'} outside the window changed since they were counted. Nothing was saved or deleted. Save again to see the new count.`,
              });
            const overrides = { ...(data.channel.channel_overwrites ?? {}) };
            if (keep === null) delete overrides[key];
            else overrides[key] = keep;
            data.channel.channel_overwrites = overrides;
            data.videos = data.videos.filter(video => !stale.includes(video));
            return send(200, {
              keep_latest: keep,
              deleted: stale.length,
              removed: stale.length,
              dequeued: 0,
              failed: 0,
            });
          }
          case 'channel-schedule': {
            if (!data.channel || match[1] !== data.channel.channel_id)
              return send(404, { error: 'No fixture channel' });
            if (write) data.channelSchedule = body.schedule;
            const own = data.channelSchedule ?? 'inherit';
            const effective = own === 'inherit' ? data.channelChecks : own;
            const checked = data.channel.channel_subscribed && effective !== 'off';
            return send(200, {
              schedule: own,
              timezone: 'Europe/Berlin',
              effective,
              source: own === 'inherit' ? 'global' : 'channel',
              subscribed: data.channel.channel_subscribed,
              next_due: checked ? '2026-12-10T15:30:00+01:00' : null,
              reason: checked && effective === 'auto' ? 'window' : null,
              last_check: checked ? { outcome: 'success' } : null,
            });
          }
          case 'channel-extra':
            return send(
              200,
              match[2] === 'nav'
                ? channelNav()
                : {
                    total_items: { value: data.videos.length },
                    total_size: {
                      value: data.videos.reduce((sum, video) => sum + (video.media_size ?? 0), 0),
                    },
                    total_duration: (seconds => ({
                      value: seconds,
                      value_str: `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`,
                    }))(data.videos.reduce((sum, video) => sum + (video.player?.duration ?? 0), 0)),
                  },
            );
          case 'playlist-list':
            if (write) {
              if (!Array.isArray(body.data)) return send(400, { error: 'Playlist data required' });
              for (const item of body.data) {
                const p = data.playlists.find(p => p.playlist_id === item.playlist_id);
                if (!p) return send(501, { error: 'Only fixture playlist subscription supported' });
                p.playlist_subscribed = Boolean(item.playlist_subscribed);
              }
              return ok();
            }
            return send(
              200,
              list(
                previewLists().filter(
                  p =>
                    (!url.searchParams.has('type') ||
                      p.playlist_type === url.searchParams.get('type')) &&
                    (!url.searchParams.has('subscribed') ||
                      p.playlist_subscribed === (url.searchParams.get('subscribed') === 'true')),
                ),
              ),
            );
          case 'playlist': {
            const p = data.playlists.find(p => p.playlist_id === match[1]);
            if (!p) return send(404, { error: 'No fixture playlist' });
            if (request.method === 'DELETE') {
              data.playlists = data.playlists.filter(item => item !== p);
              return ok();
            }
            return send(200, write ? merge(p, body) : p);
          }
          case 'custom-create': {
            if (typeof body.playlist_name !== 'string' || !body.playlist_name.trim())
              return send(400, { error: 'Name required' });
            const p = {
              ...copy(previewData().playlists[1]),
              playlist_id: `local-custom-${data.playlists.length}`,
              playlist_name: body.playlist_name,
              playlist_entries: [],
            };
            data.playlists.push(p);
            return send(200, p);
          }
          case 'custom': {
            const p = data.playlists.find(p => p.playlist_id === match[1]);
            if (!p) return send(404, { error: 'No fixture playlist' });
            if (body.action === 'remove')
              p.playlist_entries = p.playlist_entries.filter(v => v.youtube_id !== body.video_id);
            else if (body.action === 'create')
              p.playlist_entries.push({
                ...previewData().playlists[0].playlist_entries[0],
                youtube_id: body.video_id,
              });
            else if (!['up', 'down', 'top', 'bottom'].includes(body.action))
              return send(400, { error: 'Invalid playlist action' });
            else {
              const index = p.playlist_entries.findIndex(v => v.youtube_id === body.video_id);
              if (index < 0) return send(404, { error: 'No fixture playlist entry' });
              const target =
                body.action === 'top'
                  ? 0
                  : body.action === 'bottom'
                    ? p.playlist_entries.length - 1
                    : Math.max(
                        0,
                        Math.min(
                          p.playlist_entries.length - 1,
                          index + (body.action === 'up' ? -1 : 1),
                        ),
                      );
              const [entry] = p.playlist_entries.splice(index, 1);
              p.playlist_entries.splice(target, 0, entry);
            }
            p.playlist_entries.forEach((entry, index) => {
              entry.idx = index;
            });
            return send(200, p);
          }
          case 'queue': {
            const found = ignoredSearch(url);
            const selected = data.queue.filter(
              v =>
                (!url.searchParams.has('filter') || v.status === url.searchParams.get('filter')) &&
                (!url.searchParams.has('channel') ||
                  v.channel_id === url.searchParams.get('channel')) &&
                (!url.searchParams.has('vid_type') ||
                  v.vid_type === url.searchParams.get('vid_type')) &&
                (!url.searchParams.has('error') ||
                  Boolean(v.message) === (url.searchParams.get('error') === 'true')) &&
                (!url.searchParams.has('q') ||
                  v.title.toLowerCase().includes(url.searchParams.get('q').toLowerCase())) &&
                (!url.searchParams.has('ignore_reason') ||
                  (v.ignore_reason ?? 'none') === url.searchParams.get('ignore_reason')) &&
                found(v),
            );
            if (!write) return send(200, list(selected));
            if (request.method === 'DELETE')
              data.queue = data.queue.filter(v => !selected.includes(v));
            else if (request.method === 'PATCH')
              for (const v of selected) {
                if (body.status === 'clear_error') delete v.message;
                else v.status = body.status;
              }
            else if (Array.isArray(body.data))
              for (const item of body.data) {
                if (typeof item.youtube_id !== 'string')
                  return send(400, { error: 'Invalid fixture ID' });
                data.queue.push({
                  ...copy(previewData().queue[0]),
                  youtube_id: item.youtube_id,
                  title: 'Locally added queue item',
                });
              }
            else return send(400, { error: 'Queue data required' });
            return ok();
          }
          case 'queue-item': {
            const v = data.queue.find(v => v.youtube_id === match[1]);
            if (!v) return send(404, { error: 'No fixture queue item' });
            if (request.method === 'DELETE') data.queue = data.queue.filter(item => item !== v);
            else if (write) v.status = body.status;
            return send(200, v);
          }
          case 'queue-aggs':
            return send(200, {
              doc_count_error_upper_bound: 0,
              sum_other_doc_count: 0,
              buckets: empty
                ? []
                : [
                    {
                      key: [realText('Local fixture channel'), ids.channel],
                      key_as_string: realText('Local fixture channel'),
                      doc_count: data.queue.length,
                    },
                  ],
            });
          case 'queue-ignored': {
            const ignored = empty
              ? []
              : data.queue.filter(
                  item =>
                    item.status === 'ignore' &&
                    (!url.searchParams.has('channel') ||
                      item.channel_id === url.searchParams.get('channel')) &&
                    ignoredSearch(url)(item),
                );
            const reasons = {
              rolling_window: 0,
              members_only: 0,
              title_filter: 0,
              global_title_filter: 0,
              none: 0,
            };
            for (const item of ignored) reasons[item.ignore_reason ?? 'none'] += 1;
            return send(200, { total: ignored.length, reasons });
          }
          case 'search':
            return send(200, {
              queryType: videoCount && search.scope !== 'all' ? search.scope : 'simple',
              results: {
                video_results:
                  empty || search.subscription
                    ? []
                    : data.videos.filter(
                        v =>
                          matchesVideo(v) &&
                          (!search.values.active ||
                            v.active === (search.values.active === 'yes')) &&
                          (!videoCount ||
                            (search.scope !== 'full' &&
                              search.selected.some(type => v.vid_type === type + 's'))),
                      ),
                audiobook_results:
                  data.audiobooksEnabled &&
                  !search.subscription &&
                  !empty &&
                  search.selected.includes('audiobook')
                    ? audiobookRoute('audiobooks', 'GET', [], {}, data)[1].books.filter(
                        b =>
                          matches(b.title + ' ' + b.author) &&
                          include(
                            b.progress?.finished
                              ? 'finished'
                              : b.progress?.listened
                                ? 'progress'
                                : 'new',
                          ),
                      )
                    : [],
                channel_results:
                  empty ||
                  search.subscription === 'none' ||
                  (videoCount && !search.selected.includes('channel')) ||
                  !data.channel ||
                  status ||
                  (search.values.subscribed &&
                    data.channel.channel_subscribed !== (search.values.subscribed === 'yes')) ||
                  (search.values.active &&
                    data.channel.channel_active !== (search.values.active === 'yes')) ||
                  !matches(data.channel.channel_name)
                    ? []
                    : [data.channel],
                playlist_results:
                  empty ||
                  search.subscription === 'none' ||
                  (videoCount && !search.selected.includes('playlist'))
                    ? []
                    : previewLists().filter(
                        p =>
                          (!search.values.subscribed ||
                            p.playlist_subscribed === (search.values.subscribed === 'yes')) &&
                          (!search.values.active ||
                            p.playlist_active === (search.values.active === 'yes')),
                      ),
                fulltext_results:
                  empty ||
                  search.subscription ||
                  (videoCount && search.scope !== 'full' && search.explicit)
                    ? []
                    : [
                        {
                          subtitle_index: 0,
                          subtitle_line:
                            '<span class="settings-current">Synthetic</span> subtitle fragment',
                          subtitle_start: '00:00:05.000',
                          subtitle_fragment_id: 'local-fragment',
                          subtitle_end: '00:00:08.000',
                          youtube_id: ids.video,
                          title: realText('Local fixture video'),
                          subtitle_channel: realText('Local fixture channel'),
                          subtitle_channel_id: ids.channel,
                          subtitle_last_refresh: 1768212000,
                          subtitle_lang: 'en',
                          subtitle_source: 'user',
                          vid_thumb_url: '/__preview__/image.svg',
                          _index: 'subtitle',
                          _score: 1,
                        },
                      ],
              },
            });
          case 'watched':
            for (const v of data.videos)
              if (
                [v.youtube_id, data.channel.channel_id, ids.playlist, ids.custom].includes(body.id)
              )
                v.player.watched = Boolean(body.is_watched);
            return ok();
          case 'stats': {
            const raw = data.stats[match[1]];
            const zero = value =>
              Array.isArray(value)
                ? []
                : value && typeof value === 'object'
                  ? Object.fromEntries(
                      Object.entries(value).map(([key, item]) => [key, zero(item)]),
                    )
                  : typeof value === 'number'
                    ? 0
                    : value;
            const result = empty ? zero(raw) : raw;
            // As the server does with ?days=: every day back from today, newest first, empty days at zero.
            if (match[1] === 'downloadhist' && url.searchParams.has('days')) {
              const pad = value => String(value).padStart(2, '0');
              const now = new Date();
              return send(
                200,
                Array.from({ length: Number(url.searchParams.get('days')) + 1 }, (_, back) => {
                  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
                  const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
                  return (
                    result.find(item => item.date === date) ?? { date, count: 0, media_size: 0 }
                  );
                }),
              );
            }
            if (match[1] !== 'biggestchannels' || !url.searchParams.has('page'))
              return send(200, result);
            const key = url.searchParams.get('order') || 'doc_count';
            const direction = url.searchParams.get('direction') === 'asc' ? 1 : -1;
            const page = Number(url.searchParams.get('page'));
            if (
              !['name', 'doc_count', 'duration', 'media_size'].includes(key) ||
              !Number.isSafeInteger(page) ||
              page < 1
            )
              return send(400, { detail: 'Invalid sort/page' });
            const sorted = [...result].sort(
              (a, b) =>
                (typeof a[key] === 'number' ? a[key] - b[key] : a[key].localeCompare(b[key])) *
                  direction || a.id.localeCompare(b.id),
            );
            return send(200, {
              data: sorted.slice((page - 1) * 30, page * 30),
              total: sorted.length,
              page_size: 30,
            });
          }
          case 'notification':
            return send(
              200,
              state.taskMode === 'idle'
                ? []
                : [
                    previewDownloadNotification(
                      process.env.PREVIEW_TASKS === 'all'
                        ? downloadStepNow()
                        : [
                            [
                              state.taskMode === 'error'
                                ? 'Synthetic task error'
                                : 'Synthetic task running',
                            ],
                            0.5,
                          ],
                      rid('local-pending'),
                      state.taskMode === 'error' ? 'error' : 'info',
                    ),
                  ],
            );
          case 'refresh':
            return write ? ok() : send(200, { state: 'idle' });
          case 'channel-checks':
            if (write) data.channelChecks = body.schedule;
            return send(200, { schedule: data.channelChecks, timezone: 'Europe/Berlin' });
          case 'schedule':
            return send(200, empty ? [] : data.schedules);
          case 'health-features':
            return send(200, {
              status: 'ok',
              features: {
                audiobooks: data.audiobooksEnabled
                  ? { enabled: true, available: true, reason: null }
                  : { enabled: false, available: false, reason: 'turned off' },
              },
            });
          case 'audiobooks':
          case 'audiobook-lookup':
          case 'audiobook-preview':
          case 'audiobook':
          case 'audiobook-order':
          case 'audiobook-parts':
          case 'audiobook-part':
          case 'audiobook-download':
          case 'audiobooks-continue':
          case 'audiobook-progress':
          case 'audiobook-cover': {
            if (!data.audiobooksEnabled)
              return send(503, {
                error: 'Audiobooks are turned off.',
                available: false,
                reason: 'turned off',
              });
            const [status, value] = audiobookRoute(name, request.method, match, body, data);
            if (status === 204) {
              response.writeHead(204);
              return response.end();
            }
            return send(status, value);
          }
          case 'audiobook-audio': {
            // Every ready part plays the same short tone, so the player can be tried end to end.
            if (!data.audiobooksEnabled) return send(503, { error: 'Audiobooks are turned off.' });
            const [status, value] = audiobookRoute('audiobook', 'GET', match, {}, data);
            const item = value.parts?.find(entry => entry.youtube_id === match[2]);
            if (status !== 200 || item?.status !== 'ready')
              return send(404, { error: 'file not found' });
            const audio = fixtureAudio();
            const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
            if (!range) {
              response.writeHead(200, {
                'Content-Type': 'audio/wav',
                'Content-Length': audio.length,
                'Accept-Ranges': 'bytes',
              });
              return response.end(audio);
            }
            const first = Number(range[1]);
            const last = Math.min(range[2] ? Number(range[2]) : audio.length - 1, audio.length - 1);
            response.writeHead(206, {
              'Content-Type': 'audio/wav',
              'Content-Length': last - first + 1,
              'Content-Range': `bytes ${first}-${last}/${audio.length}`,
              'Accept-Ranges': 'bytes',
            });
            return response.end(audio.subarray(first, last + 1));
          }
          case 'audiobooks-settings':
            if (request.method === 'PUT') data.audiobooksEnabled = body.enabled === true;
            return send(200, { enabled: Boolean(data.audiobooksEnabled) });
          case 'audiobookshelf': {
            // The fixture keeps whether a key is set, never a key.
            const abs = (data.audiobookshelf ??= {
              url: null,
              api_key_set: false,
              library_id: null,
              library_name: null,
            });
            if (request.method === 'PUT') {
              if ('url' in body && body.url !== abs.url)
                Object.assign(abs, {
                  url: body.url,
                  api_key_set: false,
                  library_id: null,
                  library_name: null,
                });
              if ('api_key' in body) abs.api_key_set = body.api_key !== null;
              if ('library_id' in body)
                Object.assign(abs, {
                  library_id: body.library_id,
                  library_name: body.library_id ? (body.library_name ?? null) : null,
                });
            }
            return send(200, abs);
          }
          case 'audiobookshelf-test': {
            const abs = data.audiobookshelf;
            if (!abs?.api_key_set)
              return send(400, { error: 'Set the Audiobookshelf URL and API key first.' });
            const libraries = [{ id: 'fixture-books', name: 'YouTube Audiobooks' }];
            const found = libraries.find(library => library.id === abs.library_id);
            if (found) abs.library_name = found.name;
            return send(200, { libraries, settings: abs });
          }
          case 'schedule-item':
            data.schedules = data.schedules.filter(s => s.name !== match[1]);
            if (request.method === 'POST')
              data.schedules.push({
                name: match[1],
                schedule: body.schedule,
                schedule_human: body.schedule,
                config: body.config || {},
                last_run_at: new Date().toISOString(),
                last_done_at: null,
              });
            return ok();
          case 'task-runs':
            return send(200, taskRuns());
          case 'task-run-videos':
            return send(200, runMembers(match[1]));
          case 'task-scheduled-channels':
            return send(200, dueChannels());
          case 'task-run-retry':
            if (
              !taskRuns()
                .finished.flat()
                .some(run => run.task_id === match[1])
            )
              return send(404, { error: 'task ID not found' });
            data.retried = true;
            return send(200, { task_id: 'local-retry', status: 'PENDING' });
          case 'task-errors':
            return send(200, data.dismissed ? [] : [failedRun]);
          case 'task-error-dismiss':
            data.dismissed = true;
            response.writeHead(204);
            return response.end();
          case 'task':
            if (write && match[1] === 'by-id') {
              if (match[2] !== 'local-task') return send(404, { error: 'No fixture task' });
              if (!['stop', 'kill'].includes(body.command))
                return send(400, { error: 'Invalid task command' });
              if (body.command === 'kill')
                return send(409, {
                  error: 'Force termination is unsupported. Use cooperative Stop.',
                });
              state.taskMode = 'idle';
              response.writeHead(204);
              return response.end();
            }
            return write ? ok() : send(200, []);
          case 'cookie':
            if (request.method === 'PUT')
              data.cookie = {
                cookie_enabled: true,
                status: true,
                validated: 1768212000,
                validated_str: '2026-01-12 10:00',
              };
            if (request.method === 'DELETE') data.cookie = { cookie_enabled: false, status: false };
            return send(200, data.cookie);
          case 'token':
            if (write) data.token = 'LOCAL_FIXTURE_TOKEN_REVOKED';
            return send(200, { token: data.token });
          case 'backup':
            return write ? ok() : send(200, empty ? [] : data.backups);
          case 'backup-download': {
            const backup = data.backups.find(item => item.filename === match[1]);
            if (!backup) return send(404, { error: 'file not found' });
            response.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Disposition': `attachment; filename="${backup.filename}"`,
            });
            return response.end('PGDMP synthetic fixture only');
          }
          case 'backup-item':
            if (request.method === 'POST')
              return send(409, { error: 'Online restore is disabled.' });
            if (!data.backups.some(item => item.filename === match[1]))
              return send(404, { error: 'file not found' });
            data.backups = data.backups.filter(item => item.filename !== match[1]);
            return send(204);
          case 'maintenance':
            return ok();
          default:
            return send(501, { error: 'Unhandled local API fixture' });
        }
      }
      if (!['GET', 'HEAD'].includes(request.method))
        return send(405, { error: 'Static GET/HEAD only' });
      const root = await realpath(dist);
      let relative = decoded.replace(/^\//, '');
      if (decoded === '/old' || decoded.startsWith('/old/'))
        return send(404, { error: 'Classic UI removed' });
      if (!extname(relative) && !decoded.startsWith('/assets/')) relative = 'index.html';
      const candidate = await realpath(resolve(root, relative));
      if (!candidate.startsWith(root + sep)) return send(403, { error: 'Unsafe asset path' });
      if (!(await stat(candidate)).isFile()) return send(404, { error: 'Asset missing' });
      response.writeHead(200, {
        'Content-Type': mime[extname(candidate)] || 'application/octet-stream',
      });
      let content = request.method === 'HEAD' ? undefined : await readFile(candidate);
      if (content && extname(candidate) === '.html')
        content = Buffer.from(
          content
            .toString()
            .replace(
              '</body>',
              '<aside aria-label="Local fixture mode" style="position:fixed;bottom:0;right:0;z-index:2147483647;background:#fff;color:#111;border:2px solid #111;padding:4px;font:12px sans-serif;pointer-events:none">LOCAL FIXTURES ONLY · NO PRODUCTION DATA</aside></body>',
            ),
        );
      response.end(content);
    } catch (error) {
      if (!response.headersSent)
        send(error.code === 'ENOENT' ? 404 : 400, {
          error:
            error.code === 'ENOENT'
              ? 'Build frontend dist first; asset missing'
              : 'Invalid local fixture request',
        });
      else response.end();
    }
  });
  return {
    server,
    listen: (port = 4174) =>
      new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolveListen(server.address());
        });
      }),
    close: () =>
      new Promise((resolveClose, reject) => {
        server.close(error => (error ? reject(error) : resolveClose()));
        server.closeIdleConnections();
      }),
  };
}

if (
  !process.env.NODE_TEST_CONTEXT &&
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const port = Number(process.env.PREVIEW_PORT || 4174);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Invalid PREVIEW_PORT');
  const preview = createPreviewServer({
    dist: process.env.PREVIEW_DIST || defaultDist,
    fixtureMedia: process.env.PREVIEW_MEDIA,
    videoCount: Number(process.env.PREVIEW_VIDEOS || 0),
    snapshot: process.env.PREVIEW_SNAPSHOT
      ? JSON.parse(await readFile(process.env.PREVIEW_SNAPSHOT, 'utf8'))
      : undefined,
  });
  await preview.listen(port);
  console.log(
    `LOCAL FIXTURES ONLY: http://127.0.0.1:${port}/ PID ${process.pid}; dist ${process.env.PREVIEW_DIST || defaultDist}`,
  );
}

// Audiobooks: a small in-memory library with every status the page shows. Every part plays the same short
// tone; no covers.
const AUDIO_SECONDS = 24;
let audioFixture;
/** A quiet 220 Hz tone as 8 kHz 16-bit mono WAV, made once. */
function fixtureAudio() {
  if (audioFixture) return audioFixture;
  const rate = 8000;
  const samples = rate * AUDIO_SECONDS;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index++)
    wav.writeInt16LE(
      Math.round(1500 * Math.sin((2 * Math.PI * 220 * index) / rate)),
      44 + index * 2,
    );
  return (audioFixture = wav);
}
const ROOT = '/audiobooks';
const clean = value =>
  String(value ?? '')
    .replace(/[\\/:*?"<>|]/g, '')
    .trim();
function folderOf(details) {
  const name = [
    details.volume ? `Vol ${details.volume}` : '',
    details.year ?? '',
    clean(details.title),
  ]
    .filter(Boolean)
    .join(' - ');
  return [
    clean(details.author) || 'Unknown author',
    details.series ? clean(details.series) : '',
    `${name}${details.narrator ? ` {${clean(details.narrator)}}` : ''}`,
  ]
    .filter(Boolean)
    .join('/');
}
function filesOf(details, parts) {
  if (parts.length === 1) return [`${clean(details.title)}.m4a`];
  const width = String(parts.length).length;
  return parts.map(
    (part, index) =>
      `${String(index + 1).padStart(width, '0')} - ${clean(part.title ?? 'Part')}.m4a`,
  );
}
const part = (youtube_id, title, duration, status = 'ready', error = null) => ({
  youtube_id,
  title,
  duration,
  chapters: [],
  status,
  error,
});
function audiobookFixtures() {
  const details = {
    narrator: null,
    series: null,
    volume: null,
    year: null,
    language: 'en',
    description: '',
  };
  return [
    {
      ...details,
      id: 1,
      title: 'Blindsight',
      author: 'Peter Watts',
      narrator: 'Zachary Reed',
      series: 'Firefall',
      volume: '1',
      year: 2006,
      source_kind: 'video',
      playlist_id: null,
      youtube_title: 'Peter Watts: Blindsight (2006) | Audiobook',
      channel_name: 'Fixture Readings',
      status: 'ready',
      published: true,
      created_at: '2026-12-01T10:00:00Z',
      parts: [part('localbook01', 'Blindsight', 35868)],
      progress: {
        youtube_id: 'localbook01',
        position: 14200,
        finished: false,
        updated_at: '2026-12-09T20:00:00Z',
      },
    },
    {
      ...details,
      id: 2,
      title: 'Fall of Civilizations',
      author: 'Paul M. M. Cooper',
      source_kind: 'playlist',
      playlist_id: 'PLlocalfixture',
      youtube_title: 'Fall of Civilizations',
      channel_name: 'Fixture History',
      follow: true,
      status: 'downloading',
      published: false,
      created_at: '2026-12-05T10:00:00Z',
      parts: [
        {
          ...part('localbook02', '1. Roman Britain', 3820),
          chapters: [
            { start: 0, end: 8, title: 'The Edge of Empire' },
            { start: 8, end: 16, title: 'Hadrian’s Wall' },
            { start: 16, end: 24, title: 'The Last Legion' },
          ],
        },
        part('localbook03', '2. The Bronze Age Collapse', 3825),
        part('localbook04', '3. The Mayan Collapse', 4197, 'downloading'),
        part('localbook05', null, null, 'pending'),
      ],
    },
    {
      ...details,
      id: 3,
      title: 'Gav and Bob',
      author: null,
      series: 'Warhammer 40,000',
      source_kind: 'video',
      playlist_id: null,
      youtube_title: '"GAV AND BOB" - AN OGRYN STORY',
      channel_name: 'Fixture Voices',
      status: 'needs_details',
      published: false,
      created_at: '2026-12-10T10:00:00Z',
      parts: [part('localbook06', 'GAV AND BOB', 1256)],
    },
    {
      ...details,
      id: 4,
      title: 'The Count of Monte Cristo',
      author: 'Alexandre Dumas',
      year: 1844,
      source_kind: 'list',
      playlist_id: null,
      youtube_title: 'The Count of Monte Cristo Part 1/3',
      channel_name: null,
      status: 'error',
      error: '1 part could not be downloaded.',
      published: false,
      created_at: '2026-12-04T10:00:00Z',
      parts: [
        part('localbook07', 'The Count of Monte Cristo Part 1/3', 26373),
        part('localbook08', 'The Count of Monte Cristo Part 2/3', 26373, 'error', 'HTTP 403'),
        part('localbook09', 'The Count of Monte Cristo Part 3/3', 26373),
      ],
    },
    {
      ...details,
      id: 5,
      title: 'The Hound of the Baskervilles',
      author: 'Arthur Conan Doyle',
      series: 'Sherlock Holmes',
      volume: '3',
      year: 1902,
      source_kind: 'video',
      playlist_id: null,
      youtube_title: 'The Hound of the Baskervilles Audiobook',
      channel_name: 'Fixture Readings',
      status: 'ready',
      published: true,
      created_at: '2026-11-20T10:00:00Z',
      parts: [part('localbook10', 'The Hound of the Baskervilles', 21376)],
      progress: {
        youtube_id: 'localbook10',
        position: 21376,
        finished: true,
        updated_at: '2026-11-25T20:00:00Z',
      },
    },
  ];
}
/** The account's progress as the API answers it: the part by its video, and the seconds before it added up. */
function progressOf(book, parts) {
  if (!book.progress) return null;
  const current = parts.find(item => item.youtube_id === book.progress.youtube_id) ?? parts[0];
  const before = parts
    .filter(
      item => item.position < (current?.position ?? 1) && item.status !== 'skipped_unavailable',
    )
    .reduce((sum, item) => sum + (item.duration ?? 0), 0);
  return {
    youtube_id: current?.youtube_id ?? null,
    part: current?.position ?? 1,
    position: book.progress.position,
    finished: book.progress.finished,
    listened: before + book.progress.position,
    updated_at: book.progress.updated_at,
  };
}
function audiobookDetail(book) {
  const parts = book.parts.map((item, index) => ({
    ...item,
    position: index + 1,
    source_position: item.source,
    file_name: item.status === 'ready' ? filesOf(book, book.parts)[index] : null,
    stream_url:
      item.status === 'ready' ? `/api/audiobooks/${book.id}/parts/${item.youtube_id}/audio/` : null,
  }));
  const playable = parts.filter(item => item.status !== 'skipped_unavailable');
  const folder = folderOf(book);
  return {
    id: book.id,
    title: book.title,
    author: book.author,
    narrator: book.narrator,
    series: book.series,
    volume: book.volume,
    year: book.year,
    language: book.language,
    description: book.description,
    source_kind: book.source_kind,
    playlist_id: book.playlist_id,
    youtube_title: book.youtube_title,
    channel_name: book.channel_name,
    follow: Boolean(book.follow),
    part_order: book.part_order ?? 'playlist',
    unfinished: !book.published,
    status: book.status,
    error: book.error ?? null,
    needs_details: !book.author,
    part_count: parts.length,
    ready_parts: parts.filter(item => item.status === 'ready').length,
    skipped_parts: parts.filter(item => item.status === 'skipped_unavailable').length,
    duration: playable.reduce((sum, item) => sum + (item.duration ?? 0), 0),
    chapter_count: 0,
    cover_youtube_id: playable[0]?.youtube_id ?? null,
    cover_url: `/api/audiobooks/${book.id}/cover/`,
    created_at: book.created_at,
    updated_at: book.updated_at ?? book.created_at,
    progress: progressOf(book, parts),
    folder: book.published
      ? `${ROOT}/${folder}`
      : `${ROOT}/.youtube-archivar/unfinished/${book.id}`,
    library_folder: `${ROOT}/${folder}`,
    parts,
  };
}
const DETAIL_KEYS = [
  'title',
  'author',
  'narrator',
  'series',
  'volume',
  'year',
  'language',
  'description',
];
function lookupFixture(links) {
  const lines = String(links ?? '')
    .split(/\s+/)
    .filter(Boolean);
  if (lines.length === 0) return [400, { error: 'Paste at least one YouTube link.' }];
  const details = {
    title: 'The War of the Worlds',
    author: 'H. G. Wells',
    narrator: null,
    series: null,
    volume: null,
    year: 1898,
    language: 'en',
    description: 'Read for the local fixtures.',
  };
  let proposal;
  if (lines.some(line => line.includes('list='))) {
    const parts = [
      {
        youtube_id: 'localplay01',
        title: 'Episode 1',
        duration: 1800,
        chapter_count: null,
        available: true,
      },
      {
        youtube_id: 'localplay02',
        title: null,
        duration: null,
        chapter_count: null,
        available: false,
      },
      {
        youtube_id: 'localplay03',
        title: 'Episode 3',
        duration: 1900,
        chapter_count: null,
        available: true,
      },
    ];
    proposal = {
      source_kind: 'playlist',
      playlist_id: 'PLlocalnew',
      youtube_title: 'Fixture Podcast',
      channel_name: 'Fixture Channel',
      details: { ...details, title: 'Fixture Podcast', author: 'Fixture Channel', year: null },
      parts,
    };
  } else if (lines.length > 1) {
    proposal = {
      source_kind: 'list',
      playlist_id: null,
      youtube_title: 'Fixture serial part 1',
      channel_name: 'Fixture Channel',
      // No author in the title: the proposal needs details.
      details: { ...details, title: 'Fixture serial', author: null },
      parts: lines.map((_, index) => ({
        youtube_id: `locallist${String(index + 1).padStart(2, '0')}`,
        title: `Fixture serial part ${index + 1}`,
        duration: 1200,
        chapter_count: 0,
        available: true,
      })),
    };
  } else {
    proposal = {
      source_kind: 'video',
      playlist_id: null,
      youtube_title: 'The War of the Worlds by H. G. Wells | Audiobook',
      channel_name: 'Fixture Readings',
      details,
      parts: [
        {
          youtube_id: 'localvideo1',
          title: 'The War of the Worlds',
          duration: 24521,
          chapter_count: 29,
          available: true,
        },
      ],
    };
  }
  const reading = proposal.parts.filter(item => item.available);
  return [
    200,
    {
      ...proposal,
      needs_details: !proposal.details.author,
      part_order: 'playlist',
      folder: `${ROOT}/${folderOf(proposal.details)}`,
      files: filesOf(proposal.details, reading),
    },
  ];
}
function audiobookRoute(name, method, match, body, data) {
  if (!data.audiobooks) {
    data.audiobooks = audiobookFixtures();
    for (const item of data.audiobooks)
      item.parts.forEach((entry, index) => (entry.source = index + 1));
  }
  const books = data.audiobooks;
  const book = match[1] ? books.find(item => item.id === Number(match[1])) : undefined;
  if (match[1] && !book) return [404, { error: 'Audiobook not found' }];
  const settle = item => {
    if (item.status === 'ready' || item.status === 'needs_details') {
      item.status = item.author ? 'ready' : 'needs_details';
      item.published = Boolean(item.author);
    }
    item.updated_at = new Date().toISOString();
  };
  switch (name) {
    case 'audiobooks':
      if (method === 'GET')
        return [
          200,
          {
            available: true,
            reason: null,
            root: ROOT,
            books: books
              .map(audiobookDetail)
              .map(({ description, folder, library_folder, parts, ...summary }) => summary),
          },
        ];
      {
        const id = Math.max(0, ...books.map(item => item.id)) + 1;
        // Numbered in the source's order, then read in the chosen one.
        const sourced = body.parts.map((item, index) => ({
          ...part(
            item.youtube_id,
            item.title ?? null,
            item.duration ?? null,
            item.available === false ? 'skipped_unavailable' : 'pending',
          ),
          source: index + 1,
        }));
        const parts = body.part_order === 'reversed' ? sourced.reverse() : sourced;
        const created = {
          ...Object.fromEntries(DETAIL_KEYS.map(key => [key, body.details?.[key] ?? null])),
          description: body.details?.description ?? '',
          id,
          source_kind: body.source_kind,
          playlist_id: body.playlist_id ?? null,
          youtube_title: body.youtube_title,
          channel_name: body.channel_name ?? null,
          follow: Boolean(body.follow),
          part_order: body.part_order ?? 'playlist',
          status: 'queued',
          published: false,
          created_at: new Date().toISOString(),
          parts,
        };
        books.push(created);
        return [201, audiobookDetail(created)];
      }
    case 'audiobook-lookup':
      return lookupFixture(body.links);
    case 'audiobook-preview': {
      const details = body.details ?? {};
      if (!String(details.title ?? '').trim()) return [400, { error: 'Enter a title.' }];
      return [
        200,
        { folder: `${ROOT}/${folderOf(details)}`, files: filesOf(details, body.parts ?? []) },
      ];
    }
    case 'audiobook':
      if (method === 'DELETE') {
        books.splice(books.indexOf(book), 1);
        return [204, null];
      }
      if (method === 'PATCH') {
        for (const key of [...DETAIL_KEYS, 'follow']) if (key in body) book[key] = body[key];
        settle(book);
      }
      return [200, audiobookDetail(book)];
    case 'audiobook-order': {
      const ids = body.youtube_ids ?? [];
      const known = new Set(book.parts.map(item => item.youtube_id));
      if (
        ids.length !== known.size ||
        new Set(ids).size !== ids.length ||
        !ids.every(id => known.has(id))
      )
        return [400, { error: "Give every part's video ID exactly once, in the new order." }];
      book.parts = ids.map(id => book.parts.find(item => item.youtube_id === id));
      if (body.part_order) book.part_order = body.part_order;
      settle(book);
      return [200, audiobookDetail(book)];
    }
    case 'audiobook-parts': {
      const known = new Set(book.parts.map(item => item.youtube_id));
      for (const item of body.parts ?? [])
        if (!known.has(item.youtube_id))
          book.parts.push({
            ...part(item.youtube_id, item.title ?? null, item.duration ?? null, 'pending'),
            source: Math.max(0, ...book.parts.map(other => other.source)) + 1,
          });
      book.status = 'queued';
      book.updated_at = new Date().toISOString();
      return [200, audiobookDetail(book)];
    }
    case 'audiobook-part': {
      const index = book.parts.findIndex(item => item.youtube_id === match[2]);
      if (index < 0) return [404, { error: 'Part not found' }];
      if (book.parts.length === 1)
        return [409, { error: 'A book keeps at least one part; delete the book instead.' }];
      book.parts.splice(index, 1);
      settle(book);
      return [200, audiobookDetail(book)];
    }
    case 'audiobooks-continue':
      return [
        200,
        {
          books: books
            .map(audiobookDetail)
            .filter(
              item =>
                item.progress &&
                !item.progress.finished &&
                (item.progress.position > 0 || item.progress.part > 1),
            )
            .sort((a, b) => b.progress.updated_at.localeCompare(a.progress.updated_at))
            .map(({ description, folder, library_folder, parts, ...summary }) => summary),
        },
      ];
    case 'audiobook-progress': {
      if (method === 'PUT') {
        if (
          body.youtube_id !== undefined &&
          !book.parts.some(item => item.youtube_id === body.youtube_id)
        )
          return [400, { error: 'The book has no such part.' }];
        const current = book.progress ?? {
          youtube_id: book.parts[0]?.youtube_id ?? null,
          position: 0,
          finished: false,
        };
        const moved = body.youtube_id !== undefined && body.youtube_id !== current.youtube_id;
        book.progress = {
          youtube_id: body.youtube_id ?? current.youtube_id,
          position: body.position ?? (moved ? 0 : current.position),
          finished: body.finished ?? current.finished,
          updated_at: new Date().toISOString(),
        };
        (data.progressSaves ??= []).push({ book: book.id, ...body });
      }
      const detail = audiobookDetail(book);
      return [
        200,
        detail.progress ?? {
          youtube_id: detail.parts[0]?.youtube_id ?? null,
          part: 1,
          position: 0,
          finished: false,
          listened: 0,
          updated_at: null,
        },
      ];
    }
    case 'audiobook-download':
      book.status = 'queued';
      book.error = null;
      for (const item of book.parts) if (item.status === 'error') item.status = 'pending';
      return [200, { task_id: 'local-audiobook-task', status: 'PENDING' }];
    default:
      // No covers in the fixtures: the page shows its placeholder.
      return [404, { error: 'file not found' }];
  }
}
