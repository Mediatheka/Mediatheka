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
const videoMetadata = require('../src/new/videoMetadata.ts');
const routes = require('../src/new/routes.ts');

// Exercise page rendering with loaded API state; effects/network stay outside this seam.
function renderVideo(video, similar = [], userConfig = previewData().user, query = '', navigation) {
  const exports = {};
  let state = 0;
  runInNewContext(source, {
    exports,
    localStorage: { getItem: () => null },
    require: path => {
      if (path === '../lib/navigation') return { hasAppHistory: () => navigation?.history };
      if (path === '../ui/button')
        return {
          Button: ({ children, onClick }) => {
            if (navigation && Array.isArray(children) && children.includes('Back'))
              navigation.back = onClick;
            return null;
          },
        };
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
          useParams: () => ({ videoId: video.youtube_id }),
          useSearchParams: () => [new URLSearchParams(query)],
          useNavigate: () => navigation?.navigate,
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

// Similar videos render as the shared VideoCard, which has its own tests for lengths and state.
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
  assert.match(html, /Similar videos/);
  assert.doesNotMatch(renderVideo(current), /Similar videos/);
});

test('video page passes personal playback settings even for timestamp links', () => {
  const video = previewData().videos[0];
  assert.match(renderVideo(video), /autoplay=true theater=false speed=1/);
  const settings = { autoplay: false, theater_mode: true, playback_speed: 1.7 };
  assert.match(renderVideo(video, [], settings, 't=3'), /autoplay=false theater=true speed=1.7/);
});

test('Back uses history for every video and replaces a direct visit with its kind tab', () => {
  for (const [kind, tab] of [
    ['film', '/films/'],
    ['episode', '/series/'],
    ['video', '/videos/'],
  ]) {
    for (const history of [false, true]) {
      const calls = [];
      const navigation = { history, navigate: (...args) => calls.push(args) };
      renderVideo({ ...previewData().videos[0], kind }, [], undefined, '', navigation);
      navigation.back();
      assert.deepEqual(
        JSON.parse(JSON.stringify(calls)),
        history ? [[-1]] : [[tab, { replace: true }]],
      );
    }
  }
});
