import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { previewData } from './fixtures/preview-data.mjs';
test('validated application saves update shared capabilities only on success', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'settings-capabilities-'));
  const original = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  let server;
  try {
    globalThis.window = {
      location: { origin: 'http://localhost', pathname: '/settings/application/' },
    };
    globalThis.document = { cookie: '' };
    server = await createServer({
      root: fileURLToPath(new URL('../', import.meta.url)),
      cacheDir,
      configFile: false,
      server: { middlewareMode: true, hmr: false, ws: false },
    });
    const { saveApplicationSetting } = await server.ssrLoadModule(
      '/src/new/lib/settingsApplication.ts',
    );
    const { useAppSettingsStore } = await server.ssrLoadModule('/src/stores/AppSettingsStore.ts');
    const config = previewData().config;
    config.application.enable_cast = true;
    globalThis.fetch = async () => new Response(JSON.stringify(config), { status: 200 });
    await saveApplicationSetting('application', 'enable_cast', true);
    assert.equal(useAppSettingsStore.getState().appSettingsConfig.application.enable_cast, true);
    const saved = useAppSettingsStore.getState().appSettingsConfig;
    for (const [status, data] of [
      [500, {}],
      [200, {}],
    ]) {
      globalThis.fetch = async () => new Response(JSON.stringify(data), { status });
      await assert.rejects(saveApplicationSetting('application', 'enable_cast', false));
      assert.equal(useAppSettingsStore.getState().appSettingsConfig, saved);
    }
    // Retired snapshot endpoint must never be requested.
    const { loadApplicationSettings, loadApiToken, loadCookieState } = await server.ssrLoadModule(
      '/src/new/lib/settingsApplication.ts',
    );
    const fixture = previewData();
    globalThis.fetch = async url => {
      const path = String(url);
      assert.ok(!path.includes('/snapshot/'));
      const body = path.endsWith('/token/')
        ? { token: 'fixture-token' }
        : path.endsWith('/cookie/')
          ? fixture.cookie
          : fixture.config;
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const loaded = await loadApplicationSettings();
    assert.equal(loaded.snapshots, undefined);
    assert.equal(loaded.token, undefined);
    assert.equal(useAppSettingsStore.getState().appSettingsConfig.application.enable_cast, false);
    assert.equal(await loadApiToken(), 'fixture-token');
    assert.equal((await loadCookieState()).cookie_enabled, false);
    // A later save waits for an earlier one, so an older response never replaces newer values.
    const started = [];
    let finish;
    globalThis.fetch = async (_url, options) => {
      started.push(JSON.parse(options.body));
      const call = started.length;
      if (call === 1) await new Promise(resolve => (finish = resolve));
      const next = previewData().config;
      next.application.enable_cast = call === 2;
      return new Response(JSON.stringify(next), { status: 200 });
    };
    const first = saveApplicationSetting('application', 'enable_cast', false);
    const second = saveApplicationSetting('application', 'enable_cast', true);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(started.length, 1);
    finish();
    await Promise.all([first, second]);
    assert.equal(started.length, 2);
    assert.equal(useAppSettingsStore.getState().appSettingsConfig.application.enable_cast, true);
  } finally {
    // Vite close cancels optimization without waiting for its cache writes.
    const optimizer = server?.environments.client.depsOptimizer;
    await optimizer?.scanProcessing;
    await Promise.all(optimizer?.metadata.depInfoList.map(dep => dep.processing) ?? []);
    await server?.close();
    await rm(cacheDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
