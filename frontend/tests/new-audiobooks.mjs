import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, createMemoryRouter } from 'react-router-dom';
import ts from 'typescript';
import { createServer } from 'vite';

function load(path, imports = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports, URL, Intl, require: name => imports[name] || {} },
  );
  return exports;
}

// Objects made inside the VM have its prototypes; compare them as plain data.
const plain = value => JSON.parse(JSON.stringify(value));
const requests = [];
const answers = {};
const settings = {
  settingsError: error => error?.message || 'Request failed. Try again.',
  objectData: value => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('not an object');
    return value;
  },
  requestJson: async (path, init = {}, isData) => {
    requests.push([
      path,
      init.method ?? 'GET',
      init.body ? JSON.parse(init.body) : undefined,
      isData,
      init.keepalive,
    ]);
    return answers[path];
  },
};
const zustand = {
  create: initial => {
    let state = initial();
    const hook = select => select(state);
    hook.getState = () => state;
    hook.setState = next => (state = { ...state, ...next });
    return hook;
  },
};
const audiobooks = load('../src/new/lib/audiobooks.ts', { './settings': settings, zustand });

const book = (id, rest = {}) => ({
  id,
  title: `Book ${id}`,
  author: 'Author',
  narrator: null,
  series: null,
  volume: null,
  year: null,
  language: 'en',
  source_kind: 'video',
  playlist_id: null,
  youtube_title: `YouTube ${id}`,
  channel_name: null,
  follow: false,
  part_order: 'playlist',
  unfinished: false,
  status: 'ready',
  error: null,
  needs_details: false,
  part_count: 1,
  ready_parts: 1,
  skipped_parts: 0,
  duration: 3600,
  chapter_count: 0,
  cover_youtube_id: 'abcdefghijk',
  cover_url: `/api/audiobooks/${id}/cover/`,
  created_at: `2026-12-0${id}T10:00:00Z`,
  updated_at: `2026-12-0${id}T10:00:00Z`,
  progress: null,
  ...rest,
});

const library = [
  book(1, {
    title: 'Blindsight',
    author: 'Peter Watts',
    narrator: 'Zachary Reed',
    duration: 35868,
  }),
  book(2, {
    title: 'Fall of Civilizations',
    author: 'Paul Cooper',
    source_kind: 'playlist',
    status: 'downloading',
    unfinished: true,
    part_count: 8,
    ready_parts: 2,
    skipped_parts: 1,
    duration: 90000,
    progress: { listened: 600, finished: false },
  }),
  book(3, {
    title: 'Gav and Bob',
    author: null,
    status: 'needs_details',
    needs_details: true,
    unfinished: true,
  }),
  book(4, {
    title: 'Monte Cristo',
    author: 'Alexandre Dumas',
    series: 'Classics',
    status: 'error',
    unfinished: true,
  }),
  book(5, {
    title: 'Hound',
    author: 'Arthur Conan Doyle',
    progress: { listened: 3600, finished: true },
  }),
  book(6, { title: 'Queued book', status: 'queued', unfinished: true }),
];

test('each status reads as the page shows it', () => {
  const labels = library.map(item => plain(audiobooks.statusView(item)));
  assert.deepEqual(
    labels.map(view => view.label),
    ['Ready', 'Downloading 3/8', 'Needs Details', 'Error', 'Ready', 'Queued'],
  );
  assert.deepEqual(labels[1].ready, { done: 3, total: 8 });
  assert.equal(labels[2].tone, 'destructive');
  // Ready, but not in the library: a part is still missing.
  assert.equal(audiobooks.statusView(book(7, { unfinished: true })).label, 'Unfinished');
  assert.deepEqual(
    library.map(item => audiobooks.listening(item)),
    ['new', 'progress', 'new', 'new', 'finished', 'new'],
  );
  assert.equal(audiobooks.busy(library[1]), true);
  assert.equal(audiobooks.busy(library[0]), false);
});

test('filters, sorts and searches the library', () => {
  const titles = options => audiobooks.shownBooks(library, options).map(item => item.title);
  const all = { filter: 'all', sort: 'recent', query: '' };
  assert.deepEqual(titles(all), [
    'Queued book',
    'Hound',
    'Monte Cristo',
    'Gav and Bob',
    'Fall of Civilizations',
    'Blindsight',
  ]);
  assert.deepEqual(titles({ ...all, filter: 'progress' }), ['Fall of Civilizations']);
  assert.deepEqual(titles({ ...all, filter: 'finished' }), ['Hound']);
  assert.equal(titles({ ...all, filter: 'new' }).length, 4);
  assert.deepEqual(titles({ ...all, sort: 'title' }).slice(0, 2), [
    'Blindsight',
    'Fall of Civilizations',
  ]);
  assert.deepEqual(titles({ ...all, sort: 'length' })[0], 'Fall of Civilizations');
  assert.deepEqual(titles({ ...all, sort: 'progress' }).slice(0, 2), [
    'Hound',
    'Fall of Civilizations',
  ]);
  // An unknown author sorts first; equal authors by title.
  assert.deepEqual(titles({ ...all, sort: 'author' })[0], 'Gav and Bob');
  // Every word must match title, author, narrator or series.
  assert.deepEqual(titles({ ...all, query: 'zachary' }), ['Blindsight']);
  assert.deepEqual(titles({ ...all, query: 'dumas classics' }), ['Monte Cristo']);
  assert.deepEqual(titles({ ...all, query: 'nothing here' }), []);
});

test('the edit form turns text into details the API takes', () => {
  const draft = plain(
    audiobooks.draftOf({
      title: 'Blindsight',
      author: null,
      narrator: 'Zachary Reed',
      series: null,
      volume: '1',
      year: 2006,
      language: null,
      description: '',
    }),
  );
  assert.deepEqual(draft, {
    title: 'Blindsight',
    author: '',
    narrator: 'Zachary Reed',
    series: '',
    volume: '1',
    year: '2006',
    language: '',
    description: '',
  });
  assert.deepEqual(plain(audiobooks.detailsOf({ ...draft, author: ' Peter Watts ' })), {
    title: 'Blindsight',
    author: 'Peter Watts',
    narrator: 'Zachary Reed',
    series: null,
    volume: '1',
    year: 2006,
    language: null,
    description: '',
  });
  assert.throws(() => audiobooks.detailsOf({ ...draft, title: ' ' }), /title/);
  assert.throws(() => audiobooks.detailsOf({ ...draft, year: '20x6' }), /year/);
  assert.throws(() => audiobooks.detailsOf({ ...draft, volume: 'x'.repeat(17) }), /volume/);
});

test('placing a part moves it and shifts the others, and stops at the ends', () => {
  assert.deepEqual(plain(audiobooks.placed(['a', 'b', 'c'], 1, 0)), ['b', 'a', 'c']);
  assert.deepEqual(plain(audiobooks.placed(['a', 'b', 'c'], 1, 2)), ['a', 'c', 'b']);
  assert.deepEqual(plain(audiobooks.placed(['a', 'b', 'c', 'd'], 0, 3)), ['b', 'c', 'd', 'a']);
  assert.deepEqual(plain(audiobooks.placed(['a', 'b', 'c', 'd'], 3, 1)), ['a', 'd', 'b', 'c']);
  const items = ['a', 'b', 'c'];
  assert.equal(audiobooks.placed(items, 0, -1), items);
  assert.equal(audiobooks.placed(items, 2, 3), items);
  assert.equal(audiobooks.placed(items, 1, 1), items);
  assert.equal(audiobooks.duration(35868), '9 h 58 min');
  assert.equal(audiobooks.duration(1256), '21 min');
  assert.equal(audiobooks.clock(3725), '1:02:05');
});

test('answers are checked; the feature switch is read from the health features', () => {
  assert.throws(() => audiobooks.validateLibrary({ books: [{ id: 'x' }] }), /Invalid/);
  assert.equal(
    audiobooks.validateLibrary({ available: true, root: '/audiobooks', books: library }).books
      .length,
    6,
  );
  assert.throws(() => audiobooks.validateBook(library[0]), /Invalid/);
  assert.throws(() => audiobooks.validateProposal({ source_kind: 'channel' }), /Invalid/);
  assert.equal(audiobooks.audiobooksEnabled({ features: { audiobooks: { enabled: true } } }), true);
  assert.equal(
    audiobooks.audiobooksEnabled({ features: { audiobooks: { enabled: false } } }),
    false,
  );
  assert.equal(audiobooks.audiobooksEnabled({ status: 'ok', features: {} }), false);
});

