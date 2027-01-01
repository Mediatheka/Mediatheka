import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';
import {
  ardBroadcaster,
  ardEpisode,
  ardFilm,
  ardIds,
  ardQueued,
  ardQueuedBare,
  ardShow,
  youtubeQueued,
} from './fixtures/ard-data.mjs';
import { previewData } from './fixtures/preview-data.mjs';

// ARD content in the web UI: links accepted where YouTube's are, no YouTube leftovers on an ARD show, outbound links
// per source, the date an episode leaves the Mediathek and the source filter. Nothing here uses the network.

async function withServer(body) {
  const previous = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = { location: { origin: 'http://localhost' } };
  // The API client reads its CSRF cookie from the document.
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

async function asAdmin(load, admin = true) {
  const { useUserAccountStore } = await load('/src/stores/UserAccountStore.ts');
  Object.assign(useUserAccountStore.getInitialState(), {
    userAccount: { id: 1, name: 'admin', is_staff: admin, can_manage_app: admin },
  });
}

test('the add dialogs take ARD links and name both sources', async () => {
  await withServer(async load => {
    const { AddToQueueForm } = await load('/src/new/components/AddMedia.tsx');
    const { queueRequest } = await load('/src/new/lib/download.ts');
    const { linkExamples, linkHelp } = await load('/src/new/lib/sources.ts');
    const html = renderToStaticMarkup(
      createElement(AddToQueueForm, { pending: false, onSubmit: async () => true }),
    );
    assert.match(
      html,
      /placeholder="https:\/\/www\.youtube\.com\/watch\?v=…\nhttps:\/\/www\.ardmediathek\.de\/video\/…\nhttps:\/\/www\.zdf\.de\/video\/…"/,
    );
    assert.match(linkHelp.queue, /YouTube[\s\S]*ARD Mediathek/);
    assert.match(linkHelp.channels, /YouTube[\s\S]*ARD Mediathek show/);
    assert.deepEqual(linkExamples.channel, [
      'https://www.youtube.com/@channel',
      'https://www.ardmediathek.de/sendung/…',
      'https://www.zdf.de/shows/…',
    ]);
    // The UI checks nothing about the host; the server parses ARD links as it does YouTube's.
    const show =
      'https://www.ardmediathek.de/sendung/reschke-fernsehen/Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3';
    const episode = 'https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTE';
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
    assert.match(JSON.stringify(sent[0].body), /ardmediathek\.de\/sendung/);
  });
});

test('an ARD show page has no YouTube tabs or settings, a broadcaster no subscription', async () => {
  await withServer(async load => {
    const { channelProfile, channelTabs, channelVideoTypes, episodeGroups } =
      await load('/src/new/lib/sources.ts');
    const everything = {
      videos_on: true,
      has_streams: true,
      has_shorts: true,
      has_podcasts: true,
      has_playlists: true,
    };
    const youtube = channelProfile(previewData().channel);
    const show = channelProfile(ardShow());
    const holder = channelProfile({
      source: 'youtube',
      kind: 'films',
      channel_kind: 'broadcaster',
    });
    assert.equal(holder.subscribable, false);
    assert.equal(holder.kind, 'broadcaster');
    assert.deepEqual(channelTabs(holder, everything, true), [
      'videos',
      'ignored',
      'configuration',
      'about',
    ]);
    const broadcaster = channelProfile(ardBroadcaster());
    assert.deepEqual(channelTabs(youtube, everything, true), [
      'videos',
      'podcasts',
      'playlists',
      'filter',
      'ignored',
      'configuration',
      'about',
    ]);
    assert.deepEqual(channelVideoTypes(youtube.source, everything), [
      'videos',
      'streams',
      'shorts',
    ]);
    assert.deepEqual(channelTabs(show, everything, true), [
      'videos',
      'filter',
      'ignored',
      'configuration',
      'about',
    ]);
    assert.deepEqual(channelVideoTypes(show.source, everything), ['videos']);
    assert.deepEqual(channelTabs(broadcaster, everything, true), [
      'videos',
      'ignored',
      'configuration',
      'about',
    ]);
    assert.deepEqual(channelTabs(show, everything, false), ['videos', 'about']);
    assert.equal(show.noun, 'show');
    assert.equal(broadcaster.subscribable, false);
    assert.match(broadcaster.followOnly, /followed but not subscribed/);

    const { ChannelConfiguration } = await load('/src/new/components/ChannelConfiguration.tsx');
    const settings = profile =>
      routed(
        createElement(ChannelConfiguration, {
          profile,
          values:
            profile.source.name === 'youtube'
              ? previewData().channel.channel_overwrites
              : ardShow().channel_overwrites,
          pending: false,
          error: '',
          overwrite: async () => true,
          previewRetention: async () => ({}),
          saveRetention: async () => null,
        }),
      );
    const youtubeSettings = settings(youtube);
    for (const label of ['Shorts', 'Live Streams', 'SponsorBlock', 'Playlist Indexing'])
      assert.match(youtubeSettings, new RegExp(`>${label}<`), label);
    assert.match(
      youtubeSettings,
      /Keep Videos[\s\S]*Keep Shorts[\s\S]*Download Settings for This Channel/,
    );
    assert.doesNotMatch(
      settings(channelProfile({ source: 'youtube', kind: 'series' })),
      /Keep Shorts/,
    );
    assert.doesNotMatch(youtubeSettings, /Audio Description/);
    const showSettings = settings(show);
    for (const label of ['Shorts', 'Live Streams', 'SponsorBlock', 'Playlist Indexing'])
      assert.doesNotMatch(showSettings, new RegExp(`>${label}<`), label);
    assert.match(showSettings, /Download Settings for This Show/);
    assert.match(showSettings, /Keep Episodes/);
    assert.doesNotMatch(showSettings, /Keep Shorts/);
    // The variant switches sit with the download settings; only the standard episodes are taken by default.
    const switches = [
      ...showSettings.matchAll(/<label[^>]*>([^<]+)<button[^>]*aria-checked="(true|false)"/g),
    ].map(([, label, checked]) => [label, checked]);
    assert.deepEqual(switches, [
      ['Standard', 'true'],
      ['Audio Description', 'false'],
      ['Original Version', 'false'],
      ['Original with Subtitles', 'false'],
      ['Sign Language', 'false'],
    ]);
    const chosen = routed(
      createElement(ChannelConfiguration, {
        profile: show,
        values: { subscriptions_variants: ['standard', 'audio_description'] },
        pending: false,
        error: '',
        overwrite: async () => true,
        previewRetention: async () => ({}),
        saveRetention: async () => null,
      }),
    );
    assert.match(chosen, />Audio Description<button[^>]*aria-checked="true"/);
    const broadcasterSettings = settings(broadcaster);
    assert.doesNotMatch(broadcasterSettings, /Download Settings|Keep Episodes|Keep Videos/);

    await asAdmin(load);
    const { ChannelsList } = await load('/src/new/components/ChannelsList.tsx');
    const list = routed(
      createElement(ChannelsList, {
        channels: [ardShow(), ardBroadcaster()],
        refresh() {},
        view: 'list',
      }),
    );
    assert.match(list, /aria-label="Subscribe to Reschke Fernsehen"/);
    assert.doesNotMatch(list, /Subscribe to NDR/);
    assert.doesNotMatch(list, /NDR/);
    assert.ok(list.includes(`href="/series/${ardIds.show}"`));
    assert.match(list, /<span class="sr-only">Source: <\/span>ARD/);

    // Episodes of a show group by season under the default sort; a list without seasons stays one list.
    const { videoSorts } = await load('/src/new/lib/pageSort.ts');
    const byDefault = { by: 'published', order: 'desc' };
    const groups = episodeGroups(
      show.source,
      [
        { id: 'a', season: 2 },
        { id: 'b', season: 1 },
        { id: 'c', season: 2 },
        { id: 'd', season: null },
      ],
      byDefault,
      videoSorts,
    );
    assert.deepEqual(
      groups.map(group => [group.label, group.videos.map(video => video.id)]),
      [
        ['Season 2', ['a', 'c']],
        ['Season 1', ['b']],
        ['Without Season', ['d']],
      ],
    );
    assert.equal(episodeGroups(show.source, [{ season: null }, {}], byDefault, videoSorts), null);
  });
});

test('outbound links go to the source of each item', async () => {
  await withServer(async load => {
    await asAdmin(load);
    const { sourceOf } = await load('/src/new/lib/sources.ts');
    const youtube = previewData();
    assert.equal(
      sourceOf(youtube.channel).channelUrl(youtube.channel),
      'https://www.youtube.com/channel/UC_LOCAL_FIXTURE',
    );
    assert.equal(
      sourceOf(youtube.videos[0]).videoUrl(youtube.videos[0]),
      'https://www.youtube.com/watch?v=local-video',
    );
    assert.equal(
      sourceOf(ardShow()).channelUrl(ardShow()),
      'https://www.ardmediathek.de/sendung/Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3',
    );
    assert.equal(sourceOf(ardBroadcaster()).channelUrl(ardBroadcaster()), null);
    assert.equal(
      sourceOf(ardFilm()).videoUrl(ardFilm()),
      'https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9maWxtLTE',
    );

    const { DownloadItem } = await load('/src/new/components/DownloadItem.tsx');
    const row = download => routed(createElement(DownloadItem, { download, refresh() {} }));
    const ard = row(ardQueued());
    assert.ok(ard.includes(`href="/series/${ardIds.show}"`));
    assert.match(
      row(ardQueued(undefined, 3, { kind: 'film', channel_indexed: false })),
      /href="\/films\/"/,
    );
    assert.match(
      ard,
      /href="https:\/\/www\.ardmediathek\.de\/video\/Y3JpZDovL25kci5kZS9lcGlzb2RlLTI"/,
    );
    assert.match(ard, /aria-label="Open Reschke Fernsehen \(S01\/E03\) \(OV\) on ARD Mediathek"/);
    assert.doesNotMatch(ard, /youtube\.com/);
    const yt = row(youtubeQueued);
    assert.match(yt, /href="https:\/\/www\.youtube\.com\/watch\?v=local-pendin"/);
    assert.match(yt, /aria-label="Open Local pending video on YouTube"/);
    assert.doesNotMatch(yt, /ardmediathek|Source: /);

    const { default: VideoDetails } = await load('/src/new/components/VideoDetails.tsx');
    const details = video =>
      routed(createElement(VideoDetails, { video, onSeek() {}, onRefresh() {} }));
    const film = details(ardFilm());
    assert.doesNotMatch(film, />Follow<|Subscribe|href="\/channel\//);
    assert.match(film, /Broadcaster · NDR/);
    const episode = details(ardEpisode());
    assert.ok(episode.includes(`href="/series/${ardIds.show}"`));
    assert.match(episode, /Subscribe/);
    assert.match(episode, />Audio Description</);
    assert.match(episode, /Season 2, Episode 5/);
    // The outbound link sits in the collapsed details and comes from the descriptor checked above.
    const local = details(youtube.videos[0]);
    assert.match(local, /subscribe/i);
    assert.doesNotMatch(local, /Source: /);
  });
});

test('a queued episode shows the date it leaves the Mediathek, marked within a week', async () => {
  await withServer(async load => {
    await asAdmin(load);
    const { failureText } = await load('/src/new/lib/sources.ts');
    const { expiryOf } = await load('/src/new/lib/expiry.ts');
    // Dates and times are the viewer's: local wall-clock instants, whatever the time zone the test runs in.
    const local = (...parts) => new Date(...parts).getTime();
    const seconds = time => time / 1000;
    const now = local(2026, 11, 20, 12, 0);
    assert.deepEqual(expiryOf({ available_until: seconds(local(2027, 0, 31, 23, 59)) }, now), {
      date: '2027-01-31',
      dateTime: '2027-01-31',
      soon: false,
      text: 'Available Until 2027-01-31',
    });
    assert.deepEqual(expiryOf({ available_until: seconds(local(2026, 11, 23, 23, 59)) }, now), {
      date: '2026-12-23',
      dateTime: '2026-12-23',
      soon: true,
      text: 'Leaves the Mediathek on 2026-12-23, in 3 days',
    });
    assert.equal(expiryOf({ available_until: null }, now), null);
    assert.equal(expiryOf({}, now), null);
    assert.equal(expiryOf({ available_until: now / 1000 - 60 }, now), null);

    const { DownloadItem } = await load('/src/new/components/DownloadItem.tsx');
    const row = download => routed(createElement(DownloadItem, { download, refresh() {} }));
    const soon = row(ardQueued(Date.now(), 3));
    assert.match(
      soon,
      /data-expiry="soon"[^>]*>.*Leaves the Mediathek on \d{4}-\d{2}-\d{2}, in 3 days/,
    );
    const later = row(ardQueued(Date.now(), 30));
    assert.match(later, /data-expiry="later"[^>]*>.*Available Until \d{4}-\d{2}-\d{2}</);
    assert.match(later, />Original Version</);
    assert.match(later, /Season 1, Episode 3/);
    const bare = row(ardQueuedBare());
    assert.doesNotMatch(bare, /data-expiry|Season|Original Version/);
    assert.match(bare, /Source: /);
    assert.doesNotMatch(row(youtubeQueued), /data-expiry/);

    // Every refusal reads as a sentence.
    for (const reason of ['expired', 'geo_blocked', 'age_restricted'])
      assert.match(failureText(reason), /^[A-Z].+\.$/, reason);
    const refused = row(
      ardQueued(Date.now(), 30, {
        failure_reason: 'geo_blocked',
        message: 'ARD Mediathek offers this episode only in Germany.',
      }),
    );
    assert.match(refused, /Not available in this country/);
    const { isDownloadRecord } = await load('/src/new/lib/download.ts');
    assert.ok([ardQueued(), ardQueuedBare(), youtubeQueued].every(isDownloadRecord));

    // An archived episode that left the Mediathek keeps its file and is said to be gone.
    const { default: VideoCard } = await load('/src/new/components/VideoCard.tsx');
    const gone = routed(
      createElement(VideoCard, { video: ardFilm({ active: false }), refresh() {} }),
    );
    assert.match(gone, /No Longer in the Mediathek/);
    assert.match(gone, /href="\/video\/ard\.Y3JpZDovL25kci5kZS9maWxtLTE"/);
    assert.doesNotMatch(
      routed(createElement(VideoCard, { video: previewData().videos[0], refresh() {} })),
      /No Longer|Source: /,
    );
  });
});

test('channels and videos filter by source with the one-word switches', async () => {
  await withServer(async load => {
    const { parseCollection, formatCollection } = await load('/src/new/lib/collectionQuery.ts');
    const sorts = [['name', 'Name', 'asc']];
    const read = query => parseCollection(query, 'channels', sorts, undefined, true);
    assert.equal(read('source:ard').source, 'ard');
    assert.equal(read('-source:ard').source, 'youtube,zdf');
    assert.equal(read('source:none').source, 'none');
    assert.equal(read('source:youtube,ard').source, 'youtube,ard');
    assert.equal(read('source:youtube,ard,zdf').source, undefined);
    assert.equal(read('reschke').source, undefined);
    // A source this UI does not know stays search text.
    assert.equal(read('source:vimeo').terms, 'source:vimeo');
    assert.equal(formatCollection({ ...read(''), source: 'ard' }, sorts), 'source:ard');
    assert.equal(parseCollection('source:ard', 'videos', sorts, undefined, true).source, 'ard');
    assert.equal(
      parseCollection('source:ard', 'playlists', sorts, undefined, true).source,
      undefined,
    );

    const { default: loadChannelList } = await load('/src/api/loader/loadChannelList.ts');
    const { default: loadVideoListByFilter } = await load('/src/api/loader/loadVideoListByPage.ts');
    const { default: loadDownloadQueue } = await load('/src/api/loader/loadDownloadQueue.ts');
    const urls = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = async url => {
      urls.push(new URL(url).search);
      return new Response('{"data": [], "paginate": {}}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    try {
      await loadChannelList(
        0,
        null,
        false,
        { by: 'name', order: 'asc', source: 'ard' },
        undefined,
        'series',
      );
      await loadChannelList(0, null, false, { by: 'name', order: 'asc' });
      await loadVideoListByFilter({ source: 'youtube' });
      await loadDownloadQueue({ source: 'ard' });
      await loadVideoListByFilter({ kind: 'film', source: 'zdf' });
      await loadVideoListByFilter({ kind: 'video' });
    } finally {
      globalThis.fetch = fetch;
    }
    assert.equal(urls[0], '?kind=series&source=ard');
    assert.equal(urls[1], '?kind=channel');
    assert.match(urls[2], /[?&]source=youtube(&|$)/);
    assert.match(urls[3], /[?&]source=ard(&|$)/);
    assert.equal(new URLSearchParams(urls[4]).get('kind'), 'film');
    assert.equal(new URLSearchParams(urls[4]).get('source'), 'zdf');
    assert.equal(new URLSearchParams(urls[5]).get('kind'), 'video');
    const { sourceFilterLabels } = await load('/src/new/lib/sources.ts');
    assert.deepEqual(sourceFilterLabels, { youtube: 'YouTube', ard: 'ARD', zdf: 'ZDF' });
  });
});

// Mounts a component of ChannelConfiguration.tsx with a hook stand-in, so its handlers run without a DOM.
function variantSwitches(sources) {
  const { outputText } = ts.transpileModule(
    readFileSync(
      new URL('../src/new/components/ChannelConfiguration.tsx', import.meta.url),
      'utf8',
    ),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  );
  const scopes = {};
  let state = [];
  let cursor = 0;
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  runInNewContext(outputText, {
    exports,
    require(name) {
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === 'react')
        return {
          useState(initial) {
            const slots = state;
            const index = cursor++;
            if (!(index in slots)) slots[index] = initial;
            return [
              slots[index],
              value => (slots[index] = typeof value === 'function' ? value(slots[index]) : value),
            ];
          },
          useRef(initial) {
            const index = cursor++;
            if (!(index in state)) state[index] = { current: initial };
            return state[index];
          },
          // Effects run right after the render that asked for them.
          useEffect(effect) {
            cursor++;
            effect();
          },
        };
      if (name === '../lib/useApplicationSettings') return { useApplicationSettings: () => ({}) };
      if (name === '../lib/sources') return sources;
      if (name === '../videoMetadata') return { errorMessage: (_, fallback) => fallback };
      if (name === './useConfirm') return { useConfirm: () => ({ confirm: async () => true }) };
      if (name === 'lucide-react') return new Proxy({}, { get: (_, icon) => icon });
      return {};
    },
  });
  const find = (node, test) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = find(child, test);
        if (found) return found;
      }
      return undefined;
    }
    if (test(node)) return node;
    return find(node.props?.children, test);
  };
  // Each component keeps its own hook slots, as React does per mounted component.
  const scope = name => {
    state = scopes[name] ??= [];
    cursor = 0;
  };
  return { exports, find, scope };
}

