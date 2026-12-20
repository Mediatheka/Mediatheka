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
import { createPreviewServer } from './new-ui-browser-server.mjs';
import { previewData } from './fixtures/preview-data.mjs';

test('populated preview reports each available channel video type', async () => {
  for (const videoCount of [2, 60]) {
    const preview = createPreviewServer({ videoCount });
    try {
      const { port } = await preview.listen(0);
      const api = `http://127.0.0.1:${port}/api`;
      const id = previewData().channel.channel_id;
      const nav = await (await fetch(`${api}/channel/${id}/nav/`)).json();
      for (const type of ['videos', 'shorts', 'streams']) {
        const { data } = await (await fetch(`${api}/video/?channel=${id}&type=${type}`)).json();
        assert.equal(nav[`has_${type}`], data.length > 0);
        assert.ok(data.every(video => video.vid_type === type));
        if (videoCount === 60) assert.ok(data.length > 0, type);
      }
    } finally {
      await preview.close();
    }
  }
});

test('channel density cohort stays opt-in and bounded', async () => {
  const preview = createPreviewServer();
  try {
    const address = await preview.listen(0);
    const origin = `http://127.0.0.1:${address.port}`;
    const list = async () => (await fetch(`${origin}/api/channel/`)).json();
    assert.equal((await list()).data.length, 1);
    const control = channelCount =>
      fetch(`${origin}/__preview__/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelCount }),
      });
    assert.equal((await control(12)).status, 200);
    const cohort = await list();
    assert.equal(cohort.data.length, 12);
    assert.equal(new Set(cohort.data.map(channel => channel.channel_id)).size, 12);
    assert.ok(cohort.data.some(channel => channel.channel_name.length > 200));
    assert.equal(new Set(cohort.data.map(channel => channel.channel_subscribed)).size, 2);
    for (const invalid of [0, 25, 1.5, '12']) assert.equal((await control(invalid)).status, 400);
    await fetch(`${origin}/__preview__/reset`, { method: 'POST' });
    assert.equal((await list()).data.length, 1);
  } finally {
    await preview.close();
  }
});

test('channel directory renders distinct compact saved views', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'channel-layouts-'));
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
    const { ChannelsList } = await server.ssrLoadModule('/src/new/components/ChannelsList.tsx');
    const { PlaylistList } = await server.ssrLoadModule('/src/new/components/PlaylistList.tsx');
    const { DownloadItem } = await server.ssrLoadModule('/src/new/components/DownloadItem.tsx');
    const { Collection } = await server.ssrLoadModule('/src/new/components/Collection.tsx');
    const { VideoCollection } = await server.ssrLoadModule(
      '/src/new/components/VideoCollection.tsx',
    );
    const { collectionGrid, collectionCard, collectionBody } = await server.ssrLoadModule(
      '/src/new/components/collectionLayout.ts',
    );
    const { useUserConfigStore } = await server.ssrLoadModule('/src/stores/UserConfigStore.ts');
    const { useUserAccountStore } = await server.ssrLoadModule('/src/stores/UserAccountStore.ts');
    // SSR must observe each explicitly selected store snapshot rather than its startup snapshot.
    const setAccount = userAccount =>
      Object.assign(useUserAccountStore.getInitialState(), { userAccount });
    const channels = Array.from({ length: 12 }, (_, i) => ({
      channel_id: `channel-${i}`,
      channel_name: `Long channel name ${i} ${'word'.repeat(30)}`,
      channel_thumb_url: `/avatar-${i}.jpg`,
      channel_banner_url: `/banner-${i}.jpg`,
      channel_subs: 1234,
      channel_last_refresh: '2026-10-18T12:00:00Z',
      channel_subscribed: i % 2 === 0,
    }));
    const render = view => {
      const { userConfig } = useUserConfigStore.getState();
      Object.assign(useUserConfigStore.getInitialState(), {
        userConfig: { ...userConfig, view_style_channel: view },
      });
      return renderToStaticMarkup(
        createElement(MemoryRouter, null, createElement(ChannelsList, { channels, refresh() {} })),
      );
    };
    await t.test('table has column headings and one data row per channel', () => {
      const html = render('table');
      assert.match(html, /<table/);
      assert.doesNotMatch(html, /Subscribers/);
      assert.match(html, /<button[^>]*title="Sort by Last refreshed"[^>]*>Last refreshed</);
      assert.equal((html.match(/<tr\b/g) ?? []).length, 13);
    });
    await t.test('every channel shows Follow or Unfollow from its own follow state', () => {
      const mixed = channels.slice(0, 2).map((c, i) => ({ ...c, channel_followed: i === 0 }));
      const { userConfig } = useUserConfigStore.getState();
      Object.assign(useUserConfigStore.getInitialState(), {
        userConfig: { ...userConfig, view_style_channel: 'list' },
      });
      const html = renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(ChannelsList, { channels: mixed, refresh() {} }),
        ),
      );
      assert.match(html, /aria-label="Unfollow Long channel name 0/);
      assert.match(html, /aria-label="Follow Long channel name 1/);
    });
    await t.test('list uses compact semantic rows, not cards', () => {
      const html = render('list');
      assert.match(html, /<ul/);
      assert.equal((html.match(/<li\b/g) ?? []).length, 12);
      assert.doesNotMatch(html, /data-slot="card"|<table/);
    });
    await t.test('grid uses channel artwork in shared media frames, never banners', () => {
      const html = render('grid');
      assert.equal((html.match(/data-slot="card"/g) ?? []).length, 12);
      assert.match(html, /src="\/avatar-0.jpg"/);
      assert.doesNotMatch(html, /banner-\d/);
      assert.match(html, /aspect-video w-full object-cover/);
      assert.match(html, /href="\/channel\/channel-0"/);
      assert.match(html, /2026-10-18/);
      assert.doesNotMatch(html, /Subscribers|1,234/);
    });
    await t.test('Home and Channels share the automatic grid and unclipped card footprint', () => {
      {
        const channelHtml = render('grid');
        const videoHtml = renderToStaticMarkup(
          createElement(
            MemoryRouter,
            null,
            createElement(VideoCollection, {
              videos: previewData().videos,
              view: 'grid',
              refresh() {},
            }),
          ),
        );
        for (const html of [channelHtml, videoHtml]) {
          assert.ok(html.includes(`class="${collectionGrid}"`));
          assert.doesNotMatch(html, /--home-columns/);
          assert.ok(html.includes(collectionCard));
          assert.ok(html.includes(collectionBody));
          assert.match(html, /aspect-video w-full object-cover/);
          assert.doesNotMatch(collectionBody, /overflow-hidden|(?:^| )h-/);
        }
      }
    });
    await t.test('all directory domains render same semantic compact row and media slot', () => {
      const data = previewData();
      const { userConfig } = useUserConfigStore.getInitialState();
      Object.assign(useUserConfigStore.getInitialState(), {
        userConfig: { ...userConfig, view_style_playlist: 'list' },
      });
      const wrap = element => renderToStaticMarkup(createElement(MemoryRouter, null, element));
      const htmls = [
        render('list'),
        wrap(
          createElement(VideoCollection, {
            videos: data.videos,
            view: 'list',
            refresh() {},
          }),
        ),
        wrap(createElement(PlaylistList, { playlists: data.playlists, refresh() {} })),
        wrap(
          createElement(
            Collection,
            { grid: false },
            createElement(DownloadItem, { download: data.queue[0], refresh() {} }),
          ),
        ),
      ];
      for (const html of htmls) {
        assert.match(html, /<ul class="divide-y rounded-xl border"/);
        assert.match(
          html,
          /<li class="flex min-w-0 flex-wrap items-center gap-3 p-2 sm:flex-nowrap"/,
        );
        assert.match(html, /flex h-10 w-16 items-center justify-center/);
        assert.doesNotMatch(html, /data-slot="card"|aspect-video/);
      }
      Object.assign(useUserConfigStore.getInitialState(), {
        userConfig: { ...userConfig, view_style_playlist: 'table' },
      });
      const table = wrap(createElement(PlaylistList, { playlists: data.playlists, refresh() {} }));
      assert.match(table, /<table/);
      assert.equal((table.match(/<tr\b/g) ?? []).length, data.playlists.length + 1);
    });
    await t.test(
      'individual video links remain available without selection for both account types',
      () => {
        const videos = previewData().videos;
        for (const admin of [false, true]) {
          setAccount({ is_staff: admin, can_manage_app: admin });
          for (const view of ['grid', 'list', 'table']) {
            const html = renderToStaticMarkup(
              createElement(
                MemoryRouter,
                null,
                createElement(VideoCollection, { videos, view, refresh() {} }),
              ),
            );
            assert.doesNotMatch(
              html,
              /aria-label="Select"|aria-label="Video selection"|role="checkbox"/,
            );
            for (const video of videos) assert.ok(html.includes('/video/' + video.youtube_id));
          }
        }
      },
    );
    await t.test(
      'regular users get follow controls, admins get follow and subscription controls',
      () => {
        for (const view of ['grid', 'list', 'table']) {
          setAccount({ is_staff: false, is_superuser: false, can_manage_app: false });
          const followHtml = render(view);
          if (view === 'table') {
            assert.equal((followHtml.match(/aria-label="(?:Unfollow|Follow) /g) ?? []).length, 12);
            assert.doesNotMatch(followHtml, /aria-label="(?:Unsubscribe from|Subscribe to) /);
            setAccount({ is_staff: true, can_manage_app: true });
            const table = render(view);
            assert.equal((table.match(/aria-label="(?:Unfollow|Follow) /g) ?? []).length, 12);
            assert.equal(
              (table.match(/aria-label="(?:Unsubscribe from|Subscribe to) /g) ?? []).length,
              12,
            );
            assert.match(table, /aria-haspopup="menu"/);
            assert.equal((table.match(/title="Sort by /g) ?? []).length, 6);
            continue;
          }
          assert.equal((followHtml.match(/<button/g) ?? []).length, 12);
          assert.match(followHtml, />Follow<\/button>/);
          assert.doesNotMatch(followHtml, />(Un)?[Ss]ubscribe</);
          setAccount({ is_staff: true, can_manage_app: true });
          const html = render(view);
          // admins are regular users too: Follow stays beside the subscription control
          assert.equal((html.match(/<button/g) ?? []).length, 24);
          const follows = markup => (markup.match(/>(Un)?[Ff]ollow<\/button>/g) ?? []).length;
          assert.equal(follows(html), follows(followHtml));
          assert.match(html, />Unsubscribe<\/button>/);
          assert.match(
            html,
            /aria-haspopup="menu"[^>]*><svg[^>]*lucide-bell-plus[\s\S]*?<\/svg>Subscribe</,
          );
        }
      },
    );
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

test('channels page persists the Following filter in user config and sends it to the API', async () => {
  const { readFileSync } = await import('node:fs');
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
  const page = read('../src/new/pages/Channels.tsx');
  assert.match(page, /useCollection\(channelSorts, \{\s*kind: 'channels'/);
  assert.match(
    read('../src/new/lib/useCollection.ts'),
    /kind === 'channels' && config.show_followed_only/,
  );
  assert.match(
    read('../src/new/components/CollectionToolbar.tsx'),
    /save\(\{ show_followed_only: checked \}\)/,
  );
  assert.match(
    page,
    /loadChannelList\(\s*page,\s*sorting\.subscribed,\s*sorting\.followed,\s*sorting,\s*sorting\.terms,\s*kind,?\s*\)/,
  );
  assert.match(read('../src/api/loader/loadChannelList.ts'), /append\('followed', 'true'\)/);
});
