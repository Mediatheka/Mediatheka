// Copies one channel's metadata from a running instance into a local file for the fixture server:
//   MEDIATHEKA_SNAPSHOT_URL=https://… MEDIATHEKA_SNAPSHOT_TOKEN=… node tests/fixtures/snapshot-channel.mjs <channel id>
// Read-only requests. No media and no pictures: every image and file points at the local samples.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.env.MEDIATHEKA_SNAPSHOT_URL?.replace(/\/$/, '');
const token = process.env.MEDIATHEKA_SNAPSHOT_TOKEN;
const channelId = process.argv[2];
if (!base || !token || !/^[\w-]+$/.test(channelId ?? ''))
  throw new Error(
    'Set MEDIATHEKA_SNAPSHOT_URL and MEDIATHEKA_SNAPSHOT_TOKEN and pass a channel ID',
  );

const image = '/__preview__/image.svg';
async function get(path) {
  const response = await fetch(base + path, {
    headers: { Authorization: `Token ${token}` },
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}
async function all(path) {
  const rows = [];
  for (let page = 1; page < 1000; page += 1) {
    const body = await get(`${path}&page=${page}`);
    rows.push(...body.data);
    if (!body.data.length || rows.length >= body.paginate.total_hits) break;
  }
  return rows;
}

const channel = await get(`/api/channel/${channelId}/`);
Object.assign(channel, {
  channel_banner_url: image,
  channel_thumb_url: image,
  channel_tvart_url: image,
});
const videos = (await all(`/api/video/?channel=${channelId}`)).map(video => ({
  ...video,
  channel,
  vid_thumb_url: image,
  media_url: '/__preview__/sample.wav',
  subtitles: [],
}));
const queue = [];
for (const filter of ['ignore', 'pending'])
  for (const row of await all(`/api/download/?channel=${channelId}&filter=${filter}`))
    queue.push({ ...row, vid_thumb_url: image });

const target = join(await mkdtemp(join(tmpdir(), 'mediatheka-channel-')), 'channel.json');
await writeFile(target, JSON.stringify({ channel, videos, queue }));
console.log(
  `${channel.channel_name}: ${videos.length} videos, ${queue.filter(row => row.status === 'ignore').length} ignored, ${queue.filter(row => row.status === 'pending').length} pending → ${target}`,
);
