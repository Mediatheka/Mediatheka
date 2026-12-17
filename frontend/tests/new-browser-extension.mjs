import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { createServer } from 'vite';

// The header LED talks to the browser extension only through <meta name="mediatheka-extension">.

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
function loadLib(globals = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(read('../src/new/lib/browserExtension.ts'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports, URL, Event, ...globals },
  );
  return exports;
}
const lib = loadLib();
const run = (...events) => {
  let state = lib.initialExtensionState;
  for (const event of events) state = lib.extensionReducer(state, event);
  return lib.extensionView(state);
};
const status = value => ({ type: 'status', value });

test('the view follows the extension status and bounds every wait', () => {
  assert.equal(run(), 'checking');
  assert.equal(run({ type: 'checkTimeout' }), 'missing');
  // A late content script still recovers the LED after the check gave up.
  assert.equal(run({ type: 'checkTimeout' }, status('available')), 'available');
  assert.equal(run(status('available'), { type: 'checkTimeout' }), 'available');
  assert.equal(run(status('connected')), 'connected');
  assert.equal(run(status('error')), 'error');
  // Unknown values or a removed attribute are not trusted as a status.
  assert.equal(run(status('connected'), status('hacked'), { type: 'checkTimeout' }), 'missing');
  assert.equal(run(status('connected'), status(null)), 'checking');
  // Rechecking from "missing" waits again before giving up.
  assert.equal(run({ type: 'checkTimeout' }, { type: 'check' }), 'checking');
  // A recheck keeps the LED until it times out; only a fresh answer keeps it past the timeout.
  const recheck = { type: 'check' };
  const expire = { type: 'checkTimeout' };
  assert.equal(run(status('connected'), recheck), 'connected');
  assert.equal(run(status('connected'), recheck, expire), 'missing');
  assert.equal(run(status('connected'), recheck, status('connected'), expire), 'connected');
  assert.equal(run(status('connected'), recheck, expire, status('connected')), 'connected');

  const connect = { type: 'connect' };
  assert.equal(run(status('available'), connect), 'pending');
  assert.equal(run(status('available'), connect, status('connecting')), 'connecting');
  assert.equal(
    run(status('available'), connect, status('connecting'), status('connected')),
    'connected',
  );
  assert.equal(run(status('available'), connect, status('error')), 'error');
  // The user declined the extension's confirmation.
  assert.equal(run(status('available'), connect, status('available')), 'cancelled');
  const check = { type: 'check' };
  const late = { type: 'connectTimeout' };
  assert.equal(run(status('connecting'), late), 'timeout');
  assert.equal(
    run(connect, status('connecting'), late, check, status('connecting'), late),
    'timeout',
  );
  assert.equal(run(status('available'), connect, status('available'), check), 'available');
  assert.equal(run(status('available'), connect, late), 'timeout');
  assert.equal(run(status('available'), connect, status('connected'), late), 'connected');
  // An available extension never connects without an explicit request.
  assert.equal(run(status('available'), { type: 'connectTimeout' }), 'available');
  // A pending connect is bounded by its own timeout, not by an earlier check's.
  assert.equal(run(status('available'), check, connect, expire), 'pending');
});

test('setup instructions match the current desktop browser', () => {
  const firefox = 'Mozilla/5.0 (Macintosh; rv:133.0) Gecko/20100101 Firefox/133.0';
  const edge = 'Mozilla/5.0 AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
  const chrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0';
  const android = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile';
  const safari =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';
  const iphone =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
  assert.match(lib.extensionSetup(firefox).instructions, /signed XPI/);
  assert.match(lib.extensionSetup(chrome).instructions, /Load unpacked/);
  assert.equal(lib.extensionSetup(edge).browser, 'Chrome');
  assert.equal(lib.extensionSetup(android), undefined);
  assert.match(lib.extensionSetup(safari).instructions, /Safari settings/);
  assert.equal(lib.extensionSetup(iphone), undefined);
  assert.equal(lib.extensionSetup('Safari/605.1.15'), undefined);
  assert.equal(lib.serverUrl('/', 'https://media.example.com'), 'https://media.example.com/');
});

