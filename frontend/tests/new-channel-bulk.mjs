import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('bulk channel actions state their consequences and use their own routes', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'channel-bulk-'));
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.window = { location: { origin: 'http://localhost' } };
  globalThis.document = { cookie: '' };
  let server;
  try {
    server = await createServer({
      root: fileURLToPath(new URL('../', import.meta.url)),
      cacheDir,
      configFile: false,
      server: { middlewareMode: true, hmr: false, ws: false },
    });
    const { followAllConfirmation, subscribeAllConfirmation } = await server.ssrLoadModule(
      '/src/new/lib/bulkChannels.ts',
    );
    assert.equal(followAllConfirmation(1).title, 'Follow 1 Channel?');
    assert.match(followAllConfirmation(3).description, /Nothing is downloaded/);
    const plain = subscribeAllConfirmation({
      count: 99,
      with_window: 0,
      default_preset: 'keep_latest',
    });
    assert.equal(plain.title, 'Subscribe to 99 Channels?');
    // Subscribe all is an admin action: its confirm is secondary unless checks will delete videos.
    assert.equal(plain.variant, 'secondary');
    assert.doesNotMatch(plain.description, /Keep Everything|delete/);
    const risky = subscribeAllConfirmation({
      count: 2,
      with_window: 1,
      default_preset: 'archive_all',
    });
    assert.match(risky.description, /every regular video of every channel/);
    assert.match(risky.description, /Of these, 1 channel still has Keep Latest set/);
    assert.match(risky.description, /older regular videos or Shorts/);
    assert.equal(risky.variant, 'destructive');
    assert.match(plain.description, /already in the library stay/);
    assert.doesNotMatch(risky.description, /already in the library stay/);

    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push([
        new URL(String(url), 'http://localhost').pathname +
          new URL(String(url), 'http://localhost').search,
        init.method ?? 'GET',
        init.body,
      ]);
      return new Response('{}', { status: 200 });
    };
    const api = await server.ssrLoadModule('/src/api/actions/updateAllChannels.ts');
    const { channelFilters } = await server.ssrLoadModule('/src/api/loader/loadChannelList.ts');
    const filters = channelFilters('series', null, false, 'ard', 'news').toString();
    await api.loadFollowAll(filters);
    await api.followAllChannels(filters);
    await api.loadSubscribeAll();
    await api.subscribeAllChannels();
    assert.deepEqual(
      calls.map(([path, method]) => [path, method]),
      [
        ['/api/channel/follow-all/?kind=series&q=news&source=ard', 'GET'],
        ['/api/channel/follow-all/?kind=series&q=news&source=ard', 'POST'],
        ['/api/channel/subscribe-all/?kind=channel', 'GET'],
        ['/api/channel/subscribe-all/?kind=channel', 'POST'],
      ],
    );
    assert.ok(calls.every(([, , body]) => !body));
    const page = readFileSync(new URL('../src/new/pages/Channels.tsx', import.meta.url), 'utf8');
    // Subscribe all is admin-only, on the right, in the secondary look; Follow all stays for everyone.
    assert.match(page, /\{admin && !series && \([\s\S]*?variant="secondary"[\s\S]*?Subscribe All/);
    assert.ok(
      page.indexOf('Follow All') < page.indexOf('{admin && !series && ('),
      'Follow All comes first',
    );
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    // Vite close cancels optimization without waiting for its cache writes.
    const optimizer = server?.environments.client.depsOptimizer;
    await optimizer?.scanProcessing;
    await Promise.all(optimizer?.metadata.depInfoList.map(dep => dep.processing) ?? []);
    await server?.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});
