import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createServer } from 'vite';

// The Activity page and the one task component. Finish times show in local time; pin it.
process.env.TZ = 'UTC';

const run = overrides => ({
  task_id: 't',
  name: 'rescan_filesystem',
  title: 'Rescan filesystem',
  status: 'PENDING',
  command: null,
  api_stop: false,
  messages: [],
  progress: null,
  result: null,
  traceback: null,
  date_done: null,
  ...overrides,
});

const runs = {
  waiting: [run({ task_id: 'w1', messages: ['Waits for the download to finish'] })],
  running: [
    run({
      task_id: 'r1',
      name: 'download_pending',
      title: 'Downloading',
      status: 'STARTED',
      api_stop: true,
      messages: ['Downloading 2/5'],
      progress: 0.4,
    }),
  ],
  finished: [
    run({
      task_id: 'f1',
      status: 'SUCCESS',
      result: 'Added 3 videos',
      date_done: '2026-12-07T08:05:09.000Z',
    }),
    run({
      task_id: 'f2',
      name: 'run_backup',
      title: 'Index Backup',
      status: 'FAILURE',
      result: 'disk full',
      traceback: 'Traceback (most recent call last): disk full',
      date_done: '2026-12-06T21:30:00.000Z',
    }),
  ].map(finishedRun => [finishedRun]),
};

const errors = [
  run({
    task_id: 'e1',
    name: 'update_subscribed',
    title: 'Check subscriptions',
    status: 'FAILURE',
    result: 'YouTube answered 429',
    date_done: '2026-12-10T03:05:00.000Z',
  }),
  run({
    task_id: 'e2',
    name: 'download_pending',
    title: 'Downloading',
    status: 'FAILURE',
    result: 'Disk full',
    date_done: '2026-12-09T23:40:00.000Z',
  }),
];

async function withServer(body) {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    await body(server, path => server.ssrLoadModule(path));
  } finally {
    await server.close();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

const inRouter = (element, path = '/activity/') =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: [path] },
      createElement(Routes, {}, createElement(Route, { path: '*', element })),
    ),
  );

const LABELS = {
  scheduled: 'Scheduled',
  waiting: 'Waiting',
  running: 'Running',
  stopping: 'Stopping',
  succeeded: 'Succeeded',
  failed: 'Failed',
  stopped: 'Stopped',
};

