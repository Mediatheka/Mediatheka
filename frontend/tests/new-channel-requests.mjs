import { CircleCheck } from 'lucide-react';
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

test('channel request form is labelled and bounded; actions hit the admin routes', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'channel-requests-'));
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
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
    const { ChannelRequestForm } = await server.ssrLoadModule(
      '/src/new/components/ChannelRequests.tsx',
    );
    // Custom approval never navigates: the channel may not be indexed yet.
    const { CustomApprovalNotice } = await server.ssrLoadModule(
      '/src/new/components/ChannelRequests.tsx',
    );
    const notice = channelId =>
      renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(CustomApprovalNotice, { url: 'https://example.com/@handle', channelId }),
        ),
      );
    assert.match(notice(null), /role="status"[^>]*>Approved .*once it is indexed/);
    assert.doesNotMatch(notice(null), /<a /);
    assert.match(
      notice('UC' + 'a'.repeat(22)),
      /<a [^>]*href="\/channel\/UCa{22}\/configuration\/"/,
    );
    const html = renderToStaticMarkup(createElement(ChannelRequestForm, { onChange() {} }));
    assert.match(html, /<label[^>]*>Request a channel<input[^>]*maxLength="300"/);
    assert.match(
      html,
      /<button[^>]*disabled=""[^>]*><svg[^>]*lucide-send[\s\S]*?<\/svg>Request channel<\/button>/,
    );

    // Approve is a menu button: labelled per request, announced as a menu, Radix owns the keys.
    const { PresetMenu } = await server.ssrLoadModule('/src/new/components/PresetMenu.tsx');
    const menu = renderToStaticMarkup(
      createElement(PresetMenu, {
        label: 'Approve',
        icon: CircleCheck,
        ariaLabel: 'Approve https://example.com/@handle',
        onSelect() {},
      }),
    );
    assert.match(menu, /<button[^>]*aria-haspopup="menu"/);
    assert.match(menu, /aria-expanded="false"/);
    assert.match(menu, /aria-label="Approve https:\/\/example.com\/@handle"/);
    // Without the admin flag the trigger keeps the stock variant; admin actions use the secondary look.
    assert.match(menu, /<button[^>]*data-variant="default"/);
    const adminMenu = renderToStaticMarkup(
      createElement(PresetMenu, {
        label: 'Approve',
        icon: CircleCheck,
        ariaLabel: 'Approve',
        admin: true,
        onSelect() {},
      }),
    );
    assert.match(adminMenu, /<button[^>]*data-variant="secondary"/);
    assert.match(
      adminMenu,
      /lucide-circle-check[\s\S]*?<\/svg>Approve<svg[^>]*lucide-chevron-down/,
    );
    assert.doesNotMatch(adminMenu, /data-variant="default"/);
    const { MENU_CHOICES, derivePreset, presetBody } = await server.ssrLoadModule(
      '/src/new/lib/channelPresets.ts',
    );
    assert.deepEqual(
      MENU_CHOICES.map(i => i.label),
      ['Archive all', 'Keep latest 30', 'Custom'],
    );
    assert.deepEqual(presetBody(), {});
    assert.deepEqual(presetBody({ preset: 'keep_latest' }), {
      preset: 'keep_latest',
      keep_latest: 30,
    });
    assert.deepEqual(presetBody({ preset: 'archive_all', keep_latest: 5 }), {
      preset: 'archive_all',
    });
    for (const [overrides, preset] of [
      [{}, 'archive_all'],
      [{ rolling_window_size: 5 }, 'keep_latest'],
      [{ download_format: 'x' }, 'custom'],
      [{ rolling_window_size: 5, subscriptions_channel_size: 10 }, 'custom'],
    ])
      assert.equal(derivePreset(overrides).preset, preset);

    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push([String(url), init.method, init.body]);
      return new Response('{}', { status: 200 });
    };
    const { createChannelRequest, decideChannelRequest } = await server.ssrLoadModule(
      '/src/api/actions/updateChannelRequest.ts',
    );
    await createChannelRequest('@handle');
    await decideChannelRequest(7, true, 'ok');
    await decideChannelRequest(8, false);
    await decideChannelRequest(9, true, '', { preset: 'archive_all' });
    await decideChannelRequest(10, true, '', { preset: 'keep_latest', keep_latest: 30 });
    await decideChannelRequest(11, true, '', { preset: 'custom' });
    await decideChannelRequest(12, false, '', { preset: 'archive_all' });
    assert.deepEqual(
      calls.map(([url, method, body]) => [new URL(url, 'http://localhost').pathname, method, body]),
      [
        ['/api/channel/request/', 'POST', '{"url":"@handle"}'],
        ['/api/channel/request/7/approve/', 'POST', '{"reason":"ok"}'],
        ['/api/channel/request/8/reject/', 'POST', '{"reason":""}'],
        ['/api/channel/request/9/approve/', 'POST', '{"reason":"","preset":"archive_all"}'],
        [
          '/api/channel/request/10/approve/',
          'POST',
          '{"reason":"","preset":"keep_latest","keep_latest":30}',
        ],
        ['/api/channel/request/11/approve/', 'POST', '{"reason":"","preset":"custom"}'],
        ['/api/channel/request/12/reject/', 'POST', '{"reason":""}'],
      ],
    );
  } finally {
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
