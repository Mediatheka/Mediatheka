import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCollection,
  formatCollection,
  archiveRequest,
  videoTypeSummary,
} from '../src/new/lib/collectionQuery.ts';

const sorts = [
  ['title', 'Title', 'asc'],
  ['duration', 'Duration', 'desc'],
];
const query = 'type:video status:watched sort:desc "warhammer" -necron';

test('video controls round trip quoted terms, exclusions, watch aliases and direction', () => {
  const state = parseCollection(query, 'videos', sorts);
  assert.equal(state.videoType, 'videos');
  assert.equal(state.status, 'finished');
  assert.equal(state.order, 'desc');
  assert.equal(state.terms, '"warhammer" -necron');
  assert.deepEqual(parseCollection(formatCollection(state, sorts), 'videos', sorts), state);
});

test('archive sends the type selector first and handles sort locally', () => {
  assert.equal(
    archiveRequest(parseCollection(query, 'archive', sorts)),
    'type:video "warhammer" -necron status:finished',
  );
});

test('books and playlists share progress aliases and preserve quoted operators', () => {
  for (const kind of ['books', 'playlists']) {
    const state = parseCollection(
      'status:in-progress sort:duration:asc "status:watched" -"two words"',
      kind,
      sorts,
    );
    assert.equal(state.terms, '"status:watched" -"two words"');
    assert.equal(state.by, 'duration');
    assert.equal(state.order, 'asc');
    assert.equal(state.status, 'progress');
    assert.deepEqual(parseCollection(formatCollection(state, sorts), kind, sorts), state);
  }
});

test('only operators supported by a collection become filters', () => {
  const state = parseCollection(
    'followed:yes subscribed:no status:new sort:missing',
    'channels',
    sorts,
  );
  assert.equal(state.followed, true);
  assert.equal(state.subscribed, false);
  assert.equal(state.terms, 'status:new sort:missing');
  assert.equal(parseCollection('type:stream', 'videos', sorts, ['videos']).terms, 'type:stream');
});

import { searchFilters, mediaTypes } from '../src/new/lib/searchFilters.ts';

test('type switches and signed lists share selection semantics', () => {
  for (const query of [
    'type:video,audiobook',
    '+type:video +type:audiobook',
    '-type:short,stream,channel,playlist',
    '-type:short +type:video,short,audiobook',
  ]) {
    const parsed = searchFilters(query + ' "type:short" -necron');
    assert.deepEqual(parsed.selected, ['video', 'audiobook']);
    assert.equal(parsed.clear(), '"type:short" -necron');
    assert.equal(parsed.selectTypes([...mediaTypes]), parsed.clear());
    assert.deepEqual(searchFilters(parsed.selectTypes([])).selected, []);
  }
});
test('multi-select filters survive a sort change and a bookmark', () => {
  const state = parseCollection('-type:short -status:finished "two words"', 'videos', sorts);
  assert.equal(state.videoType, 'videos,streams');
  assert.equal(state.status, 'unfinished');
  assert.deepEqual(
    state,
    parseCollection('+type:video +type:stream status:new,progress "two words"', 'videos', sorts),
  );
  assert.equal(formatCollection(state, sorts), '-type:short -status:finished "two words"');
  assert.equal(
    searchFilters('')
      .selectTypes(mediaTypes.filter(type => type !== 'short'))
      .trim(),
    '-type:short',
  );
  const changed = { ...state, by: 'duration' };
  assert.deepEqual(parseCollection(formatCollection(changed, sorts), 'videos', sorts), changed);
  assert.equal(
    parseCollection('status:finished,new -status:watched', 'books', sorts).status,
    'new',
  );
  assert.equal(parseCollection('-type:custom', 'playlists', sorts).category, 'regular');
  assert.equal(parseCollection('-status:new,progress,finished', 'books', sorts).status, 'none');
  assert.equal(parseCollection('type:video,unknown', 'videos', sorts).terms, 'type:video,unknown');
});

test('subscription switches preserve all four combinations and exclude by name', () => {
  for (const kind of ['channels', 'playlists']) {
    for (const [query, value] of [
      ['+subscribed', true],
      ['-subscribed', false],
      ['+unsubscribed', false],
      ['-unsubscribed', true],
      ['subscribed:yes,no', null],
      ['subscribed:none', 'none'],
      ['-subscribed -unsubscribed', 'none'],
    ]) {
      const state = parseCollection(query + ' "subscribed:no"', kind, sorts);
      assert.equal(state.subscribed, value);
      assert.equal(state.terms, '"subscribed:no"');
      assert.deepEqual(parseCollection(formatCollection(state, sorts), kind, sorts), state);
    }
  }
  const filters = searchFilters('type:channel,playlist -subscribed example');
  assert.equal(filters.subscription, 'no');
  assert.equal(filters.set('subscribed', ''), 'type:channel,playlist example');
  assert.equal(searchFilters(filters.set('subscribed', 'none')).subscription, 'none');
});

test('audiobook status labels, unfinished and exclusions use the same progress states', () => {
  const status = query => parseCollection(query, 'books', sorts).status;
  assert.equal(status('status:not-finished'), 'unfinished');
  assert.equal(status('-status:finished'), 'unfinished');
  assert.equal(status('status:unstarted,ongoing'), 'unfinished');
  assert.equal(status('status:in-progress'), 'progress');
  assert.equal(status('status:ongoing'), 'progress');
  assert.equal(status('-status:unstarted,ongoing'), 'finished');
});

test('archive drops progress only when the effective result types cannot have progress', () => {
  for (const selector of ['type:channel', 'full:linux', 'type:video,channel subscribed:yes']) {
    const state = parseCollection(selector + ' status:finished', 'archive', sorts);
    assert.equal(archiveRequest(state), selector);
  }
  const mixed = 'type:channel,playlist subscribed:yes status:progress';
  assert.equal(archiveRequest(parseCollection(mixed, 'archive', sorts)), mixed);
});

test('compact video type summaries use the switch labels', () => {
  assert.equal(videoTypeSummary('videos,shorts'), 'Videos, Shorts');
  assert.equal(videoTypeSummary('streams'), 'Streams');
  assert.equal(videoTypeSummary('none'), 'No Video Types');
  assert.equal(videoTypeSummary('all'), 'All Video Types');
  assert.equal(videoTypeSummary(), 'All Video Types');
});
