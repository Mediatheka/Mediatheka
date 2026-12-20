import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { previewData } from './fixtures/preview-data.mjs';

const require = createRequire(import.meta.url);
const source = ts.transpileModule(
  readFileSync(new URL('../src/new/pages/Video.tsx', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
).outputText;
const nav = {};
runInNewContext(
  ts.transpileModule(
    readFileSync(new URL('../src/new/components/SettingsNav.tsx', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText,
  {
    exports: nav,
    require: path => {
      if (path === '../lib/revealCurrentTab') return require('../src/new/lib/revealCurrentTab.ts');
      if (path === 'react-router-dom')
        return { Link: 'a', useLocation: () => ({ pathname: '/video/item' }) };
      if (path === '../routes') return require('../src/new/routes.ts');
      if (path.startsWith('react')) return require(path);
      return {};
    },
  },
);
const videoMetadata = require('../src/new/videoMetadata.ts');
const routes = require('../src/new/routes.ts');

// Exercise page rendering with loaded API state; effects/network stay outside this seam.
function renderVideo(video, similar = [], userConfig = previewData().user, query = '') {
  const exports = {};
  let state = 0;
  runInNewContext(source, {
    exports,
    localStorage: { getItem: () => null },
    require: path => {
      if (path === '../ui/button') return { Button: 'button' };
      if (path === '../components/SettingsNav') return nav;
      if (path === 'react/jsx-runtime') return require(path);
      if (path === 'react')
        return {
          useState: initial => {
            const index = state++;
            if (index === 0) return [video, () => {}];
            if (index === 2) return [similar, () => {}];
            return [typeof initial === 'function' ? initial() : initial, () => {}];
          },
          useEffect: () => {},
          useRef: current => ({ current }),
        };
      if (path === 'react-router-dom')
        return {
          Link: ({ children }) => children,
          useParams: () => ({ videoId: video?.youtube_id ?? 'loading' }),
          useSearchParams: () => [new URLSearchParams(query)],
          useNavigate: () => () => {},
          useLocation: () => ({}),
        };
      if (path.endsWith('/UserConfigStore'))
        return { useUserConfigStore: select => select({ userConfig }) };
      if (path === '../components/VideoPlayer')
        return ({ autoplay, defaultTheater, defaultSpeed }) =>
          `autoplay=${autoplay} theater=${defaultTheater} speed=${defaultSpeed}`;
      if (path === '../components/Collection')
        return {
          Collection: ({ children }) => children,
          CollectionItem: ({ children }) => children,
        };
      if (path === '../routes') return routes;
      if (path === '../videoMetadata') return videoMetadata;
      if (path.endsWith('/AppSettingsStore'))
        return {
          useAppSettingsStore: () => ({
            appSettingsConfig: { application: {} },
          }),
        };
      return new Proxy({}, { get: () => () => null });
    },
  });
  return renderToStaticMarkup(exports.default());
}

test('video page renders without a comments section', () => {
  const html = renderVideo(previewData().videos[0]);
  assert.match(html, /Local fixture video/);
  assert.doesNotMatch(html, /Comments/);
});

// Similar Videos render as the shared VideoCard, which has its own tests for lengths and state.
test('video page leaves the length to the player and lists similar videos', () => {
  const [video] = previewData().videos;
  const current = {
    ...video,
    player: { ...video.player, duration: 1578, duration_str: '26m 18s' },
  };
  const similar = {
    ...video,
    youtube_id: 'similar',
    player: { ...video.player, duration: 3600, duration_str: '1h' },
  };
  const html = renderVideo(current, [similar]);
  assert.doesNotMatch(html, /Duration/);
  assert.match(html, /Similar Videos/);
  assert.doesNotMatch(renderVideo(current), /Similar Videos/);
});

test('video page passes personal playback settings even for timestamp links', () => {
  const video = previewData().videos[0];
  assert.match(renderVideo(video), /autoplay=true theater=false speed=1/);
  const settings = { autoplay: false, theater_mode: true, playback_speed: 1.7 };
  assert.match(renderVideo(video, [], settings, 't=3'), /autoplay=false theater=true speed=1.7/);
});

test('video has no Back button and marks only its known parent in Video', () => {
  for (const [kind, tab] of [
    ['film', 'Films'],
    ['episode', 'Series'],
    ['video', 'Channels'],
    [undefined, undefined],
  ]) {
    const html = renderVideo(kind ? { ...previewData().videos[0], kind } : undefined);
    assert.doesNotMatch(html, /\bBack\b/);
    assert.match(html, /<nav[^>]*aria-label="Video".*Library.*Channels.*Series.*Films.*<\/nav>/);
    assert.deepEqual(
      [...html.matchAll(/<a[^>]*aria-current="([^"]+)"[^>]*>([^<]+)/g)].map(([, value, name]) => [
        value,
        name,
      ]),
      tab ? [['true', tab]] : [],
    );
  }
});