test('a second variant switched on before the channel reloads keeps the first one', async () => {
  await withServer(async load => {
    const sources = await load('/src/new/lib/sources.ts');
    const { exports, find, scope } = variantSwitches(sources);
    const saves = [];
    let fail = false;
    const save = async value => {
      saves.push(value);
      if (fail) throw new Error('refused');
    };
    // The page's channel: its overrides change only when the reload after a save answers.
    let chosen = null;
    const render = () => {
      scope('configuration');
      const page = exports.ChannelConfiguration({
        profile: sources.channelProfile(ardShow()),
        values: { subscriptions_variants: chosen },
        pending: false,
        error: '',
        overwrite: async () => true,
        previewRetention: async () => ({}),
        saveRetention: async () => null,
      });
      const component = find(
        page,
        node => node.props && 'chosen' in node.props && 'variants' in node.props,
      );
      scope('variants');
      const own = component.type({ ...component.props, save });
      return find(own, node => node.props?.label === 'Subscription Takes');
    };
    const toggle = (switches, key) =>
      switches.props.onChange(
        switches.props.options.filter(option =>
          option === key
            ? !switches.props.selected.includes(key)
            : switches.props.selected.includes(option),
        ),
      );
    let switches = render();
    assert.deepEqual(switches.props.selected, ['standard']);
    toggle(switches, 'audio_description');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(saves, [['standard', 'audio_description']]);
    // The POST is done, the reload is not: the page still holds the old overrides.
    switches = render();
    assert.deepEqual(switches.props.selected, ['standard', 'audio_description']);
    if (!switches.props.disabled) toggle(switches, 'original_version');
    chosen = ['standard', 'audio_description'];
    switches = render();
    assert.equal(switches.props.disabled, false);
    if (saves.length === 1) toggle(switches, 'original_version');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(saves.at(-1), ['standard', 'audio_description', 'original_version']);
    // A refused save puts the stored choice back and frees the switches.
    fail = true;
    chosen = saves.at(-1);
    switches = render();
    toggle(switches, 'sign_language');
    await new Promise(resolve => setImmediate(resolve));
    switches = render();
    assert.deepEqual(switches.props.selected, [
      'standard',
      'audio_description',
      'original_version',
    ]);
    assert.equal(switches.props.disabled, false);
  });
});

