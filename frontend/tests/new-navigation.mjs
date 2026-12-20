// Run from frontend: node --test tests/new-navigation.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import * as router from 'react-router-dom';

function load(relativePath, imports = {}, globals = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: false,
      },
    }).outputText,
    { ...globals, exports, URL, require: name => imports[name] },
  );
  return exports;
}
const routes = load('../src/new/routes.ts').default;
const { safeReturnTo, loginHref } = load('../src/new/lib/navigation.ts', {
  '../routes': { default: routes },
});
const { settingsTopics } = load('../src/new/lib/settingsTopics.ts', {
  '../routes': { default: routes },
});

test('known routes preserve query and hash', () => {
  for (const path of [
    '/',
    '/video/abc-123?t=12',
    '/channel/UC123/streams/?page=2',
    '/channel/UC123/podcasts/?page=2',
    '/playlist/PL123',
    '/settings/user/',
    '/settings/filters/ignored/',
    '/search/?query=cats#results',
    '/audiobooks/',
    '/series/',
    '/films/',
    '/series/ard.show/configuration/',
    '/channel/zdf.show',
    '/video/ard.film',
  ]) {
    assert.equal(safeReturnTo(path), path);
    assert.equal(new URL(loginHref(path), 'https://local.test').searchParams.get('next'), path);
  }
  assert.equal(routes.Video('a/b?c'), '/video/a%2Fb%3Fc');
  assert.equal(routes.VideoAtTimestamp('a', '1&x=2'), '/video/a/?t=1%26x%3D2');
  assert.equal(routes.ChannelPodcasts('a/b'), '/channel/a%2Fb/podcasts/');
  assert.equal(routes.Dashboard, '/dashboard/');
  assert.equal(routes.Settings, '/settings/');
  assert.equal(safeReturnTo('/dashboard/'), '/dashboard/');
  for (const section of ['user', 'application', 'scheduling', 'actions']) {
    const path = `/settings/?tab=advanced#${section}`;
    assert.equal(safeReturnTo(path), path);
  }
  assert.equal(routes.SettingsTopic('general'), '/settings/general/');
  for (const section of [
    'subscriptions',
    'downloads',
    'library',
    'system',
    'user',
    'application',
    'scheduling',
    'actions',
  ]) {
    const path = `/settings/${section}/?tab=advanced#legacy`;
    assert.equal(safeReturnTo(path), path);
  }
  // Every settings topic survives sign-in: the Tasks page once returned to Home.
  for (const { slug } of settingsTopics) {
    const path = routes.SettingsTopic(slug);
    assert.equal(safeReturnTo(path), path);
  }
  assert.equal(safeReturnTo(routes.ChannelConfiguration('UC123')), '/channel/UC123/configuration/');
  // The channel filter keeps its old address; the ignored videos have their own.
  assert.equal(safeReturnTo(routes.ChannelFilter('UC123')), '/channel/UC123/filter/');
  assert.equal(safeReturnTo(routes.ChannelIgnored('UC123')), '/channel/UC123/ignored/');
  assert.equal(safeReturnTo('/about/'), '/');
  assert.equal(safeReturnTo('/channel/UC123/about/'), '/channel/UC123/about/');
});

test('return rejects external URLs, unknown routes, traversal and encoded separators', () => {
  for (const path of [
    null,
    '',
    '//evil.test/',
    'https://evil.test/',
    '/login/',
    '/old/',
    '/old/video/abc',
    '/unknown/',
    '/channel/a/unknown/',
    '/playlist/a/about/',
    '/video/a/b',
    '/video/a%2fb',
    '/video/a%5cb',
    '/video/%252f',
    '/video/../search/',
    '/../search/',
    '/video/a\\b',
    '/video/a\n',
    '//search/',
  ]) {
    assert.equal(safeReturnTo(path), '/', String(path));
  }
});