test('the meta element carries the base path, the requests and the answers', () => {
  const head = { children: [], append: element => head.children.push(element) };
  let observer;
  const sent = [];
  const meta = {
    attributes: new Map(),
    getAttribute: name => meta.attributes.get(name) ?? null,
    setAttribute(name, value) {
      meta.attributes.set(name, value);
      if (observer?.filter.includes(name)) observer.callback([]);
    },
    dispatchEvent: event => sent.push(event.type),
    remove: () => head.children.splice(head.children.indexOf(meta), 1),
  };
  class MutationObserver {
    constructor(callback) {
      this.callback = callback;
    }
    observe(target, options) {
      assert.equal(target, meta);
      observer = { callback: this.callback, filter: options.attributeFilter };
    }
    disconnect() {
      observer = undefined;
    }
  }
  const { mountExtensionMeta } = loadLib({
    MutationObserver,
    document: { head, createElement: tag => (assert.equal(tag, 'meta'), meta) },
  });
  const answers = [];
  const mounted = mountExtensionMeta('/', value => answers.push(value));
  assert.deepEqual(head.children, [meta]);
  assert.equal(meta.name, 'mediatheka-extension');
  assert.equal(meta.content, '/');
  mounted.send('check');
  mounted.send('connect');
  assert.deepEqual(sent, ['mediatheka:check', 'mediatheka:connect']);
  meta.setAttribute('data-status', 'connected');
  meta.setAttribute('class', 'ignored');
  assert.deepEqual(answers, ['connected']);
  mounted.remove();
  assert.deepEqual(head.children, []);
  meta.setAttribute('data-status', 'available');
  assert.deepEqual(answers, ['connected']);
});

test('the header LED and its popover name the state and offer one action', async () => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const { ExtensionIndicator, ExtensionPanel } = await server.ssrLoadModule(
      '/src/new/components/ExtensionIndicator.tsx',
    );
    // Focus moves to the status line only when the focused action left the panel.
    const button = {};
    const body = {};
    let focused = 0;
    const statusLine = {
      parentElement: { contains: node => node === button },
      focus: () => focused++,
    };
    lib.recoverFocus(statusLine, button);
    assert.equal(focused, 0);
    lib.recoverFocus(statusLine, body);
    lib.recoverFocus(statusLine, null);
    assert.equal(focused, 2);
    lib.recoverFocus(null, body);
    const trigger = renderToStaticMarkup(createElement(ExtensionIndicator));
    assert.match(trigger, /aria-label="Browser extension: checking"/);
    assert.match(trigger, /aria-haspopup="dialog"/);
    assert.match(trigger, /data-led="checking"/);

    const panel = (view, userAgent = 'Firefox/133.0') =>
      renderToStaticMarkup(
        createElement(ExtensionPanel, {
          view,
          server: 'https://media.example.com/',
          userAgent,
          onCheck: () => {},
          onConnect: () => {},
        }),
      );
    const missing = panel('missing');
    assert.match(missing, /role="status"[^>]*>The Mediatheka extension did not answer/);
    const releases = 'https://github.com/Mediatheka/mediatheka-browser-extensions/releases';
    for (const html of [
      missing,
      panel('missing', 'Chrome/131.0'),
      panel('missing', 'Android Mobile Firefox/142.0'),
    ]) {
      assert.ok(html.includes('href="' + releases + '"'));
      assert.match(html, /rel="noreferrer"/);
    }
    assert.match(missing, /Set up Mediatheka for (<!-- -->)?Firefox/);
    assert.match(missing, /browser toolbar.*Connect or Retry/s);
    assert.match(missing, /Check again/);
    assert.doesNotMatch(missing, /Connect extension/);
    assert.match(panel('missing', 'Safari/605.1.15'), /desktop browser/);
    assert.doesNotMatch(panel('missing', 'Safari/605.1.15'), /href=/);
    const macSafari = panel('missing', 'Mozilla/5.0 (Macintosh) Version/18.2 Safari/605.1.15');
    assert.match(macSafari, /Set up Mediatheka for (<!-- -->)?Safari/);
    assert.match(macSafari, /Safari settings/);
    assert.match(macSafari, /#chrome-and-safari-development-builds/);
    assert.ok(!macSafari.includes(releases));
    const available = panel('available');
    assert.match(available, />Connect extension</);
    assert.match(available, /active server for YouTube/);
    assert.match(
      available,
      /confirm(<!-- -->)? <span[^>]*>https:\/\/media\.example\.com\/<\/span>/,
    );
    assert.doesNotMatch(available, /href=/);
    assert.match(panel('pending'), /aria-disabled="true"[^>]*>.*Waiting for confirmation…/);
    for (const view of ['error', 'timeout', 'cancelled'])
      assert.match(panel(view), />Try again</, view);
    // Lost site access fails every retry, so failures also point to the toolbar recovery.
    const toolbar =
      /If site access changed, open Mediatheka in the browser toolbar and choose Connect or\s+Retry\./;
    for (const view of ['error', 'timeout']) assert.match(panel(view), toolbar, view);
    for (const view of ['available', 'cancelled', 'pending', 'connected'])
      assert.doesNotMatch(panel(view), toolbar, view);
    assert.match(panel('error'), /class="text-sm text-destructive"/);
    const connected = panel('connected');
    assert.match(connected, /Connected to this server\./);
    assert.doesNotMatch(connected, /<button/);
  } finally {
    await server.close();
  }
});

test('the LED sits in the signed-in header and leaves when sign-out starts', () => {
  const main = read('../src/new/main.tsx');
  assert.match(main, /\{!loggingOut && <ExtensionIndicator \/>\}/);
  assert.doesNotMatch(read('../src/new/pages/Login.tsx'), /ExtensionIndicator/);
});
