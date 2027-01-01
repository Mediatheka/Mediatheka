import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import test from 'node:test';
import { find, jsxRuntime, loader, mount, text } from './fixtures/interactive.mjs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createServer } from 'vite';

const topics = ['general', 'video', 'audio', 'sources', 'filters', 'system', 'info'];
// Topics only accounts that manage the application may open.
const managed = topics.slice(1, -1);

test('each topic renders one page; navigation and operator topics follow the role', async () => {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    // SSR runs no effects. Seed the asynchronous reads while keeping the real pages and controls.
    plugins: [
      {
        name: 'loaded-settings',
        enforce: 'pre',
        transform(code, id) {
          if (id.endsWith('/useApplicationSettings.ts'))
            return code.replace('loaded ? stored', 'globalThis.settingsLoaded ? stored');
          if (id.endsWith('/CookieSetting.tsx'))
            return code.replace(
              'useState<CookieStateType>()',
              'useState<CookieStateType>({cookie_enabled:false})',
            );
          if (id.endsWith('/useSchedules.ts'))
            return code.replace(
              'useState<Schedules>()',
              "useState<Schedules>({tasks:[],channelChecks:'off',zone:'UTC'})",
            );
          if (id.endsWith('/AudiobookSettings.tsx'))
            return code
              .replace('useState<boolean>()', 'useState<boolean>(globalThis.settingsLoaded)')
              .replace(
                'useState<AudiobookshelfSettings>()',
                'useState<AudiobookshelfSettings>(globalThis.settingsLoaded ? {url:null,api_key_set:false,library_id:null,library_name:null}:undefined)',
              );
        },
      },
    ],
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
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
            createElement(Route, { path: '/settings', element: child }),
            createElement(Route, { path: '/settings/:topic', element: child }),
            createElement(Route, { path: '/settings/filters/ignored', element: child }),
          ),
        ),
      );
    // Navigate performs the transition in an effect. Inspect its destination during SSR.
    function RedirectTarget() {
      const { props } = Settings();
      assert.equal(props.replace, true);
      return props.to.pathname + props.to.search + (props.to.hash ?? '');
    }
    for (const account of [
      { can_manage_app: false, can_administer: false },
      { can_manage_app: true, can_administer: false },
      { can_manage_app: true, can_administer: true },
    ]) {
      Object.assign(useUserAccountStore.getInitialState(), { userAccount: account });
      for (const [old, target] of [
        ['', 'general/'],
        ...(!account.can_manage_app ? [['system/', 'general/']] : []),
        ...[
          'interface',
          'playback',
          'theme',
          'installation-theme-mode',
          'installation-theme-url',
          'paging',
          'page-size',
          'autoplay',
          'theater-mode',
          'playback-speed',
        ].map(id => ['system/#' + id, 'general/#' + id]),
        ['downloads/', 'video/'],
        ['filter/', 'filters/'],
        ['ignored/', 'filters/ignored/'],
        ['system/#system-information', 'info/'],
        ['general/#system-information', 'info/'],
        ['downloads/#schedule-channel_checks', 'sources/#schedule-channel_checks'],
        ['system/#schedule-check_audiobooks', 'audio/#schedule-check_audiobooks'],
        ...['channel_checks', 'update_subscribed', 'download_pending'].map(name => [
          'system/#schedule-' + name,
          'sources/#schedule-' + name,
        ]),
      ]) {
        const query = '?a=1&a=2';
        const withQuery = path => '/settings/' + path.replace(/#|$/, mark => query + mark);
        assert.equal(
          render(withQuery(old), createElement(RedirectTarget)),
          withQuery(target).replace('&', '&amp;'),
        );
      }
      for (const topic of topics) {
        const html = render(`/settings/${topic}/`, createElement(Settings));
        if (managed.includes(topic) && !account.can_manage_app) {
          assert.equal(html, '', topic);
          continue;
        }
        assert.equal((html.match(/<h1\b/g) || []).length, 1);
        assert.equal((html.match(/<title>/g) || []).length, 1);
        assert.doesNotMatch(html, /role="tab/);
        const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
        assert.equal(new Set(ids).size, ids.length);
        if (topic === 'system') {
          for (const id of [
            'schedule-run_backup',
            'schedule-thumbnail_check',
            'schedule-check_reindex',
            'schedule-check_video_availability',
          ])
            assert.equal(render('/settings/system/#' + id, createElement(Settings)), html);
          assert.match(html, />Manual Video Import</);
          assert.match(html, />Rescan Filesystem</);
        }
        if (topic === 'info') {
          assert.ok(html.includes('<title>Mediatheka | Settings: System Information</title>'));
          assert.ok(html.includes('>Settings: System Information</h1>'));
          assert.match(html, /<h2[^>]*>Application<\/h2>/);
          assert.doesNotMatch(html, /<h2[^>]*>System Information<\/h2>/);
        }
        if (topic === 'general' || topic === 'system')
          assert.doesNotMatch(html, /System Information|cover the channels you follow/);
        if (topic === 'general') {
          assert.match(
            html,
            /<h2[^>]*>Account<\/h2>[\s\S]*<button[^>]*type="button"[^>]*>[\s\S]*Sign Out<\/button>/,
          );
          assert.match(html, /<h2[^>]*>Connected Browsers<\/h2>/);
          const theme = html.match(/<select[^>]*id="theme"[^>]*>(.*?)<\/select>/)[1];
          assert.deepEqual(
            [...theme.matchAll(/value="([^"]+)"/g)].map(match => match[1]),
            ['system', 'light', 'dark'],
          );
          assert.match(html, /<label[^>]*for="theme"[^>]*>Appearance<\/label>/);
          if (account.can_administer) {
            assert.match(
              html,
              /Appearance<\/label>[\s\S]*for="installation-theme-mode"[^>]*>Theme<\/label>/,
            );
            assert.match(html, /<option value="default" selected="">Default<\/option>/);
            assert.match(html, /<option value="custom">Custom<\/option>/);
          } else {
            assert.doesNotMatch(html, /installation-theme-mode/);
          }
          assert.doesNotMatch(html, /installation-theme-url/);
        }
        if (!account.can_manage_app) assert.doesNotMatch(html, /Cast|Library|Manual Video Import/);
        if (!account.can_administer)
          assert.doesNotMatch(html, /Database Backups|API Token|YouTube Access/);
      }
      const nav = render(
        account.can_manage_app ? '/settings/filters/ignored/' : '/settings/info/',
        createElement(SettingsNav),
      );
      assert.deepEqual(
        [...nav.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].map(m => m[1]),
        account.can_manage_app
          ? ['General', 'Video', 'Audio', 'Sources', 'Filters', 'System', 'System Information']
          : ['General', 'System Information'],
      );
      if (account.can_manage_app) {
        assert.match(nav, /aria-current="true"[^>]*href="\/settings\/filters\/"/);
        const filters = render('/settings/filters/', createElement(Settings));
        assert.match(filters, /href="\/settings\/filters\/ignored\/"[^>]*>Ignored Videos/);
        const ignored = render('/settings/filters/ignored/', createElement(Settings));
        for (const [page, label] of [
          [filters, 'Title Filter'],
          [ignored, 'Ignored Videos'],
        ]) {
          assert.ok(page.includes('<title>Mediatheka | Settings: ' + label + '</title>'));
          assert.ok(page.includes('>Settings: ' + label + '</h1>'));
        }
        assert.match(ignored, /aria-current="page"[^>]*href="\/settings\/filters\/ignored\/"/);
      }
    }
    const { SubscriptionSettings } = await server.ssrLoadModule(
      '/src/new/components/SubscriptionSettings.tsx',
    );
    const { useAppSettingsStore } = await server.ssrLoadModule('/src/stores/AppSettingsStore.ts');
    const application = useAppSettingsStore.getInitialState().appSettingsConfig.application;
    const url = 'https://tweakcn.com/themes/example-theme';
    application.custom_theme = { url, name: 'Example theme', light: {}, dark: {} };
    const customized = render('/settings/general/', createElement(Settings));
    assert.match(customized, /<option value="custom" selected="">Custom<\/option>/);
    assert.match(customized, /<label[^>]*for="installation-theme-url"[^>]*>Theme URL<\/label>/);
    assert.match(customized, new RegExp(`id="installation-theme-url"[^>]*value="${url}"`));
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { can_manage_app: false, can_administer: false },
    });
    assert.doesNotMatch(
      render('/settings/general/', createElement(Settings)),
      /installation-theme-/,
    );
    delete application.custom_theme;
    const defaults = useAppSettingsStore.getInitialState().appSettingsConfig.subscriptions;
    // Audio owns Podcast Detection in the Podcasts group.
    assert.doesNotMatch(
      renderToStaticMarkup(createElement(SubscriptionSettings, { subscriptions: defaults })),
      /podcast-detection/,
    );
    for (const account of [
      { can_manage_app: true, can_administer: false },
      { can_manage_app: true, can_administer: true },
    ]) {
      Object.assign(useUserAccountStore.getInitialState(), { userAccount: account });
      const html = render('/settings/audio/', createElement(Settings));
      // Before the settings are loaded the row shows that, not a switch that would read as off.
      assert.match(html, /<h2[^>]*>Podcasts<\/h2>[\s\S]*Loading settings…/);
      assert.doesNotMatch(html, /id="podcast-detection"/);
      const headings = [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map(match => match[1]);
      if (account.can_administer) {
        assert.deepEqual(headings, ['Audiobooks', 'Podcasts']);
        assert.match(html, /Loading audiobook settings/);
        const system = render('/settings/system/', createElement(Settings));
        assert.match(
          system,
          /Stored Backups[\s\S]*Show Backups[\s\S]*Restore[\s\S]*How to Restore/,
        );
        assert.doesNotMatch(system, /<details/);
      } else {
        assert.doesNotMatch(html, /audiobook|Audiobook/);
      }
    }
    globalThis.settingsLoaded = true;
    const { useUserConfigStore } = await server.ssrLoadModule('/src/stores/UserConfigStore.ts');
    useUserConfigStore.getInitialState().userConfig.paging = true;
    const controls = {
      general: [
        'Appearance',
        'Theme',
        'Items per Page',
        'Paging',
        'Autoplay',
        'Default Playback Speed',
        'Theater Mode by Default',
        'Current Session',
        'Sign Out',
      ],
      video: [
        'Video Quality',
        'Audio Quality',
        'Codecs',
        'Languages',
        'Source',
        'Index Subtitles',
        'SponsorBlock',
        'Videos to Keep',
        'Videos',
        'Shorts',
        'Live Streams',
        'Default Preset',
      ],
      audio: [
        'Audiobooks',
        'Audiobookshelf URL',
        'API Key',
        'Library',
        'Connection',
        'Check Audiobook Playlists',
        'Podcast Detection',
      ],
      sources: [
        'Channel Checks',
        'Check Subscriptions',
        'Auto Download',
        'Downloading',
        'Download Speed',
        'Pause Between Requests',
        'Restart When Slower Than',
        'YouTube Cookie',
        'PO Token Provider',
      ],
      filters: ['Global Title Filter'],
      system: [
        'Database Backups',
        'Database Backup',
        'Create Backup',
        'Stored Backups',
        'Restore',
        'API Token',
        'Web Addresses',
        'Rescan Filesystem',
        'Manual Video Import',
        'Check Thumbnails',
        'Check Video Availability',
        'Refresh Channels and Playlists',
      ],
    };
    const adminOnly = new Set([
      'Theme',
      'Audiobooks',
      'Audiobookshelf URL',
      'API Key',
      'Library',
      'Connection',
      'Check Audiobook Playlists',
      'YouTube Cookie',
      'PO Token Provider',
      'Database Backups',
      'Database Backup',
      'Create Backup',
      'Stored Backups',
      'Restore',
      'API Token',
      'Web Addresses',
    ]);
    const names = Object.values(controls).flat();
    for (const admin of [false, true]) {
      Object.assign(useUserAccountStore.getInitialState(), {
        userAccount: { can_manage_app: true, can_administer: admin },
      });
      for (const [topic, labels] of Object.entries(controls)) {
        const html = render(`/settings/${topic}/`, createElement(Settings));
        if (topic === 'audio') {
          const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
          assert.ok(ids.includes('podcast-detection'));
          for (const id of ids) {
            const suffix = '?a=1&a=2#' + id;
            assert.equal(
              render('/settings/system/' + suffix, createElement(RedirectTarget)),
              '/settings/audio/' + suffix.replace('&', '&amp;'),
            );
          }
        }
        for (const label of names) {
          // System also has a Library heading. The Audio setting is a labelled control.
          const present =
            label === 'Library'
              ? /<label[^>]*>Library<\/label>/.test(html)
              : html.includes('>' + label + '<') || html.includes('aria-label="' + label + '"');
          assert.equal(
            present,
            labels.includes(label) && (admin || !adminOnly.has(label)),
            `${admin ? 'administrator' : 'manager'} / ${topic} / ${label}`,
          );
        }
      }
    }
    useAppSettingsStore.getInitialState().appSettingsConfig.downloads.format = 'custom-selector';
    assert.match(
      render('/settings/video/', createElement(Settings)),
      />Format<[\s\S]*>Format Sort</,
    );
    const legacy = renderToStaticMarkup(
      createElement(SubscriptionSettings, {
        subscriptions: { ...defaults, default_preset: 'custom' },
      }),
    );
    const presetSelect =
      legacy.match(/<select[^>]*id="default-preset"[\s\S]*?<\/select>/)?.[0] ?? '';
    // The retired custom default (no window, nothing queued) is neither offered nor relabelled
    // as one of the two choices; it stays selected as No default and cannot be picked again.
    assert.doesNotMatch(legacy, /Custom/);
    assert.match(
      presetSelect,
      /<option value="custom" disabled="" selected="">No Default<\/option>/,
    );
    assert.match(presetSelect, /<option value="archive_all">Keep Everything<\/option>/);
    assert.match(presetSelect, /<option value="keep_latest">Keep Latest<\/option>/);
    assert.doesNotMatch(
      renderToStaticMarkup(createElement(SubscriptionSettings, { subscriptions: defaults })),
      /No Default/,
    );
    const { defaultSettingsPath, legacySettingsPath } = await server.ssrLoadModule(
      '/src/new/lib/settingsTopics.ts',
    );
    // General is the first topic and the default page for every account.
    assert.equal(defaultSettingsPath(), '/settings/general/');
    assert.equal(legacySettingsPath('toString'), undefined);
    assert.equal(legacySettingsPath(''), undefined);
    assert.deepEqual(
      ['user', 'application', 'scheduling', 'actions', 'subscriptions', 'library'].map(
        legacySettingsPath,
      ),
      [
        '/settings/general/',
        '/settings/video/',
        '/settings/sources/',
        '/settings/system/',
        '/settings/video/',
        '/settings/system/',
      ],
    );
  } finally {
    delete globalThis.settingsLoaded;
    await server.close();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test('actual router redirects legacy sections, removes product About, keeps channel About', async () => {
  const source = ts.transpileModule(
    readFileSync(new URL('../src/new/main.tsx', import.meta.url), 'utf8'),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    },
  ).outputText;
  const routes = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL('../src/new/routes.ts', import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports: routes },
  );
  let router;
  let location = { pathname: '/settings/', search: '', hash: '#application' };
  const jsx = (type, props) => ({ type, props });
  const context = {
    URL,
    document: { getElementById() {} },
    require: path => {
      if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (path === 'react-dom/client') return { createRoot: () => ({ render() {} }) };
      if (path === 'react-router-dom')
        return {
          createBrowserRouter: value => {
            router = value;
          },
          Navigate: 'Navigate',
          useLocation: () => location,
          useMatch: () => null,
          replace: value => value,
        };
      if (path === 'react') return { useState: initial => [initial, () => {}], useEffect() {} };
      if (path === '../functions/useIsAdmin') return () => true;
      if (path === '../functions/useCanManageApp') return () => true;
      if (path === '../stores/AppSettingsStore') return { useAppSettingsStore: { subscribe() {} } };
      if (path === '../stores/AuthDataStore')
        return {
          useAuthStore: selector =>
            selector({
              auth: { version: '0.5.1' },
            }),
        };
      if (path === './lib/navigation')
        return { activityRedirect: url => '/activity/' + new URL(url).search };
      if (path === './lib/theme') return { readTheme: () => 'system', applyTheme() {} };
      if (path === './routes') return routes;
      if (path === './lib/settingsTopics')
        return { legacySettingsPath: section => `legacy:${section}` };
      return new Proxy({}, { get: () => () => null });
    },
  };
  // This CommonJS harness runs outside Vite, which replaces the development flag at build time.
  const loadApp = dev => {
    runInNewContext(source.replaceAll('import.meta.env.DEV', String(dev)), {
      ...context,
      exports: {},
    });
    return router[0].children.find(route => route.path === '/');
  };
  const dev = loadApp(true);
  const app = loadApp(false);
  for (const path of ['dummy', 'dummy/audiobooks', 'dummy/audiobooks/prototype', 'dummy/headers']) {
    assert.ok(dev.children.some(route => route.path === path));
    assert.ok(!app.children.some(route => route.path === path));
  }
  const shell = app.element.type();
  const nodes = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    nodes.push(node);
    walk(node.props?.children);
  };
  walk(shell);
  assert.ok(!nodes.some(node => node.props?.to === '/dashboard/'));
  assert.ok(
    nodes.some(node => node.props?.to === '/settings/' && node.props.children.includes('Settings')),
  );
  assert.ok(!nodes.some(node => node.props?.to === '/about/'));
  // System Information shows the version in place of the footer.
  assert.ok(!nodes.some(node => node.type === 'footer'));
  // The Videos page lives at /videos/; "/" is the start page and sends its old links on to /videos/.
  assert.ok(
    nodes.some(node => node.props?.to === '/videos/' && node.props.children.includes('Video')),
  );
  const paths = app.children.map(route => route.path);
  const dashboard = app.children.find(route => route.path === 'dashboard');
  location = { pathname: '/dashboard', search: '?a=1&a=2', hash: '' };
  const redirect = dashboard.element.type();
  assert.equal(redirect.type, 'Navigate');
  assert.equal(redirect.props.replace, true);
  assert.equal(redirect.props.to.pathname, '/settings/info/');
  assert.equal(redirect.props.to.search, '?a=1&a=2');
  assert.ok(paths.includes('videos'));
  const index = app.children.find(route => route.index);
  assert.equal(typeof index.loader, 'function');
  assert.ok(paths.includes('settings'));
  assert.ok(paths.includes('settings/:topic'));
  assert.ok(paths.includes('settings/filters/ignored'));
  assert.ok(paths.includes('channel/:channelId/about'));
  assert.ok(paths.includes('channel/:channelId/podcasts'));
  assert.ok(paths.includes('*'));
  assert.ok(!paths.includes('about/'));
  for (const path of ['downloads', 'settings/tasks']) {
    assert.equal(
      await app.children
        .find(route => route.path === path)
        .loader({ request: { url: 'http://localhost/?a=1#old' } }),
      '/activity/?a=1',
    );
  }
  for (const section of [
    'user',
    'application',
    'scheduling',
    'actions',
    'subscriptions',
    'library',
  ]) {
    assert.equal(
      await app.children
        .find(route => route.path === `settings/${section}`)
        .loader({ request: { url: 'http://localhost/?a=1' } }),
      `legacy:${section}?a=1`,
    );
  }
});

test('Sign Out posts only on activation and allows retry after failure', async () => {
  const calls = [];
  const get = loader({
    'functions/APIClient': {
      default: async (url, options) => {
        calls.push([url, options.method]);
        return { status: 500 };
      },
    },
  });
  const { AccountSettings } = get('new/components/AccountSettings.tsx');
  const view = mount(() => jsxRuntime.jsx(AccountSettings, {}));
  const button = () =>
    find(view.render(), node => node.type === 'Button' && text(node).trim() === 'Sign Out')[0];
  assert.equal(button().props.disabled, false);
  assert.deepEqual(calls, []);
  const pending = button().props.onClick();
  assert.equal(button().props.disabled, true);
  await pending;
  assert.deepEqual(calls, [['/api/user/logout/', 'POST']]);
  assert.match(text(view.render()), /Sign-out failed/);
  assert.equal(button().props.disabled, false);
});