test('a source filter is a search word where the collection cannot filter by source', async () => {
  await withServer(async load => {
    const { parseCollection } = await load('/src/new/lib/collectionQuery.ts');
    const sorts = [['published', 'Published', 'desc']];
    // A show's own videos and a playlist's are one source's or cannot be asked by source: no source switch there.
    for (const query of ['source:youtube', 'source:none', '-source:ard']) {
      const state = parseCollection(query, 'videos', sorts);
      assert.equal(state.source, undefined, query);
      assert.equal(state.terms, query, query);
    }
    assert.equal(parseCollection('source:ard', 'channels', sorts).source, undefined);
    // The library and the channel list ask the server by source.
    assert.equal(parseCollection('source:ard', 'videos', sorts, undefined, true).source, 'ard');
    assert.equal(parseCollection('source:none', 'channels', sorts, undefined, true).source, 'none');
    assert.equal(
      parseCollection('source:ard', 'playlists', sorts, undefined, true).source,
      undefined,
    );
  });
});

test('every video layout says until when an episode is offered, or that it is gone', async () => {
  await withServer(async load => {
    await asAdmin(load);
    const { default: VideoCard } = await load('/src/new/components/VideoCard.tsx');
    const { videoRow } = await load('/src/new/components/contentRows.tsx');
    const { DownloadItem } = await load('/src/new/components/DownloadItem.tsx');
    const layouts = {
      grid: video => routed(createElement(VideoCard, { video, refresh() {} })),
      list: video => routed(createElement(VideoCard, { video, refresh() {}, compact: true })),
      table: video => {
        const row = videoRow(video, null);
        return routed(createElement('div', null, row.badge, row.extra));
      },
    };
    const tomorrow = ardEpisode(Date.now(), 1);
    const gone = ardFilm({ active: false });
    for (const [name, render] of Object.entries(layouts)) {
      assert.match(render(tomorrow), /data-expiry="soon"/, name);
      assert.match(
        render(ardEpisode(Date.now(), 30)),
        /data-expiry="later"[^>]*>.*Available Until/,
        name,
      );
      const html = render(gone);
      assert.match(html, /No Longer in the Mediathek/, name);
      assert.doesNotMatch(html, /data-expiry/, name);
      assert.doesNotMatch(render(previewData().videos[0]), /data-expiry|No Longer/, name);
    }
    assert.match(
      routed(createElement(DownloadItem, { download: ardQueued(Date.now(), 1), refresh() {} })),
      /data-expiry="soon"/,
    );
  });
});

