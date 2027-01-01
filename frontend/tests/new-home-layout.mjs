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
import { create, flush, jsxRuntime, loader, mount, react, text } from './fixtures/interactive.mjs';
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
      'collection search keeps archive selectors and local results separate',
      async () => {
        const { archiveQuery, localMatches } = await server.ssrLoadModule(
          '/src/new/lib/collectionSearch.ts',
        );
        for (const kind of ['video', 'channel', 'playlist']) {
          assert.equal(archiveQuery(kind, 'example'), kind + ': example');
          assert.equal(archiveQuery(kind, ''), '');
        }
        assert.equal(archiveQuery(undefined, 'example'), 'example');
        const books = {
          kind: 'books',
          books: [
            { id: 7, title: 'The Journey', author: 'Alex', series: 'Travels', narrator: 'Sam' },
          ],
        };
        assert.equal(archiveQuery(books, 'Sam'), '');
        assert.deepEqual(
          localMatches(books, 'sam TRAVELS').map(item => item.href),
          ['/audiobooks/?book=7'],
        );
        assert.deepEqual(localMatches(books, 'missing'), []);
        const entries = {
          kind: 'playlistVideos',
          items: [
            { youtube_id: 'saved', title: 'Example', downloaded: true },
            { youtube_id: 'missing', title: 'Example', downloaded: false },
          ],
        };
        assert.equal(archiveQuery(entries, 'Example'), '');
        assert.deepEqual(
          localMatches(entries, 'example').map(item => item.href),
          ['/video/saved'],
        );
        const video = previewData().videos[0];
        assert.deepEqual(
          localMatches({ kind: 'channelVideos', items: [video] }, video.title).map(
            item => item.title,
          ),
          [video.title],
        );
      },
    );

    await t.test('publication times use local minutes and preserve date-only uploads', async () => {
      const { publishedAt, videoFileName } = await server.ssrLoadModule(
        '/src/new/lib/videoMetadata.ts',
      );
      assert.equal(videoFileName('Me at the zoo'), 'Me at the zoo.mp4');
      assert.equal(videoFileName(' ..AC/DC: "Live"? '), 'AC-DC Live.mp4');
      assert.equal(videoFileName('???'), 'Video.mp4');
      assert.equal(videoFileName('ä'.repeat(300)), `${'ä'.repeat(120)}.mp4`);
      const instant = new Date(2026, 0, 12, 9, 5, 37);
      assert.equal(publishedAt(instant.toISOString()), '2026-01-12 09:05');
      assert.equal(publishedAt(instant.getTime() / 1000), '2026-01-12 09:05');
      assert.equal(publishedAt('2026-01-12'), '2026-01-12');
      assert.equal(publishedAt('2026-01-12T00:00:00+00:00'), '2026-01-12');
      assert.equal(publishedAt(null), 'Unknown Date');
      assert.equal(publishedAt('invalid'), 'Unknown Date');
    });

    await t.test('renders search before the controls without a selection control', () => {
      const html = render(Home);
      assert.match(html, /<h2[^>]*>Library<\/h2>/);
      assert.match(
        html,
        /lucide-search[\s\S]*<input[^>]*aria-label="Search Videos"[^>]*placeholder="Search videos"[\s\S]*aria-label="View"/,
      );
      assert.doesNotMatch(html, /aria-label="Select"/);
      assert.match(html, /data-slot="skeleton"[^>]*aspect-video/);
      assert.doesNotMatch(html, />Continue Watching<|Select videos|Your library is empty/);
    });

    await t.test('cards show watched status without a toggle', () => {
      const video = previewData().videos[0];
      for (const view of ['grid', 'list']) {
        for (const watched of [true, false]) {
          const html = render(VideoCollection, {
            videos: [{ ...video, player: { ...video.player, watched } }],
            view,
            refresh() {},
          });
          const thumbnail = html.match(/<a [^>]*data-video-link[^>]*>.*?<\/a>/s)?.[0];
          assert.ok(thumbnail);
          assert.equal(/<svg[^>]*role="img"[^>]*aria-label="Watched: /.test(thumbnail), watched);
          assert.equal(html.includes('opacity-55'), watched);
          assert.doesNotMatch(html, /<button[^>]*aria-label="Watched: /);
        }
      }
    });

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
        sort: { by: 'published', order: 'desc' },
        refresh() {},
      });
      assert.equal((html.match(/aria-sort=/g) ?? []).length, 1);
      assert.match(html, /aria-sort="descending"[^>]*><button[^>]*>Published<svg/);
      assert.match(html, /<time dateTime="2026-01-12">2026-01-12<\/time>/i);
      assert.match(html, />Duration<|>Watched</);
      assert.match(html, />1:01:01<\/div>/);
      assert.match(html, /h264 · 2 Mbit\/s<\/div>/);
      assert.match(html, />128 kbit\/s<\/div>/);
      assert.match(html, /aria-label="Watched: [^"]+" aria-pressed="true"/);
      assert.equal((html.match(/title="Sort by /g) ?? []).length, 6);
      assert.doesNotMatch(html, /1970-01-01/);
    });
  } finally {
    globalThis.window = originalWindow;
    await server?.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('only Start requests and renders Continue Watching; Library requests every kind with saved sort and channel-only types', async () => {
  const effects = [];
  const requests = [];
  const videos = [
    { kind: 'video', title: 'Channel video' },
    { kind: 'episode', title: 'Episode' },
    { kind: 'film', title: 'Film' },
  ];
  const useUserConfigStore = create(() => ({
    userConfig: {
      view_style_home: 'grid',
      page_size: 24,
      vid_type_filter: 'videos',
      sort_by: 'duration',
      sort_order: 'asc',
    },
  }));
  const get = loader({
    react: { ...react, useEffect: effect => effects.push(effect), useEffectEvent: fn => fn },
    'react-router-dom': {
      useSearchParams: () => [new URLSearchParams()],
      useLocation: () => ({ key: 'initial' }),
      useNavigate: () => () => {},
      Link: 'a',
    },
    'stores/UserConfigStore': {
      useUserConfigStore,
    },
    'functions/APIClient': {
      default: async url => {
        const { pathname, searchParams } = new URL(url, 'https://example.com');
        if (pathname !== '/api/video/') return { status: 200, data: { data: [] } };
        requests.push(searchParams);
        return {
          status: 200,
          data: {
            data:
              searchParams.has('watch') || searchParams.get('sort') === 'downloaded'
                ? searchParams.get('watch') === 'continue'
                  ? [videos[0]]
                  : []
                : videos,
          },
        };
      },
    },
    'new/components/VideoCollection': {
      VideoCollection: ({ videos }) => videos.map(v => v.title),
      VideoCollectionSkeleton: ({ label }) => label,
    },
    'new/components/CollectionToolbar': { default: () => null },
    'new/components/Collection': { Collection: ({ children }) => children },
    'new/components/VideoCard': { default: ({ video }) => video.title },
    'new/lib/buttonSize': { useMobile: () => false },
    'new/lib/audiobooks': { useAudiobooksFeature: () => false },
    'new/lib/audiobookPlayer': { useAudiobookPlayer: () => 0 },
    'new/lib/settings': { requestJson: () => new Promise(() => {}) },
    'new/pages/Audiobooks': { ContinueListening: () => null },
  });
  async function loadPage(Page) {
    effects.length = 0;
    requests.length = 0;
    const view = mount(() => jsxRuntime.jsx(Page, {}));
    const initial = text(view.render());
    for (const effect of effects) effect();
    await flush();
    return [initial, text(view.render())];
  }
  const [loading, library] = await loadPage(get('new/Home.tsx').Home);
  assert.doesNotMatch(loading + library, /Continue Watching/i);
  assert.match(library, /Channel videoEpisodeFilm/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].has('watch'), false);
  assert.equal(requests[0].has('kind'), false);
  assert.equal(requests[0].get('type'), 'videos');
  assert.equal(requests[0].get('type_scope'), 'channel');
  assert.equal(requests[0].get('sort'), 'duration');
  assert.equal(requests[0].get('order'), 'asc');

  useUserConfigStore.setState({ userConfig: { view_style_home: 'grid', page_size: 24 } });
  await loadPage(get('new/Home.tsx').Home);
  assert.equal(requests[0].get('sort'), 'published');
  assert.equal(requests[0].get('order'), 'desc');
  const [initial, start] = await loadPage(get('new/pages/Start.tsx').Start);
  assert.match(initial, /Loading Continue Watching/);
  assert.match(start, /Continue WatchingChannel video/);
  assert.equal(requests.filter(params => params.get('watch') === 'continue').length, 1);
});