test('TaskItem shows every state by icon and text in the line, compact and full forms', async () => {
  await withServer(async (_, load) => {
    const { TaskItem } = await load('/src/new/components/TaskItem.tsx');
    const icons = new Set();
    for (const [state, label] of Object.entries(LABELS)) {
      for (const detail of ['line', 'compact', 'full']) {
        const html = renderToStaticMarkup(
          createElement(TaskItem, {
            title: 'Rescan filesystem',
            state,
            progress: 0.25,
            messages: ['First step', 'Last step'],
            result: 'Result text',
            traceback: 'Traceback text',
            finishedAt: '2026-12-07T08:05:09.000Z',
            detail,
            onStop: () => {},
            action: createElement('button', {}, 'Row action'),
          }),
        );
        const where = state + ' ' + detail;
        assert.match(html, /Rescan filesystem/, where);
        assert.match(html, new RegExp('>' + label + '<'), where);
        // The icon is decorative: the state is named in text, not by colour alone.
        const icon = html.match(/<svg[^>]*class="lucide (lucide-[\w-]+)/);
        assert.ok(icon, where);
        assert.match(html, /<svg[^>]*aria-hidden="true"/, where);
        icons.add(state + ':' + icon[1]);
        const active = ['scheduled', 'waiting', 'running', 'stopping'].includes(state);
        if (active) {
          assert.match(html, /Last step/, where);
          assert.match(html, /aria-label="Rescan filesystem progress"/, where);
          assert.match(html, /aria-valuenow="25"/, where);
          assert.equal(html.split('>25%<').length, 2, where);
          assert.doesNotMatch(html, /Result text/, where);
        } else {
          assert.match(html, /2026-12-07 08:05/, where);
          assert.match(html, state === 'failed' ? /Error: Result text/ : /Result text/, where);
          assert.doesNotMatch(html, /Last step/, where);
        }
        // Only a running task offers Stop; a line item shows its action instead.
        assert.equal(
          /aria-label="Stop Rescan filesystem"/.test(html),
          state === 'running' && detail !== 'line',
          where,
        );
        // The row's own action sits at the end of the row in every form.
        assert.match(html, /Row action/, where);
        // Error details only in the full form.
        assert.equal(/Error details/.test(html), detail === 'full' && !active, where);
        if (detail === 'full' && active) assert.match(html, /First step\nLast step/, where);
        if (detail === 'compact') assert.doesNotMatch(html, /First step/, where);
      }
    }
    // Seven states, seven icons.
    assert.equal(new Set([...icons].map(entry => entry.split(':')[1])).size, 7);
    const stopping = renderToStaticMarkup(
      createElement(TaskItem, {
        title: 'Downloading',
        state: 'running',
        onStop: () => {},
        stopPending: true,
      }),
    );
    assert.match(stopping, /<button[^>]*disabled=""[^>]*>.*Stopping…<\/button>/);
    const folded = renderToStaticMarkup(
      createElement(
        TaskItem,
        { title: 'Check subscriptions', state: 'succeeded', runs: 3 },
        createElement('p', {}, 'An earlier run'),
      ),
    );
    assert.match(folded, /3 runs/);
    assert.match(
      folded,
      /<details[^>]*><summary[^>]*>Earlier runs<\/summary>[\s\S]*An earlier run/,
    );
  });
});

test('the page shows History, Now and Queue in that order, for administrators only', async () => {
  await withServer(async (_, load) => {
    const { default: Activity } = await load('/src/new/pages/Activity.tsx');
    const { useUserAccountStore } = await load('/src/stores/UserAccountStore.ts');
    const { useTaskStore } = await load('/src/new/lib/tasks.ts');
    Object.assign(useTaskStore.getInitialState(), { errors });
    for (const manage of [true, false]) {
      Object.assign(useUserAccountStore.getInitialState(), {
        userAccount: { can_manage_app: manage, can_administer: manage },
      });
      const html = inRouter(createElement(Activity));
      assert.match(html, /<title>Mediatheka \| Activity<\/title>/);
      assert.match(html, /<h1[^>]*>Activity<\/h1>/);
      if (!manage) {
        assert.match(html, /Administrator access required\./);
        assert.doesNotMatch(html, /activity-history/);
        continue;
      }
      const order = ['activity-history', 'activity-now', 'activity-queue'].map(id =>
        html.indexOf('id="' + id + '"'),
      );
      assert.ok(
        order.every(index => index >= 0),
        String(order),
      );
      assert.deepEqual(
        [...order].sort((a, b) => a - b),
        order,
      );
      assert.match(html, /History<span[^>]*text-destructive[^>]*> · 2 errors<\/span>/);
      // Header: Add to queue opens a dialog, then the two primary actions. Fast add is gone.
      assert.match(html, /Add to queue[\s\S]*Check subscriptions now[\s\S]*Start download/);
      assert.doesNotMatch(html, /Fast add/);
      // The queue lists tasks; a download run's videos open inside it.
      assert.match(html, /Loading queue…/);
    }
    Object.assign(useTaskStore.getInitialState(), { errors: [] });
  });
});

test('open errors: administrators dismiss them, other accounts only see them', async () => {
  await withServer(async (_, load) => {
    const { HistorySection } = await load('/src/new/pages/Activity.tsx');
    for (const canDismiss of [true, false]) {
      const html = inRouter(createElement(HistorySection, { errors, runs, canDismiss }));
      assert.match(html, /Check subscriptions[\s\S]*Error: YouTube answered 429/);
      assert.match(html, /Downloading[\s\S]*Error: Disk full/);
      assert.match(html, /2 errors/);
      const buttons = [...html.matchAll(/aria-label="Dismiss ([^"]+) error"/g)].map(m => m[1]);
      assert.deepEqual(buttons, canDismiss ? ['Check subscriptions', 'Downloading'] : []);
      // The newest finished task follows the errors and opens the full history.
      assert.match(
        html,
        /Disk full[\s\S]*Rescan filesystem[\s\S]*Added 3 videos[\s\S]*Show history/,
      );
    }
    const quiet = inRouter(
      createElement(HistorySection, {
        errors: [],
        runs: { waiting: [], running: [], finished: [] },
        canDismiss: true,
      }),
    );
    assert.doesNotMatch(quiet, /error/);
    assert.match(quiet, /No finished tasks yet\./);
    assert.match(
      inRouter(createElement(HistorySection, { errors: [], canDismiss: true })),
      /Loading history…/,
    );
  });
});

test('the latest row shows the newest finished run that is not already an open error', async () => {
  await withServer(async (_, load) => {
    const { HistorySection } = await load('/src/new/pages/Activity.tsx');
    const failed = run({
      task_id: 'f0',
      name: 'run_backup',
      title: 'Index Backup',
      status: 'FAILURE',
      result: 'disk full again',
      date_done: '2026-12-08T10:00:00.000Z',
    });
    const html = inRouter(
      createElement(HistorySection, {
        errors: [failed],
        runs: { ...runs, finished: [[failed], ...runs.finished] },
        canDismiss: true,
      }),
    );
    assert.equal(html.match(/disk full again/g).length, 1);
    assert.match(
      html,
      /disk full again[\s\S]*Rescan filesystem[\s\S]*Added 3 videos[\s\S]*Show history/,
    );
  });
});

test('Show history stays when every finished run is an open error', async () => {
  await withServer(async (_, load) => {
    const { HistorySection } = await load('/src/new/pages/Activity.tsx');
    const failed = runs.finished[1][0];
    const html = inRouter(
      createElement(HistorySection, {
        errors: [failed],
        runs: { ...runs, finished: [[failed]] },
        canDismiss: true,
      }),
    );
    assert.equal(html.match(/Error: disk full/g).length, 1);
    assert.match(html, /<button[^>]*>.*Show history<\/button>/);
    assert.doesNotMatch(html, /No finished tasks yet/);
  });
});

const downloads = {
  ...runs,
  running: [{ ...runs.running[0], videos: { total: 5, done: 2 } }],
  waiting: [
    run({ task_id: 'w1', messages: ['Waits for the download to finish'] }),
    run({
      task_id: 'w2',
      name: 'download_pending',
      title: 'Downloading',
      api_stop: true,
      videos: { total: 37, done: 0 },
    }),
  ],
  scheduled: [
    {
      task_id: 'scheduled:channel_checks',
      name: 'channel_checks',
      title: 'Channel checks',
      scheduled_at: '2026-12-11T09:30:00.000Z',
      channels: 3,
    },
    {
      task_id: 'scheduled',
      name: 'download_pending',
      title: 'Downloading',
      scheduled_at: '2026-12-11T16:00:00.000Z',
      videos: { total: 3, done: 0 },
    },
    {
      task_id: 'scheduled:thumbnail_check',
      name: 'thumbnail_check',
      title: 'Check thumbnails',
      scheduled_at: '2026-12-11T17:00:00.000Z',
    },
    {
      task_id: 'scheduled:check_audiobooks',
      name: 'check_audiobooks',
      title: 'Check audiobook playlists',
      scheduled_at: '2026-12-12T06:00:00.000Z',
    },
  ],
};

test('Now lists only running tasks with Stop; a download run shows its videos', async () => {
  await withServer(async (_, load) => {
    const { NowSection } = await load('/src/new/pages/Activity.tsx');
    const html = renderToStaticMarkup(createElement(NowSection, { runs }));
    assert.match(html, /Now · 1 running</);
    assert.match(
      html,
      /Downloading[\s\S]*Running[\s\S]*40%[\s\S]*Stop Downloading[\s\S]*Downloading 2\/5/,
    );
    assert.doesNotMatch(html, /Rescan filesystem|Waits for the download/);
    // A run already asked to stop, or one that cannot stop, offers no second Stop.
    for (const [change, label] of [
      [{ command: 'STOP' }, />Stopping</],
      [{ api_stop: false }, />Running</],
    ]) {
      const other = renderToStaticMarkup(
        createElement(NowSection, {
          runs: { ...runs, running: [{ ...runs.running[0], ...change }] },
        }),
      );
      assert.doesNotMatch(other, /aria-label="Stop Downloading"/);
      assert.match(other, label);
    }
    const closed = inRouter(createElement(NowSection, { runs: downloads, onToggle: () => {} }));
    assert.match(closed, /2\/5 videos/);
    // A running run counts from 0/n on, before its first video is done.
    const starting = inRouter(
      createElement(NowSection, {
        runs: {
          ...downloads,
          running: [{ ...downloads.running[0], videos: { total: 5, done: 0 } }],
        },
        onToggle: () => {},
      }),
    );
    assert.match(starting, /0\/5 videos/);
    assert.doesNotMatch(closed, /videos done/);
    assert.match(closed, /aria-expanded="false"[^>]*aria-label="Show videos of Downloading"/);
    assert.doesNotMatch(closed, /Loading videos/);
    // Open: one list of every video of the run, loaded in one request.
    const open = inRouter(
      createElement(NowSection, { runs: downloads, open: 'r1', onToggle: () => {} }),
    );
    assert.match(open, /aria-expanded="true"[^>]*aria-label="Hide videos of Downloading"/);
    assert.match(open, /id="run-videos-r1"[\s\S]*Loading videos…/);
    assert.doesNotMatch(open, /Filter|Loading queue/);
    const empty = renderToStaticMarkup(
      createElement(NowSection, { runs: { waiting: [], running: [], finished: [] } }),
    );
    assert.match(empty, /<h2[^>]*>Now<\/h2>/);
    assert.match(empty, /Nothing runs right now\./);
  });
});

test('Queue lists only the runs that wait, in run order', async () => {
  await withServer(async (_, load) => {
    const { QueueSection } = await load('/src/new/pages/Activity.tsx');
    const html = inRouter(createElement(QueueSection, { runs: downloads, onToggle: () => {} }));
    assert.match(html, /Queue · 2 waiting</);
    assert.match(
      html,
      /Rescan filesystem[\s\S]*Waiting[\s\S]*Waits for the download to finish[\s\S]*Downloading[\s\S]*Waiting[\s\S]*37 videos/,
    );
    assert.doesNotMatch(html, /Scheduled|Channel checks|2026-12-11 16:00/);
    assert.deepEqual(
      [...html.matchAll(/aria-label="(Show videos of [^"]+)"/g)].map(match => match[1]),
      ['Show videos of Downloading'],
    );
    assert.doesNotMatch(html, /Loading videos…/);
    const open = inRouter(
      createElement(QueueSection, { runs: downloads, open: 'w2', onToggle: () => {} }),
    );
    assert.match(open, /id="run-videos-w2"[\s\S]*Loading videos…/);
    const empty = renderToStaticMarkup(
      createElement(QueueSection, { runs: { ...downloads, waiting: [] } }),
    );
    assert.match(empty, /<h2[^>]*>Queue<\/h2>/);
    assert.match(empty, /Nothing waits\./);
  });
});

test('Scheduled lists the next run of every scheduled task with a link to its schedule', async () => {
  await withServer(async (_, load) => {
    const { ScheduledSection } = await load('/src/new/pages/Activity.tsx');
    const html = inRouter(createElement(ScheduledSection, { runs: downloads, onToggle: () => {} }));
    assert.match(html, /Scheduled · 4</);
    // In the server's order, soonest first; each a Scheduled row with its time.
    assert.match(
      html,
      /Channel checks[\s\S]*>Scheduled<[\s\S]*2026-12-11 09:30 · 3 channels due[\s\S]*Downloading[\s\S]*>Scheduled<[\s\S]*2026-12-11 16:00 · 3 videos[\s\S]*Check thumbnails[\s\S]*2026-12-11 17:00[\s\S]*Check audiobook playlists[\s\S]*2026-12-12 06:00/,
    );
    // The download run keeps its videos; it alone opens.
    assert.deepEqual(
      [...html.matchAll(/aria-label="(Show videos of [^"]+)"/g)].map(match => match[1]),
      ['Show videos of the next Downloading'],
    );
    // Edit schedule opens the settings row of each schedule that has one, with the same icon.
    const links = [
      ...html.matchAll(
        /<a[^>]*href="([^"]+)"[^>]*>(<svg[^>]*class="lucide (lucide-[\w-]+)[^"]*"[\s\S]*?)<\/a>/g,
      ),
    ];
    assert.deepEqual(
      links.map(match => [
        match[1],
        match[2].match(/Edit schedule<span class="sr-only">: ([^<]+)</)[1],
      ]),
      [
        ['/settings/downloads/#schedule-channel_checks', 'Channel checks'],
        ['/settings/downloads/#schedule-download_pending', 'Downloading'],
        ['/settings/system/#schedule-thumbnail_check', 'Check thumbnails'],
        ['/settings/system/#schedule-check_audiobooks', 'Check audiobook playlists'],
      ],
    );
    assert.deepEqual(new Set(links.map(match => match[3])), new Set(['lucide-calendar-cog']));
    for (const link of links) assert.match(link[0], /data-variant="secondary"/);
    const open = inRouter(
      createElement(ScheduledSection, { runs: downloads, open: 'scheduled', onToggle: () => {} }),
    );
    assert.match(open, /id="run-videos-scheduled"[\s\S]*Loading videos…/);
    // One channel reads singular.
    const other = inRouter(
      createElement(ScheduledSection, {
        runs: { ...downloads, scheduled: [{ ...downloads.scheduled[0], channels: 1 }] },
      }),
    );
    assert.match(other, /2026-12-11 09:30 · 1 channel due/);
    const empty = renderToStaticMarkup(
      createElement(ScheduledSection, { runs: { ...downloads, scheduled: [] } }),
    );
    assert.match(empty, /<h2[^>]*>Scheduled<\/h2>/);
    assert.match(empty, /No task is scheduled\./);
  });
});

