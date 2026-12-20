import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';
import { ardBroadcaster, ardEpisode, ardShow } from './fixtures/ard-data.mjs';

// ZDF content in the web UI before its full pass: a ZDF show displays as a show of its source, without YouTube's
// tabs, and can be followed but not yet subscribed. The items are the ARD fixtures in the shapes the server answers
// for ZDF (server/src/shared/sources/zdf/answers.test.ts). Nothing here uses the network.

async function withServer(body) {
  const previous = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { location: { origin: 'http://localhost' } };
  globalThis.document = { cookie: '' };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    await body(path => server.ssrLoadModule(path));
  } finally {
    await server.close();
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
}

const routed = element => renderToStaticMarkup(createElement(MemoryRouter, null, element));

const zdfShow = () =>
  ardShow({
    channel_id: 'zdf.heute-show-104',
    channel_name: 'heute-show',
    source: 'zdf',
    channel_url: 'https://www.zdf.de/heute-show-104',
  });
const zdfBroadcaster = () =>
  ardBroadcaster({ channel_id: 'zdf.broadcaster_zdf', channel_name: 'ZDF', source: 'zdf' });
const zdfEpisode = () =>
  ardEpisode(Date.now(), 30, {
    youtube_id: 'zdf.heute-show-vom-30-januar-2026-100',
    title: 'heute-show vom 30. Januar 2026',
    channel: zdfShow(),
    source: 'zdf',
    variant: 'standard',
    season: 2026,
    episode: 1,
    video_url: 'https://www.zdf.de/video/heute-show-vom-30-januar-2026-100',
  });

test('a ZDF show displays as a show of its source, followed but not yet subscribed', async () => {
  await withServer(async load => {
    const { useUserAccountStore } = await load('/src/stores/UserAccountStore.ts');
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { id: 1, name: 'admin', is_staff: true, can_manage_app: true },
    });
    const { channelProfile, channelTabs, channelVideoTypes, sourceOf, linkExamples, linkHelp } =
      await load('/src/new/lib/sources.ts');
    const everything = {
      videos_on: true,
      has_streams: true,
      has_shorts: true,
      has_podcasts: true,
      has_playlists: true,
    };
    const show = channelProfile(zdfShow());
    assert.equal(show.source.label, 'ZDF Mediathek');
    assert.equal(show.noun, 'show');
    assert.equal(show.subscribable, false);
    assert.match(show.followOnly, /Subscriptions to ZDF Mediathek shows are not available yet/);
    assert.deepEqual(channelTabs(show, everything, true), ['videos', 'ignored', 'configuration', 'about']);
    assert.deepEqual(channelVideoTypes(show.source, everything), ['videos']);
    const broadcaster = channelProfile(zdfBroadcaster());
    assert.equal(broadcaster.kind, 'broadcaster');
    assert.match(broadcaster.followOnly, /one-off films you added from the ZDF Mediathek/);
    // ARD keeps its own words.
    assert.match(channelProfile(ardBroadcaster()).followOnly, /from the ARD Mediathek\./);
    assert.equal(channelProfile(ardShow()).subscribable, true);

    assert.equal(sourceOf(zdfShow()).channelUrl(zdfShow()), 'https://www.zdf.de/heute-show-104');
    assert.equal(sourceOf(zdfBroadcaster()).channelUrl(zdfBroadcaster()), null);
    assert.equal(
      sourceOf(zdfEpisode()).videoUrl(zdfEpisode()),
      'https://www.zdf.de/video/heute-show-vom-30-januar-2026-100',
    );
    assert.match(linkHelp.queue, /ZDF Mediathek/);
    assert.match(linkHelp.channels, /ZDF Mediathek show or episode link/);
    assert.ok(linkExamples.video.includes('https://www.zdf.de/video/…'));

    const { default: VideoDetails } = await load('/src/new/components/VideoDetails.tsx');
    const html = routed(createElement(VideoDetails, { video: zdfEpisode(), onSeek() {}, onRefresh() {} }));
    assert.match(html, />Follow</);
    assert.doesNotMatch(html, /Subscribe/);
    assert.match(html, /title="ZDF Mediathek"><span class="sr-only">Source: <\/span>ZDF</);
    assert.doesNotMatch(html, /youtube\.com|ardmediathek/);
    // The standard rendition gets no badge.
    assert.doesNotMatch(html, />Standard</);
  });
});
