import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import ts from 'typescript';
import { createServer } from 'vite';
import { ardBroadcaster, ardEpisode, ardFilm, ardQueued, ardShow } from './fixtures/ard-data.mjs';

// ZDF content in the web UI: a ZDF show displays as a show of its source, without YouTube's tabs, and can be
// subscribed like an ARD show, its broadcaster only followed; ZDF links are added where YouTube's are, outbound links
// go to the ZDF Mediathek and the source filter holds any of the three sources. The items are the ARD fixtures in
// the shapes the server answers for ZDF (server/src/shared/sources/zdf/answers.test.ts). Nothing here uses the
// network.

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

const zdfShow = (extra = {}) =>
  ardShow({
    channel_id: 'zdf.heute-show-104',
    channel_name: 'heute-show',
    source: 'zdf',
    channel_url: 'https://www.zdf.de/heute-show-104',
    ...extra,
  });
const zdfBroadcaster = () =>
  ardBroadcaster({ channel_id: 'zdf.broadcaster_zdf', channel_name: 'ZDF', source: 'zdf' });
const zdfEpisode = (extra = {}) =>
  ardEpisode(Date.now(), 30, {
    youtube_id: 'zdf.heute-show-vom-30-januar-2026-100',
    title: 'heute-show vom 30. Januar 2026',
    channel: zdfShow(),
    source: 'zdf',
    variant: 'standard',
    season: 2026,
    episode: 1,
    video_url: 'https://www.zdf.de/video/heute-show-vom-30-januar-2026-100',
    ...extra,
  });
const zdfFilm = () =>
  ardFilm({
    youtube_id: 'zdf.terra-x-history-ein-tag-im-juli-ahrtalflut-2021-100',
    title: 'Ein Tag im Juli',
    channel: zdfBroadcaster(),
    source: 'zdf',
    video_url: 'https://www.zdf.de/video/terra-x-history-ein-tag-im-juli-ahrtalflut-2021-100',
  });
const zdfQueued = (extra = {}) =>
  ardQueued(Date.now(), 30, {
    youtube_id: 'zdf.heute-show-vom-6-februar-2026-100',
    channel_id: 'zdf.heute-show-104',
    channel_name: 'heute-show',
    title: 'heute-show vom 6. Februar 2026',
    source: 'zdf',
    variant: 'standard',
    season: 2026,
    episode: 2,
    video_url: 'https://www.zdf.de/video/heute-show-vom-6-februar-2026-100',
    ...extra,
  });

test('a ZDF show displays as a show of its source and can be subscribed, its broadcaster only followed', async () => {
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
    assert.equal(show.subscribable, true);
    assert.equal(show.followOnly, undefined);
    // A subscription's title filter applies to a ZDF show too.
    assert.deepEqual(channelTabs(show, everything, true), [
      'videos',
      'filter',
      'ignored',
      'configuration',
      'about',
    ]);
    assert.deepEqual(channelVideoTypes(show.source, everything), ['videos']);
    // Audio description and sign language are renditions of one ZDF episode, not variants to choose.
    assert.deepEqual(show.source.variants, []);
    assert.equal(channelProfile(zdfBroadcaster()).subscribable, false);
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
    const details = video =>
      routed(createElement(VideoDetails, { video, onSeek() {}, onRefresh() {} }));
    const html = details(zdfEpisode());
    assert.match(html, /<span>Subscribe<\/span>/);
    assert.doesNotMatch(html, />Follow</);
    assert.match(html, /title="ZDF Mediathek"><span class="sr-only">Source: <\/span>ZDF</);
    assert.match(html, /Season 2026, Episode 1/);
    assert.doesNotMatch(html, /youtube\.com|ardmediathek/);
    // The standard rendition gets no badge.
    assert.doesNotMatch(html, />Standard</);
    const film = details(zdfFilm());
    assert.match(film, /Broadcaster · ZDF/);
    assert.doesNotMatch(film, />Follow<|Subscribe|href="\/channel\//);
  });
});

