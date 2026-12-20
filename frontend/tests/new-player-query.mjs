import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { previewData } from './fixtures/preview-data.mjs';

// Buttons lead with an icon; find them by their text.
const buttonText = node =>
  [node?.props?.children]
    .flat()
    .filter(child => typeof child === 'string')
    .join('');

const require = createRequire(import.meta.url);
const compile = path =>
  ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
const player = {};
runInNewContext(compile('../src/new/lib/player.ts'), { exports: player, URL });

function mountPlayer(options, getTimestamp) {
  const state = [],
    effects = [],
    cleanups = [],
    sponsorRequests = [];
  let cursor = 0,
    pending = [];
  const media = {
    duration: 120,
    currentTime: 0,
    textTracks: { addEventListener() {}, removeEventListener() {} },
    addEventListener() {},
    removeEventListener() {},
    play: async () => {},
    paused: true,
  };
  const jsx = (type, props, key) => {
    if (type === 'video') media.props = props;
    if (props?.ref) props.ref.current = type === 'video' ? media : { scrollIntoView() {} };
    return { type, props, key };
  };
  const exports = {};
  let resolveSponsor;
  const sponsorLookup = new Promise(resolve => {
    resolveSponsor = resolve;
  });
  runInNewContext(compile('../src/new/components/VideoPlayer/index.tsx'), {
    exports,
    AbortController,
    URL,
    document: { addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null },
    navigator: {},
    // The player polls the actual playback rate; a timer that never fires keeps the test process free.
    window: {
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
    },
    require: path => {
      if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (path === 'react')
        return {
          useRef: initial => {
            const i = cursor++;
            return (state[i] ??= { current: initial });
          },
          useState: initial => {
            const i = cursor++;
            if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
            return [
              state[i],
              value => {
                state[i] = typeof value === 'function' ? value(state[i]) : value;
              },
            ];
          },
          useCallback: (fn, deps) => {
            const i = cursor++;
            if (!state[i] || deps.some((v, n) => v !== state[i].deps[n])) state[i] = { fn, deps };
            return state[i].fn;
          },
          useEffect: (fn, deps) => {
            const i = cursor++;
            if (!effects[i] || deps.some((v, n) => v !== effects[i][n])) {
              effects[i] = deps;
              pending.push(() => {
                cleanups[i]?.();
                cleanups[i] = fn();
              });
            }
          },
        };
      if (path === 'react-router-dom') throw new Error('VideoPlayer must work outside a router');
      if (path.endsWith('/lib/player')) return player;
      if (path.endsWith('/getApiUrl')) return () => 'http://localhost';
      if (path.endsWith('/loadVideoSponsorBlock'))
        return (id, signal) => {
          sponsorRequests.push({ id, signal });
          return sponsorLookup;
        };
      return new Proxy({}, { get: () => () => null });
    },
  });
  const props = { video: previewData().videos[0], ...options };
  const shell = exports.default(props);
  const render = () => {
    cursor = 0;
    pending = [];
    shell.type({ ...props, timestamp: getTimestamp() });
    pending.forEach(fn => fn());
  };
  render();
  return {
    media,
    state,
    render,
    cleanups,
    sponsorRequests,
    resolveSponsor,
    exports,
    props,
    shell,
    jsx,
  };
}

for (const autoplay of [false, true]) {
  test(`opening a video resumes with personal defaults and autoplay ${autoplay}`, async () => {
    const { media, state, cleanups } = mountPlayer(
      { autoplay, defaultTheater: true, defaultSpeed: 1.7 },
      () => (autoplay ? null : '00:00:01.250'),
    );
    let attempts = 0;
    media.play = async () => {
      attempts++;
      throw new Error('Blocked');
    };
    media.props.onLoadedMetadata({ currentTarget: media });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(media.currentTime, autoplay ? 3 : 1.25);
    assert.equal(media.playbackRate, 1.7);
    assert.match(media.props.className, /85dvh/);
    assert.equal(attempts, Number(autoplay));
    assert.equal(state.includes('Playback couldn’t start. Try again.'), false);
    cleanups.forEach(cleanup => cleanup?.());
  });
}

