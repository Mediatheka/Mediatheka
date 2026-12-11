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
        const active = ['waiting', 'running', 'stopping'].includes(state);
        if (active) {
          assert.match(html, /Last step/, where);
          if (detail !== 'line')
            assert.match(html, /aria-label="Rescan filesystem progress"/, where);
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
        assert.equal(/Row action/.test(html), detail === 'line', where);
        // Error details only in the full form.
        assert.equal(/Error details/.test(html), detail === 'full' && !active, where);
        if (detail === 'full' && active) assert.match(html, /First step\nLast step/, where);
        if (detail === 'compact') assert.doesNotMatch(html, /First step/, where);
      }
    }
    // Six states, six icons.
    assert.equal(new Set([...icons].map(entry => entry.split(':')[1])).size, 6);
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
      assert.match(html, /<title>YouTube Archivar \| Activity<\/title>/);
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
      assert.match(html, /aria-expanded="false"[^>]*>.*Filter<\/button>/);
    }
    // A link that filters the queue opens with the filter shown.
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { can_manage_app: true, can_administer: true },
    });
    assert.match(
      inRouter(createElement(Activity), '/activity/?channel=UC123'),
      /aria-expanded="true"[^>]*>.*Filter<\/button>/,
    );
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

test('the queue heading counts waiting entries and errors over one scope', async () => {
  await withServer(async (_, load) => {
    const { queueCounts } = await load('/src/new/lib/download.ts');
    const queries = [];
    const answer = total => ({
      status: 200,
      data: {
        data: [],
        paginate: {
          page_size: 12,
          page_from: 0,
          current_page: 0,
          last_page: false,
          next_pages: [],
          prev_pages: null,
          total_hits: total,
          max_hits: false,
          params: '',
        },
      },
    });
    const counts = await queueCounts(
      async query => {
        queries.push(query);
        return answer(query.errorFilterFromUrl ? 2 : 3214);
      },
      { channelId: 'UC1', vid_type: 'videos', search: 'cats' },
    );
    assert.deepEqual(counts, { waiting: 3214, errors: 2 });
    // The same channel, type and search; only the error filter differs, and the list's own one never applies.
    assert.deepEqual(queries, [
      { channelId: 'UC1', vid_type: 'videos', search: 'cats' },
      { channelId: 'UC1', vid_type: 'videos', search: 'cats', errorFilterFromUrl: 'true' },
    ]);
  });
});

test('Now lists running tasks with Stop and waiting ones, in full', async () => {
  await withServer(async (_, load) => {
    const { NowSection } = await load('/src/new/pages/Activity.tsx');
    const html = renderToStaticMarkup(createElement(NowSection, { runs }));
    assert.match(html, /Now · 1 running, 1 waiting/);
    assert.match(
      html,
      /Downloading[\s\S]*Running[\s\S]*Stop Downloading[\s\S]*40%[\s\S]*Downloading 2\/5/,
    );
    assert.match(html, /Rescan filesystem[\s\S]*Waiting[\s\S]*Waits for the download to finish/);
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
    const empty = renderToStaticMarkup(
      createElement(NowSection, { runs: { waiting: [], running: [], finished: [] } }),
    );
    assert.match(empty, /<h2[^>]*>Now<\/h2>/);
    assert.match(empty, /Nothing runs or waits\./);
  });
});

test('the add to queue dialog sends links with Re-download and Download right away', async () => {
  await withServer(async (_, load) => {
    const { AddToQueueForm } = await load('/src/new/pages/Activity.tsx');
    const { queueRequest } = await load('/src/new/lib/download.ts');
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