test('API 401 redirects safely without logout; 403 preserves session', async () => {
  const require = createRequire(import.meta.url);
  const source = ts.transpileModule(
    readFileSync(new URL('../src/functions/APIClient.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: false } },
  ).outputText;
  for (const [path, status] of [
    ['/video/abc', 401],
    ['/video/abc', 403],
  ]) {
    let logoutCalls = 0;
    let assigned;
    const exports = {};
    const location = {
      pathname: path,
      search: '?t=12',
      assign: value => {
        assigned = value;
      },
    };
    const imports = {
      '../configuration/defaultHeaders': { default: {} },
      '../configuration/getApiUrl': { default: () => '' },
      '../configuration/getFetchCredentials': { default: () => 'same-origin' },
      '../api/actions/logOut': {
        default: () => {
          logoutCalls++;
        },
      },
      './getCookie': { default: () => '' },
      '../stores/BackendStore': { useBackendStore: { getState: () => ({}) } },
      '../new/lib/navigation': { loginHref },
    };
    runInNewContext(source, {
      exports,
      window: { location },
      fetch: async () => ({ status, headers: { get: () => null } }),
      require: name => imports[name] || require(name),
    });
    if (status === 403) {
      const response = await exports.default('/api/test/');
      assert.equal(response.status, 403);
      assert.equal(assigned, undefined);
    } else await assert.rejects(exports.default('/api/test/'));
    assert.equal(logoutCalls, 0);
    if (status === 401) assert.equal(assigned, '/login/?next=%2Fvideo%2Fabc%3Ft%3D12');
  }
});

test('old Videos page links on "/" keep their query on /videos/', () => {
  const { indexRedirect } = load('../src/new/lib/navigation.ts', {
    '../routes': { default: routes },
    'react-router-dom': { replace: to => ({ replace: to }) },
  });
  assert.equal(indexRedirect('https://local.test/'), null);
  assert.deepEqual(
    { ...indexRedirect('https://local.test/?videoId=abc&t=5') },
    { replace: '/videos/?videoId=abc&t=5' },
  );
  assert.deepEqual(
    { ...indexRedirect('https://local.test/?page=3#top') },
    { replace: '/videos/?page=3#top' },
  );
});

test('Router links reveal the current tab on mount, tab changes and font readiness', async t => {
  const fonts = Promise.withResolvers();
  const doc = {
    fonts: { ready: fonts.promise },
    addEventListener() {},
    createElement: name => new Element(name),
  };
  const require = createRequire(import.meta.url);
  const { SectionNav } = load('../src/new/components/SettingsNav.tsx', {
    'react/jsx-runtime': require('react/jsx-runtime'),
    'react-router-dom': router,
    '../lib/revealCurrentTab': load(
      '../src/new/lib/revealCurrentTab.ts',
      { react: React },
      { document: doc },
    ),
  });

  // React DOM owns reconciliation, Link refs and effects. Supply only the host nodes and layout.
  let width = 100;
  class Element extends EventTarget {
    nodeType = 1;
    ownerDocument = doc;
    children = [];
    scrollLeft = 0;
    constructor(name) {
      super();
      this.tagName = name.toUpperCase();
    }
    setAttribute(name, value) {
      this[name] = value;
    }
    removeAttribute(name) {
      delete this[name];
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
    }
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1);
    }
    getBoundingClientRect() {
      if (this.tagName !== 'A') return { left: 12, right: 378 };
      const left = (this.href === '/last/' ? 281 : 12) - this.parentElement.scrollLeft;
      return { left, right: left + width };
    }
    scrollBy({ left, behavior }) {
      assert.equal(behavior, 'instant');
      this.scrollLeft = Math.max(0, this.scrollLeft + left);
    }
  }
  const host = new Element('div');
  let root = createRoot(host);
  globalThis.window = { HTMLIFrameElement: class {} };
  t.after(async () => {
    await new Promise(resolve => setImmediate(resolve));
    delete globalThis.window;
  });
  const links = ['first', 'last'].map(label => ({ label, href: '/' + label + '/' }));
  const render = path =>
    flushSync(() =>
      root.render(
        React.createElement(
          router.MemoryRouter,
          null,
          React.createElement(
            router.Routes,
            { location: path },
            React.createElement(router.Route, {
              path: '*',
              element: React.createElement(SectionNav, { links, label: 'Topics' }),
            }),
          ),
        ),
      ),
    );
  render('/first/');
  const row = host.children[0].children[0];
  render('/last/');
  assert.equal(row.scrollLeft, 3);

  width = 110;
  fonts.resolve();
  await fonts.promise;
  assert.equal(row.scrollLeft, 13);

  row.scrollLeft = 0;
  render('/last/?other=1');
  await Promise.resolve();
  assert.equal(row.scrollLeft, 0);
  row.scrollLeft = 10.5;
  render('/first/');
  assert.equal(row.scrollLeft, 0);
  root.unmount();

  const pending = Promise.withResolvers();
  doc.fonts.ready = pending.promise;
  root = createRoot(host);
  render('/last/');
  const detached = host.children[0].children[0];
  assert.equal(detached.scrollLeft, 13);
  root.unmount();
  width = 120;
  pending.resolve();
  await pending.promise;
  assert.equal(detached.scrollLeft, 13);
});
