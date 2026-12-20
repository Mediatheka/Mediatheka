import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';

const ignored = {
  youtube_id: 'untitled-01',
  title: '  ',
  channel_id: 'UC_NOT_INDEXED',
  channel_indexed: false,
  channel_name: 'Not indexed',
  status: 'ignore',
  vid_type: 'videos',
  duration: '1:00',
  published: null,
  timestamp: null,
  vid_thumb_url: '/thumb.jpg',
};

test('ignored entries of channels without a page stay actionable, and untitled entries keep a name', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ignored-'));
  let server;
  const originalWindow = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  try {
    server = await createServer({
      root: fileURLToPath(new URL('../', import.meta.url)),
      cacheDir,
      configFile: false,
      server: { middlewareMode: true, hmr: false, ws: false },
    });
    const { DownloadItem } = await server.ssrLoadModule('/src/new/components/DownloadItem.tsx');
    const wrap = element => renderToStaticMarkup(createElement(MemoryRouter, null, element));

    await t.test('both scopes open with a labelled search, before anything is loaded', async () => {
      const { IgnoredVideos } = await server.ssrLoadModule('/src/new/components/IgnoredVideos.tsx');
      for (const channelId of [undefined, 'UC_INDEXED']) {
        const html = wrap(createElement(IgnoredVideos, { channelId, revision: 0, refresh() {} }));
        assert.match(html, /<h2[^>]*><label for="ignored-search">Search<\/label><\/h2>/);
        assert.match(
          html,
          /<input[^>]*type="search"[^>]*id="ignored-search"|id="ignored-search"[^>]*type="search"/,
        );
        assert.match(html, /<h2[^>]*>Ignored Videos<\/h2>/);
        assert.match(html, /Loading ignored videos…/);
        assert.doesNotMatch(html, /<details/);
      }
    });

    await t.test('an empty channel ID asks the server for the rows without one', async () => {
      const requested = [];
      const originalFetch = globalThis.fetch;
      const originalDocument = globalThis.document;
      globalThis.document = { cookie: '' };
      globalThis.fetch = async url => {
        requested.push(new URL(url).pathname + new URL(url).search);
        return new Response('{}', { status: 200 });
      };
      try {
        const { default: loadDownloadQueue } = await server.ssrLoadModule(
          '/src/api/loader/loadDownloadQueue.ts',
        );
        const { default: loadIgnoredSummary } = await server.ssrLoadModule(
          '/src/api/loader/loadIgnoredSummary.ts',
        );
        await loadDownloadQueue({ channelId: '', filter: 'ignore' });
        await loadDownloadQueue({ channelId: 'UC_X', filter: 'ignore' });
        await loadDownloadQueue({ channelId: null });
        await loadIgnoredSummary('');
        await loadIgnoredSummary();
        // The search of the ignored pages: its own parameter, not the queue's title prefix.
        await loadDownloadQueue({ filter: 'ignore', ignoreReason: 'none', contains: 'a b&c' });
        await loadIgnoredSummary('UC_X', 'a b&c');
        await loadIgnoredSummary(undefined, 'live');
      } finally {
        globalThis.fetch = originalFetch;
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
      }
      assert.deepEqual(requested, [
        '/api/download/?channel_unknown=true&filter=ignore',
        '/api/download/?channel=UC_X&filter=ignore',
        '/api/download/?filter=pending',
        '/api/download/ignored/?channel_unknown=true',
        '/api/download/ignored/',
        '/api/download/?filter=ignore&ignore_reason=none&search=a+b%26c',
        '/api/download/ignored/?channel=UC_X&search=a+b%26c',
        '/api/download/ignored/?search=live',
      ]);
    });

    await t.test('an ignored entry offers its actions, named by the ID when untitled', () => {
      const html = wrap(createElement(DownloadItem, { download: ignored, refresh() {} }));
      assert.match(html, />Add to queue<span class="sr-only">: untitled-01<\/span><\/button>/);
      assert.match(html, />Forget<span class="sr-only">: untitled-01<\/span><\/button>/);
      assert.match(html, /aria-label="Open untitled-01 on YouTube"/);
      const titled = wrap(
        createElement(DownloadItem, {
          download: { ...ignored, title: 'A title', status: 'pending' },
          refresh() {},
        }),
      );
      assert.match(titled, />Ignore<span class="sr-only">: A title<\/span><\/button>/);
      // A members-only lookup can store an indexed channel without its name: the link still has text.
      const unnamed = wrap(
        createElement(DownloadItem, {
          download: {
            ...ignored,
            channel_id: 'UC_INDEXED',
            channel_indexed: true,
            channel_name: '',
          },
          refresh() {},
        }),
      );
      assert.match(unnamed, /<a[^>]*href="\/channel\/UC_INDEXED"[^>]*>UC_INDEXED<\/a>/);
    });

    await t.test(
      "a run's row truncates its channel and title so the type and state pills stay whole",
      () => {
        const html = wrap(
          createElement(DownloadItem, {
            download: { ...ignored, title: 'A long title', status: 'pending' },
            refresh() {},
            runState: 'Waiting',
          }),
        );
        assert.match(
          html,
          /<span class="flex min-w-0 items-center gap-2"><span class="min-w-0 max-w-1\/2 truncate[^"]*">/,
        );
        assert.match(html, /<a class="min-w-0 truncate font-medium[^"]*"[^>]*>A long title<\/a>/);
        // The pills are stock badges, which never shrink.
        const pills = html.match(/<span[^>]*data-slot="badge"[^>]*>(Video|Waiting)<\/span>/g) ?? [];
        assert.equal(pills.length, 2);
        for (const pill of pills) assert.match(pill, /shrink-0/);
      },
    );

    await t.test('confirmations use the same name', () => {
      const source = readFileSync(
        new URL('../src/new/components/DownloadItem.tsx', import.meta.url),
        'utf8',
      );
      assert.match(source, /const name = download\.title\.trim\(\) \|\| download\.youtube_id;/);
      assert.equal(source.match(/download\.title/g).length, 1);
      for (const prompt of ['Forget ${name}?', 'Delete ${name}?'])
        assert.ok(source.includes(prompt), prompt);
      // Ignoring is reversible (Add to queue), so neither Ignore nor Force ignore asks first.
      assert.ok(!source.includes('Force-ignore ${name}?'));
    });
  } finally {
    try {
      // Vite close cancels optimization without waiting for its cache writes.
      const optimizer = server?.environments.client.depsOptimizer;
      await optimizer?.scanProcessing;
      await Promise.all(optimizer?.metadata.depInfoList.map(dep => dep.processing) ?? []);
      await server?.close();
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
      if (originalWindow === undefined) delete globalThis.window;
      else globalThis.window = originalWindow;
    }
  }
});
