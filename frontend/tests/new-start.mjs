import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ts from 'typescript';
import { createServer } from 'vite';

// The start page at "/": greeting, arrivals, what is in progress, and the archive at a glance.

function load(path, imports = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports, URL, Intl, Date, require: name => imports[name] || {} },
  );
  return exports;
}
const plain = value => JSON.parse(JSON.stringify(value));
const settingsStats = load('../src/new/lib/settingsStats.ts');
const start = load('../src/new/lib/start.ts', {
  './settingsStats': settingsStats,
  './plural': load('../src/new/lib/plural.ts'),
});
const today = new Date(2026, 11, 11, 9, 30);
const raw = {
  video: { doc_count: 1200, duration: 7200 * 100, media_size: 2.5e12, duration_str: '200h' },
  channel: { doc_count: 34 },
  watch: {
    watched: { items: 300, progress: 0.25, duration: 1, duration_str: '1s' },
    unwatched: { items: 900, progress: 0.75, duration: 3600 * 30, duration_str: '30h' },
  },
  history: [
    { date: '2026-12-11', count: 3, media_size: 30 },
    { date: '2026-12-09', count: 1, media_size: 10 },
    { date: '2026-11-20', count: 9, media_size: 90 },
  ],
};

test('the day, the greeting and the backlog follow the local calendar', () => {
  assert.equal(start.localDate(new Date(2026, 0, 2, 23, 59)), '2026-01-02');
  assert.deepEqual([3, 5, 11, 12, 17, 18, 23].map(start.greeting), [
    'Up Late',
    'Good Morning',
    'Good Morning',
    'Good Afternoon',
    'Good Afternoon',
    'Good Evening',
    'Good Evening',
  ]);
  // 30 hours unwatched at an hour a day, across the turn of the year.
  assert.equal(start.backlogEnd(3600 * 30, today), '2027-01-10');
  assert.equal(start.backlogEnd(1, today), '2026-12-12');
  assert.equal(start.yearsSince('2020-12-12', today), 5);
  assert.equal(start.yearsSince('2020-12-11', today), 6);
  assert.equal(start.yearsSince('2026-06-01', today), 0);
  assert.equal(start.yearsSince('not a date', today), 0);
});

test('the chart takes its days from the server, oldest first, today last', () => {
  // As the server lists them with ?days=: every day, newest first, today in its own time zone.
  const history = Array.from({ length: 16 }, (_, back) => ({
    date: start.localDate(new Date(2026, 11, 12 - back)),
    count: back === 0 ? 2 : back === 3 ? 1 : 0,
  }));
  const days = start.arrivalDays(history);
  assert.equal(days.length, 14);
  assert.deepEqual(plain(days[0]), { date: '2026-11-29', count: 0 });
  // The server's today, 2026-12-12, even where the browser's date is still the 11th.
  assert.deepEqual(plain(days.slice(-4)), [
    { date: '2026-12-09', count: 1 },
    { date: '2026-12-10', count: 0 },
    { date: '2026-12-11', count: 0 },
    { date: '2026-12-12', count: 2 },
  ]);
  assert.equal(start.ARRIVAL_DAYS, 14);
});

test('lengths read in hours, or minutes under an hour', () => {
  assert.equal(start.hoursText(3600 * 1234.4), '1,234 h');
  assert.equal(start.hoursText(3600), '1 h');
  assert.equal(start.hoursText(90), '2 min');
  assert.equal(start.hoursText(0), '0 min');
});

test('another pick from the vault is never the same video while there are others', () => {
  for (const random of [0, 0.3, 0.99]) assert.notEqual(start.anotherIndex(5, 2, random), 2);
  assert.equal(start.anotherIndex(5, 4, 0), 0);
  assert.equal(start.anotherIndex(1, 0, 0.5), 0);
  assert.equal(start.anotherIndex(0, 0, 0.5), 0);
});

test('statistics are checked and summed up in one line', () => {
  const stats = start.validateStart(raw);
  assert.deepEqual(plain(stats), {
    videos: 1200,
    playtime: 720000,
    size: 2.5e12,
    channels: 34,
    watched: { items: 300, share: 0.25 },
    unwatched: 108000,
    history: [
      { date: '2026-12-11', count: 3 },
      { date: '2026-12-09', count: 1 },
      { date: '2026-11-20', count: 9 },
    ],
  });
  assert.equal(
    start.startSummary(stats, 2),
    '3 new videos arrived today · 30 h of video waiting · 2 audiobooks in progress',
  );
  assert.equal(
    start.startSummary({ ...stats, history: [], unwatched: 3600 }, 0),
    'Nothing new arrived today · 1 h of video waiting',
  );
  assert.throws(() => start.validateStart({ ...raw, watch: { watched: {} } }), /missing/);
  assert.throws(() => start.validateStart({ ...raw, history: {} }), /Invalid additions/);
  assert.throws(
    () => start.validateStart({ ...raw, history: [{ date: '11.12.2026', count: 1 }] }),
    /Invalid additions date/,
  );
  assert.throws(() => start.validateStart({ ...raw, video: { doc_count: 1 } }), /missing/);
});