test('the page talks to /api/audiobooks/ with the shapes the server takes', async () => {
  requests.length = 0;
  const detail = { ...library[1], description: '', folder: '/x', library_folder: '/x', parts: [] };
  for (const path of [
    '/api/audiobooks/',
    '/api/audiobooks/2/',
    '/api/audiobooks/2/order/',
    '/api/audiobooks/2/parts/',
    '/api/audiobooks/2/parts/B965f8AcNbw/',
  ])
    answers[path] = detail;
  answers['/api/audiobooks/continue/'] = { books: [library[1]] };
  answers['/api/audiobooks/2/progress/'] = { youtube_id: 'aaaaaaaaaaa', position: 12 };
  answers['/api/health/features/'] = { features: { audiobooks: { enabled: true } } };
  answers['/api/audiobooks/preview/'] = { folder: '/audiobooks/A/B', files: ['B.m4a'] };
  const details = {
    title: 'B',
    author: 'A',
    narrator: null,
    series: null,
    volume: null,
    year: null,
    language: null,
    description: '',
  };
  const proposal = {
    source_kind: 'playlist',
    playlist_id: 'PL1',
    youtube_title: 'Playlist',
    channel_name: 'Channel',
    details,
    needs_details: false,
    part_order: 'playlist',
    parts: [
      {
        youtube_id: 'aaaaaaaaaaa',
        title: 'One',
        duration: 60,
        chapter_count: null,
        available: true,
      },
      {
        youtube_id: 'bbbbbbbbbbb',
        title: null,
        duration: null,
        chapter_count: null,
        available: false,
      },
    ],
    folder: '/audiobooks/A/B',
    files: ['B.m4a'],
  };
  const create = plain(
    audiobooks.createRequest(proposal, details, { part_order: 'reversed', follow: true }),
  );
  // The parts stay in the playlist's order; the server turns them around.
  assert.deepEqual(
    create.parts.map(part => part.youtube_id),
    ['aaaaaaaaaaa', 'bbbbbbbbbbb'],
  );
  assert.deepEqual([create.part_order, create.follow], ['reversed', true]);
  const video = plain(
    audiobooks.createRequest({ ...proposal, source_kind: 'video', playlist_id: null }, details, {
      part_order: 'playlist',
      follow: false,
    }),
  );
  assert.equal('part_order' in video || 'follow' in video, false);
  await audiobooks.createBook(create);
  await audiobooks.updateBook(2, { follow: false });
  await audiobooks.orderBook(2, ['bbbbbbbbbbb', 'aaaaaaaaaaa'], 'reversed');
  await audiobooks.orderBook(2, ['aaaaaaaaaaa', 'bbbbbbbbbbb']);
  await audiobooks.appendParts(2, [proposal.parts[0]]);
  await audiobooks.downloadAgain(2);
  await audiobooks.removePart(2, 'B965f8AcNbw');
  await audiobooks.deleteBook(2);
  assert.deepEqual(
    plain(await audiobooks.loadContinue()).map(item => item.id),
    [2],
  );
  await audiobooks.saveProgress(2, { youtube_id: 'aaaaaaaaaaa', position: 12 });
  await audiobooks.saveProgress(2, { position: 13 }, true);
  assert.deepEqual(
    plain(
      await audiobooks.previewFolder('video', details, [
        { youtube_id: 'aaaaaaaaaaa', title: 'One' },
      ]),
    ),
    { folder: '/audiobooks/A/B', files: ['B.m4a'] },
  );
  assert.equal(await audiobooks.loadAudiobooksFeature(), true);
  assert.equal(audiobooks.useAudiobooksFeature.getState().enabled, true);
  assert.deepEqual(
    requests.map(([path, method]) => `${method} ${path}`),
    [
      'POST /api/audiobooks/',
      'PATCH /api/audiobooks/2/',
      'PUT /api/audiobooks/2/order/',
      'PUT /api/audiobooks/2/order/',
      'POST /api/audiobooks/2/parts/',
      'POST /api/audiobooks/2/download/',
      'DELETE /api/audiobooks/2/parts/B965f8AcNbw/',
      'DELETE /api/audiobooks/2/',
      'GET /api/audiobooks/continue/',
      'PUT /api/audiobooks/2/progress/',
      'PUT /api/audiobooks/2/progress/',
      'POST /api/audiobooks/preview/',
      'GET /api/health/features/',
    ],
  );
  assert.deepEqual(requests[2][2], {
    youtube_ids: ['bbbbbbbbbbb', 'aaaaaaaaaaa'],
    part_order: 'reversed',
  });
  assert.deepEqual(requests[3][2], { youtube_ids: ['aaaaaaaaaaa', 'bbbbbbbbbbb'] });
  assert.deepEqual(requests[9][2], { youtube_id: 'aaaaaaaaaaa', position: 12 });
  assert.deepEqual([requests[10][2], requests[10][4]], [{ position: 13 }, true]);
  assert.equal(requests[9][4], undefined);
  assert.deepEqual(requests[4][2], {
    parts: [{ youtube_id: 'aaaaaaaaaaa', title: 'One', duration: 60, available: true }],
  });
});

test('the library grid shows cover, title, people, series and status', async () => {
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const page = await server.ssrLoadModule('/src/new/pages/Audiobooks.tsx');
    const { useAudiobooksFeature } = await server.ssrLoadModule('/src/new/lib/audiobooks.ts');
    const { useUserAccountStore } = await server.ssrLoadModule('/src/stores/UserAccountStore.ts');
    const html = renderToStaticMarkup(
      createElement(page.LibraryGrid, { books: library, onResume: () => {}, onOpen: () => {} }),
    );
    const cards = html.split('<li>').slice(1);
    assert.equal(cards.length, 6);
    assert.match(cards[0], /data-slot="card"/);
    assert.match(cards[0], /aspect-video/);
    // A ready book carries no status badge.
    assert.match(cards[0], /src="\/api\/audiobooks\/1\/cover\/\?v=/);
    assert.match(cards[0], /Blindsight[\s\S]*Peter Watts · read by Zachary Reed[\s\S]*9 h 58 min/);
    assert.match(cards[0], /data-slot="badge"[^>]*>EN<\/span>[\s\S]*Blindsight/);
    assert.doesNotMatch(cards[0], /Ready|9 h 58 min · EN/);
    assert.match(cards[1], /Downloading 3\/8[\s\S]*8 parts[\s\S]*24 h 50 min left/);
    assert.match(cards[1], /aria-label="Downloaded"/);
    assert.match(cards[1], /aria-label="Resume Fall of Civilizations"/);
    assert.match(cards[1], /aria-label="Listened"/);
    assert.match(cards[1], /conic-gradient.* 1%, transparent 0/);
    assert.match(cards[4], /aria-label="Listen Again /);
    assert.doesNotMatch(cards[4], /aria-label="Listened"/);
    const unavailable = renderToStaticMarkup(
      createElement(page.BookCard, {
        book: book(7, { ready_parts: 0 }),
        onOpen: () => {},
        onResume: () => {},
      }),
    );
    assert.doesNotMatch(unavailable, /aria-pressed/);
    assert.match(cards[2], /Needs Details[\s\S]*Unknown Author/);
    assert.match(cards[3], /Error[\s\S]*Classics/);
    assert.match(cards[4], /Finished/);
    assert.match(cards[5], /Queued/);
    for (const card of cards) assert.match(card, /<img[^>]*alt=""/);

    // Turned off, the page says so and asks nothing of the server. Rendering on the server reads the initial state.
    Object.assign(useAudiobooksFeature.getInitialState(), { enabled: false });
    for (const [account, link] of [
      [{ can_manage_app: true, can_administer: true }, true],
      [{ can_manage_app: false, can_administer: false }, false],
    ]) {
      Object.assign(useUserAccountStore.getInitialState(), { userAccount: account });
      const off = renderToStaticMarkup(
        createElement(MemoryRouter, {}, createElement(page.default)),
      );
      assert.match(off, /Audiobooks are turned off\./);
      assert.equal(/href="\/settings\/audio\/"/.test(off), link);
    }
    // Unknown, the page neither loads books nor offers changes; a failed check offers a retry.
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { can_manage_app: true, can_administer: true },
    });
    Object.assign(useAudiobooksFeature.getInitialState(), { enabled: undefined, error: '' });
    const unknown = renderToStaticMarkup(
      createElement(MemoryRouter, {}, createElement(page.default)),
    );
    assert.match(unknown, /Checking whether audiobooks are turned on…/);
    assert.doesNotMatch(unknown, /Add Audiobook|Loading audiobooks/);
    Object.assign(useAudiobooksFeature.getInitialState(), { error: 'Request failed (502)' });
    const failed = renderToStaticMarkup(
      createElement(MemoryRouter, {}, createElement(page.default)),
    );
    assert.match(
      failed,
      /role="alert"[^>]*>Could not check[\s\S]*Request failed \(502\)[\s\S]*Retry/,
    );
    assert.doesNotMatch(failed, /Add Audiobook/);
    Object.assign(useAudiobooksFeature.getInitialState(), { enabled: true, error: '' });
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { can_manage_app: false, can_administer: false },
    });
    const ordinary = renderToStaticMarkup(
      createElement(MemoryRouter, {}, createElement(page.default)),
    );
    assert.match(ordinary, /Loading audiobooks…/);
    assert.doesNotMatch(ordinary, /Add Audiobook/);
    Object.assign(useUserAccountStore.getInitialState(), {
      userAccount: { can_manage_app: true, can_administer: true },
    });
    const admin = renderToStaticMarkup(
      createElement(MemoryRouter, {}, createElement(page.default)),
    );
    assert.doesNotMatch(admin, /Add Audiobook/);
  } finally {
    await server.close();
    globalThis.window = previous;
  }
});

