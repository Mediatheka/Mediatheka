import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createServer } from 'vite';

// Finish times show in local time; pin it so the expected text is stable.
process.env.TZ = 'UTC';

const run = overrides => ({
  task_id: 't',
  name: 'rescan_filesystem',
  title: 'Rescan your Filesystem',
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
  waiting: [run({ task_id: 'w1' })],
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

async function withServer(body) {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    await body(server);
  } finally {
    await server.close();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

test('task list shows waiting, running with Stop, and finished results and errors', async () => {
  await withServer(async server => {
    const { TaskRunsView } = await server.ssrLoadModule('/src/new/pages/SettingsTasks.tsx');
    const html = renderToStaticMarkup(createElement(TaskRunsView, { runs }));
    const section = title => {
      const start = html.indexOf(`>${title}</h2>`);
      assert.ok(start >= 0, title);
      const next = html.indexOf('</h2>', start + title.length + 6);
      return html.slice(start, next < 0 ? undefined : next);
    };
    assert.match(section('Waiting (1)'), /Rescan your Filesystem[\s\S]*Queued/);
    const running = section('Running (1)');
    assert.match(running, /Downloading 2\/5/);
    assert.match(running, /aria-label="Downloading progress"/);
    assert.match(running, /40%/);
    assert.match(running, /<button[^>]*aria-label="Stop Downloading"/);
    const finished = section('Finished');
    // HTML attribute names are case-insensitive; React writes this one as dateTime.
    assert.match(
      finished,
      /Succeeded[\s\S]*<time datetime="2026-12-07T08:05:09.000Z">2026-12-07 08:05<\/time>[\s\S]*Added 3 videos/i,
    );
    assert.match(finished, /Failed[\s\S]*2026-12-06 21:30[\s\S]*Error: disk full/);
    assert.match(
      finished,
      /<details[\s\S]*<summary[^>]*>Error details<\/summary>[\s\S]*Traceback \(most recent call last\): disk full/,
    );
    // A run already asked to stop, or one that cannot stop, offers no second Stop.
    for (const stopped of [{ command: 'STOP' }, { api_stop: false }]) {
      const html = renderToStaticMarkup(
        createElement(TaskRunsView, {
          runs: { ...runs, running: [{ ...runs.running[0], ...stopped }] },
        }),
      );
      assert.doesNotMatch(html, /aria-label="Stop Downloading"/);
    }
    const empty = renderToStaticMarkup(
      createElement(TaskRunsView, { runs: { waiting: [], running: [], finished: [] } }),
    );
    assert.match(empty, /No tasks waiting\./);
    assert.match(empty, /No tasks running\./);
    assert.match(empty, /No finished tasks yet\./);
  });
});

test('finished rows show the latest check in a closed disclosure and keep the rescan and error visible', async () => {
  await withServer(async server => {
    const { TaskRunsView } = await server.ssrLoadModule('/src/new/pages/SettingsTasks.tsx');
    const { validateTaskRuns } = await server.ssrLoadModule('/src/new/lib/taskRuns.ts');
    const check = run({
      name: 'update_subscribed',
      title: 'Check subscriptions',
      status: 'SUCCESS',
      date_done: '2026-12-07T08:05:09.000Z',
    });
    const checks = (prefix, length) =>
      Array.from({ length }, (_, i) => ({
        ...check,
        task_id: `${prefix}-${i}`,
        result: i === 0 ? 'Latest check result' : 'Earlier check result',
      }));
    const finished = [
      checks('new', 100),
      [{ ...check, task_id: 'failed', status: 'FAILURE', result: 'network error' }],
      [run({ task_id: 'rescan', status: 'SUCCESS', result: 'Added 3 videos' })],
      checks('old', 100),
    ];
    const html = renderToStaticMarkup(
      createElement(TaskRunsView, {
        runs: validateTaskRuns({ waiting: [], running: [], finished }),
      }),
    );
    const disclosures = [...html.matchAll(/<details([^>]*)><summary[^>]*>(.*?)<\/summary>/g)];
    assert.equal(disclosures.length, 2);
    assert.doesNotMatch(disclosures[0][1], /\bopen\b/);
    assert.match(
      disclosures[0][2],
      /Check subscriptions.*100 runs.*2026-12-07 08:05.*Latest check result/,
    );
    const outsideDisclosures = html.replace(/<details\b[\s\S]*?<\/details>/g, '');
    assert.match(
      outsideDisclosures,
      /Failed.*Error: network error.*Rescan your Filesystem.*Added 3 videos/,
    );
    assert.doesNotMatch(outsideDisclosures, /Earlier check result/);
    assert.match(html, /Earlier check result/);
  });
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

test('task list validation rejects malformed answers and labels statuses', async () => {
  await withServer(async server => {
    const { validateTaskRuns, runStatusLabel } = await server.ssrLoadModule(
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
    assert.equal(runStatusLabel({ status: 'RETRY', command: null }), 'Waiting to resume');
    assert.equal(runStatusLabel({ status: 'STARTED', command: 'STOP' }), 'Stopping');
    assert.equal(runStatusLabel({ status: 'REVOKED', command: 'STOP' }), 'Stopped');
  });
});

test('the Tasks topic is for accounts that manage the app only', async () => {
  await withServer(async server => {
    const { default: Settings } = await server.ssrLoadModule('/src/new/pages/Settings.tsx');
    const { default: SettingsNav } = await server.ssrLoadModule(
      '/src/new/components/SettingsNav.tsx',
    );
    const { useUserAccountStore } = await server.ssrLoadModule('/src/stores/UserAccountStore.ts');
    const render = (path, child) =>
      renderToStaticMarkup(
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(
            Routes,
            {},
            createElement(Route, { path: '/settings/:topic', element: child }),
          ),
        ),
      );
    for (const manage of [false, true]) {
      Object.assign(useUserAccountStore.getInitialState(), {
        userAccount: { can_manage_app: manage, can_administer: manage },
      });
      const page = render('/settings/tasks/', createElement(Settings));
      const nav = render('/settings/system/', createElement(SettingsNav));
      if (manage) {
        assert.match(page, /<title>YouTube Archivar \| Settings: Tasks<\/title>/);
        assert.match(page, /Loading tasks…/);
        assert.match(nav, /href="\/settings\/tasks\/"[^>]*>Tasks</);
      } else {
        // Settings redirects the topic away; nothing of the page renders.
        assert.equal(page, '');
        assert.doesNotMatch(nav, /\/settings\/tasks\//);
      }
    }
  });
});