test('the start page greets, charts arrivals and shows the archive', async () => {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const page = await server.ssrLoadModule('/src/new/pages/Start.tsx');
    const render = element => renderToStaticMarkup(createElement(MemoryRouter, {}, element));
    // Before anything has loaded: the greeting and loading states, no empty sections.
    const loading = render(createElement(page.Start));
    assert.match(loading, /<h1[^>]*>Good (Morning|Afternoon|Evening)<\/h1>|<h1[^>]*>Up Late<\/h1>/);
    assert.match(loading, /\d{4}-\d{2}-\d{2}/);
    assert.match(loading, /role="status"[^>]*>Loading the archive…/);
    assert.match(loading, /Loading Continue Watching…/);
    const { ContinueListening } = await server.ssrLoadModule('/src/new/pages/Audiobooks.tsx');
    const heading = /<h2[^>]*>Continue Listening<\/h2>/;
    assert.match(
      render(createElement(ContinueListening, { books: [], failure: 'Unavailable' })),
      heading,
    );
    assert.doesNotMatch(loading, heading);
    assert.doesNotMatch(loading, /Fresh Arrivals|Your Channels|From the Vault|Your Archive/);

    const stats = (await server.ssrLoadModule('/src/new/lib/start.ts')).validateStart(raw);
    const chart = render(
      createElement(page.Arrivals, {
        days: start.arrivalDays(
          Array.from({ length: 14 }, (_, back) => ({
            date: start.localDate(new Date(2026, 11, 11 - back)),
            count: { 0: 3, 2: 1 }[back] ?? 0,
          })),
        ),
      }),
    );
    assert.match(chart, /<figure[^>]*aria-labelledby="start-arrivals"/);
    assert.match(chart, /Added in the last 14 days/);
    assert.match(chart, /<span class="sr-only">2026-12-11: 3 videos<\/span>/);
    assert.match(chart, /<span class="sr-only">2026-12-09: 1 video<\/span>/);
    assert.match(chart, /<span[^>]*aria-hidden="true"[^>]*style="height:100%"/);

    const archive = render(createElement(page.ArchiveStats, { stats, today }));
    for (const label of [
      'Videos, Episodes and Films',
      'Channels and Series',
      'Playtime',
      'On Disk',
    ])
      assert.match(archive, new RegExp(`<dt[^>]*>${label}</dt>`), label);
    assert.match(archive, />200 h</);
    assert.match(archive, /aria-valuenow="25"[\s\S]*25%[\s\S]*of the playtime watched/);
    assert.match(archive, /300 of 1,200 items|300 of 1.200 items|300 of 1 200 items/);
    assert.match(archive, /the backlog lasts until 2027-01-10\./);
    assert.match(
      render(createElement(page.ArchiveStats, { stats: { ...stats, unwatched: 0 }, today })),
      /Nothing left to watch\./,
    );

    const more = render(
      createElement(page.MoreCard, {
        to: '/videos/',
        icon: null,
        title: 'All videos',
        detail: '1,200 in the archive',
      }),
    );
    assert.match(more, /<a[^>]*border-dashed[^>]*href="\/videos\/"/);
    assert.match(more, /All videos.*1,200 in the archive/);
    assert.match(more, /motion-reduce:transition-none/);
  } finally {
    await server.close();
    globalThis.window = previous;
  }
});

test('Start requests Continue Listening only after a positive feature answer', async () => {
  const { loader, mount, jsxRuntime, react, text } = await import('./fixtures/interactive.mjs');
  const answer = Promise.withResolvers();
  let requests = 0;
  const get = loader({
    react: { ...react, useEffect: effect => effect() },
    'react-router-dom': { useNavigate: () => () => {} },
    'functions/APIClient': {
      default: async path => {
        if (path === '/api/health/features/') return answer.promise;
        if (path === '/api/audiobooks/continue/') requests++;
        return new Promise(() => {});
      },
    },
    'api/loader/loadChannelList': { default: () => new Promise(() => {}) },
    'new/lib/videoList': { loadVideos: () => new Promise(() => {}) },
    'new/lib/buttonSize': { useMobile: () => false },
    'new/lib/audiobookPlayer': { useAudiobookPlayer: () => 0 },
    'new/components/VideoCard': {},
    'new/components/VideoCollection': {},
    'new/components/Collection': {},
    'new/pages/Audiobooks': { ContinueListening: 'ContinueListening' },
  });
  const { Start } = get('new/pages/Start.tsx');
  const { loadAudiobooksFeature, useAudiobooksFeature } = get('new/lib/audiobooks.ts');
  const view = mount(() => jsxRuntime.jsx(Start, {}));
  const silent = () => {
    assert.doesNotMatch(text(view.render()), /Continue Listening|Audiobooks are turned off/);
    assert.equal(requests, 0);
  };
  const pending = loadAudiobooksFeature();
  silent();
  answer.resolve({ status: 500 });
  await pending;
  assert.ok(useAudiobooksFeature.getState().error);
  silent();
  useAudiobooksFeature.setState({ enabled: false, error: '' });
  silent();
  useAudiobooksFeature.setState({ enabled: true });
  assert.match(text(view.render()), /Loading Continue Listening/);
  assert.equal(requests, 1);
});