test('same-video subtitle query changes seek without remounting media or resetting progress queue', async () => {
  let query = new URLSearchParams('videoId=local-video&t=00:00:01.250');
  const {
    media,
    state,
    render,
    cleanups,
    sponsorRequests,
    resolveSponsor,
    exports,
    props,
    shell,
    jsx,
  } = mountPlayer({}, () => query.get('t'));
  const queueRef = state.find(value => value?.current && typeof value.current === 'function');
  const queue = queueRef?.current;
  const search = {};
  const routes = {};
  runInNewContext(compile('../src/new/routes.ts'), { exports: routes });
  query.set('query', 'full:test');
  query.set('page', '2');
  const hits = ['00:00:03.125', '00:00:03.875'].map((subtitle_start, i) => ({
    subtitle_fragment_id: `hit-${i}`,
    youtube_id: 'local-video',
    title: 'Subtitle hit',
    subtitle_start,
    subtitle_end: '00:00:04.000',
    subtitle_line: 'Test',
    subtitle_channel: 'Fixture',
    subtitle_channel_id: 'channel',
    _score: 1,
  }));
  const pageSort = {};
  runInNewContext(compile('../src/new/lib/pageSort.ts'), {
    exports: pageSort,
    URLSearchParams,
    require: () => ({
      useSearchParams: () => [
        query,
        next => {
          query = next;
        },
      ],
    }),
  });
  const collectionQuery = {},
    collection = {};
  const operators = {};
  runInNewContext(compile('../src/new/lib/searchFilters.ts'), { exports: operators });
  runInNewContext(compile('../src/new/lib/collectionQuery.ts'), {
    exports: collectionQuery,
    require: () => operators,
  });
  runInNewContext(compile('../src/new/lib/useCollection.ts'), {
    exports: collection,
    URLSearchParams,
    require: path => {
      if (path === './collectionQuery') return collectionQuery;
      if (path === 'react')
        return { useState: () => [undefined, () => {}], useEffect() {}, useEffectEvent: fn => fn };
      if (path === 'react-router-dom')
        return { useSearchParams: () => [query], useLocation: () => ({ key: 'search' }) };
      if (path === '../../stores/UserConfigStore')
        return { useUserConfigStore: select => select({ userConfig: {} }) };
      throw new Error(path);
    },
  });
  runInNewContext(compile('../src/new/pages/Search.tsx'), {
    exports: search,
    URLSearchParams,
    require: path => {
      if (path === '../lib/searchFilters') return operators;
      if (path === '../lib/collectionQuery') return collectionQuery;
      if (path === '../lib/useCollection') return collection;
      if (path === '../lib/pageSort') return pageSort;
      if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (path === 'react')
        return {
          useRef: current => ({ current }),
          useState: initial => [
            initial ?? {
              key: JSON.stringify(['full:test', 0]),
              data: { queryType: 'full', results: { fulltext_results: hits } },
            },
            () => {},
          ],
          useEffect() {},
        };
      if (path === 'react-router-dom')
        return {
          useSearchParams: () => [
            query,
            update => {
              query = update(query);
            },
          ],
        };
      if (path === '../routes') return routes;
      return new Proxy({}, { get: () => () => null });
    },
  });
  const nodes = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type?.name === 'SubtitleResults') return walk(node.type(node.props));
    nodes.push(node);
    walk(node.props?.actions);
    walk(node.props?.children);
  };
  walk(search.default());
  // An excerpt opens the video page at its start; on that page a new ?t= seeks the mounted player.
  const excerpts = nodes.filter(node => buttonText(node) === 'Play Excerpt');
  assert.equal(excerpts.length, 2);
  for (const [i, position] of [3.125, 3.875].entries()) {
    const target = new URL(excerpts[i].props.to, 'http://localhost');
    assert.equal(
      target.pathname.replace(/\/$/, ''),
      routes.default.Video('local-video').replace(/\/$/, ''),
    );
    assert.equal(target.searchParams.get('t'), hits[i].subtitle_start);
    query = target.searchParams;
    render();
    assert.equal(media.currentTime, position);
  }
  assert.equal(exports.default(props).key, shell.key);
  assert.equal(queueRef.current, queue);
  query = new URLSearchParams('videoId=local-video');
  render();
  render();
  assert.equal(media.currentTime, 3.875);
  assert.deepEqual(
    sponsorRequests.map(({ id }) => id),
    ['local-video'],
  );
  cleanups.forEach(cleanup => cleanup?.());
  assert.equal(sponsorRequests[0].signal.aborted, true);
  const lateResult = { has_unlocked: false, segments: [{ actionType: 'skip', segment: [4, 6] }] };
  resolveSponsor(lateResult);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.includes(lateResult), false);
});

test('page sorting resets paging, preserves filters and restores playlist sequence', () => {
  let params = new URLSearchParams('page=3&type=custom');
  const sorts = {};
  runInNewContext(compile('../src/new/lib/pageSort.ts'), {
    exports: sorts,
    URLSearchParams,
    require: () => ({
      useSearchParams: () => [
        params,
        next => {
          params = next;
        },
      ],
    }),
  });
  const control = () => sorts.usePageSort(sorts.playlistVideoSorts);
  assert.equal(control().toggle, undefined);
  control().setBy('duration');
  assert.equal(control().order, 'desc');
  assert.equal(params.toString(), 'type=custom&sort=duration');
  control().toggle();
  assert.equal(control().order, 'asc');
  control().setBy('title');
  assert.equal(control().order, 'asc');
  control().setBy('position');
  assert.equal(params.toString(), 'type=custom');
  assert.equal(control().by, 'position');
});

test('search menus preserve terms, sync typed filters and drop incompatible filters', () => {
  const filters = {};
  runInNewContext(compile('../src/new/lib/searchFilters.ts'), { exports: filters });
  const parse = filters.searchFilters;
  const terms = '+linux -"home server" "type:video"';
  assert.equal(parse('').select('short'), 'type:short ');
  assert.equal(parse('type:short ' + terms).result, 'short');
  assert.equal(parse('type:short ' + terms).clear(), terms);
  assert.equal(
    parse('channel:linux subscribed:yes').set('active', 'no'),
    'channel: active:no subscribed:yes linux',
  );
  assert.equal(parse('playlist:linux subscribed:yes').select('video'), 'type:video linux');
  assert.equal(
    parse('full:linux lang:en source:auto').set('lang', 'de'),
    'full: lang:de source:auto linux',
  );
  assert.equal(parse('linux').set('lang', 'en'), 'full: lang:en linux');
  assert.equal(parse('type:audiobook author').select('all'), 'author');
  assert.equal(
    parse('video:linux channel:abc active:yes').select('short'),
    'type:short active:yes channel:abc linux',
  );
});
