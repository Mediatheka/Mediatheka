import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('API responses reload only when the backend launcher changes', async t => {
  const reload = t.mock.fn();
  globalThis.window = { location: { origin: 'http://localhost', reload } };
  globalThis.document = { cookie: '' };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  t.after(() => server.close());
  const { default: APIClient } = await server.ssrLoadModule('/src/functions/APIClient.ts');

  const first = '82cc7bd8c5874515a216a01580f5ed8c';
  const second = '7673a9cc8b4347099b9040069d724589';
  for (const [header, reloads] of [
    [first, 0], // Initial worker.
    [first, 0], // Another worker on the same launcher.
    [null, 0], // A response without the header doesn't reset the baseline.
    [first, 0], // Replacement worker.
    [second, 1], // New launcher.
    [second, 1], // Another response before navigation completes.
  ]) {
    t.mock.method(globalThis, 'fetch', async () => {
      const headers = header === null ? {} : { 'X-Start-Timestamp': header };
      return new Response(null, { status: 204, headers });
    });
    assert.equal((await APIClient('/api/ping/')).status, 204);
    assert.equal(reload.mock.callCount(), reloads);
  }
});