test('episodes group by season only under the default sort; another sort keeps the server order', async () => {
  await withServer(async load => {
    const { episodeGroups } = await load('/src/new/lib/sources.ts');
    const { videoSorts } = await load('/src/new/lib/pageSort.ts');
    const show = (await load('/src/new/lib/sources.ts')).sourceOf(ardShow());
    const episodes = [
      { id: 'a', season: 2 },
      { id: 'b', season: 1 },
      { id: 'c', season: 2 },
    ];
    const grouped = episodeGroups(show, episodes, { by: 'published', order: 'desc' }, videoSorts);
    assert.deepEqual(
      grouped.map(group => [group.label, group.videos.map(video => video.id)]),
      [
        ['Season 2', ['a', 'c']],
        ['Season 1', ['b']],
      ],
    );
    for (const selection of [
      { by: 'published', order: 'asc' },
      { by: 'duration', order: 'desc' },
      { by: 'mediasize', order: 'desc' },
    ])
      assert.equal(episodeGroups(show, episodes, selection, videoSorts), null, selection.by);
    // A YouTube channel never groups.
    const youtube = (await load('/src/new/lib/sources.ts')).sourceOf(previewData().channel);
    assert.equal(
      episodeGroups(youtube, episodes, { by: 'published', order: 'desc' }, videoSorts),
      null,
    );
  });
});

