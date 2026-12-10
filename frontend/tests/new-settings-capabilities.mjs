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
    config.downloads.subtitle_index = true;
    globalThis.fetch = async () => new Response(JSON.stringify(config), { status: 200 });
    await saveApplicationSetting('downloads', 'subtitle_index', true);
    assert.equal(useAppSettingsStore.getState().appSettingsConfig.downloads.subtitle_index, true);
    const saved = useAppSettingsStore.getState().appSettingsConfig;
    for (const [status, data] of [
      [500, {}],
      [200, {}],
    ]) {
      globalThis.fetch = async () => new Response(JSON.stringify(data), { status });
      await assert.rejects(saveApplicationSetting('downloads', 'subtitle_index', false));
      assert.equal(useAppSettingsStore.getState().appSettingsConfig, saved);
    }
    const { loadApplicationSettings, loadApiToken, loadCookieState } = await server.ssrLoadModule(
      '/src/new/lib/settingsApplication.ts',
    );
    const fixture = previewData();
    globalThis.fetch = async url => {
      const path = String(url);
      const body = path.endsWith('/token/')
        ? { token: 'fixture-token' }
        : path.endsWith('/cookie/')
          ? fixture.cookie
          : fixture.config;
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const loaded = await loadApplicationSettings();
    assert.equal(loaded.token, undefined);
    assert.deepEqual(useAppSettingsStore.getState().appSettingsConfig, fixture.config);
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
      next.downloads.subtitle_index = call === 2;
      return new Response(JSON.stringify(next), { status: 200 });
    };
    const first = saveApplicationSetting('downloads', 'subtitle_index', false);
    const second = saveApplicationSetting('downloads', 'subtitle_index', true);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(started.length, 1);
    finish();
    await Promise.all([first, second]);
    assert.equal(started.length, 2);
    assert.equal(useAppSettingsStore.getState().appSettingsConfig.downloads.subtitle_index, true);

    const url = 'https://tweakcn.com/themes/example-theme';
    const customTheme = {
      url,
      name: 'Example theme',
      light: { background: '#fff' },
      dark: { background: '#222' },
    };
    const getApplication = () => useAppSettingsStore.getState().appSettingsConfig.application;
    globalThis.fetch = async (_url, options) => {
      const { theme_url } = JSON.parse(options.body).application;
      const config = previewData().config;
      if (theme_url === url) config.application.custom_theme = customTheme;
      else if (theme_url !== null)
        return Response.json({ error: 'Theme not found on tweakcn.' }, { status: 400 });
      return Response.json(config);
    };
    await saveApplicationSetting('application', 'theme_url', url);
    assert.deepEqual(getApplication().custom_theme, customTheme);
    await assert.rejects(saveApplicationSetting('application', 'theme_url', url + '-missing'), {
      message: 'Theme not found on tweakcn.',
    });
    assert.deepEqual(getApplication().custom_theme, customTheme);
    await saveApplicationSetting('application', 'theme_url', null);
    assert.equal(getApplication().custom_theme, undefined);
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
