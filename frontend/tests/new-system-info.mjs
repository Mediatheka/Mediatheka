import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const media = (count, size) => ({
  doc_count: count,
  media_size: size,
  duration: count * 60,
  duration_str: `${count}m`,
});
const collection = {
  doc_count: 2,
  active_true: 2,
  active_false: 0,
  subscribed_true: 1,
  subscribed_false: 1,
};
const valid = () => ({
  video: {
    ...media(3, 300),
    type_videos: media(2, 200),
    type_shorts: media(1, 100),
    type_streams: media(0, 0),
    active_true: media(3, 300),
    active_false: media(0, 0),
  },
  channel: collection,
  playlist: collection,
  download: { pending: 1, ignore: 2, pending_videos: 1, pending_shorts: 0, pending_streams: 0 },
  history: [{ date: '2026-12-04', count: 1, media_size: 100 }],
  channels: { total: 1, page_size: 30, data: [{ id: 'UC1', name: 'One', ...media(3, 300) }] },
});

test('system information validates every statistics response and scales bars to the largest value', async () => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: await mkdtemp(join(tmpdir(), 'system-info-')),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const { validateInfo, barShare } = await server.ssrLoadModule('/src/new/lib/systemInfo.ts');
    const info = validateInfo(valid());
    assert.equal(info.channels.total, 1);
    assert.equal(info.channels.rows[0].name, 'One');
    for (const broken of [
      data => delete data.video.type_shorts,
      data => (data.channel.doc_count = 'two'),
      data => (data.history = {}),
      data => (data.history[0].date = '04.12.2026'),
      data => (data.channels.data = null),
      data => delete data.download.pending,
    ]) {
      const data = valid();
      broken(data);
      assert.throws(() => validateInfo(data));
    }
    assert.equal(barShare(50, [50, 100]), 50);
    assert.equal(barShare(100, [50, 100]), 100);
    assert.equal(barShare(0, [0, 0]), 0);
  } finally {
    await server.close();
  }
});