test('an end date near the deadline reads in hours and local time, not as a day away', async () => {
  await withServer(async load => {
    const { expiryOf } = await load('/src/new/lib/expiry.ts');
    const local = (...parts) => new Date(...parts).getTime();
    const at = (until, now) => expiryOf({ available_until: until / 1000 }, now);
    const noon = local(2026, 11, 20, 12, 0);
    // Five minutes left: today, with the time, never "in 1 day".
    assert.deepEqual(at(local(2026, 11, 20, 12, 5), noon), {
      date: '2026-12-20',
      dateTime: '2026-12-20T12:05',
      soon: true,
      text: 'Leaves the Mediathek today at 12:05, in less than an hour',
    });
    assert.equal(
      at(local(2026, 11, 20, 18, 30), noon).text,
      'Leaves the Mediathek today at 18:30, in 6 hours',
    );
    // Across midnight the date is the viewer's next calendar day.
    const late = local(2026, 11, 20, 23, 50);
    assert.deepEqual(at(local(2026, 11, 21, 0, 30), late), {
      date: '2026-12-21',
      dateTime: '2026-12-21T00:30',
      soon: true,
      text: 'Leaves the Mediathek on 2026-12-21 at 00:30, in less than an hour',
    });
    assert.equal(
      at(local(2026, 11, 21, 11, 0), noon).text,
      'Leaves the Mediathek on 2026-12-21 at 11:00, in 23 hours',
    );
    // Exactly seven days is still soon; a minute more is not.
    const week = at(noon + 7 * 86400 * 1000, noon);
    assert.equal(week.soon, true);
    assert.equal(week.text, 'Leaves the Mediathek on 2026-12-27, in 7 days');
    assert.equal(at(noon + 7 * 86400 * 1000 + 60_000, noon).soon, false);
    // A past date is no notice at all.
    assert.equal(at(noon - 60_000, noon), null);
    assert.equal(at(noon, noon), null);
  });
});

