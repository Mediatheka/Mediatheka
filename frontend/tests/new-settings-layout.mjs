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

// Tasks moved to the Activity page.
const topics = ['system', 'downloads', 'filter', 'ignored', 'info'];
// Topics only accounts that manage the application may open.
const managed = ['downloads', 'filter', 'ignored'];

test('each topic renders one page; navigation and operator topics follow the role', async () => {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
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
          ),
        ),
      );
    for (const account of [
      { can_manage_app: false, can_administer: false },
      { can_manage_app: true, can_administer: false },
      { can_manage_app: true, can_administer: true },
    ]) {
      Object.assign(useUserAccountStore.getInitialState(), { userAccount: account });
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
          if (account.can_manage_app) {
            assert.match(html, />Manual Import</);
            assert.match(html, />Rescan Filesystem</);
          }
          assert.match(
            html,
            /<h2[^>]*>Account<\/h2>[\s\S]*<button[^>]*type="button"[^>]*>[\s\S]*Sign Out<\/button>/,
          );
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
        if (!account.can_manage_app) assert.doesNotMatch(html, /Cast|Library|Manual Import/);
        if (!account.can_administer)
          assert.doesNotMatch(html, /Database Backups|API Token|YouTube Access/);
      }
      const nav = render('/settings/downloads/', createElement(SettingsNav));
      if (!account.can_manage_app) {
        // Everyone has System and System Information, so the row shows only those two.
        assert.equal((nav.match(/<a /g) || []).length, 2);
        assert.match(nav, /href="\/settings\/info\/"/);
        assert.doesNotMatch(nav, /href="\/settings\/downloads\/"/);
      } else {
        assert.equal((nav.match(/<a /g) || []).length, topics.length);
        assert.equal((nav.match(/aria-current="page"/g) || []).length, 1);
        assert.match(nav, /aria-current="page"[^>]*href="\/settings\/downloads\/"/);
      }
    }
    const { SubscriptionSettings } = await server.ssrLoadModule(
      '/src/new/components/SubscriptionSettings.tsx',
    );
    const { useAppSettingsStore } = await server.ssrLoadModule('/src/stores/AppSettingsStore.ts');
    const application = useAppSettingsStore.getInitialState().appSettingsConfig.application;
    const url = 'https://tweakcn.com/themes/example-theme';
    application.custom_theme = { url, name: 'Example theme', light: {}, dark: {} };
    const customized = render('/settings/system/', createElement(Settings));
    assert.match(customized, /<option value="custom" selected="">Custom<\/option>/);
    assert.match(customized, /<label[^>]*for="installation-theme-url"[^>]*>Theme URL<\/label>/);
    assert.match(customized, new RegExp(`id="installation-theme-url"[^>]*value="${url}"`));
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { can_manage_app: false, can_administer: false },
    });
    assert.doesNotMatch(
      render('/settings/system/', createElement(Settings)),
      /installation-theme-/,
    );
    delete application.custom_theme;
    const defaults = useAppSettingsStore.getInitialState().appSettingsConfig.subscriptions;
    // Podcast detection moved from Downloads to the Podcasts group, first on the System page.
    assert.doesNotMatch(
      renderToStaticMarkup(createElement(SubscriptionSettings, { subscriptions: defaults })),
      /podcast-detection/,
    );
    for (const account of [
      { can_manage_app: true, can_administer: false },
      { can_manage_app: true, can_administer: true },
    ]) {
      Object.assign(useUserAccountStore.getInitialState(), { userAccount: account });
      const html = render('/settings/system/', createElement(Settings));
      // Before the settings are loaded the row shows that, not a switch that would read as off.
      assert.match(html, /<h2[^>]*>Podcasts<\/h2>[\s\S]*Loading settings…/);
      assert.doesNotMatch(html, /id="podcast-detection"/);
      const headings = [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map(match => match[1]);
      assert.equal(headings[0], 'Podcasts');
      if (account.can_administer) {
        // Each feature has its own group at the top; Database Backups close the right column.
        assert.equal(headings[1], 'Audiobooks');
        assert.match(
          html,
          /<h2[^>]*>Podcasts<\/h2>[\s\S]*Loading settings…[\s\S]*<h2[^>]*>Audiobooks<\/h2>[\s\S]*Loading audiobook settings/,
        );
        assert.equal(headings.at(-1), 'Database Backups');
        assert.match(html, /Stored Backups[\s\S]*Show Backups[\s\S]*Restore[\s\S]*How to Restore/);
        assert.doesNotMatch(html, /<details/);
      } else {
        assert.doesNotMatch(html, /audiobook|Audiobook/);
      }
    }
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
    // System is the first topic and the default page for every account.
    assert.equal(defaultSettingsPath(), '/settings/system/');
    assert.equal(legacySettingsPath('toString'), undefined);
    assert.equal(legacySettingsPath(''), undefined);
    assert.deepEqual(
      ['user', 'application', 'scheduling', 'actions', 'subscriptions', 'library'].map(
        legacySettingsPath,
      ),
      [
        '/settings/system/',
        '/settings/downloads/',
        '/settings/downloads/',
        '/settings/system/',
        '/settings/downloads/',
        '/settings/system/',
      ],
    );
  } finally {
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
  const jsx = (type, props) => ({ type, props });
  const context = {
    document: { getElementById() {} },
    require: path => {
      if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (path === 'react-dom/client') return { createRoot: () => ({ render() {} }) };
      if (path === 'react-router-dom')
        return {
          createBrowserRouter: value => {
            router = value;
          },
          useLocation: () => ({ pathname: '/settings/', search: '', hash: '#application' }),
          redirect: value => value,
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
  // The Dashboard moved into Settings as System Information; /dashboard/ only redirects.
  assert.ok(!nodes.some(node => node.props?.to === '/dashboard/'));
  assert.ok(
    nodes.some(node => node.props?.to === '/settings/' && node.props.children.includes('Settings')),
  );
  assert.ok(!nodes.some(node => node.props?.to === '/about/'));
  // The version moved to Settings → System Information; the shell has no footer.
  assert.ok(!nodes.some(node => node.type === 'footer'));
  // The Videos page lives at /videos/; "/" is the start page and sends its old links on to /videos/.
  assert.ok(
    nodes.some(node => node.props?.to === '/videos/' && node.props.children.includes('Video')),
  );
  const paths = app.children.map(route => route.path);
  assert.ok(paths.includes('dashboard'));
  assert.ok(paths.includes('videos'));
  const index = app.children.find(route => route.index);
  assert.equal(typeof index.loader, 'function');
  assert.ok(paths.includes('settings'));
  assert.ok(paths.includes('settings/:topic'));
  assert.ok(paths.includes('channel/:channelId/about'));
  assert.ok(paths.includes('channel/:channelId/podcasts'));
  assert.ok(paths.includes('*'));
  assert.ok(!paths.includes('about/'));
  for (const section of [
    'user',
    'application',
    'scheduling',
    'actions',
    'subscriptions',
    'library',
  ]) {
    assert.equal(
      await app.children.find(route => route.path === `settings/${section}`).loader(),
      `legacy:${section}`,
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
