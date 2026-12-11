// Run against the built UI with the browser paths used by new-scheduling-browser.
import assert from 'node:assert/strict';
import { createPreviewServer } from '../new-ui-browser-server.mjs';
import { previewData } from './preview-data.mjs';

const { SCHEDULE_TEST_PLAYWRIGHT, SCHEDULE_TEST_CHROMIUM, PREVIEW_DIST } = process.env;
assert.ok(SCHEDULE_TEST_PLAYWRIGHT && SCHEDULE_TEST_CHROMIUM);
const { chromium } = await import(SCHEDULE_TEST_PLAYWRIGHT);
const snapshot = previewData();
const channelId = snapshot.channel.channel_id;
snapshot.channel.channel_overwrites.auto_ignore_filter = '^Boat';
snapshot.videos = Array.from({ length: 1001 }, (_, index) => ({
  ...snapshot.videos[0],
  youtube_id: 'video' + index,
  title: 'Boat ' + index,
}));
const preview = createPreviewServer({ snapshot, dist: PREVIEW_DIST });
const { port } = await preview.listen(0);
const url = `http://127.0.0.1:${port}`;
const channel = `${url}/api/channel/${channelId}/`;
let browser;
try {
  browser = await chromium.launch({ executablePath: SCHEDULE_TEST_CHROMIUM });
  for (const transientStatus of [408, 429, 503]) {
    const reset = await fetch(url + '/__preview__/reset', { method: 'POST' });
    assert.equal(reset.ok, true);
    // Counts are shown in the browser's number format.
    const page = await browser.newPage({ locale: 'en-US' });
    let requests = 0;
    let refreshStatus;
    await page.route('**/*', route =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
    );
    await page.route(channel, route =>
      refreshStatus
        ? route.fulfill({ status: refreshStatus, json: { error: 'Channel refresh failed' } })
        : route.continue(),
    );
    await page.route(channel + 'title-filter/apply/', route => {
      requests++;
      if (requests === 1) return route.continue();
      refreshStatus = requests === 2 ? transientStatus : 403;
      return route.abort('failed');
    });
    await page.goto(`${url}/channel/${channelId}/filter/`);
    const apply = page.getByRole('button', { name: 'Save Filter & Apply' });
    await apply.click();
    await page.getByRole('button', { name: 'Delete 1,001 videos', exact: true }).click();
    await page.getByText('Channel refresh failed', { exact: true }).waitFor();
    await page
      .getByText('1,000 videos confirmed deleted.', { exact: true })
      .waitFor({ timeout: 3000 });
    await page.getByText(/outcome of this batch is unknown/).waitFor();
    // Losing access on the next refresh must clear this channel's controls and cached data.
    await apply.click();
    await page.getByRole('button', { name: 'Delete 1 video', exact: true }).click();
    await page.getByText('Forbidden: Access denied.', { exact: true }).waitFor();
    assert.equal(await apply.count(), 0);
    assert.equal(requests, 3);
    await page.close();
  }
  console.log(
    'Partial deletion progress survives a lost batch and failed channel refresh; revoked access clears the channel.',
  );
} finally {
  await browser?.close();
  await preview.close();
}