test('an outbound link that is not https renders as no link', async () => {
  await withServer(async load => {
    await asAdmin(load);
    const { sourceOf } = await load('/src/new/lib/sources.ts');
    const unsafe = [
      'javascript:alert(1)',
      'http://www.ardmediathek.de/video/x',
      'data:text/html,x',
      '//example.com/x',
      'not a url',
      '',
    ];
    for (const url of unsafe) {
      assert.equal(sourceOf(ardShow()).channelUrl(ardShow({ channel_url: url })), null, url);
      assert.equal(sourceOf(ardFilm()).videoUrl(ardFilm({ video_url: url })), null, url);
    }
    assert.equal(
      sourceOf(ardFilm()).videoUrl(ardFilm()),
      'https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9maWxtLTE',
    );
    const { DownloadItem } = await load('/src/new/components/DownloadItem.tsx');
    const html = routed(
      createElement(DownloadItem, {
        download: ardQueued(Date.now(), 30, { video_url: 'javascript:alert(1)' }),
        refresh() {},
      }),
    );
    assert.doesNotMatch(html, /javascript:/);
    assert.doesNotMatch(html, /Open .* on ARD Mediathek/);
  });
});

test('an end later the same day reads as today across the autumn clock change', async () => {
  await withServer(async load => {
    const { expiryOf } = await load('/src/new/lib/expiry.ts');
    const zone = process.env.TZ;
    // Node reads TZ again whenever it changes, so local dates below are Berlin's.
    process.env.TZ = 'Europe/Berlin';
    try {
      // Daylight saving time ends at 03:00 that night: 00:15 to 23:15 local are exactly 24 hours.
      const now = Date.parse('2026-10-24T22:15:00Z');
      const until = Date.parse('2026-10-25T22:15:00Z') / 1000;
      assert.equal(until - now / 1000, 86400);
      const expiry = expiryOf({ available_until: until }, now);
      assert.deepEqual(expiry, {
        date: '2026-10-25',
        dateTime: '2026-10-25T23:15',
        soon: true,
        text: 'Leaves the Mediathek today at 23:15, in 24 hours',
      });
      assert.doesNotMatch(expiry.text, /in 0 days/);
      // The next day is still a day away when the clocks went back in between.
      assert.equal(
        expiryOf({ available_until: Date.parse('2026-10-25T23:30:00Z') / 1000 }, now).text,
        'Leaves the Mediathek on 2026-10-26, in 1 day',
      );
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

test('variant switches free up once the reload after a save settles, whether it worked or failed', async () => {
  await withServer(async load => {
    const sources = await load('/src/new/lib/sources.ts');
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const mount = () => {
      const { exports, find, scope } = variantSwitches(sources);
      const saves = [];
      const page = { chosen: null, reload: { settled: 0, failed: false } };
      const render = () => {
        scope('configuration');
        const tree = exports.ChannelConfiguration({
          profile: sources.channelProfile(ardShow()),
          values: { subscriptions_variants: page.chosen },
          reload: page.reload,
          pending: false,
          error: '',
          overwrite: async () => true,
          previewRetention: async () => ({}),
          saveRetention: async () => null,
        });
        const component = find(tree, node => node.props && 'chosen' in node.props);
        scope('variants');
        const own = component.type({
          ...component.props,
          save: async value => {
            saves.push(value);
          },
        });
        return find(own, node => node.props?.label === 'Subscription Takes');
      };
      const toggle = (switches, key) =>
        switches.props.onChange(
          switches.props.options.filter(option =>
            option === key
              ? !switches.props.selected.includes(key)
              : switches.props.selected.includes(option),
          ),
        );
      // The page's reload after a save: a new channel, or the old one kept after a failed request.
      const reloaded = (failed, chosen = page.chosen) => {
        page.reload = { settled: page.reload.settled + 1, failed };
        page.chosen = chosen;
      };
      return { saves, render, toggle, reloaded };
    };

    // The reload worked: the switches follow the channel again, also a later change made elsewhere.
    {
      const { saves, render, toggle, reloaded } = mount();
      toggle(render(), 'audio_description');
      await settle();
      assert.equal(render().props.disabled, true);
      reloaded(false, ['standard', 'audio_description']);
      let switches = render();
      assert.equal(switches.props.disabled, false);
      assert.deepEqual(switches.props.selected, ['standard', 'audio_description']);
      reloaded(false, ['standard', 'sign_language']);
      switches = render();
      assert.deepEqual(switches.props.selected, ['standard', 'sign_language']);
      assert.equal(switches.props.disabled, false);
      assert.deepEqual(saves, [['standard', 'audio_description']]);
    }

    // The reload failed: the page keeps its old channel, the switches show what was saved and work again.
    {
      const { saves, render, toggle, reloaded } = mount();
      toggle(render(), 'audio_description');
      await settle();
      reloaded(true);
      let switches = render();
      assert.equal(switches.props.disabled, false);
      assert.deepEqual(switches.props.selected, ['standard', 'audio_description']);
      toggle(switches, 'original_version');
      await settle();
      assert.deepEqual(saves.at(-1), ['standard', 'audio_description', 'original_version']);
      // The next reload that works brings the channel's own overrides back.
      reloaded(false, ['standard', 'audio_description', 'original_version']);
      switches = render();
      assert.equal(switches.props.disabled, false);
      assert.deepEqual(switches.props.selected, [
        'standard',
        'audio_description',
        'original_version',
      ]);
    }
  });
});

test('an expiry notice wraps onto its own line instead of squeezing or clipping the title', async () => {
  await withServer(async load => {
    await asAdmin(load);
    const { videoRow } = await load('/src/new/components/contentRows.tsx');
    const { ContentTable } = await load('/src/new/components/ContentTable.tsx');
    const { default: VideoCard } = await load('/src/new/components/VideoCard.tsx');
    // The longest notice: less than a day left, the next calendar day, with date and time.
    const episode = ardEpisode(Date.now(), 0.5);
    const notice = html => {
      const match = /<span[^>]*data-expiry="[^"]*"[^>]*>/.exec(html);
      assert.ok(match, 'notice rendered');
      return match[0].match(/class="([^"]*)"/)[1].split(' ');
    };
    const table = routed(
      createElement(ContentTable, { kind: 'Video', rows: [videoRow(episode, null)] }),
    );
    // The title row holds the title and its badges only; the notice is a line of its own below them.
    const titleRow =
      /<div class="flex items-center gap-2">([\s\S]*?)<\/div><div class="truncate text-xs/.exec(
        table,
      );
    assert.ok(titleRow, 'title row');
    assert.doesNotMatch(titleRow[1], /data-expiry|Source: |Season|Audio Description/);
    assert.match(table, /Reschke Fernsehen<\/div>[\s\S]*data-expiry/);
    for (const html of [
      table,
      routed(createElement(VideoCard, { video: episode, refresh() {} })),
    ]) {
      const classes = notice(html);
      for (const kept of ['whitespace-nowrap', 'shrink-0', 'truncate'])
        assert.ok(!classes.includes(kept), kept);
      for (const wraps of ['whitespace-normal', 'max-w-full'])
        assert.ok(classes.includes(wraps), wraps);
      // The whole text stays in the page, readable without a tooltip.
      assert.match(html, /<time[^>]*>Leaves the Mediathek [^<]*, in [^<]*<\/time>/);
    }
  });
});

test('Videos hides later dates while details name the source', async () => {
  await withServer(async load => {
    const { Availability } = await load('/src/new/components/SourceBadges.tsx');
    const render = (item, path, everySource = false) =>
      renderToStaticMarkup(
        createElement(
          MemoryRouter,
          { initialEntries: [path] },
          createElement(Availability, { item, everySource }),
        ),
      );
    const later = ardEpisode(Date.now(), 30);
    assert.equal(render(later, '/videos/'), '');
    assert.match(render(ardEpisode(Date.now(), 1), '/videos'), /data-expiry="soon"/);
    assert.match(render(ardFilm({ active: false }), '/videos/'), /No Longer/);
    assert.match(render(later, '/channel/id/'), /Available Until/);
    assert.match(
      render(later, '/video/id', true),
      /Available on ARD Mediathek Until \d{4}-\d{2}-\d{2}/,
    );
  });
});

test('library sections route by kind and keep series and film holders off channel pages', async () => {
  await withServer(async load => {
    const { default: routes, sectionRedirect } = await load('/src/new/routes.ts');
    assert.equal(
      sectionRedirect('id', 'series', false, '/about/?query=text'),
      '/series/id/about/?query=text',
    );
    assert.equal(sectionRedirect('yt_films_holder', 'films', false, '/streams/'), '/films/');
    assert.equal(sectionRedirect('id', 'series', true, ''), null);
    assert.equal(sectionRedirect('id', 'channel', true, ''), '/channel/id');
    assert.equal(routes.Owner('id', 'episode'), '/series/id');
    assert.equal(routes.Owner('id', 'film'), '/films/');
    const { default: Channels } = await load('/src/new/pages/Channels.tsx');
    const { default: Films } = await load('/src/new/pages/Films.tsx');
    for (const [component, props, heading] of [
      [Channels, {}, 'Channels'],
      [Channels, { series: true }, 'Series'],
      [Films, {}, 'Films'],
    ]) {
      const html = routed(createElement(component, props));
      assert.match(html, new RegExp('<h1[^>]*>' + heading));
      assert.ok(html.includes(`aria-label="Search ${heading}"`));
    }
    const { default: Card } = await load('/src/new/components/VideoCard.tsx');
    const film = routed(createElement(Card, { video: ardFilm(), refresh() {} }));
    assert.match(film, /NDR/);
    assert.match(film, />2026</);
    assert.doesNotMatch(film, /href="\/channel\//);
    const { episodeGroups, sourceOf } = await load('/src/new/lib/sources.ts');
    const groups = episodeGroups(
      sourceOf(ardShow()),
      [ardEpisode(), ardEpisode(undefined, 30, { season: null })],
      { by: 'season', order: 'asc' },
      [['season', 'Season', 'asc']],
    );
    assert.deepEqual(
      groups.map(group => group.season),
      [2, 2026],
    );
  });
});

test('Subscribe from an OV episode selects only OV unless the show has a saved choice', async () => {
  await withServer(async load => {
    const { toggleVideoSubscription } = await load('/src/api/actions/updateChannelSubscription.ts');
    const video = ardEpisode();
    video.variant = 'original_version';
    const sent = [];
    const fetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      sent.push(JSON.parse(init.body));
      return Response.json({});
    };
    try {
      await toggleVideoSubscription(video);
      video.channel.channel_overwrites.subscriptions_variants = ['standard', 'audio_description'];
      await toggleVideoSubscription(video);
      video.channel.channel_overwrites.subscriptions_variants = null;
      video.channel.channel_subscribed = true;
      await toggleVideoSubscription(video);
      await toggleVideoSubscription({ ...video, channel: ardShow(), variant: 'standard' });
    } finally {
      globalThis.fetch = fetch;
    }
    assert.deepEqual(sent, [
      {
        channel_subscribed: true,
        channel_overwrites: { subscriptions_variants: ['original_version'] },
      },
      { channel_subscribed: true },
      { channel_subscribed: false },
      { channel_subscribed: true },
    ]);
  });
});
