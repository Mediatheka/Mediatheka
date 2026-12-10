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
    const { rows, complete } = await response.json();
    assert.equal(complete, true);
    assert.ok(rows.some(row => row.match?.[1] > row.match?.[0]));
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
    readFileSync(new URL('../src/api/actions/applyChannelTitleFilter.ts', import.meta.url), 'utf8'),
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