test('the fixture server keeps an audiobook library behind the switch', async () => {
  const { createPreviewServer } = await import('./new-ui-browser-server.mjs');
  const preview = createPreviewServer();
  const address = await preview.listen(0);
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: response.status,
      data: response.status === 204 ? null : await response.json(),
    };
  };
  try {
    assert.equal((await call('/api/health/features/')).data.features.audiobooks.enabled, false);
    assert.equal((await call('/api/audiobooks/')).status, 503);
    await call('/api/audiobooks/settings/', 'PUT', { enabled: true });
    assert.equal((await call('/api/health/features/')).data.features.audiobooks.enabled, true);
    const listed = (await call('/api/audiobooks/')).data;
    assert.equal(audiobooks.validateLibrary(listed).books.length, 5);
    assert.deepEqual([...new Set(listed.books.map(item => item.status))].sort(), [
      'downloading',
      'error',
      'needs_details',
      'ready',
    ]);
    const proposal = audiobooks.validateProposal(
      (await call('/api/audiobooks/lookup/', 'POST', { links: 'a\nb' })).data,
    );
    assert.equal(proposal.needs_details, true);
    const created = await call(
      '/api/audiobooks/',
      'POST',
      audiobooks.createRequest(
        proposal,
        { ...proposal.details, author: 'Someone' },
        {
          part_order: 'playlist',
          follow: false,
        },
      ),
    );
    assert.equal(created.status, 201);
    const id = audiobooks.validateBook(created.data).id;
    const ids = created.data.parts.map(part => part.youtube_id);
    assert.equal(
      (await call(`/api/audiobooks/${id}/order/`, 'PUT', { youtube_ids: ids.slice(1) })).status,
      400,
    );
    const ordered = await call(`/api/audiobooks/${id}/order/`, 'PUT', {
      youtube_ids: [...ids].reverse(),
    });
    assert.deepEqual(
      ordered.data.parts.map(part => part.youtube_id),
      [...ids].reverse(),
    );
    // The source order stays with the parts.
    assert.deepEqual(
      ordered.data.parts.map(part => part.source_position),
      [2, 1],
    );
    // A part goes; the last one stays.
    const [last, gone] = [...ids].reverse();
    const removed = await call(`/api/audiobooks/${id}/parts/${gone}/`, 'DELETE');
    assert.deepEqual(
      audiobooks.validateBook(removed.data).parts.map(part => [part.position, part.youtube_id]),
      [[1, last]],
    );
    assert.equal((await call(`/api/audiobooks/${id}/parts/${last}/`, 'DELETE')).status, 409);
    // Listening: saved progress puts the book first in Continue listening; every ready part plays a short tone.
    const saved = await call('/api/audiobooks/4/progress/', 'PUT', {
      youtube_id: 'localbook09',
      position: 12,
    });
    assert.deepEqual([saved.data.part, saved.data.position, saved.data.finished], [3, 12, false]);
    assert.equal(saved.data.listened, 26373 * 2 + 12);
    const started = (await call('/api/audiobooks/continue/')).data.books;
    assert.deepEqual(
      started.map(item => item.id),
      [4, 1],
    );
    const audio = await fetch(`${base}/api/audiobooks/4/parts/localbook07/audio/`, {
      headers: { Range: 'bytes=0-3' },
    });
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get('content-type'), 'audio/wav');
    assert.equal(await audio.text(), 'RIFF');
    assert.equal((await fetch(`${base}/api/audiobooks/4/parts/localbook08/audio/`)).status, 404);
    const renamed = await call(`/api/audiobooks/${id}/`, 'PATCH', { title: 'Renamed' });
    assert.match(renamed.data.library_folder, /\/Someone\/1898 - Renamed$/);
    assert.equal((await call(`/api/audiobooks/${id}/cover/`)).status, 404);
    assert.equal((await call(`/api/audiobooks/${id}/`, 'DELETE')).status, 204);
    assert.equal((await call(`/api/audiobooks/${id}/`)).status, 404);
  } finally {
    await preview.close();
  }
});

// A tiny hook runtime: enough to call a component or hook again with its state, and to press its buttons.
function hookRuntime() {
  const slots = [];
  let index = 0;
  const react = {
    useState: initial => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[slot],
        value => (slots[slot] = typeof value === 'function' ? value(slots[slot]) : value),
      ];
    },
    useRef: initial => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = { current: initial };
      return slots[slot];
    },
    useEffect: () => {},
    useCallback: callback => callback,
  };
  return {
    react,
    render: call => {
      index = 0;
      return call();
    },
  };
}
const jsxRuntime = {
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
  Fragment: 'Fragment',
};
function loadTsx(path, imports, globals = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    { exports, URL, Intl, require: name => imports[name] || {}, ...globals },
  );
  return exports;
}

test('preset orders come from the source places, so a manual order keeps them', () => {
  const parts = [
    { position: 1, source_position: 2, youtube_id: 'b' },
    { position: 2, source_position: 3, youtube_id: 'c' },
    { position: 3, source_position: 1, youtube_id: 'a' },
    // Found later in a playlist read in reverse: before the first place.
    { position: 4, source_position: 0, youtube_id: 'z' },
  ];
  assert.deepEqual(plain(audiobooks.presetOrder(parts, 'playlist')), ['z', 'a', 'b', 'c']);
  assert.deepEqual(plain(audiobooks.presetOrder(parts, 'reversed')), ['c', 'b', 'a', 'z']);
  assert.equal(audiobooks.orderKind(parts), 'manual');
  const reread = ids =>
    ids.map((id, index) => ({ ...parts.find(p => p.youtube_id === id), position: index + 1 }));
  assert.equal(audiobooks.orderKind(reread(['z', 'a', 'b', 'c'])), 'playlist');
  assert.equal(audiobooks.orderKind(reread(['c', 'b', 'a', 'z'])), 'reversed');
});

test('a failed feature check stays unknown and names the error', async () => {
  const failing = load('../src/new/lib/audiobooks.ts', {
    './settings': {
      ...settings,
      requestJson: async () => {
        throw new Error('Request failed (502)');
      },
    },
    zustand,
  });
  assert.equal(await failing.loadAudiobooksFeature(), undefined);
  const state = failing.useAudiobooksFeature.getState();
  assert.equal(state.enabled, undefined);
  assert.equal(state.error, 'Request failed (502)');
});

