// Run after the frontend build with the same Playwright and Chromium paths as new-scheduling-browser.
import assert from 'node:assert/strict';
import { createPreviewServer } from '../new-ui-browser-server.mjs';
import { previewData } from './preview-data.mjs';

const { SCHEDULE_TEST_PLAYWRIGHT, SCHEDULE_TEST_CHROMIUM, PREVIEW_DIST } = process.env;
assert.ok(SCHEDULE_TEST_PLAYWRIGHT && SCHEDULE_TEST_CHROMIUM);
const { chromium } = await import(SCHEDULE_TEST_PLAYWRIGHT);
const snapshot = previewData();
snapshot.channel.channel_overwrites.subscriptions_channel_size = 0;
const preview = createPreviewServer({ snapshot, dist: PREVIEW_DIST });
const { port } = await preview.listen(0);
const origin = `http://127.0.0.1:${port}`;
const channelId = snapshot.channel.channel_id;
const channelUrl = `${origin}/channel/${channelId}/`;
let browser;
try {
  browser = await chromium.launch({ executablePath: SCHEDULE_TEST_CHROMIUM });
  const page = await browser.newPage();
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const bookmark = new URL(channelUrl);
  bookmark.searchParams.set('videoId', snapshot.videos[0].youtube_id);
  bookmark.searchParams.set('t', '00:00:02.500');
  await page.goto(bookmark.href);
  await page.getByRole('region', { name: 'Inline video player' }).waitFor();
  assert.equal(page.url(), bookmark.href);
  await page.getByRole('button', { name: 'Close player' }).click();
  await page.waitForURL(
    url => url.pathname !== bookmark.pathname && !url.searchParams.has('videoId'),
  );

  await page.goto(`${channelUrl}configuration/`);
  const channelApi = `${origin}/api/channel/${channelId}/`;
  let release;
  const saving = new Promise(resolve => {
    release = resolve;
  });
  await page.route(channelApi, async route => {
    if (route.request().method() === 'POST') await saving;
    await route.continue();
  });
  const [reset] = await Promise.all([
    page.waitForRequest(request => request.method() === 'POST' && request.url() === channelApi),
    page.getByRole('button', { name: 'Reset playlist indexing override' }).click(),
  ]);
  assert.deepEqual(reset.postDataJSON(), { channel_overwrites: { index_playlists: null } });
  const controls = ['Videos', 'Shorts', 'Live streams', 'Video quality', 'SponsorBlock'].map(name =>
    page.getByRole('combobox', { name, exact: true }),
  );
  try {
    for (const control of controls) assert.ok(await control.isDisabled());
  } finally {
    release();
  }
  await page.waitForFunction(
    () => !document.querySelector('#channel-sponsorblock')?.matches(':disabled'),
  );
  for (const control of controls) assert.ok(await control.isEnabled());
  console.log(
    'Bookmarked channel video playback, close navigation and legacy playlist reset passed.',
  );
} finally {
  await browser?.close();
  await preview.close();
}
