import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// Every count the app writes picks its singular or plural form, never "video(s)".
async function withServer(body) {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    await body(path => server.ssrLoadModule(path));
  } finally {
    await server.close();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
}

test('plural picks the English form for 0, 1 and several', async () => {
  await withServer(async load => {
    const { plural, countOf } = await load('/src/new/lib/plural.ts');
    assert.deepEqual(
      [0, 1, 2, 1.5].map(count => plural(count, 'video', 'videos')),
      ['videos', 'video', 'videos', 'videos'],
    );
    assert.equal(plural(1, true, false), true);
    const number = new Intl.NumberFormat();
    assert.deepEqual(
      [0, 1, 3, 1234].map(count => countOf(count, 'entry', 'entries')),
      ['0 entries', '1 entry', '3 entries', `${number.format(1234)} entries`],
    );
  });
});

test('counts in confirmations and labels read 0, 1 and several correctly', async () => {
  await withServer(async load => {
    const { runVideosLabel } = await load('/src/new/lib/taskRuns.ts');
    assert.deepEqual(
      [0, 1, 3].map(total => runVideosLabel({ total, done: 0 })),
      ['0 videos', '1 video', '3 videos'],
    );
    assert.equal(runVideosLabel({ total: 1, done: 1 }), '1/1 video');
    // A running run counts from 0/n on; a run still to come only names its total.
    assert.equal(runVideosLabel({ total: 5, done: 0 }, true), '0/5 videos');
    assert.equal(runVideosLabel({ total: 1, done: 0 }, true), '0/1 video');
    assert.equal(runVideosLabel({ total: 5, done: 0 }), '5 videos');
    const { followAllConfirmation, subscribeAllConfirmation } = await load(
      '/src/new/lib/bulkChannels.ts',
    );
    assert.deepEqual(
      [0, 1, 2].map(count => followAllConfirmation(count).title),
      ['Follow 0 channels?', 'Follow 1 channel?', 'Follow 2 channels?'],
    );
    for (const [withWindow, text] of [
      [1, '1 channel still has Keep latest set'],
      [2, '2 channels still have Keep latest set'],
    ])
      assert.match(
        subscribeAllConfirmation({
          count: 2,
          with_window: withWindow,
          default_preset: 'archive_new',
        }).description,
        new RegExp(text),
      );
  });
});

test('a collection counts what it lists in the right form', async () => {
  await withServer(async load => {
    const { default: CollectionFooter } = await load('/src/new/components/CollectionFooter.tsx');
    const footer = (items, total) =>
      renderToStaticMarkup(
        createElement(CollectionFooter, {
          list: { paging: false, hasMore: false, loading: false, items, total, loadMore() {} },
          noun: ['video', 'videos'],
        }),
      );
    assert.match(footer([], 0), />0 of 0 videos</);
    assert.match(footer([1], 1), />1 of 1 video</);
    assert.match(footer([1], undefined), />1 video</);
    assert.match(footer([1, 2], 5), />2 of 5 videos</);
  });
});

test('a schedule setting names its unit by the saved value', async () => {
  await withServer(async load => {
    const { TaskScheduleRow } = await load('/src/new/components/ScheduleRow.tsx');
    const unit = days =>
      renderToStaticMarkup(
        createElement(TaskScheduleRow, {
          label: 'Refresh channels and playlists',
          name: 'check_reindex',
          tasks: [
            {
              name: 'check_reindex',
              schedule: '0 0 * * *',
              schedule_human: '0 0 * * *',
              config: { days },
              last_run_at: null,
              last_done_at: null,
            },
          ],
          config: { key: 'days', label: 'Refresh after days', unit: ['day', 'days'] },
          zone: 'UTC',
          reload: () => {},
        }),
      ).match(/text-muted-foreground">(days?)<\/span>/)?.[1];
    assert.deepEqual([0, 1, 90].map(unit), ['days', 'day', 'days']);
  });
});

test('no text the app writes says "video(s)"', () => {
  const root = new URL('../src/', import.meta.url);
  const files = dir =>
    readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory()
        ? files(`${dir}${entry.name}/`)
        : /\.(ts|tsx)$/.test(entry.name)
          ? [`${dir}${entry.name}`]
          : [],
    );
  const found = files('').flatMap(path =>
    readFileSync(new URL(path, root), 'utf8')
      .split('\n')
      .filter(line => /[a-z]\(s\)[\s.,:;'"`<]/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line))
      .map(line => `${path}: ${line.trim()}`),
  );
  assert.deepEqual(found, []);
  // Counts pick their word through plural.ts, not a comparison with 1 of their own.
  const ternaries = files('new/').filter(path =>
    /=== 1 \? '|!== 1 \? '/.test(readFileSync(new URL(path, root), 'utf8')),
  );
  assert.deepEqual(ternaries, []);
});
