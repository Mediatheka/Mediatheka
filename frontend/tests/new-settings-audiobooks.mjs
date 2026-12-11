import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function load(path, imports = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports, URL, require: name => imports[name] || {} },
  );
  return exports;
}

// Objects made inside the VM have its prototypes; compare them as plain data.
const plain = value => JSON.parse(JSON.stringify(value));
const requests = [];
const answers = {};
const settings = {
  objectData: value => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('not an object');
    return value;
  },
  requestJson: async (path, init = {}) => {
    requests.push([path, init.method ?? 'GET', init.body ? JSON.parse(init.body) : undefined]);
    return answers[path];
  },
};
const audiobooks = load('../src/new/lib/audiobookSettings.ts', { './settings': settings });

test('the Audiobookshelf answer carries whether a key is set, never a key', () => {
  const answer = {
    url: 'https://abs.example.com',
    api_key_set: true,
    library_id: 'lib',
    library_name: 'Books',
  };
  assert.deepEqual(plain(audiobooks.validateAudiobookshelf(answer)), answer);
  assert.throws(() => audiobooks.validateAudiobookshelf({ ...answer, library_name: 7 }), /Invalid/);
  assert.throws(
    () => audiobooks.validateAudiobookshelf({ ...answer, api_key: 'secret' }),
    /Invalid/,
  );
  assert.throws(
    () => audiobooks.validateAudiobookshelf({ ...answer, api_key_set: 'yes' }),
    /Invalid/,
  );
  assert.equal(audiobooks.validateAudiobooksEnabled({ enabled: false }), false);
  assert.throws(() => audiobooks.validateAudiobooksEnabled({ enabled: 'on' }), /Invalid/);
  assert.deepEqual(
    plain(audiobooks.validateLibraries({ libraries: [{ id: 'a', name: 'Books', extra: 1 }] })),
    [{ id: 'a', name: 'Books' }],
  );
  assert.throws(() => audiobooks.validateLibraries({ libraries: [{ id: 1 }] }), /Invalid/);
});

test('the URL field takes http and https addresses; empty clears it', () => {
  assert.equal(audiobooks.audiobookshelfUrl('  '), null);
  assert.equal(
    audiobooks.audiobookshelfUrl(' https://abs.example.com '),
    'https://abs.example.com',
  );
  assert.equal(audiobooks.audiobookshelfUrl('http://192.0.2.1:13378'), 'http://192.0.2.1:13378');
  assert.throws(() => audiobooks.audiobookshelfUrl('ftp://abs.example.com'), /http or https/);
  assert.throws(() => audiobooks.audiobookshelfUrl('abs.example.com'), /address/);
});

test('settings go to the audiobooks API: switch, partial connection updates and the test', async () => {
  answers['/api/audiobooks/settings/'] = { enabled: true };
  const saved = { url: null, api_key_set: false, library_id: null, library_name: null };
  answers['/api/audiobooks/audiobookshelf/'] = saved;
  // The test answers the saved library under its current name too.
  const renamed = {
    url: 'https://abs.example.com',
    api_key_set: true,
    library_id: 'lib',
    library_name: 'Books',
  };
  answers['/api/audiobooks/audiobookshelf/test/'] = {
    libraries: [{ id: 'lib', name: 'Books' }],
    settings: renamed,
  };
  assert.equal(await audiobooks.saveAudiobooksEnabled(true), true);
  await audiobooks.saveAudiobookshelf({ api_key: null });
  await audiobooks.saveAudiobookshelf({ library_id: 'lib', library_name: 'Books' });
  assert.deepEqual(plain(await audiobooks.testAudiobookshelf()), {
    libraries: [{ id: 'lib', name: 'Books' }],
    settings: renamed,
  });
  assert.deepEqual(requests, [
    ['/api/audiobooks/settings/', 'PUT', { enabled: true }],
    ['/api/audiobooks/audiobookshelf/', 'PUT', { api_key: null }],
    ['/api/audiobooks/audiobookshelf/', 'PUT', { library_id: 'lib', library_name: 'Books' }],
    ['/api/audiobooks/audiobookshelf/test/', 'POST', undefined],
  ]);
});