test('a lookup belongs to its links: a change drops it, also while it runs', async () => {
  const runtime = hookRuntime();
  const pending = [];
  const row = {
    state: { phase: 'idle', message: '' },
    run: async action => {
      try {
        await action();
        row.state = { phase: 'saved', message: '' };
      } catch (caught) {
        row.state = { phase: 'error', message: caught.message };
      }
    },
    clear: () => (row.state = { phase: 'idle', message: '' }),
  };
  const { useLookup } = load('../src/new/lib/useLookup.ts', {
    react: runtime.react,
    './settingsRow': { useRowSave: () => row },
    './audiobooks': {
      lookUp: links => new Promise((resolve, reject) => pending.push({ links, resolve, reject })),
    },
  });
  const hook = () => runtime.render(() => useLookup('Look Up'));
  hook().setLinks('a');
  let looking = hook().look();
  // Changed while the lookup runs: its answer is dropped, an error too.
  hook().setLinks('b');
  pending.shift().resolve({ source_kind: 'video', parts: [] });
  await looking;
  assert.equal(hook().proposal, undefined);
  looking = hook().look();
  hook().setLinks('c');
  pending.shift().reject(new Error('old error'));
  await looking;
  assert.equal(row.state.phase, 'saved');
  // A finished lookup shows until the links change, and stays gone when they change back.
  looking = hook().look();
  pending.shift().resolve({ source_kind: 'video', parts: [], marker: 'c' });
  await looking;
  assert.equal(hook().proposal.marker, 'c');
  hook().setLinks('c ');
  assert.equal(hook().proposal, undefined);
  hook().setLinks('c');
  assert.equal(hook().proposal, undefined);
});

test('links handed over in the address are filled in and looked up once', async () => {
  const runtime = hookRuntime();
  const effects = [];
  runtime.react.useEffect = effect => effects.push(effect);
  const asked = [];
  const row = { state: { phase: 'idle', message: '' }, run: action => action(), clear: () => {} };
  const { useLookup } = load('../src/new/lib/useLookup.ts', {
    react: runtime.react,
    './settingsRow': { useRowSave: () => row },
    './audiobooks': {
      lookUp: async links => (asked.push(links), { source_kind: 'playlist', parts: [] }),
    },
  });
  const handed = 'https://www.youtube.com/playlist?list=PL1';
  const hook = () => runtime.render(() => useLookup('Look Up', undefined, handed));
  assert.equal(hook().links, handed);
  for (const effect of effects.splice(0)) await effect();
  hook();
  for (const effect of effects.splice(0)) await effect();
  await new Promise(resolve => setTimeout(resolve));
  assert.deepEqual(asked, [handed]);
  assert.equal(hook().proposal.source_kind, 'playlist');
  // Without handed links nothing is asked.
  const plainRuntime = hookRuntime();
  const none = [];
  plainRuntime.react.useEffect = effect => none.push(effect);
  const empty = load('../src/new/lib/useLookup.ts', {
    react: plainRuntime.react,
    './settingsRow': { useRowSave: () => row },
    './audiobooks': { lookUp: async links => (asked.push(links), {}) },
  });
  plainRuntime.render(() => empty.useLookup('Look Up'));
  for (const effect of none) await effect();
  assert.equal(asked.length, 1);
});

test('the cover asks again for a new revision; download again confirms replacing recordings', async () => {
  const runtime = hookRuntime();
  const sheet = loadTsx('../src/new/components/AudiobookSheet.tsx', {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '../lib/audiobooks': audiobooks,
  });
  const cover = updated_at =>
    runtime.render(() => sheet.Cover({ book: book(1, { updated_at }), className: '' }));
  const first = cover('2026-12-01T10:00:00Z');
  assert.equal(first.type, 'img');
  first.props.onError();
  assert.equal(cover('2026-12-01T10:00:00Z').type, 'div');
  // The download fetched cover.jpg and the book changed: its new address is tried.
  assert.equal(cover('2026-12-02T10:00:00Z').type, 'img');

  const asked = [];
  let ran = 0;
  const button = (ready_parts, answer) =>
    sheet.DownloadAgain({
      book: book(1, { ready_parts }),
      busy: false,
      confirm: async options => (asked.push(options), answer),
      run: async () => ran++,
    });
  const replacing = button(2, false);
  assert.equal(replacing.props.variant, 'destructive');
  await replacing.props.onClick();
  assert.equal(ran, 0);
  assert.equal(asked[0].variant, 'destructive');
  assert.match(asked[0].description, /replaces the recording/);
  await button(2, true).props.onClick();
  assert.equal(ran, 1);
  // Nothing downloaded yet: nothing to replace, no confirm.
  const fresh = button(0, false);
  assert.equal(fresh.props.variant, 'secondary');
  await fresh.props.onClick();
  assert.equal(ran, 2);
  assert.equal(asked.length, 2);
});

test('a book whose download failed still loads: its "error" field is data, not a failed request', async () => {
  const answers = [];
  const { requestJson } = load('../src/new/lib/settings.ts', {
    '../../functions/APIClient': { __esModule: true, default: async () => answers.shift() },
  });
  const failed = {
    ...book(4, { status: 'error', error: '1 part could not be downloaded.' }),
    parts: [],
    library_folder: '/x',
  };
  // APIClient puts any answer with an "error" key into its error slot.
  answers.push({ status: 200, error: failed });
  assert.equal((await requestJson('/api/audiobooks/4/', {}, value => value?.id === 4)).id, 4);
  answers.push({ status: 200, error: failed });
  await assert.rejects(requestJson('/api/audiobooks/4/'), /1 part could not be downloaded/);
  answers.push({ status: 503, error: { error: 'Audiobooks are turned off.' } });
  await assert.rejects(
    requestJson('/api/audiobooks/4/', {}, () => true),
    /turned off/,
  );
  // Every call that answers a book says so.
  requests.length = 0;
  answers['/api/audiobooks/4/'] = failed;
  for (const call of [
    () => audiobooks.loadBook(4),
    () => audiobooks.updateBook(4, { follow: false }),
    () => audiobooks.orderBook(4, []),
    () => audiobooks.appendParts(4, []),
    () => audiobooks.createBook({}),
  ])
    await call().catch(() => {});
  assert.equal(requests.length, 5);
  for (const [path, , , isData] of requests) {
    assert.equal(typeof isData, 'function', path);
    assert.equal(isData(failed), true);
    assert.equal(isData({ error: 'Audiobook not found' }), false);
  }
});

test('the language takes any code the API does and suggests every ISO 639-1 language', async () => {
  const draft = plain(
    audiobooks.draftOf({
      title: 'T',
      author: null,
      narrator: null,
      series: null,
      volume: null,
      year: null,
      language: null,
      description: '',
    }),
  );
  for (const code of ['gsw', 'de-AT', 'sr-Latn', 'yo'])
    assert.equal(audiobooks.detailsOf({ ...draft, language: ` ${code} ` }).language, code);
  for (const code of ['German', 'DE', 'de_AT', 'x'])
    assert.throws(() => audiobooks.detailsOf({ ...draft, language: code }), /language/);
  const previous = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost' } };
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const { DetailsForm } = await server.ssrLoadModule('/src/new/components/AudiobookForm.tsx');
    const html = renderToStaticMarkup(
      createElement(DetailsForm, {
        id: 'x',
        draft: { ...draft, language: 'gsw' },
        onChange: () => {},
      }),
    );
    assert.match(html, /<input[^>]*id="x-language"[^>]*list="x-languages"[^>]*value="gsw"/);
    const suggested = [...html.matchAll(/<option value="([a-z]{2})"/g)].map(match => match[1]);
    assert.equal(suggested.length, 183);
    assert.ok(['en', 'yo', 'zu', 'gd'].every(code => suggested.includes(code)));
    assert.match(html, /<option value="yo">Yoruba<\/option>/);
    assert.match(html, /id="x-language-name"[^>]*>Swiss German</);
  } finally {
    await server.close();
    globalThis.window = previous;
  }
});