test('the add dialogs take ZDF links, which the server parses as it does the others', async () => {
  await withServer(async load => {
    const { AddToQueueForm } = await load('/src/new/components/AddMedia.tsx');
    const { queueRequest } = await load('/src/new/lib/download.ts');
    const html = renderToStaticMarkup(
      createElement(AddToQueueForm, { pending: false, onSubmit: async () => true }),
    );
    assert.match(html, /https:\/\/www\.zdf\.de\/video\/…/);
    const show = 'https://www.zdf.de/shows/heute-show-104';
    const episode =
      'https://www.zdf.de/video/shows/heute-show-104/heute-show-vom-30-januar-2026-100';
    assert.deepEqual(queueRequest(` ${show}\n${episode} `, false, false), {
      youtubeIdStrings: `${show}\n${episode}`,
      flat: false,
      force: false,
      autostart: false,
    });
    const { default: updateBulkChannelSubscriptions } = await load(
      '/src/api/actions/updateBulkChannelSubscriptions.ts',
    );
    const sent = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      await updateBulkChannelSubscriptions(show, true);
    } finally {
      globalThis.fetch = fetch;
    }
    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent[0].body), /zdf\.de\/shows\/heute-show-104/);
  });
});

test('outbound links go to the ZDF Mediathek, and only over https', async () => {
  await withServer(async load => {
    const { useUserAccountStore } = await load('/src/stores/UserAccountStore.ts');
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { id: 1, name: 'admin', is_staff: true, can_manage_app: true },
    });
    const { sourceOf } = await load('/src/new/lib/sources.ts');
    const { DownloadItem } = await load('/src/new/components/DownloadItem.tsx');
    const row = download => routed(createElement(DownloadItem, { download, refresh() {} }));
    const queued = row(zdfQueued());
    assert.match(queued, /href="https:\/\/www\.zdf\.de\/video\/heute-show-vom-6-februar-2026-100"/);
    assert.match(queued, /aria-label="Open heute-show vom 6\. Februar 2026 on ZDF Mediathek"/);
    assert.match(queued, /Season 2026, Episode 2/);
    assert.doesNotMatch(queued, /youtube\.com|ardmediathek/);
    for (const url of ['javascript:alert(1)', 'http://www.zdf.de/video/x', '//example.com/x', '']) {
      assert.equal(sourceOf(zdfShow()).channelUrl(zdfShow({ channel_url: url })), null, url);
      assert.equal(sourceOf(zdfEpisode()).videoUrl(zdfEpisode({ video_url: url })), null, url);
      const unsafe = row(zdfQueued({ video_url: url }));
      assert.doesNotMatch(unsafe, /javascript:|Open .* on ZDF Mediathek/, url);
    }
  });
});

test('the source filter holds any of YouTube, ARD and ZDF and asks the server for all it holds', async () => {
  await withServer(async load => {
    const { parseCollection, formatCollection, sourceSelection } = await load(
      '/src/new/lib/collectionQuery.ts',
    );
    const sorts = [['name', 'Name', 'asc']];
    const read = query => parseCollection(query, 'videos', sorts, undefined, true);
    assert.equal(read('source:zdf').source, 'zdf');
    assert.equal(read('source:ard,zdf').source, 'ard,zdf');
    assert.equal(read('-source:youtube').source, 'ard,zdf');
    assert.equal(read('source:zdf,youtube').source, 'youtube,zdf');
    assert.equal(read('source:youtube,ard,zdf').source, undefined);
    assert.equal(read('-source:youtube,ard,zdf').source, 'none');
    assert.equal(formatCollection({ ...read(''), source: 'ard,zdf' }, sorts), '-source:youtube');
    assert.equal(formatCollection({ ...read(''), source: 'zdf' }, sorts), 'source:zdf');
    assert.equal(formatCollection({ ...read(''), source: 'none' }, sorts), 'source:none');
    assert.deepEqual(sourceSelection(undefined), ['youtube', 'ard', 'zdf']);
    assert.deepEqual(sourceSelection('zdf,youtube'), ['youtube', 'zdf']);
    assert.deepEqual(sourceSelection('none'), []);

    const { default: loadChannelList } = await load('/src/api/loader/loadChannelList.ts');
    const { default: loadVideoListByFilter } = await load('/src/api/loader/loadVideoListByPage.ts');
    const urls = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = async url => {
      urls.push(new URL(url).searchParams.get('source'));
      return new Response('{"data": [], "paginate": {}}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    try {
      await loadChannelList(0, null, false, { by: 'name', order: 'asc', source: 'ard,zdf' });
      await loadVideoListByFilter({ source: 'youtube,zdf' });
    } finally {
      globalThis.fetch = fetch;
    }
    assert.deepEqual(urls, ['ard,zdf', 'youtube,zdf']);
  });
});

test("every video layout shows a ZDF episode's source, season, end date, or that it is gone", async () => {
  await withServer(async load => {
    const { useUserAccountStore } = await load('/src/stores/UserAccountStore.ts');
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { id: 1, name: 'admin', is_staff: true, can_manage_app: true },
    });
    const { default: VideoCard } = await load('/src/new/components/VideoCard.tsx');
    const { videoRow } = await load('/src/new/components/contentRows.tsx');
    const layouts = {
      grid: video => routed(createElement(VideoCard, { video, refresh() {} })),
      list: video => routed(createElement(VideoCard, { video, refresh() {}, compact: true })),
      table: video => {
        const row = videoRow(video, null);
        return routed(createElement('div', null, row.badge, row.extra));
      },
    };
    for (const [name, render] of Object.entries(layouts)) {
      const html = render(zdfEpisode());
      assert.match(html, /Source: <\/span>ZDF/, name);
      assert.match(html, /data-expiry="later"[^>]*>.*Available Until/, name);
      assert.match(
        render(zdfEpisode({ available_until: Math.trunc(Date.now() / 1000) + 3600 })),
        /data-expiry="soon"/,
        name,
      );
      const gone = render(zdfEpisode({ active: false }));
      assert.match(gone, /No Longer in the Mediathek/, name);
      assert.doesNotMatch(gone, /data-expiry/, name);
    }
  });
});

