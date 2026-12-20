import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter, MemoryRouter, useRoutes } from 'react-router-dom';
import { createServer } from 'vite';
import { previewData } from './fixtures/preview-data.mjs';
import { ardShow, ardBroadcaster, ardFilm, ardEpisode } from './fixtures/ard-data.mjs';

test('owner routes and primary navigation', async t => {
  // SSR runs no effects. Supply the two settled loader results and record Navigate's
  // destination at render time, before a redirect can mask the first page's content.
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    plugins: [
      {
        name: 'owner-route-fixtures',
        enforce: 'pre',
        transform(code, id) {
          if (id.endsWith('/new/main.tsx')) {
            return code
              .split('createRoot(document')[0]
              .replace('applyTheme(readTheme());', '')
              .replace('const router = createBrowserRouter(', 'export const routes = (');
          }
          if (id.endsWith('/new/lib/usePagedList.ts')) {
            return code
              .replace(
                'const pages = current ? state.pages : [];',
                'const pages = globalThis.videoPage ?? (current ? state.pages : []);',
              )
              .replace(
                'const loading = enabled',
                'const loading = !globalThis.videoPage && enabled',
              );
          }
          if (id.endsWith('/new/pages/Channel.tsx')) {
            return (
              code
                .replace(
                  /(const \[channelResult, setChannelResult\] = useState<[^>]+>\()\)/,
                  '$1{ id: channelId, data: globalThis.owner })',
                )
                .replace(
                  /(const \[nav, setNav\] = useState<[^;]+;[^}]+}>\()\)/,
                  '$1{ id: channelId, data: { has_playlists: true } })',
                )
                .replace('  Navigate,', '') +
              '\nfunction Navigate({to, replace}) { return <output data-redirect={to} data-replace={String(replace)} />; }'
            );
          }
        },
      },
    ],
  });
  t.after(async () => {
    await server.close();
    delete globalThis.owner;
    delete globalThis.window;
    delete globalThis.document;
  });
  globalThis.window = { location: { origin: 'http://localhost' } };
  globalThis.document = { cookie: '' };
  const { routes } = await server.ssrLoadModule('/src/new/main.tsx');
  const { safeReturnTo } = await server.ssrLoadModule('/src/new/lib/navigation.ts');
  function Routes() {
    return useRoutes(routes);
  }
  function render(path, owner) {
    globalThis.owner = owner;
    return renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: [path] }, createElement(Routes)),
    );
  }
  const { useAudiobooksFeature } = await server.ssrLoadModule('/src/new/lib/audiobooks.ts');
  Object.assign(useAudiobooksFeature.getInitialState(), { enabled: true });
  const { useUserAccountStore } = await server.ssrLoadModule('/src/stores/UserAccountStore.ts');
  Object.assign(useUserAccountStore.getInitialState(), {
    userAccount: { can_manage_app: true, can_administer: true },
  });
  await t.test(
    'old addresses replace the current entry and Back returns to the preceding page',
    async () => {
      const children = routes[0].children.find(route => route.path === '/').children;
      for (const [from, to] of [
        ['/downloads/', '/activity/'],
        ['/settings/tasks/', '/activity/'],
        ['/settings/user/', '/settings/general/'],
        ['/', '/videos/'],
      ]) {
        const router = createMemoryRouter(children, { initialEntries: ['/films/', '/series/'] });
        try {
          await router.navigate(from + '?page=2');
          assert.equal(router.state.location.pathname, to);
          assert.equal(router.state.location.search, '?page=2');
          assert.equal(router.state.historyAction, 'REPLACE');
          await router.navigate(-1);
          assert.equal(router.state.location.pathname, '/films/');
        } finally {
          router.dispose();
        }
      }
    },
  );
  await t.test('Skip to Content bypasses the video tabs even while the video loads', t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => null },
    });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
      else delete globalThis.localStorage;
    });
    const html = render('/video/local-video');
    assert.equal(html.match(/<main\b/g)?.length, 1);
    assert.match(
      html,
      /href="#main".*<nav aria-label="Video".*<\/nav><main id="main".*Loading video…/s,
    );
  });
  await t.test('header keeps Search beside the sections and Add Media last', () => {
    const headerAt = path => render(path).match(/<header\b[\s\S]*?<\/header>/)[0];
    const header = headerAt('/videos/');
    assert.doesNotMatch(header, /Sign Out|Theme|Appearance|href="\/activity\//i);
    const main = header.match(/<nav aria-label="Main".*?<\/nav>/s)[0];
    assert.match(main, /md:flex.*>Video<.*>Audio<.*>Playlists<\/a><\/nav>/s);
    assert.doesNotMatch(main, /Settings|Activity/);
    assert.match(
      header,
      /<\/nav>.*aria-label="Search".*aria-label="Browser Extension:.*aria-label="Activity:.*aria-label="Settings".*data-variant="default".*Add Media/s,
    );
    const cog = path => headerAt(path).match(/<a [^>]*aria-label="Settings"[^>]*>.*?<\/a>/s)[0];
    assert.match(cog('/videos/'), /title="Settings"[^>]*><svg.*<\/svg><\/a>/s);
    assert.doesNotMatch(cog('/videos/'), /aria-current/);
    for (const path of ['/settings/', '/settings/audio/', '/settings/filters/ignored/'])
      assert.match(cog(path), /aria-current="true"/);
    assert.match(
      headerAt('/activity/'),
      /<button [^>]*aria-current="page"[^>]*aria-label="Activity:/,
    );
  });
  await t.test('both sections link every tab and mark only the current address', () => {
    for (const [section, tabs] of Object.entries({
      Video: {
        '/videos/': 'Library',
        '/channel/': 'Channels',
        '/series/': 'Series',
        '/films/': 'Films',
      },
      Audio: {
        '/audiobooks/library/': 'Library',
        '/audiobooks/': 'Audiobooks',
        '/audiobooks/podcasts/': 'Podcasts',
      },
    })) {
      for (const [path, label] of Object.entries(tabs)) {
        const html = render(path);
        assert.equal(safeReturnTo(path), path);
        const nav = name =>
          html.match(new RegExp('<nav aria-label="' + name + '"[^>]*>(.*?)</nav>', 's'))?.[1];
        const active = name =>
          nav(name).match(/<a [^>]*aria-current="(?:page|true)"[^>]*>(.*?)<\/a>/gs);
        assert.equal(active('Main').length, 1);
        assert.ok(
          active('Main')[0].includes(
            'aria-current="' + (label === 'Library' ? 'page' : 'true') + '"',
          ),
        );
        assert.ok(active('Main')[0].endsWith(section + '</a>'));
        assert.ok(nav('Main').includes('href="' + Object.keys(tabs)[0] + '"'));
        assert.doesNotMatch(nav('Main'), />(Videos|Channels|Films|Series|Audiobooks)<\/a>/);
        assert.equal(active(section).length, 1);
        assert.ok(active(section)[0].endsWith(label + '</a>'));
        for (const href of Object.keys(tabs))
          assert.ok(nav(section).includes('href="' + href + '"'));
        assert.doesNotMatch(html, /Continue Watching/i);
        assert.equal((html.match(/Add Media/g) ?? []).length, 1);
        if (section === 'Video' || label !== 'Podcasts')
          assert.ok(
            html.includes('>' + (label === 'Library' ? section + ' Library' : label) + '</h1>'),
            path,
          );
        assert.doesNotMatch(
          html,
          />(Add to Queue|Add Audiobook|Add Channels|Add Playlists)<|Continue Listening/i,
        );
        if (label === 'Podcasts') assert.match(html, /Podcasts are not available yet/);
        else if (section === 'Audio') assert.match(html, /Loading audiobooks/);
      }
    }
  });
  await t.test('Video tabs contain channel and series pages and stay neutral on playlists', () => {
    const channel = previewData().channel;
    const show = ardShow();
    for (const [path, owner, parent] of [
      ['/channel/' + channel.channel_id, channel, 'Channels'],
      ['/channel/' + channel.channel_id + '/about/', channel, 'Channels'],
      ['/series/' + show.channel_id, show, 'Series'],
      ['/series/' + show.channel_id + '/about/', show, 'Series'],
      ['/playlist/'],
      ['/playlist/abc'],
    ]) {
      const html = render(path, owner);
      const rows = [...html.matchAll(/<nav aria-label="Video"[^>]*>(.*?)<\/nav>/gs)];
      assert.equal(rows.length, 1, path);
      const row = rows[0][1];
      assert.match(row, />Library<.*>Channels<.*>Series<.*>Films</s);
      const marked = [...row.matchAll(/aria-current="([^"]+)"[^>]*>([^<]+)/g)];
      assert.deepEqual(
        marked.map(([, value, label]) => [value, label]),
        parent ? [['true', parent]] : [],
        path,
      );
      if (parent) {
        const label = parent === 'Series' ? 'Series Sections' : 'Channel Sections';
        const local = html.match(new RegExp('<nav aria-label="' + label + '"[^>]*>.*?</nav>', 's'));
        assert.ok(local && local.index > rows[0].index, path);
        assert.match(local[0], /overflow-x-auto/);
        const current = local[0].match(/<a [^>]*aria-current="page"[^>]*>/g) ?? [];
        assert.equal(current.length, 1, path);
        assert.match(current[0], /border-b-2/);
        assert.ok(current[0].includes('aria-[current=page]:border-primary'));
        assert.doesNotMatch(current[0], /rounded-|bg-muted/);
      }
    }
  });
  await t.test('mixed Library cards keep direct addresses', async () => {
    const videos = [previewData().videos[0], ardEpisode(), ardFilm()];
    const path = '/videos/?view=grid&query=example';
    globalThis.videoPage = [{ items: videos }];
    const html = render(path);
    delete globalThis.videoPage;
    assert.ok(html.includes('href="/series/' + videos[1].channel.channel_id + '"'));
    for (const video of videos) assert.ok(html.includes('href="/video/' + video.youtube_id + '"'));
  });
  await t.test('feature and permissions gate audio content and the single header action', () => {
    const feature = useAudiobooksFeature.getInitialState();
    const account = useUserAccountStore.getInitialState().userAccount;
    for (const path of [
      '/activity/',
      '/playlist/',
      '/channel/',
      '/audiobooks/',
      '/audiobooks/library/',
      '/audiobooks/podcasts/',
    ]) {
      assert.doesNotMatch(
        render(path),
        />(Add to Queue|Add Audiobook|Add Channels|Add Playlists)</i,
      );
      Object.assign(account, { can_manage_app: false, can_administer: false });
      assert.doesNotMatch(render(path), /Add Media/);
      Object.assign(account, { can_manage_app: true, can_administer: true });
      feature.enabled = undefined;
      assert.match(render(path), /Add Media/);
      feature.enabled = false;
      const html = render(path);
      assert.match(html, /Add Media/);
      assert.doesNotMatch(html, /aria-label="Audio"|Podcasts are not available/);
      if (path.startsWith('/audiobooks')) assert.match(html, /Audiobooks are turned off/);
      feature.enabled = true;
    }
  });
  const show = ardShow();
  const series = '/series/' + show.channel_id;
  for (const [owner, target] of [
    [show, series],
    [ardBroadcaster(), '/films/'],
  ]) {
    await t.test('redirects ' + owner.kind + ' before rendering the channel', () => {
      const html = render('/channel/' + owner.channel_id, owner);
      assert.equal(
        html.match(/<main[^>]*>(.*?)<\/main>/s)?.[1],
        `<output data-redirect="${target}" data-replace="true"></output>`,
      );
      assert.ok(!html.includes(owner.channel_name));
    });
  }
  await t.test('renders episodes with Video active without redirecting', () => {
    const html = render(series, show);
    assert.doesNotMatch(html, /data-redirect/);
    assert.ok(html.includes(show.channel_name));
    assert.match(html, /aria-label="Series Sections"/);
    assert.match(html, />Episodes<\/a>/);
    assert.match(html, /<a [^>]*aria-current="true"[^>]*href="\/videos\/"[^>]*>.*?Video<\/a>/s);
  });
  await t.test('a YouTube series links to the current, returnable Playlists tab', () => {
    const owner = ardShow({ source: undefined, channel_id: 'UC' + 'a'.repeat(22) });
    const path = '/series/' + owner.channel_id;
    const link = render(path, owner).match(/<a [^>]*href="([^"]+)"[^>]*>Playlists<\/a>/)?.[1];
    assert.equal(link, path + '/playlist/');
    assert.equal(safeReturnTo(link), link);
    const html = render(link, owner);
    assert.match(html, /<a [^>]*aria-current="page"[^>]*>Playlists<\/a>/);
    assert.doesNotMatch(html, /Search Episodes/);
  });
});