test('the channel pass lists its due channels; an empty run or pass offers no list', async () => {
  await withServer(async (_, load) => {
    const { ScheduledSection, QueueSection, NowSection, DueChannelList } = await load(
      '/src/new/pages/Activity.tsx',
    );
    const { validateDueChannels, lastCheckedLabel } = await load('/src/new/lib/taskRuns.ts');
    const html = inRouter(createElement(ScheduledSection, { runs: downloads, onToggle: () => {} }));
    // Show channels sits before Edit schedule, like Show videos.
    assert.match(
      html,
      /Channel checks[\s\S]*aria-expanded="false" aria-controls="run-channels-scheduled:channel_checks" aria-label="Show channels of Channel checks"[^>]*>[\s\S]*?Show channels<\/button><a[^>]*href="\/settings\/downloads\/#schedule-channel_checks"/,
    );
    assert.doesNotMatch(html, /Loading channels…/);
    const open = inRouter(
      createElement(ScheduledSection, {
        runs: downloads,
        open: 'scheduled:channel_checks',
        onToggle: () => {},
      }),
    );
    assert.match(open, /aria-label="Hide channels of Channel checks"/);
    assert.match(open, /id="run-channels-scheduled:channel_checks"[\s\S]*Loading channels…/);
    // One list open at a time: the download run's videos stay closed.
    assert.doesNotMatch(open, /Loading videos…/);
    assert.match(
      inRouter(createElement(DueChannelList, { reload: '0' })),
      /role="status"[^>]*>Loading channels…/,
    );

    // No due channel, or no video: no button and no list.
    const none = {
      ...downloads,
      running: [{ ...downloads.running[0], videos: { total: 0, done: 0 } }],
      waiting: [{ ...downloads.waiting[1], videos: { total: 0, done: 0 } }],
      scheduled: [
        { ...downloads.scheduled[0], channels: 0 },
        { ...downloads.scheduled[1], videos: { total: 0, done: 0 } },
      ],
    };
    for (const [section, id] of [
      [ScheduledSection, 'scheduled'],
      [ScheduledSection, 'scheduled:channel_checks'],
      [QueueSection, 'w2'],
      [NowSection, 'r1'],
    ]) {
      const empty = inRouter(createElement(section, { runs: none, open: id, onToggle: () => {} }));
      assert.doesNotMatch(empty, /Show videos|Hide videos|Show channels|Hide channels/, id);
      assert.doesNotMatch(empty, /Loading videos|Loading channels/, id);
    }
    assert.match(
      inRouter(createElement(ScheduledSection, { runs: none })),
      /0 channels due[\s\S]*0 videos/,
    );

    const due = {
      scheduled_at: '2026-12-11T09:30:00.000Z',
      channels: [
        { channel_id: 'UC1', channel_name: 'Alpha', last_checked: '2026-12-09T09:30:00.000Z' },
        { channel_id: 'UC2', channel_name: 'Beta', last_checked: null },
      ],
    };
    assert.deepEqual(validateDueChannels(due), due);
    assert.deepEqual(validateDueChannels({ scheduled_at: null, channels: [] }).channels, []);
    for (const bad of [
      null,
      { channels: [] },
      { ...due, channels: [{ ...due.channels[0], last_checked: 5 }] },
      { ...due, channels: [{ channel_id: 'UC1' }] },
      { detail: 'You do not have permission to perform this action.' },
    ])
      assert.throws(() => validateDueChannels(bad), /Invalid due channels/);
    assert.equal(lastCheckedLabel(due.channels[0]), 'last checked 2026-12-09 09:30');
    assert.equal(lastCheckedLabel(due.channels[1]), 'never checked');
  });
});

