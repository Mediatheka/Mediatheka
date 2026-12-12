import assert from 'node:assert/strict';
import test from 'node:test';

// PREVIEW_TASKS=all: what the fixture shows must be what the real server could answer. Set before the
// fixture loads, as its realistic names and its running task depend on it.
process.env.PREVIEW_TASKS = 'all';
const { createPreviewServer, PREVIEW_DOWNLOAD_STEPS, previewDownloadNotification } =
  await import('./new-ui-browser-server.mjs');
const { assertTaskNotifications, downloadStep } = await import('../src/new/lib/download.ts');

test('every simulated download step passes the real notification parser', () => {
  for (const step of PREVIEW_DOWNLOAD_STEPS) {
    const [notification] = assertTaskNotifications([
      previewDownloadNotification(step, 'Zp5Qw0JxK3a'),
    ]);
    assert.equal(typeof notification.progress, 'number', step[0].join(' / '));
    assert.ok(downloadStep(notification.messages), step[0].join(' / '));
  }
  assert.ok(
    PREVIEW_DOWNLOAD_STEPS.some(
      ([messages]) => downloadStep(messages) === 'Downloading 120.5 MB at 3.2 MB/s, 00:30 left',
    ),
  );
});

test("a run's count and its expanded videos come from one membership", async () => {
  const preview = createPreviewServer({});
  try {
    const { port } = await preview.listen(0);
    const get = async path => (await fetch(`http://127.0.0.1:${port}${path}`)).json();
    assertTaskNotifications(await get('/api/notification/'));
    const runs = await get('/api/task/runs/');
    const running = runs.running.find(run => run.task_id === 'local-task');
    const members = await get('/api/task/runs/local-task/videos/');
    assert.deepEqual(running.videos, {
      total: members.done.length + members.pending.length,
      done: members.done.length,
    });
    assert.equal(members.done.length, 5);
    const next = runs.scheduled.find(run => run.videos);
    const scheduled = await get(`/api/task/runs/${next.task_id}/videos/`);
    assert.deepEqual(next.videos, { total: scheduled.pending.length, done: 0 });
    // Every scheduled task shows, soonest first, the channel pass as one row with its channels.
    const times = runs.scheduled.map(run => run.scheduled_at);
    assert.deepEqual(times, [...times].sort());
    assert.ok(runs.scheduled.length >= 8);
    // The channel pass counts the channels its list shows, at its time; the first leads to the fixture channel.
    const pass = runs.scheduled.find(run => run.name === 'channel_checks');
    const due = await get('/api/task/scheduled/channels/');
    assert.equal(pass.channels, due.channels.length);
    assert.equal(due.scheduled_at, pass.scheduled_at);
    assert.ok(due.channels.some(channel => channel.last_checked === null));
    const pages = await Promise.all(
      due.channels.map(channel =>
        fetch(`http://127.0.0.1:${port}/api/channel/${channel.channel_id}/`).then(r => r.status),
      ),
    );
    assert.ok(pages.includes(200));
    assert.equal(scheduled.done.length, 0);
    // The finished rows are real fixture videos: Finished opens one, Retry finds the other in the queue.
    const downloaded = members.done.find(video => video.outcome === 'downloaded');
    const video = await fetch(`http://127.0.0.1:${port}/api/video/${downloaded.youtube_id}/`);
    assert.equal(video.status, 200);
    assert.equal((await video.json()).youtube_id ?? downloaded.youtube_id, downloaded.youtube_id);
    const failed = members.done.find(video => video.outcome === 'failed');
    const retry = await fetch(`http://127.0.0.1:${port}/api/download/${failed.youtube_id}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'priority' }),
    });
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).status, 'priority');
    // No video belongs to both runs.
    const owned = new Set(members.pending.map(video => video.youtube_id));
    assert.ok(scheduled.pending.every(video => !owned.has(video.youtube_id)));
  } finally {
    await preview.close();
  }
});