test('the library is read again 5 s after the last answer, never cutting a slow one off', async () => {
  // A hook runtime that runs effects whose dependencies changed, with timers under the test's control.
  const slots = [];
  const effects = [];
  let index = 0;
  let pendingEffects = [];
  const react = {
    useState: initial => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[slot],
        value => (slots[slot] = typeof value === 'function' ? value(slots[slot]) : value),
      ];
    },
    useCallback: callback => {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = callback;
      return slots[slot];
    },
    useEffect: (effect, deps) => {
      const slot = index++;
      const old = effects[slot];
      if (!old || deps.some((dep, at) => !Object.is(dep, old.deps[at])))
        pendingEffects.push({ slot, effect, deps });
    },
  };
  const timers = [];
  const requests = [];
  const exports = {};
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../src/new/lib/useLibrary.ts', import.meta.url), 'utf8'),
      {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
      },
    ).outputText,
    {
      exports,
      AbortController,
      setTimeout: (callback, ms) => timers.push({ callback, ms }) - 1,
      clearTimeout: id => (timers[id] = null),
      require: name =>
        ({
          react,
          './audiobooks': {
            busy: audiobooks.busy,
            loadLibrary: signal =>
              new Promise((resolve, reject) => requests.push({ signal, resolve, reject })),
          },
          './settings': settings,
        })[name],
    },
  );
  let listened = 0;

  const render = async () => {
    index = 0;
    pendingEffects = [];
    const value = exports.useLibrary(true, listened);
    for (const { slot, effect, deps } of pendingEffects) {
      effects[slot]?.cleanup?.();
      effects[slot] = { deps, cleanup: effect() };
    }
    await new Promise(resolve => setImmediate(resolve));
    return value;
  };
  const live = () => timers.filter(Boolean);
  const downloading = {
    available: true,
    root: '/audiobooks',
    books: [book(1, { status: 'downloading' })],
  };
  await render();
  assert.equal(requests.length, 1);
  requests[0].resolve(downloading);
  await render();
  await render();
  assert.equal(live().length, 1);
  assert.equal(live()[0].ms, 5000);
  // The poll fires: the next request runs, and no timer cuts it off however long it takes.
  live()[0].callback();
  await render();
  assert.equal(requests.length, 2);
  await render();
  await render();
  assert.equal(live().length, 0);
  assert.equal(requests[1].signal.aborted, false);
  requests[1].resolve(downloading);
  await render();
  await render();
  assert.equal(live().length, 1);
  // Settled downloads stop the polling.
  live()[0].callback();
  await render();
  requests[2].resolve({ ...downloading, books: [book(1)] });
  await render();
  await render();
  assert.equal(live().length, 0);
  assert.equal((await render()).library.books[0].status, 'ready');
  // Saved progress reads the library again.

  listened = 1;
  await render();
  assert.equal(requests.length, 4);
  requests[3].resolve({
    ...downloading,
    books: [book(1, { progress: { listened: 60, finished: false } })],
  });
  await render();
  assert.equal((await render()).library.books[0].progress.listened, 60);
});

test('a connection test answered after the address changed is dropped', async () => {
  const runtime = hookRuntime();
  const rows = {};
  const useRowSave = label =>
    (rows[label] ??= {
      state: { phase: 'idle', message: '' },
      run: async action => {
        try {
          await action();
          rows[label].state = { phase: 'saved', message: '' };
          return true;
        } catch (caught) {
          rows[label].state = { phase: 'error', message: caught.message };
          return false;
        }
      },
    });
  const tests = [];
  const changes = [];
  const { AudiobookshelfRows } = loadTsx('../src/new/components/AudiobookSettings.tsx', {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '../lib/settingsRow': { useRowSave },
    './useConfirm': { useConfirm: () => ({ confirm: async () => true, dialog: null }) },
    '../lib/settingsTopics': load('../src/new/lib/settingsTopics.ts', {
      '../routes': load('../src/new/routes.ts'),
    }),
    '../lib/audiobookSettings': {
      saveAudiobookshelf: async update => ({
        url: update.url ?? null,
        api_key_set: false,
        library_id: null,
        library_name: null,
      }),
      testAudiobookshelf: () => new Promise(resolve => tests.push(resolve)),
    },
  });
  const connection = {
    url: 'https://abs.example.com',
    api_key_set: true,
    library_id: null,
    library_name: null,
  };
  const find = (node, match) => {
    if (!node || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = find(child, match);
        if (found) return found;
      }
      return undefined;
    }
    if (match(node)) return node;
    return find(node.props?.children, match);
  };
  const text = node =>
    Array.isArray(node) ? node.map(text).join('') : typeof node === 'string' ? node : '';
  const render = () =>
    runtime.render(() =>
      AudiobookshelfRows({ connection, onChange: value => changes.push(value) }),
    );
  const tree = render();
  const testButton = find(tree, node => text(node.props?.children).includes('Test Connection'));
  const urlField = find(tree, node => node.props?.id === 'abs-url');
  testButton.props.onClick();
  // The address changes while Audiobookshelf is asked.
  await urlField.props.onSave('https://other.example.com');
  tests.shift()({
    libraries: [{ id: 'lib', name: 'Old server books' }],
    settings: { ...connection, library_id: 'lib', library_name: 'Old server books' },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    changes.map(change => change.url),
    ['https://other.example.com'],
  );
  assert.match(rows.Connection.state.message, /changed during the test/);
  const select = find(render(), node => node.props?.id === 'abs-library');
  assert.doesNotMatch(JSON.stringify(select.props.children), /Old server books/);
  // A test of an unchanged connection fills the list.
  find(render(), node => text(node.props?.children).includes('Test Connection')).props.onClick();
  tests.shift()({ libraries: [{ id: 'lib2', name: 'New books' }], settings: connection });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.Connection.state.phase, 'saved');
  assert.match(
    JSON.stringify(find(render(), node => node.props?.id === 'abs-library').props.children),
    /New books/,
  );
});

// Fall of Civilizations lists the Bronze Age Collapse twice, as two videos with one title.
const fallParts = [
  ['fallofrome1', '1. Roman Britain'],
  ['B965f8AcNbw', '2. The Bronze Age Collapse'],
  ['prlK8iY7blk', '2. The Bronze Age Collapse'],
  ['fallofmaya1', '3. The Maya'],
].map(([youtube_id, title], index) => ({
  position: index + 1,
  source_position: index + 1,
  youtube_id,
  title,
  duration: 60,
  chapters: [],
  status: 'ready',
  error: null,
  file_name: null,
  stream_url: null,
}));
const loadSheet = (runtime, globals) =>
  loadTsx(
    '../src/new/components/AudiobookSheet.tsx',
    {
      react: runtime.react,
      'react/jsx-runtime': jsxRuntime,
      '../lib/audiobooks': audiobooks,
      'lucide-react': new Proxy({}, { get: (_, name) => name }),
    },
    { setTimeout, clearTimeout, ...globals },
  );
// Renders the components named in a jsx stub tree (by function name), so their output can be inspected.
function expand(node, names) {
  if (Array.isArray(node)) return node.map(item => expand(item, names));
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function' && names.includes(node.type.name))
    return expand(node.type(node.props), names);
  const children = node.props?.children;
  return children === undefined
    ? node
    : { ...node, props: { ...node.props, children: expand(children, names) } };
}
// Every element below a node of the jsx stub, functions called with their props.
function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object') return [];
  const children = node.props?.children;
  return [node, ...elements(children)];
}
const text = node =>
  Array.isArray(node)
    ? node.map(text).join('')
    : node && typeof node === 'object'
      ? text(node.props?.children)
      : node === undefined || node === null || node === false
        ? ''
        : String(node);

test('parts carry their number as a badge; administrators remove one after a destructive confirm', async () => {
  const runtime = hookRuntime();
  const sheet = loadSheet(runtime);
  const badge = item => item.props.children.find(child => child?.type === 'span');
  const asked = [];
  const removed = [];
  let answer = false;
  const list = (parts, remove) => runtime.render(() => sheet.Parts({ parts, remove }));
  const remove = {
    busy: false,
    confirm: async options => (asked.push(options), answer),
    run: async part => removed.push(part.youtube_id),
  };
  const shown = list(fallParts, remove);
  const rows = shown.props.children;
  // Titles carry their own numbers; the part number stays apart from them, in a grey badge.
  assert.deepEqual(
    rows.map(row => [text(badge(row)), badge(row).props.className.includes('bg-muted')]),
    [
      ['1', true],
      ['2', true],
      ['3', true],
      ['4', true],
    ],
  );
  const trash = row => elements(row).find(node => node.props?.['aria-label']?.startsWith('Remove'));
  const bronze = trash(rows[1]);
  assert.equal(bronze.props['aria-label'], 'Remove Part 2, 2. The Bronze Age Collapse');
  assert.equal(trash(rows[2]).props['aria-label'], 'Remove Part 3, 2. The Bronze Age Collapse');
  await bronze.props.onClick();
  assert.deepEqual(removed, []);
  assert.equal(asked[0].variant, 'destructive');
  assert.equal(asked[0].icon, 'Trash2');
  assert.equal(asked[0].actionLabel, 'Remove Part');
  assert.match(asked[0].description, /file is deleted/);
  answer = true;
  await bronze.props.onClick();
  assert.deepEqual(removed, ['B965f8AcNbw']);
  // No trash for listeners, nor for the only part (deleting the book removes that).
  assert.equal(list(fallParts).props.children.map(trash).filter(Boolean).length, 0);
  assert.equal(
    list(fallParts.slice(0, 1), remove).props.children.map(trash).filter(Boolean).length,
    0,
  );
});

