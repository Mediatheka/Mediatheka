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
  await page.waitForURL(url => url.pathname === `/video/${snapshot.videos[0].youtube_id}`);
  const destination = new URL(page.url());
  assert.equal(destination.searchParams.get('t'), bookmark.searchParams.get('t'));
  assert.ok(!destination.searchParams.has('videoId'));
  await page.getByRole('region', { name: 'Video player' }).waitFor();
  await page
    .getByRole('navigation', { name: 'Video', exact: true })
    .getByRole('link', { name: 'Library' })
    .click();
  await page.waitForURL(`${origin}/videos/`);

  await page.goto(`${channelUrl}configuration/`);
  const channelApi = `${origin}/api/channel/${channelId}/`;
  let release;
  const saving = new Promise(resolve => {
    release = resolve;
  });
  let reset;
  await page.route(channelApi, async route => {
    if (route.request().method() === 'POST') {
      reset = route.request().postDataJSON();
      await saving;
    }
    await route.continue();
  });
  const indexing = page.getByRole('combobox', { name: 'Playlist indexing', exact: true });
  const controls = ['Videos', 'Shorts', 'Live streams', 'Video quality', 'SponsorBlock'].map(name =>
    page.getByRole('combobox', { name, exact: true }),
  );
  try {
    assert.equal(await indexing.inputValue(), 'false');
    await indexing.selectOption({ label: 'Use global setting' });
    await page.waitForFunction(() => document.querySelector('#channel-sponsorblock:disabled'));
    for (const control of controls) assert.ok(await control.isDisabled());
  } finally {
    release();
  }
  await page.waitForFunction(() => document.querySelector('#channel-sponsorblock:enabled'));
  assert.deepEqual(reset, { channel_overwrites: { index_playlists: null } });
  for (const control of controls) assert.ok(await control.isEnabled());
  console.log(
    'Bookmarked channel video playback, Library navigation and playlist indexing reset passed.',
  );
} finally {
  await browser?.close();
  await preview.close();
}