/** ChannelConfiguration's element tree with stand-ins for its hooks and imports, so its handlers run without a DOM. */
function configurationTree(sources, props) {
  const { outputText } = ts.transpileModule(
    readFileSync(
      new URL('../src/new/components/ChannelConfiguration.tsx', import.meta.url),
      'utf8',
    ),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  );
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  runInNewContext(outputText, {
    exports,
    require(name) {
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === 'react')
        return {
          useState: initial => [initial, () => {}],
          useRef: initial => ({ current: initial }),
          useEffect: () => {},
        };
      if (name === '../lib/useApplicationSettings') return { useApplicationSettings: () => ({}) };
      if (name === '../lib/sources') return sources;
      if (name === './useConfirm') return { useConfirm: () => ({ confirm: async () => true }) };
      if (name === 'lucide-react') return new Proxy({}, { get: (_, icon) => icon });
      return {};
    },
  });
  const find = node => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) return node.map(find).find(Boolean);
    if (node.props?.id === 'channel-audio-description') return node;
    return find(node.props?.children);
  };
  return find(exports.ChannelConfiguration(props));
}

test('a ZDF show has an Audio Description switch, off by default, for its future downloads', async () => {
  await withServer(async load => {
    const sources = await load('/src/new/lib/sources.ts');
    const { ChannelConfiguration } = await load('/src/new/components/ChannelConfiguration.tsx');
    const props = channel => ({
      profile: sources.channelProfile(channel),
      values: channel.channel_overwrites ?? {},
      pending: false,
      error: '',
      overwrite: async () => true,
      previewRetention: async () => ({}),
      saveRetention: async () => null,
    });
    const page = channel => routed(createElement(ChannelConfiguration, props(channel)));
    const show = page(zdfShow());
    assert.doesNotMatch(show, /Keep Shorts/);
    assert.match(
      show,
      /<label[^>]*for="channel-audio-description"[^>]*>Audio Description<\/label>/,
    );
    assert.match(
      show,
      /id="channel-audio-description"[^>]*aria-checked="false"|aria-checked="false"[^>]*id="channel-audio-description"/,
    );
    const on = page(zdfShow({ channel_overwrites: { download_audio_description: true } }));
    assert.match(
      on,
      /id="channel-audio-description"[^>]*aria-checked="true"|aria-checked="true"[^>]*id="channel-audio-description"/,
    );
    // YouTube and ARD channels have no such switch.
    for (const other of [
      ardShow(),
      { ...ardShow(), source: undefined, channel_id: 'UC' + 'a'.repeat(22) },
    ]) {
      assert.doesNotMatch(page(other), /channel-audio-description/);
    }

    const saved = [];
    const overwrite = async (field, value) => {
      saved.push([field, value]);
      return true;
    };
    const control = configurationTree(sources, { ...props(zdfShow()), overwrite });
    assert.equal(control.props.label, 'Audio Description');
    assert.equal(control.props.checked, false);
    // The row's help says what it changes and when.
    assert.match(
      control.props.help,
      /applies to future downloads; archived episodes stay as they are\./,
    );
    await control.props.onSave(true);
    await control.props.onSave(false);
    // Off is no override.
    assert.deepEqual(saved, [
      ['download_audio_description', true],
      ['download_audio_description', null],
    ]);
  });
});