test('the order editor moves parts by their grip with drag or arrow keys and announces the place', () => {
  const runtime = hookRuntime();
  const sheet = loadSheet(runtime);
  const saved = [];
  const row = { state: { phase: 'idle' } };
  const editor = () =>
    runtime.render(() =>
      sheet.Reorder({ parts: fallParts, row, onSave: ids => saved.push(ids), onCancel: () => {} }),
    );
  const ids = () =>
    elements(editor())
      .filter(node => node.type === 'li')
      .map(node => node.props['data-part']);
  const grips = () =>
    elements(editor()).filter(node => node.props?.['aria-label']?.startsWith('Move Part'));
  const announced = () =>
    text(elements(editor()).find(node => node.props?.['aria-live'] === 'polite'));
  // Only grips move parts: no arrow buttons.
  assert.equal(
    elements(editor()).filter(node => /^(ArrowUp|ArrowDown)$/.test(node.type)).length,
    0,
  );
  const first = grips()[0];
  assert.equal(first.props['aria-describedby'], 'part-order-hint');
  assert.match(
    text(elements(editor()).find(node => node.props?.id === 'part-order-hint')),
    /arrow keys/,
  );
  const key = (index, name) => {
    let prevented = false;
    grips()[index].props.onKeyDown({ key: name, preventDefault: () => (prevented = true) });
    return prevented;
  };
  assert.equal(key(1, 'ArrowDown'), true);
  assert.deepEqual(ids(), ['fallofrome1', 'prlK8iY7blk', 'B965f8AcNbw', 'fallofmaya1']);
  assert.equal(announced(), '“2. The Bronze Age Collapse” is now part 3 of 4.');
  key(0, 'ArrowUp');
  assert.deepEqual(ids(), ['fallofrome1', 'prlK8iY7blk', 'B965f8AcNbw', 'fallofmaya1']);
  assert.equal(announced(), '“1. Roman Britain” is now part 1 of 4.');
  assert.equal(key(0, 'Tab'), false);

  // Dragging: the list holds the pointer, so the row follows it past several rows. The held row lifts and moves
  // with the pointer; the rows it passes slide up to open its place; the order changes when it is let go.
  const list = () => elements(editor()).find(node => node.type === 'ol');
  const rows = () => elements(editor()).filter(node => node.type === 'li');
  const captured = [];
  const boxes = [0, 40, 80, 120].map(top => ({
    getBoundingClientRect: () => ({ top, height: 40 }),
  }));
  const pointer = y => ({
    pointerId: 1,
    clientX: 10,
    clientY: y,
    currentTarget: {
      closest: selector => ({
        setPointerCapture: id => captured.push([selector, id]),
        children: boxes,
      }),
    },
  });
  grips()[0].props.onPointerDown(pointer(20));
  assert.deepEqual(captured, [['ol', 1]]);
  assert.match(rows()[0].props.style.transform, /translateY\(0px\) scale\(1\.02\)/);
  assert.match(rows()[0].props.className, /shadow-lg/);
  list().props.onPointerMove(pointer(90));
  // Held over the second row's place: only that row moved up.
  assert.deepEqual(
    rows().map(row => row.props.style.transform),
    ['translateY(70px) scale(1.02)', 'translateY(-40px)', 'translateY(0px)', 'translateY(0px)'],
  );
  list().props.onPointerMove(pointer(150));
  assert.deepEqual(
    rows()
      .slice(1)
      .map(row => row.props.style.transform),
    ['translateY(-40px)', 'translateY(-40px)', 'translateY(-40px)'],
  );
  // Numbers show where each would be if the row landed now.
  assert.deepEqual(
    rows().map(row => text(row.props.children.find(child => child?.type === 'span'))),
    ['4', '1', '2', '3'],
  );
  // The others slide (unless motion is reduced); the held row follows the pointer without lag.
  assert.match(rows()[1].props.className, /transition-transform[^"]*motion-reduce:transition-none/);
  assert.equal(rows()[0].props.style.transition, 'none');
  assert.deepEqual(ids(), ['fallofrome1', 'prlK8iY7blk', 'B965f8AcNbw', 'fallofmaya1']);
  list().props.onPointerUp();
  assert.deepEqual(ids(), ['prlK8iY7blk', 'B965f8AcNbw', 'fallofmaya1', 'fallofrome1']);
  assert.equal(announced(), '“1. Roman Britain” is now part 4 of 4.');
  assert.equal(rows()[0].props.style, undefined);
  // Once the drag ended, moves change nothing.
  list().props.onLostPointerCapture();
  list().props.onPointerMove(pointer(20));
  assert.deepEqual(ids(), ['prlK8iY7blk', 'B965f8AcNbw', 'fallofmaya1', 'fallofrome1']);
  const save = elements(editor()).find(node => text(node).trim() === 'Save Order');
  save.props.onClick();
  assert.deepEqual(plain(saved), [['prlK8iY7blk', 'B965f8AcNbw', 'fallofmaya1', 'fallofrome1']]);
});

test('a released row glides into its place, and lands even when its transition never ends', () => {
  const runtime = hookRuntime();
  const timers = [];
  const cleared = [];
  const sheet = loadSheet(runtime, {
    matchMedia: () => ({ matches: false }),
    setTimeout: (run, ms) => timers.push({ run, ms }) - 1,
    clearTimeout: id => cleared.push(id),
  });
  const editor = () =>
    runtime.render(() =>
      sheet.Reorder({
        parts: fallParts,
        row: { state: { phase: 'idle' } },
        onSave: () => {},
        onCancel: () => {},
      }),
    );
  const rows = () => elements(editor()).filter(node => node.type === 'li');
  const ids = () => rows().map(node => node.props['data-part']);
  const list = () => elements(editor()).find(node => node.type === 'ol');
  const boxes = [0, 40, 80, 120].map(top => ({
    getBoundingClientRect: () => ({ top, height: 40 }),
  }));
  const pointer = y => ({
    pointerId: 1,
    clientY: y,
    currentTarget: { closest: () => ({ setPointerCapture: () => {}, children: boxes }) },
  });
  const grip = () =>
    elements(editor()).find(node => node.props?.['aria-label']?.startsWith('Move Part 1'));
  const before = ['fallofrome1', 'B965f8AcNbw', 'prlK8iY7blk', 'fallofmaya1'];
  assert.deepEqual(ids(), before);

  // Released between places: the row glides to its slot first.
  grip().props.onPointerDown(pointer(20));
  list().props.onPointerMove(pointer(75));
  list().props.onPointerUp();
  assert.deepEqual(ids(), before);
  assert.equal(rows()[0].props.style.transform, 'translateY(40px) scale(1)');
  assert.equal(rows()[0].props.style.transition, 'transform 200ms ease-out');
  assert.equal(timers.length, 1);
  assert.ok(timers[0].ms > 200);
  // No transitionend: the fallback lands it.
  timers[0].run();
  assert.deepEqual(ids(), ['B965f8AcNbw', 'fallofrome1', 'prlK8iY7blk', 'fallofmaya1']);
  assert.equal(rows()[1].props.style, undefined);

  // With transitionend, the row lands then and the fallback is cancelled.
  const held = elements(editor()).find(node =>
    node.props?.['aria-label']?.startsWith('Move Part 2'),
  );
  held.props.onPointerDown(pointer(60));
  list().props.onPointerMove(pointer(5));
  list().props.onPointerUp();
  const moving = rows()[1];
  moving.props.onTransitionEnd({ target: moving, currentTarget: moving });
  assert.deepEqual(ids(), before);
  assert.ok(cleared.includes(1));
});

test('a dragged row lands where its middle passes the others, which open a gap of its height', () => {
  const rows = [
    { top: 0, height: 40 },
    { top: 40, height: 60 },
    { top: 100, height: 40 },
  ];
  assert.equal(audiobooks.dropIndex(rows, 0, 0), 0);
  assert.equal(audiobooks.dropIndex(rows, 0, 49), 0);
  assert.equal(audiobooks.dropIndex(rows, 0, 51), 1);
  assert.equal(audiobooks.dropIndex(rows, 0, 101), 2);
  assert.equal(audiobooks.dropIndex(rows, 2, -91), 1);
  assert.equal(audiobooks.dropIndex(rows, 2, -101), 0);
  assert.deepEqual(
    [0, 1, 2].map(index => audiobooks.dragShift(rows, index, 0, 2)),
    [0, -40, -40],
  );
  assert.deepEqual(
    [0, 1, 2].map(index => audiobooks.dragShift(rows, index, 2, 0)),
    [40, 40, 0],
  );
  assert.equal(audiobooks.slotOffset(rows, 0, 2), 100);
  assert.equal(audiobooks.slotOffset(rows, 2, 1), -60);
  assert.equal(audiobooks.slotOffset(rows, 1, 1), 0);
});

test('the book panel plays, resumes or plays again, and marks the book finished or not', async () => {
  const runtime = hookRuntime();
  const played = [];
  const saved = [];
  const paused = [];
  let playing = null;
  const rows = {};
  const sheet = loadTsx('../src/new/components/AudiobookSheet.tsx', {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '../lib/audiobooks': {
      ...audiobooks,
      saveProgress: async (id, change) => saved.push([id, change]),
      loadBook: async id => ({ ...detail, id, progress: { ...detail.progress, finished: true } }),
    },
    '../lib/audiobookPlayer': {
      resumeBook: async id => (played.push(id), true),
      resumeSpot: book => (book.parts.some(item => item.status === 'ready') ? {} : null),
      useBookPlaying: id => id === playing,
      pauseBook: () => paused.push(playing),
    },
    '../lib/settingsRow': {
      useRowSave: label =>
        (rows[label] ??= {
          state: { phase: 'idle' },
          run: async action => (await action(), true),
        }),
    },
    'lucide-react': new Proxy({}, { get: (_, name) => name }),
  });
  const detail = {
    ...book(2, { duration: 1000, progress: { listened: 250, finished: false, position: 250 } }),
    parts: fallParts,
  };
  const panel = (value, changed = () => {}) =>
    expand(
      runtime.render(() => sheet.Listening({ book: value, onChanged: changed })),
      ['PlayToggle'],
    );
  const buttons = node => elements(node).filter(item => item.props?.onClick);
  const label = node => text(node).trim();
  let shown = panel(detail);
  assert.deepEqual(buttons(shown).map(label), ['Resume', 'Mark Finished']);
  assert.match(text(shown), /0:04:10 of 0:16:40/);
  assert.match(text(shown), /25%/);
  assert.equal(buttons(shown)[0].props['aria-description'], undefined);
  buttons(shown)[0].props.onClick();
  assert.deepEqual(played, [2]);
  assert.equal(buttons(shown)[0].props['aria-pressed'], false);
  // Playing in the bar: the same button pauses it, as the card does.
  playing = 2;
  shown = panel(detail);
  assert.deepEqual(buttons(shown).map(label), ['Pause', 'Mark Finished']);
  assert.equal(buttons(shown)[0].props['aria-pressed'], true);
  buttons(shown)[0].props.onClick();
  assert.deepEqual([played, paused], [[2], [2]]);
  // Another book playing does not change this one's button.
  playing = 3;
  assert.deepEqual(buttons(panel(detail)).map(label), ['Resume', 'Mark Finished']);
  playing = null;
  const changed = [];
  buttons(panel(detail, value => changed.push(value)))[1].props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(plain(saved), [[2, { finished: true }]]);
  assert.equal(changed[0].progress.finished, true);
  shown = panel({ ...detail, progress: { ...detail.progress, finished: true } });
  assert.deepEqual(buttons(shown).map(label), ['Listen Again', 'Mark Unfinished']);
  shown = panel({ ...detail, progress: null });
  assert.deepEqual(buttons(shown).map(label), ['Play', 'Mark Finished']);
  // The whole book to keep, for every account; parts missing on YouTube do not hold it back.
  const link = node => elements(node).find(item => item.type === 'a');
  const here = fallParts.map((item, index) => ({
    ...item,
    status: index === 0 ? 'ready' : 'skipped_unavailable',
  }));
  shown = panel({ ...detail, parts: here });
  assert.equal(link(shown).props.href, '/api/audiobooks/2/file/');
  assert.equal(link(shown).props.download, true);
  assert.equal(label(link(shown)), 'Download File');
  // Nothing downloaded yet: nothing to play.
  shown = panel({
    ...detail,
    progress: null,
    parts: fallParts.map(item => ({ ...item, status: 'pending' })),
  });
  assert.equal(buttons(shown)[0].props.disabled, true);
  assert.match(text(shown), /once a part is downloaded/);
  // Nor to keep: the button stays, off.
  assert.equal(link(shown), undefined);
  assert.ok(
    elements(shown).some(item => item.props?.disabled === true && label(item) === 'Download File'),
  );
});

test('continue listening shows library cards with a play button on the cover', () => {
  const runtime = hookRuntime();
  const page = loadTsx('../src/new/pages/Audiobooks.tsx', {
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '../lib/audiobooks': audiobooks,
    '../components/collectionLayout': loadTsx('../src/new/components/collectionLayout.ts', {
      react: { createContext: () => ({}) },
    }),
    '../components/Collection': { CollectionItem: 'CollectionItem' },
    '../components/ProgressPie': { ProgressPie: 'ProgressPie' },
    '../components/AudiobookSheet': {
      Cover: 'Cover',
      StatusBadge: 'StatusBadge',
      PlayToggle: 'PlayToggle',
    },
    'lucide-react': new Proxy({}, { get: (_, name) => name }),
  });
  assert.equal(page.ContinueListening({ books: [], onOpen: () => {}, onResume: () => {} }), null);
  const opened = [];
  const resumed = [];
  const started = book(2, {
    title: 'Fall of Civilizations',
    duration: 7200,
    progress: { listened: 1800, finished: false },
  });
  const row = expand(
    page.ContinueListening({
      books: [started],
      onOpen: item => opened.push(item.id),
      onResume: item => resumed.push(item.id),
    }),
    ['BookCard'],
  );
  const heading = elements(row).find(node => node.type === 'h2');
  assert.equal(text(heading), 'Continue Listening');
  // The same heading as the Library's, and the same grid and card as the library.
  assert.equal(heading.props.className, 'text-xl font-semibold');
  const grid = elements(row).find(node => node.type === 'ul');
  const library = page.LibraryGrid({ books: [started], onResume: () => {}, onOpen: () => {} });
  assert.match(grid.props.className, /grid-flow-col/);
  assert.match(grid.props.className, /overflow-x-auto/);
  assert.doesNotMatch(library.props.className, /grid-flow-col/);
  assert.match(text(row), /1 h 30 min left/);
  const pie = elements(row).find(node => node.type === 'ProgressPie');
  assert.equal(pie.props.value, 25);
  assert.equal(pie.props['aria-label'], 'Listened');
  const card = elements(row).find(node => node.type === 'CollectionItem');
  const toggle = elements(card.props.media).find(node => node.type === 'PlayToggle');
  assert.equal(toggle.props.round, true);
  assert.equal(toggle.props.book, started);
  toggle.props.onPlay();
  card.props.title.props.onClick();
  assert.deepEqual([opened, resumed], [[2], [2]]);
  // The start page ends the row with a card of its own.
  const withMore = page.ContinueListening({
    books: [started],
    onOpen: () => {},
    onResume: () => {},
    more: { type: 'MoreCard', props: {} },
  });
  const items = elements(withMore).filter(node => node.type === 'li');
  assert.equal(items.length, 2);
  assert.equal(items.at(-1).props.children.type, 'MoreCard');
  // A failed reload shows inside the one section, above the books loaded before, or alone without books.
  const failure = { type: 'Failed', props: {} };
  const failed = page.ContinueListening({
    books: [started],
    onOpen: () => {},
    onResume: () => {},
    failure,
  });
  assert.equal(elements(failed).filter(node => node.type === 'section').length, 1);
  assert.equal(elements(failed).filter(node => node.props?.id === 'audiobooks-continue').length, 1);
  assert.ok(elements(failed).includes(failure));
  assert.equal(elements(failed).filter(node => node.type === 'li').length, 1);
  const alone = page.ContinueListening({
    books: [],
    onOpen: () => {},
    onResume: () => {},
    failure,
  });
  assert.ok(elements(alone).includes(failure));
  assert.equal(elements(alone).filter(node => node.type === 'ul').length, 0);
});

test('a round play button names the book and follows the bar', () => {
  const runtime = hookRuntime();
  let playing = null;
  const paused = [];
  const playback = loadTsx('../src/new/components/PlaybackControl.tsx', {
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': new Proxy({}, { get: (_, name) => name }),
    '../ui/button': { Button: 'Button' },
  });
  const render = element => {
    const control = element.type(element.props);
    const icon = control.props.children;
    control.props.children = icon.type(icon.props);
    return control;
  };
  const sheet = loadTsx('../src/new/components/AudiobookSheet.tsx', {
    './PlaybackControl': playback,
    react: runtime.react,
    'react/jsx-runtime': jsxRuntime,
    '../lib/audiobooks': audiobooks,
    '../lib/audiobookPlayer': {
      useBookPlaying: id => id === playing,
      pauseBook: () => paused.push(playing),
    },
    'lucide-react': new Proxy({}, { get: (_, name) => name }),
  });
  const started = book(2, {
    title: 'Blindsight',
    duration: 100,
    progress: { listened: 10, finished: false },
  });
  const played = [];
  const button = () =>
    render(sheet.PlayToggle({ book: started, round: true, onPlay: () => played.push(2) }));
  assert.equal(button().props['aria-label'], 'Resume Blindsight');
  assert.doesNotMatch(button().props.className, /\bdark\b/);
  assert.equal(button().props.size, 'icon-lg');
  const compact = render(
    sheet.PlayToggle({ book: started, round: true, small: true, onPlay: () => {} }),
  );
  assert.equal(compact.props.size, 'icon-xs');
  assert.match(compact.props.className, /after:-inset-2.5/);
  assert.equal(compact.props.children.type, 'Play');
  assert.equal(button().props['aria-pressed'], false);
  assert.equal(button().props.children.type, 'Play');
  assert.equal(button().props.children.props.fill, 'currentColor');
  button().props.onClick();
  playing = 2;
  assert.equal(button().props['aria-label'], 'Pause Blindsight');
  assert.equal(button().props['aria-pressed'], true);
  assert.equal(button().props.children.type, 'Pause');
  assert.equal(button().props.children.props.fill, 'currentColor');
  button().props.onClick();
  assert.deepEqual([played, paused], [[2], [2]]);
  const fresh = book(3, { title: 'Dune', duration: 100, progress: null });
  assert.equal(
    sheet.PlayToggle({ book: fresh, round: true, onPlay: () => {} }).props['aria-label'],
    'Play Dune',
  );
});

test('the player bar keeps a seek made while a part loads, and goes on playing across a part change', async () => {
  const runtime = hookRuntime();
  const saves = [];
  const store = {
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
  const lib = {
    ...audiobooks,
    saveProgress: async (id, change) => saves.push(plain(change)),
  };
  const playerLib = load('../src/new/lib/audiobookPlayer.ts', {
    './audiobooks': lib,
    zustand: store,
  });
  const { PlayerBar } = loadTsx(
    '../src/new/components/AudiobookPlayer.tsx',
    {
      react: runtime.react,
      'react/jsx-runtime': jsxRuntime,
      '../lib/audiobooks': lib,
      '../lib/audiobookPlayer': playerLib,
      '../routes': { default: { Audiobooks: '/audiobooks/' } },
      'lucide-react': new Proxy({}, { get: (_, name) => name }),
    },
    { navigator: {} },
  );
  const readyPart = (position, youtube_id) => ({
    position,
    source_position: position,
    youtube_id,
    title: `Part ${position}`,
    duration: 600,
    chapters: [],
    status: 'ready',
    error: null,
    file_name: `${youtube_id}.m4a`,
    stream_url: `/api/audiobooks/7/parts/${youtube_id}/audio/`,
  });
  const listened = {
    ...book(7, { part_count: 2, duration: 1200, progress: null }),
    parts: [readyPart(1, 'aaaaaaaaaaa'), readyPart(2, 'bbbbbbbbbbb')],
  };
  const bar = () =>
    runtime.render(() => PlayerBar({ book: listened, start: { index: 0, time: 100 } }));
  const audio = () => elements(bar()).find(node => node.type === 'audio');
  const button = label => elements(bar()).find(node => node.props?.['aria-label'] === label);
  const played = [];
  const element = {
    currentTime: 0,
    duration: 600,
    paused: true,
    ended: false,
    playbackRate: 1,
    play: async () => {
      played.push(element.currentTime);
      element.paused = false;
    },
    pause: () => (element.paused = true),
  };
  audio().props.ref.current = element;

  // Forward 30 seconds before the first part loaded: the seek waits for it instead of being lost.
  button('Forward 30 Seconds').props.onClick();
  assert.equal(element.currentTime, 0);
  audio().props.onLoadedMetadata({ currentTarget: element });
  assert.equal(element.currentTime, 130);
  assert.deepEqual(played, [130]);

  // Loaded: seeks go straight to the element.
  button('Back 30 Seconds').props.onClick();
  assert.equal(element.currentTime, 100);

  // Skipping to the next part while playing changes the source; the pause that may come with it does not stop
  // playback, and the next part plays once loaded.
  button('Next Part').props.onClick();
  assert.equal(audio().props.src, '/api/audiobooks/7/parts/bbbbbbbbbbb/audio/');
  element.paused = true;
  element.currentTime = 0;
  audio().props.onPause({ currentTarget: element });
  audio().props.onLoadedMetadata({ currentTarget: element });
  assert.deepEqual(played, [130, 0]);
  assert.deepEqual(saves, [{ youtube_id: 'bbbbbbbbbbb', position: 0 }]);

  // A pause by the listener stops it and is saved.
  audio().props.onPlay();
  element.currentTime = 42;
  button('Pause').props.onClick();
  audio().props.onPause({ currentTarget: element });
  assert.deepEqual(saves.at(-1), { youtube_id: 'bbbbbbbbbbb', position: 42 });
  audio().props.onLoadedMetadata({ currentTarget: element });
  assert.deepEqual(played, [130, 0]);
});

test('audio items keep the originating list and filters', async () => {
  const { create, find, jsxRuntime, loader, mount, react } =
    await import('./fixtures/interactive.mjs');
  for (const path of ['/audiobooks/library/', '/audiobooks/']) {
    const router = createMemoryRouter([{ path: '*', element: null }], {
      initialEntries: [path + '?view=list'],
    });
    const location = () => router.state.location;
    let historyAvailable = true;
    const get = loader({
      'new/lib/navigation': { hasAppHistory: () => historyAvailable },
      react: { ...react, useEffectEvent: fn => fn },
      'react-router-dom': {
        useLocation: location,
        useNavigate: () => router.navigate,
        useSearchParams: () => {
          const params = new URLSearchParams(location().search);
          return [
            params,
            (update, options) =>
              router.navigate(
                { search: (typeof update === 'function' ? update(params) : update).toString() },
                options,
              ),
          ];
        },
      },
      'functions/useIsAdmin': { default: () => true },
      'functions/APIClient': { default: () => {} },
      'stores/UserConfigStore': { useUserConfigStore: create(() => ({ userConfig: {} })) },
      'new/lib/audiobookPlayer': { useAudiobookPlayer: () => 0 },
      'new/lib/settings': {},
      'new/lib/useLibrary': {
        useLibrary: () => ({
          library: {
            available: true,
            books: [{ id: 7, title: 'Book', status: 'ready', progress: null }],
          },
          continuing: [],
        }),
      },
      'new/components/BookRows': { BookRows: 'BookRows' },
      'new/components/AudiobookSheet': { BookSheet: 'BookSheet' },
      'new/components/AudiobookAdd': { AddSheet: 'AddSheet' },
      'new/components/CollectionToolbar': { default: () => null },
      'new/components/Collection': {},
    });
    get('new/lib/audiobooks.ts').useAudiobooksFeature.setState({ enabled: true });
    const { default: Audiobooks } = get('new/pages/Audiobooks.tsx');

    const view = mount(() => [jsxRuntime.jsx(Audiobooks, {})]);
    const node = type => find(view.render(), item => item.type === type)[0];
    node('BookRows').props.onOpen({ id: 7 });
    assert.equal(location().pathname, path);
    assert.equal(location().search, '?view=list&book=7');
    node('BookSheet').props.onClose();
    assert.equal(location().pathname + location().search, path + '?view=list');
    historyAvailable = false;
    for (const add of ['', '%20']) {
      await router.navigate(path + '?view=list&book=7&add=' + add);
      assert.equal(node('AddSheet'), undefined);
      node('BookSheet').props.onClose();
      assert.equal(location().pathname + location().search, path + '?view=list');
    }
    historyAvailable = true;
    await router.navigate(path + '?view=list');
    await router.navigate('/audiobooks/?book=7');
    node('BookSheet').props.onClose();
    assert.equal(location().pathname + location().search, path + '?view=list');
    router.dispose();
  }
});
