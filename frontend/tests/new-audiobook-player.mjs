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

// The audiobook player: resuming, moving through parts and chapters, saving progress, and the controls.

function load(path, imports = {}, globals = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    { exports, URL, Intl, require: name => imports[name] || {}, ...globals },
  );
  return exports;
}
const plain = value => JSON.parse(JSON.stringify(value));
const zustand = {
  create: initial => {
    let state;
    const set = next =>
      (state = { ...state, ...(typeof next === 'function' ? next(state) : next) });
    state = initial(set);
    const hook = select => select(state);
    hook.getState = () => state;
    hook.setState = set;
    return hook;
  },
};
const loaded = [];
const audiobooks = {
  loadBook: async id => (loaded.push(id), books[id]),
};
const player = load('../src/new/lib/audiobookPlayer.ts', { './audiobooks': audiobooks, zustand });

const part = (position, youtube_id, rest = {}) => ({
  position,
  source_position: position,
  youtube_id,
  title: `Part ${position}`,
  duration: 600,
  chapters: [],
  status: 'ready',
  error: null,
  file_name: null,
  stream_url: `/api/audiobooks/1/parts/${youtube_id}/audio/`,
  ...rest,
});
const chapters = [
  { start: 0, end: 100, title: 'Prologue' },
  { start: 100, end: 400, title: 'Theseus' },
  { start: 400, end: 600, title: null },
];
const fall = {
  id: 1,
  title: 'Fall of Civilizations',
  author: 'Paul Cooper',
  part_count: 4,
  cover_url: '/api/audiobooks/1/cover/',
  progress: null,
  parts: [
    part(3, 'ccccccccccc', { status: 'pending', stream_url: null }),
    part(1, 'aaaaaaaaaaa', { chapters }),
    part(2, 'bbbbbbbbbbb', { duration: null }),
    part(4, 'ddddddddddd', { status: 'skipped_unavailable', stream_url: null }),
  ],
};
const books = {};
const progress = (youtube_id, position, rest = {}) => ({
  youtube_id,
  part: 1,
  position,
  finished: false,
  listened: position,
  updated_at: '2026-12-11T10:00:00Z',
  ...rest,
});

books[1] = fall;
books[2] = { ...fall, id: 2 };

test('only downloaded parts play, in reading order, from where the account left off', () => {
  assert.deepEqual(
    player.playableParts(fall).map(item => item.youtube_id),
    ['aaaaaaaaaaa', 'bbbbbbbbbbb'],
  );
  assert.deepEqual(plain(player.resumeSpot(fall)), { index: 0, time: 0 });
  assert.deepEqual(plain(player.resumeSpot({ ...fall, progress: progress('bbbbbbbbbbb', 42) })), {
    index: 1,
    time: 42,
  });
  // Finished: listening again starts at the beginning.
  assert.deepEqual(
    plain(
      player.resumeSpot({ ...fall, progress: progress('bbbbbbbbbbb', 42, { finished: true }) }),
    ),
    { index: 0, time: 0 },
  );
  // The saved part cannot play (removed, or not downloaded): the next one that can, from its start.
  assert.deepEqual(
    plain(player.resumeSpot({ ...fall, progress: progress('zzzzzzzzzzz', 42, { part: 1 }) })),
    { index: 1, time: 0 },
  );
  assert.equal(player.resumeSpot({ ...fall, parts: [fall.parts[0]] }), null);
  // The book ends with its last part that may still download, not with the last one ready now.
  assert.equal(player.bookEnds(fall, { position: 2 }), false);
  assert.equal(player.bookEnds({ ...fall, parts: fall.parts.slice(1) }, { position: 2 }), true);
});

test('skipping crosses parts by their lengths and stops at an unknown one', () => {
  const lengths = [600, 300, null];
  const length = index => lengths[index];
  assert.deepEqual(plain(player.stepped(3, { index: 0, time: 590 }, 30, length)), {
    index: 1,
    time: 20,
  });
  assert.deepEqual(plain(player.stepped(3, { index: 1, time: 10 }, -30, length)), {
    index: 0,
    time: 580,
  });
  assert.deepEqual(plain(player.stepped(3, { index: 0, time: 10 }, -30, length)), {
    index: 0,
    time: 0,
  });
  // The last part: no further than its end.
  assert.deepEqual(plain(player.stepped(2, { index: 1, time: 290 }, 30, length)), {
    index: 1,
    time: 300,
  });
  // An unknown length ends the step at that part.
  assert.deepEqual(plain(player.stepped(3, { index: 2, time: 10 }, 900, length)), {
    index: 2,
    time: 910,
  });
});

