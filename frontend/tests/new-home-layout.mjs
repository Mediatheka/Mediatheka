import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';
import { previewData } from './fixtures/preview-data.mjs';

test('Home renders its loading state and Library table without backend writes', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'home-layout-'));
  const originalWindow = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  let server;
  try {
    server = await createServer({
      root: fileURLToPath(new URL('../', import.meta.url)),
      cacheDir,
      configFile: false,
      server: { middlewareMode: true, hmr: false, ws: false },
    });
    const render = (Component, props) =>
      renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Component, props)));
    const { Home } = await server.ssrLoadModule('/src/new/Home.tsx');
    const { VideoCollection } = await server.ssrLoadModule(
      '/src/new/components/VideoCollection.tsx',
    );

    await t.test(
      'renders skeleton cards, withholds the shelf heading and hides bulk controls',
      () => {
        const html = render(Home);
        assert.match(html, /<h2[^>]*>Library<\/h2>/);
        assert.match(html, /data-slot="skeleton"[^>]*aspect-video/);
        assert.doesNotMatch(html, />Continue Watching<|Select videos|Your library is empty/);
      },
    );

    await t.test('marks only the active sort column and renders table metadata', () => {
      const video = previewData().videos[0];
      const videos = [
        {
          ...video,
          published: '2026-01-12',
          player: { ...video.player, duration: 3661, watched: true },
          streams: [
            { ...video.streams[0], bitrate: 2_000_000 },
            { ...video.streams[1], bitrate: 128_000 },
          ],
        },
        { ...video, youtube_id: 'missing-dates', published: null, date_downloaded: null },
      ];
      const html = render(VideoCollection, {
        videos,
        view: 'table',
        bulk: false,
        sort: { by: 'published', order: 'desc' },
        refresh() {},
      });
      assert.equal((html.match(/aria-sort=/g) ?? []).length, 1);
      assert.match(html, /aria-sort="descending"[^>]*><span[^>]*>Published<svg/);
      assert.match(html, /<time dateTime="2026-01-12">2026-01-12<\/time>/i);
      assert.match(html, />Duration<|>Watched</);
      assert.match(html, />1:01:01<\/td><td[^>]*>Watched<\/td>/);
      assert.match(html, />2 Mbit\/s<\/td>/);
      assert.match(html, />128 kbit\/s<\/td>/);
      assert.doesNotMatch(html, /1970-01-01/);
    });
  } finally {
    globalThis.window = originalWindow;
    await server?.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});