test('the settings row of a schedule carries the anchor Edit schedule links to', async () => {
  await withServer(async (_, load) => {
    const { TaskScheduleRow } = await load('/src/new/components/ScheduleRow.tsx');
    const { scheduleSettingsPath } = await load('/src/new/lib/taskRuns.ts');
    const html = renderToStaticMarkup(
      createElement(TaskScheduleRow, {
        label: 'Artwork repair',
        name: 'thumbnail_check',
        tasks: [],
        zone: 'UTC',
        reload: () => {},
      }),
    );
    const anchor = scheduleSettingsPath('thumbnail_check').split('#')[1];
    assert.match(html, new RegExp(`<div id="${anchor}"`));
    // Every schedule the server knows leads to the settings row that edits it.
    const defaults = readFileSync(
      new URL('../../server/src/features/tasks/schedules.ts', import.meta.url),
      'utf8',
    ).match(/DEFAULT_SCHEDULES[^{]*\{([\s\S]*?)\n\};/)[1];
    const names = [...defaults.matchAll(/^\s+(\w+): "/gm)].map(match => match[1]);
    assert.ok(names.length >= 7);
    for (const name of [...names, 'channel_checks']) assert.ok(scheduleSettingsPath(name), name);
    for (const [file, name] of [
      ['pages/SettingsDownloads.tsx', 'update_subscribed'],
      ['pages/SettingsDownloads.tsx', 'download_pending'],
      ['components/LibrarySettings.tsx', 'check_reindex'],
      ['components/LibrarySettings.tsx', 'check_video_availability'],
      ['pages/SettingsSystem.tsx', 'run_backup'],
      ['pages/SettingsSystem.tsx', 'check_audiobooks'],
    ]) {
      const topic = file.includes('Downloads') ? 'downloads' : 'system';
      assert.equal(scheduleSettingsPath(name), `/settings/${topic}/#schedule-${name}`, name);
      assert.match(
        readFileSync(new URL(`../src/new/${file}`, import.meta.url), 'utf8'),
        new RegExp(`name="${name}"`),
        name,
      );
    }
    assert.match(
      readFileSync(new URL('../src/new/pages/SettingsDownloads.tsx', import.meta.url), 'utf8'),
      /id=\{scheduleAnchor\('channel_checks'\)\}/,
    );
  });
});

test('an open download run lists every video in one list, without filter or pages', async () => {
  await withServer(async (_, load) => {
    const { RunVideoList } = await load('/src/new/pages/Activity.tsx');
    const { validateRunVideos } = await load('/src/new/lib/taskRuns.ts');
    const finished = (youtube_id, outcome, message = null) => ({
      youtube_id,
      title: `Title ${youtube_id}`,
      channel_id: 'UC1',
      outcome,
      message,
      finished_at: '2026-12-11T14:58:00.000Z',
    });
    const pending = (youtube_id, message) => ({
      youtube_id,
      title: `Title ${youtube_id}`,
      channel_id: 'UC1',
      channel_name: 'Channel',
      channel_indexed: true,
      status: 'pending',
      vid_type: 'videos',
      duration: '1:00',
      published: '2025-01-01',
      timestamp: 1,
      vid_thumb_url: null,
      auto_start: false,
      ...(message ? { message } : {}),
    });
    const data = validateRunVideos({
      done: [finished('done1', 'downloaded'), finished('done2', 'failed', 'Video unavailable')],
      pending: Array.from({ length: 30 }, (_, index) => pending(`next${index}`)),
    });
    const html = inRouter(createElement(RunVideoList, { ...data, refresh: () => {} }));
    // How far the run is shows once, on the run's row; the list only lists.
    assert.doesNotMatch(html, /done · \d+ to come/);
    assert.equal(html.match(/<ul/g).length, 1);
    assert.match(
      html,
      /Title done1[\s\S]*Finished[\s\S]*Title done2[\s\S]*Failed[\s\S]*Video unavailable[\s\S]*Title next0[\s\S]*Waiting[\s\S]*Title next29/,
    );
    // Each video still to come keeps its actions; nothing filters or pages the run.
    assert.match(html, /Download now/);
    assert.doesNotMatch(html, /Filter|Previous|Next<|Page \d/);
    assert.match(
      inRouter(createElement(RunVideoList, { done: [], pending: [], refresh: () => {} })),
      /No videos\./,
    );
    assert.throws(() => validateRunVideos({ data: [], paginate: {} }), /Invalid run videos/);
  });
});

test('the video being downloaded leads its run, the rest keep their order', async () => {
  await withServer(async (_, load) => {
    const { RunVideoList } = await load('/src/new/pages/Activity.tsx');
    const pending = youtube_id => ({
      youtube_id,
      title: `Title ${youtube_id}`,
      channel_id: 'UC1',
      channel_name: 'Channel',
      channel_indexed: true,
      status: 'pending',
      vid_type: 'videos',
      duration: '1:00',
      published: '2025-01-01',
      timestamp: 1,
      vid_thumb_url: null,
      auto_start: false,
    });
    const task = {
      id: 'r1',
      title: 'Downloading',
      messages: ['Processing Video: Title vidC', 'Validate download format'],
      progress: 0,
      api_stop: true,
      level: 'info',
      youtube_id: 'vidC',
    };
    const html = inRouter(
      createElement(RunVideoList, {
        done: [],
        pending: [pending('vidA'), pending('vidB'), pending('vidC')],
        task,
        refresh: () => {},
      }),
    );
    assert.match(html, /aria-valuenow="0"/);
    assert.match(html, /Title vidC[\s\S]*Running[\s\S]*Title vidA[\s\S]*Waiting[\s\S]*Title vidB/);
  });
});

test("an open run's list reloads when a video finishes, before the notification moves on", async () => {
  await withServer(async (_, load) => {
    const { runVideosKey } = await load('/src/new/lib/taskRuns.ts');
    // The notification still names the finished video (advanced unchanged); the run's counts moved.
    const before = runVideosKey('r1', 0, 0, 4, { done: 1, total: 3 });
    const finished = runVideosKey('r1', 0, 0, 4, { done: 2, total: 3 });
    assert.notEqual(before, finished);
    assert.equal(before, runVideosKey('r1', 0, 0, 4, { done: 1, total: 3 }));
    assert.notEqual(before, runVideosKey('r1', 0, 0, 5, { done: 1, total: 3 }));
    const source = readFileSync(new URL('../src/new/pages/Activity.tsx', import.meta.url), 'utf8');
    assert.match(
      source,
      /<RunVideos task=\{run\.task_id\} revision=\{revision\} videos=\{videos\} \/>/,
    );
  });
});

test('retrying a failed video refreshes only after the server accepts it', async () => {
  await withServer(async (_, load) => {
    const { retryRunVideo } = await load('/src/new/lib/taskRuns.ts');
    const calls = [];
    await retryRunVideo('vid1', async (...args) => {
      calls.push(args);
      return { status: 200, data: {} };
    });
    assert.deepEqual(calls, [['vid1', 'priority']]);
    await assert.rejects(
      retryRunVideo('vid1', async () => ({ status: 404, error: { error: 'Video not found' } })),
      /Video not found/,
    );
    await assert.rejects(
      retryRunVideo('vid1', async () => ({ status: 500 })),
      /Request failed \(500\)/,
    );
  });
});

test('the activity popover names a download by its step, not the raw transfer line', async () => {
  await withServer(async (_, load) => {
    const { NotificationItem } = await load('/src/new/components/ActivityIndicator.tsx');
    const task = {
      id: 'r1',
      title: 'Downloading',
      messages: ['A title', '45.3% of 120.5 MB at 3.2 MB/s - time left: 00:30'],
      progress: 0.453,
      api_stop: true,
      level: 'info',
      group: 'download:run',
      youtube_id: 'vid1',
    };
    const html = renderToStaticMarkup(createElement(NotificationItem, { task, stop: () => {} }));
    assert.match(
      html,
      /aria-valuenow="45"[\s\S]*45%<\/span>[\s\S]*Downloading 120.5 MB at 3.2 MB\/s, 00:30 left/,
    );
    assert.doesNotMatch(html, /45\.3% of/);
    // Other tasks keep their own last message.
    const rescan = renderToStaticMarkup(
      createElement(NotificationItem, {
        task: { ...task, youtube_id: undefined, messages: ['Index or repair video x, 1/4'] },
        stop: () => {},
      }),
    );
    assert.match(rescan, /Index or repair video x, 1\/4/);
    // An audiobook download names its part's video too and keeps its own line.
    const book = renderToStaticMarkup(
      createElement(NotificationItem, {
        task: {
          ...task,
          title: 'Download audiobook',
          group: 'audiobook:download',
          messages: [
            'Downloading Odyssey',
            'Part 2 of 3: 45.3% of 120.5 MB at 3.2 MB/s - time left: 00:30',
          ],
        },
        stop: () => {},
      }),
    );
    assert.match(book, /Part 2 of 3: 45\.3% of 120\.5 MB at 3\.2 MB\/s - time left: 00:30/);
  });
});

test('administrators retry a failed run from History', async () => {
  await withServer(async (_, load) => {
    const { HistorySection } = await load('/src/new/pages/Activity.tsx');
    const failedLatest = {
      ...runs,
      finished: [
        [
          run({
            task_id: 'f3',
            status: 'FAILURE',
            result: 'boom',
            date_done: '2026-12-08T10:00:00.000Z',
          }),
        ],
        ...runs.finished,
      ],
    };
    for (const canDismiss of [true, false]) {
      const html = inRouter(
        createElement(HistorySection, {
          errors,
          runs: failedLatest,
          canDismiss,
          onRetry: () => {},
        }),
      );
      const retries = [...html.matchAll(/aria-label="Retry ([^"]+)"[^>]*>.*?Retry<\/button>/g)].map(
        match => match[1],
      );
      // Each open error and the latest finished run when it failed; never a run that succeeded.
      assert.deepEqual(
        retries,
        canDismiss ? ['Check subscriptions', 'Downloading', 'Rescan filesystem'] : [],
      );
    }
    const disabled = inRouter(
      createElement(HistorySection, {
        errors,
        runs,
        canDismiss: true,
        onRetry: () => {},
        retryPending: true,
      }),
    );
    assert.match(disabled, /disabled=""[^>]*aria-label="Retry Check subscriptions"/);
  });
});

test('the add to queue dialog sends links with Re-download and Download right away', async () => {
  await withServer(async (_, load) => {
    const { AddToQueueForm } = await load('/src/new/pages/Activity.tsx');
    const { queueRequest, libraryKind } = await load('/src/new/lib/download.ts');
    const film = 'https://youtu.be/abcdefghijk';
    const series = 'https://www.youtube.com/playlist?list=PL1234567890123456';
    assert.equal(libraryKind(film), 'film');
    assert.equal(libraryKind(series), 'series');
    assert.equal(libraryKind(film + '\n' + series), undefined);
    assert.equal(libraryKind('https://example.com/watch?v=abcdefghijk'), undefined);
    assert.deepEqual(queueRequest(film, false, true, { kind: 'film', year: 1999 }).library, {
      kind: 'film',
      year: 1999,
    });
    const html = renderToStaticMarkup(
      createElement(AddToQueueForm, { pending: false, onSubmit: async () => true }),
    );
    assert.match(html, /<textarea[^>]*aria-label="Video, channel, or playlist URLs"/);
    assert.match(html, /Re-download[\s\S]*Download right away/);
    assert.doesNotMatch(html, /Fast add|Auto download/);
    assert.match(html, /<button[^>]*type="submit" disabled=""[^>]*>.*Add to queue<\/button>/);
    assert.deepEqual(queueRequest('  https://youtu.be/a\nb  ', true, false), {
      youtubeIdStrings: 'https://youtu.be/a\nb',
      flat: false,
      force: true,
      autostart: false,
    });
    assert.equal(queueRequest('a', false, true).autostart, true);
  });
});

test('Downloads and Settings → Tasks redirect to Activity with their query', async () => {
  await withServer(async (_, load) => {
    const { activityRedirect, safeReturnTo } = await load('/src/new/lib/navigation.ts');
    const { settingsTopics } = await load('/src/new/lib/settingsTopics.ts');
    assert.equal(
      activityRedirect('http://localhost/downloads/?channel=UC123&page=2'),
      '/activity/?channel=UC123&page=2',
    );
    assert.equal(activityRedirect('http://localhost/settings/tasks/'), '/activity/');
    assert.equal(safeReturnTo('/activity/?channel=UC123'), '/activity/?channel=UC123');
    assert.ok(!settingsTopics.some(topic => topic.slug === 'tasks'));
    const main = readFileSync(new URL('../src/new/main.tsx', import.meta.url), 'utf8');
    assert.match(
      main,
      /\.\.\.\['downloads', 'settings\/tasks'\]\.map\(path => \(\{\s*path,\s*loader: \(\{ request \}: LoaderFunctionArgs\) => redirect\(activityRedirect\(request\.url\)\),/,
    );
    assert.match(main, /label: 'Activity', href: NewRoutes\.Activity, icon: ActivityIcon/);
    assert.doesNotMatch(main, /'Downloads'|dev\/activity|dev\/tasks/);
  });
});

test('only TaskItem renders a task', () => {
  const read = path => readFileSync(new URL('../src/new/' + path, import.meta.url), 'utf8');
  for (const path of ['pages/Activity.tsx', 'components/ActivityIndicator.tsx'])
    assert.match(read(path), /<TaskItem\b/, path);
  // The task banner and the Settings → Tasks list are gone.
  for (const path of [
    'pages/Activity.tsx',
    'components/ActivityIndicator.tsx',
    'pages/Settings.tsx',
  ])
    assert.doesNotMatch(
      read(path),
      /TaskNotifications|SettingsTasks|TaskProgress|runStatusLabel/,
      path,
    );
});

test('a continuing group keeps its disclosure key when polling evicts its oldest run', async () => {
  await withServer(async server => {
    const { keyFinishedGroups } = await server.ssrLoadModule('/src/new/lib/taskRuns.ts');
    const checks = Array.from({ length: 1001 }, (_, index) =>
      run({ task_id: `check-${index}`, name: 'update_subscribed', status: 'SUCCESS' }),
    );
    const before = keyFinishedGroups([checks.slice(1)]);
    const after = keyFinishedGroups([checks.slice(0, 1000)], before);
    assert.notEqual(after[0].runs.at(-1).task_id, before[0].runs.at(-1).task_id);
    assert.equal(after[0].key, before[0].key);
    const separate = keyFinishedGroups(
      [[run({ task_id: 'rescan', status: 'SUCCESS' })], checks.slice(0, 1000)],
      before,
    );
    assert.notEqual(separate[0].key, separate[1].key);
    assert.equal(separate[1].key, before[0].key);
  });
});

test('task list validation rejects malformed answers and maps statuses to states', async () => {
  await withServer(async (_, load) => {
    const { validateTaskRuns, validateTaskErrors, runState, runStoppable } = await load(
      '/src/new/lib/taskRuns.ts',
    );
    assert.deepEqual(validateTaskRuns(runs), runs);
    const scheduled = downloads.scheduled;
    assert.deepEqual(validateTaskRuns({ ...runs, scheduled }), { ...runs, scheduled });
    assert.deepEqual(validateTaskRuns({ ...runs, scheduled: [] }).scheduled, []);
    const finished = Array.from({ length: 50 }, (_, i) => [
      { ...runs.finished[0][0], task_id: `f-${i}` },
    ]);
    assert.equal(validateTaskRuns({ ...runs, finished }).finished.length, 50);
    for (const bad of [
      null,
      [],
      { waiting: [], running: [] },
      { ...runs, finished: [[{ ...runs.finished[0][0], date_done: 5 }]] },
      { ...runs, finished: [[]] },
      { ...runs, finished: [runs.finished.flat()] },
      { ...runs, finished: [...finished, runs.finished[1]] },
      { ...runs, running: [{ ...runs.running[0], messages: [1] }] },
      { ...runs, running: [{ ...runs.running[0], videos: { total: -1, done: 0 } }] },
      { ...runs, scheduled: null },
      { ...runs, scheduled: downloads.scheduled[1] },
      { ...runs, scheduled: [{ ...downloads.scheduled[0], channels: -1 }] },
      { ...runs, scheduled: [{ ...downloads.scheduled[1], videos: { total: 1 } }] },
      { ...runs, scheduled: [{ ...downloads.scheduled[2], scheduled_at: 5 }] },
      // A run that never fires has no row.
      { ...runs, scheduled: [{ ...downloads.scheduled[1], scheduled_at: null }] },
      // The forbidden answer of an ordinary account is not a task list.
      { detail: 'You do not have permission to perform this action.' },
    ])
      assert.throws(() => validateTaskRuns(bad), /Invalid task list/);
    assert.deepEqual(validateTaskErrors(errors), errors);
    for (const bad of [null, {}, [runs.finished[0][0]], [{ ...errors[0], title: 1 }]])
      assert.throws(() => validateTaskErrors(bad), /Invalid task errors/);
    assert.deepEqual(
      ['PENDING', 'RETRY', 'STARTED', 'SUCCESS', 'FAILURE', 'REVOKED'].map(status =>
        runState({ status, command: null }),
      ),
      ['waiting', 'waiting', 'running', 'succeeded', 'failed', 'stopped'],
    );
    assert.equal(runState({ status: 'STARTED', command: 'STOP' }), 'stopping');
    assert.equal(runState({ status: 'REVOKED', command: 'STOP' }), 'stopped');
    assert.equal(runStoppable({ api_stop: true, command: null }), true);
    assert.equal(runStoppable({ api_stop: true, command: 'STOP' }), false);
    assert.equal(runStoppable({ api_stop: false, command: null }), false);
  });
});