test('previous and next go by chapter inside a part and by part between them', () => {
  const parts = player.playableParts(fall);
  assert.equal(player.chapterAt(chapters, 0), 0);
  assert.equal(player.chapterAt(chapters, 150), 1);
  assert.equal(player.chapterAt([], 150), -1);
  assert.deepEqual(plain(player.nextSpot(parts, { index: 0, time: 150 })), { index: 0, time: 400 });
  assert.deepEqual(plain(player.nextSpot(parts, { index: 0, time: 450 })), { index: 1, time: 0 });
  assert.equal(player.nextSpot(parts, { index: 1, time: 10 }), null);
  // Well into a chapter: back to its start; near its start: the chapter before.
  assert.deepEqual(plain(player.previousSpot(parts, { index: 0, time: 150 })), {
    index: 0,
    time: 100,
  });
  assert.deepEqual(plain(player.previousSpot(parts, { index: 0, time: 101 })), {
    index: 0,
    time: 0,
  });
  // At a part's start: the last chapter of the part before.
  assert.deepEqual(plain(player.previousSpot(parts, { index: 1, time: 1 })), {
    index: 0,
    time: 400,
  });
  assert.deepEqual(plain(player.previousSpot(parts, { index: 0, time: 1 })), {
    index: 0,
    time: 0,
  });
});

test('the speed is remembered within 0.75–2×', () => {
  const store = new Map();
  const storage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
  assert.equal(player.readSpeed(storage), 1);
  player.storeSpeed(1.5, storage);
  assert.equal(player.readSpeed(storage), 1.5);
  store.set('audiobook-speed', '3');
  assert.equal(player.readSpeed(storage), 1);
  assert.deepEqual([...player.SPEEDS], [0.75, 1, 1.25, 1.5, 1.75, 2]);
});

test('any page starts a book; each start is a new session', async () => {
  const state = () => player.useAudiobookPlayer.getState();
  assert.equal(player.playBook(fall), true);
  assert.deepEqual(plain(state().start), { index: 0, time: 0 });
  const session = state().session;
  // The book in the bar goes on from where it is, without reading saved progress that may be behind it.
  assert.equal(await player.resumeBook(1), true);
  assert.deepEqual(loaded, []);
  assert.equal(state().session, session);
  assert.deepEqual(plain(state().request), { action: 'play', serial: 1 });
  // Pause asks the bar too; the bar reports playing, so every play control for the book follows it.
  player.pauseBook();
  assert.deepEqual(plain(state().request), { action: 'pause', serial: 2 });
  player.useAudiobookPlayer.setState({ playing: true });
  assert.equal(player.useBookPlaying(1), true);
  assert.equal(player.useBookPlaying(2), false);
  // Another book is read afresh, so it starts where it was last saved.
  assert.equal(await player.resumeBook(2), true);
  assert.deepEqual(loaded, [2]);
  assert.equal(state().book.id, 2);
  assert.equal(state().session, session + 1);
  // A new book starts paused until its audio plays, with no request left over from the last one.
  assert.equal(state().playing, false);
  assert.equal(state().request, null);
  assert.equal(await player.resumeBook(1), true);
  assert.deepEqual(loaded, [2, 1]);
  assert.equal(player.playBook({ ...fall, parts: [] }), false);
  assert.equal(state().book.id, 1);
  player.noteSaved();
  assert.equal(state().saved, 1);
  player.useAudiobookPlayer.setState({ playing: true });
  player.closePlayer();
  assert.equal(state().book, null);
  assert.equal(state().playing, false);
});

test('the player bar names every control and links back to the book', async () => {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const { PlayerBar } = await server.ssrLoadModule('/src/new/components/AudiobookPlayer.tsx');
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        {},
        createElement(PlayerBar, { book: fall, start: { index: 0, time: 150 } }),
      ),
    );
    assert.match(html, /<section aria-label="Audiobook Player"/);
    assert.match(html, /href="\/audiobooks\/\?book=1"[^>]*>Fall of Civilizations</);
    assert.match(html, /Paul Cooper · Part 1 of 4 · Theseus/);
    for (const label of [
      'Previous Chapter',
      'Back 30 Seconds',
      'Play',
      'Forward 30 Seconds',
      'Next Chapter',
      'Speed',
      'Chapter',
      'Close Player',
    ])
      assert.match(html, new RegExp(`aria-label="${label}"`), label);
    assert.match(html, /aria-label="Position in Part 1"[^>]*aria-valuetext="0:02:30 of 0:10:00"/);
    assert.match(html, /<option value="1" selected="">Theseus<\/option>/);
    assert.match(html, /<option value="2">Chapter 3<\/option>/);
    assert.match(html, /<audio src="\/api\/audiobooks\/1\/parts\/aaaaaaaaaaa\/audio\/"/);
    // A part without chapters moves by part.
    const second = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        {},
        createElement(PlayerBar, { book: fall, start: { index: 1, time: 0 } }),
      ),
    );
    assert.match(second, /aria-label="Previous Part"/);
    assert.match(second, /aria-label="Next Part"[^>]*disabled=""/);
    assert.doesNotMatch(second, /aria-label="Chapter"/);
  } finally {
    await server.close();
    globalThis.window = previous;
  }
});
