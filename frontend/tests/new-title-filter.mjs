import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreviewServer } from './new-ui-browser-server.mjs';

test('the filter preview exposes PCRE2 match spans on the fixture channel', async () => {
  const preview = createPreviewServer({ videoCount: 2 });
  try {
    const { port } = await preview.listen(0);
    const origin = `http://127.0.0.1:${port}`;
    const channels = await (await fetch(origin + '/api/channel/')).json();
    const response = await fetch(
      `${origin}/api/channel/${channels.data[0].channel_id}/title-filter/titles/`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pattern: '(?ix)^ \\w+' }),
      },
    );
    assert.equal(response.status, 200);
    const { rows, total, found, matches, page, page_size } = await response.json();
    assert.deepEqual([page, page_size], [1, 50]);
    assert.equal(found, total);
    assert.ok(matches > 0);
    assert.ok(rows.some(row => row.match?.[1] > row.match?.[0]));
  } finally {
    await preview.close();
  }
});

test('the fixture pages and searches titles while its counts cover the whole scope', async () => {
  const { previewData } = await import('./fixtures/preview-data.mjs');
  const snapshot = previewData();
  snapshot.videos = Array.from({ length: 120 }, (_, index) => ({
    ...snapshot.videos[0],
    youtube_id: 'video' + String(index).padStart(3, '0'),
    title: (index % 2 ? 'Boat ' : 'Bike ') + index,
  }));
  snapshot.queue = [];
  const preview = createPreviewServer({ snapshot });
  try {
    const { port } = await preview.listen(0);
    const titles = async (body, channel = '') => {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/${channel && `channel/${channel}/`}title-filter/titles/`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      return { status: response.status, ...(await response.json()) };
    };
    const channel = snapshot.channel.channel_id;
    for (const scope of ['', channel]) {
      const second = await titles({ pattern: '^Boat', page: 2, search: ' bike ' }, scope);
      assert.deepEqual(
        [second.page, second.rows.length, second.found, second.total, second.matches],
        [2, 10, 60, 120, 60],
      );
      assert.equal(second.archived_matches, 60);
      assert.equal(second.targets, undefined);
      const only = await titles({ pattern: '^Boat', only_matching: true, targets: true }, scope);
      assert.deepEqual([only.found, only.rows.length, only.targets.length], [60, 50, 60]);
      assert.ok(only.rows.every(row => row.match));
      assert.equal((await titles({ pattern: '(' }, scope)).status, 400);
    }
    // A channel's name finds its titles across channels, never within the channel itself.
    const name = snapshot.channel.channel_name;
    assert.equal((await titles({ pattern: '', search: name })).found, 120);
    assert.equal((await titles({ pattern: '', search: name }, channel)).found, 0);
  } finally {
    await preview.close();
  }
});

test('the fixture applies the stored global filter with its own reason', async () => {
  const { previewData } = await import('./fixtures/preview-data.mjs');
  const snapshot = previewData();
  const [first, second] = snapshot.videos;
  first.title = 'LIVE: one';
  second.title = 'Recorded';
  const preview = createPreviewServer({ snapshot });
  try {
    const { port } = await preview.listen(0);
    const origin = `http://127.0.0.1:${port}`;
    const post = (path, body) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const apply = videos => post('/api/title-filter/apply/', { pattern: '^LIVE', videos });
    const target = [{ id: first.youtube_id, title: first.title }];
    assert.equal((await apply(target)).status, 400);
    const invalid = await post('/api/appsettings/config/', { downloads: { title_filter: '(' } });
    assert.equal(invalid.status, 400);
    const saved = await post('/api/appsettings/config/', { downloads: { title_filter: '^LIVE' } });
    assert.equal((await saved.json()).downloads.title_filter, '^LIVE');
    assert.equal(
      (await apply([...target, { id: second.youtube_id, title: second.title }])).status,
      400,
    );
    assert.deepEqual(await (await apply(target)).json(), { deleted: 1 });
    const ignored = await (await fetch(origin + '/api/download/ignored/?search=live')).json();
    assert.equal(ignored.reasons.global_title_filter, 1);
    assert.equal(ignored.total, 1);
    const list = await (
      await fetch(origin + '/api/download/?filter=ignore&ignore_reason=global_title_filter')
    ).json();
    assert.deepEqual(
      list.data.map(item => item.youtube_id),
      [first.youtube_id],
    );
  } finally {
    await preview.close();
  }
});

test('fixture apply validates every target before deleting a named match', async () => {
  const { previewData } = await import('./fixtures/preview-data.mjs');
  const snapshot = previewData();
  const [first, second] = snapshot.videos;
  first.title = '東京';
  second.title = '!?';
  snapshot.channel.channel_overwrites.auto_ignore_filter = '^\\W+$';
  const preview = createPreviewServer({ snapshot });
  try {
    const { port } = await preview.listen(0);
    const origin = `http://127.0.0.1:${port}`;
    const channel = snapshot.channel.channel_id;
    const apply = (
      id,
      videoIds,
      pattern = snapshot.channel.channel_overwrites.auto_ignore_filter,
      title,
    ) =>
      fetch(`${origin}/api/channel/${id}/title-filter/apply/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pattern,
          videos: videoIds.map(id => ({
            id,
            title: title ?? snapshot.videos.find(video => video.youtube_id === id)?.title ?? '!',
          })),
        }),
      });
    assert.equal((await apply('other-channel', [second.youtube_id])).status, 404);
    for (const batch of [
      [],
      [first.youtube_id, second.youtube_id],
      [second.youtube_id, second.youtube_id],
      [second.youtube_id, 'missing'],
    ])
      assert.equal((await apply(channel, batch)).status, 400);
    for (const stale of [
      await apply(channel, [second.youtube_id], '.*'),
      await apply(channel, [second.youtube_id], undefined, '!!'),
    ])
      assert.deepEqual(await stale.json(), { deleted: 0, skipped: [second.youtube_id] });
    const result = await apply(channel, [second.youtube_id]);
    assert.deepEqual(await result.json(), { deleted: 1 });
    assert.equal((await fetch(`${origin}/api/video/${first.youtube_id}/`)).status, 200);
  } finally {
    await preview.close();
  }
});

test('apply keeps confirmed counts across batches and reports an interrupted request', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const { default: ts } = await import('typescript');
  const helpers = await import('../src/new/videoMetadata.ts');
  const source = ts.transpileModule(
    readFileSync(new URL('../src/api/actions/applyTitleFilter.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText;
  const videos = Array.from({ length: 1003 }, (_, i) => ({ id: String(i), title: 'Boat ' + i }));
  for (const interrupted of [false, true]) {
    const exports = {};
    let calls = 0;
    async function request(_url, { body }) {
      assert.equal(body.pattern, '^Boat');
      const start = calls++ * 1000;
      assert.deepEqual(body.videos, videos.slice(start, start + 1000));
      if (start === 0) return { status: 200, data: { deleted: 999 } };
      if (interrupted) throw new Error('Connection lost.');
      return {
        status: 500,
        error: { error: 'Apply stopped at 1002.', stopped_at: '1002', deleted: 2 },
      };
    }
    runInNewContext(source, {
      exports,
      require: path => (path.endsWith('APIClient') ? request : helpers),
    });
    const result = await exports.default('channel', '^Boat', videos);
    assert.equal(calls, 2);
    assert.equal(result.deleted, interrupted ? 999 : 1001);
    assert.equal(
      result.error,
      interrupted
        ? 'Connection lost. The outcome of this batch is unknown.'
        : 'Apply stopped at 1002.',
    );
  }
});

test('fixture channel schedules inherit global changes and require an administrator', async () => {
  const preview = createPreviewServer();
  try {
    const { port } = await preview.listen(0);
    const origin = `http://127.0.0.1:${port}`;
    const post = (path, body) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const channels = await (await fetch(origin + '/api/channel/')).json();
    const path = '/api/channel/' + channels.data[0].channel_id + '/schedule/';
    await post('/api/task/channel-checks/', { schedule: 'off' });
    const policy = await (await fetch(origin + path)).json();
    assert.equal(policy.effective, 'off');
    assert.equal(policy.source, 'global');
    assert.equal(policy.next_due, null);
    await post(path, { schedule: 'auto' });
    const own = await (await fetch(origin + path)).json();
    assert.equal(own.effective, 'auto');
    assert.equal(own.source, 'channel');
    await post('/__preview__/state', { account: 'ordinary' });
    assert.equal((await fetch(origin + path)).status, 403);
  } finally {
    await preview.close();
  }
});
