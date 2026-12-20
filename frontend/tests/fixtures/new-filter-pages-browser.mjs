// The Filter and Ignored Videos pages in both scopes, one channel and all channels.
// Run against the built UI with the browser paths used by new-scheduling-browser.
import assert from 'node:assert/strict';
import { createPreviewServer } from '../new-ui-browser-server.mjs';
import { previewData } from './preview-data.mjs';

const { SCHEDULE_TEST_PLAYWRIGHT, SCHEDULE_TEST_CHROMIUM, PREVIEW_DIST, FILTER_PAGES_SHOTS } =
  process.env;
assert.ok(SCHEDULE_TEST_PLAYWRIGHT && SCHEDULE_TEST_CHROMIUM);
const { chromium } = await import(SCHEDULE_TEST_PLAYWRIGHT);
const snapshot = previewData();
const channelId = snapshot.channel.channel_id;
const channelName = snapshot.channel.channel_name;
snapshot.channel.channel_overwrites.auto_ignore_filter = null;
snapshot.videos = Array.from({ length: 120 }, (_, index) => ({
  ...snapshot.videos[0],
  youtube_id: 'video' + String(index).padStart(3, '0'),
  title: index < 10 ? 'LIVE: stream ' + index : (index % 2 ? 'Boat ' : 'Bike ') + index,
}));
const ignoredRow = snapshot.queue.find(item => item.status === 'ignore');
const queued = (youtube_id, title, more = {}) => {
  const { ignore_reason: _, ...row } = ignoredRow;
  return { ...row, youtube_id, title, ...more };
};
const stranger = { channel_id: 'UC_STRANGER', channel_name: 'Stranger channel' };
snapshot.queue = [
  queued('hand-1', 'Hand ignored one'),
  queued('hand-2', 'Hand ignored two'),
  queued('window-1', 'Fell out of the window', { ignore_reason: 'rolling_window' }),
  queued('global-1', 'LIVE: old stream', { ignore_reason: 'global_title_filter' }),
  queued('stranger-1', 'LIVE: stranger stream', {
    ...stranger,
    channel_indexed: false,
    ignore_reason: 'global_title_filter',
  }),
  queued('pending-1', 'Waiting upload', { status: 'pending' }),
];
const preview = createPreviewServer({ snapshot, dist: PREVIEW_DIST });
const { port } = await preview.listen(0);
const url = `http://127.0.0.1:${port}`;
let browser;
try {
  browser = await chromium.launch({ executablePath: SCHEDULE_TEST_CHROMIUM });
  const page = await browser.newPage({
    locale: 'en-US',
    viewport: { width: 1280, height: 800 },
  });
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
  );
  const shot = name =>
    FILTER_PAGES_SHOTS
      ? page.screenshot({ path: `${FILTER_PAGES_SHOTS}/${name}.png` })
      : Promise.resolve();
  const text = value => page.getByText(value, { exact: true });
  const group = name => page.getByRole('region', { name: new RegExp('^' + name) });
  // The reason groups; the section around them is a region too.
  const groups = page.locator('[role="region"]');
  const search = page.getByRole('searchbox', { name: 'Search' });
  // Pinned: still in view, near the top, after the list scrolled far.
  const pinned = async name => {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const box = await search.boundingBox();
    assert.ok(box && box.y >= 0 && box.y < 200, `search at ${box?.y}`);
    await shot(name + '-scrolled');
    await page.evaluate(() => window.scrollTo(0, 0));
  };

  // One channel: Filter.
  await page.goto(`${url}/channel/${channelId}/filter/`);
  const tabs = page.getByRole('navigation', { name: 'Channel Sections' });
  await tabs.getByRole('link', { name: 'Filter', exact: true }).waitFor();
  await tabs.getByRole('link', { name: 'Ignored Videos', exact: true }).waitFor();
  assert.equal(await tabs.getByText('Filter & Ignore').count(), 0);
  await page.getByRole('heading', { name: 'Title Filter', exact: true }).waitFor();
  await page.getByRole('link', { name: 'global title filter' }).waitFor();
  const pattern = page.getByRole('textbox', { name: 'Ignore Titles Matching' });
  // A pattern that does not compile has no preview, so there is nothing to save yet.
  const saveFilter = page.getByRole('button', { name: 'Save Filter', exact: true });
  const storedPattern = await pattern.inputValue();
  await pattern.fill('(');
  await page.locator('#title-filter[aria-invalid="true"]').waitFor();
  assert.equal(await saveFilter.isDisabled(), true, 'a failed preview must not enable Save Filter');
  // Clearing needs no preview.
  await pattern.fill('');
  await page.locator('#title-filter:not([aria-invalid])').waitFor();
  // The empty state names its scope: a global filter may still ignore titles here.
  await text('No channel title filter set.').waitFor();
  assert.equal(await saveFilter.isDisabled(), storedPattern === '');
  await pattern.fill('^Boat');
  // 120 archived and 5 queue rows of this channel; the stranger's row is not among them.
  await text('Matches 55 of 125 titles.').waitFor();
  const rows = page.locator('main ul.divide-y > li');
  assert.equal(await rows.count(), 50);
  const pager = page.getByRole('navigation', { name: 'Title Pages' });
  await pager.getByText('1–50 of 125').waitFor();
  await pager.getByRole('button', { name: 'Next' }).click();
  await pager.getByText('51–100 of 125').waitFor();
  await pinned('channel-filter');
  await shot('channel-filter');
  // A paste past the search's limit stops at the limit and still searches; the valid draft stays savable.
  await search.focus();
  await page.keyboard.insertText('x'.repeat(201));
  assert.equal((await search.inputValue()).length, 200);
  await text('0 titles found.').waitFor();
  await text('Matches 55 of 125 titles.').waitFor();
  assert.equal(await saveFilter.isDisabled(), storedPattern === '^Boat');
  // Should the server refuse a search all the same, the search says so and the pattern is not marked.
  const refuse = route =>
    route.request().postDataJSON()?.search === 'refused'
      ? route.fulfill({ status: 400, json: { error: 'Invalid search: at most 200 characters.' } })
      : route.fallback();
  await page.route('**/title-filter/titles/', refuse);
  await search.fill('refused');
  await text('Invalid search: at most 200 characters.').waitFor();
  assert.equal(await search.getAttribute('aria-invalid'), 'true');
  assert.equal(await pattern.getAttribute('aria-invalid'), null);
  await page.unroute('**/title-filter/titles/', refuse);
  // The search narrows the list only: the filter keeps counting the whole channel.
  await search.fill('bike');
  await text('55 titles found.').waitFor();
  await pager.getByText('1–50 of 55').waitFor();
  await text('Matches 55 of 125 titles.').waitFor();
  await page.getByRole('switch').click();
  await text('No titles found.').waitFor();
  await search.fill(channelName);
  await text('0 titles found.').waitFor();
  await search.fill('');
  await pager.getByText('1–50 of 55').waitFor();
  assert.equal(await rows.filter({ hasText: 'Matches' }).count(), 50);

  // One channel: Ignored Videos.
  await tabs.getByRole('link', { name: 'Ignored Videos', exact: true }).click();
  await page.waitForURL(`${url}/channel/${channelId}/ignored/`);
  // Ignores by hand are listed right away, the other reasons on request.
  await group('By Hand')
    .getByRole('button', { name: /^Add to Queue/ })
    .first()
    .waitFor();
  assert.equal(await group('By Hand').locator('details').count(), 0);
  await group('Global Filter').getByText('1', { exact: true }).waitFor();
  await group('Global Filter').getByText('Their titles match the global title filter').waitFor();
  await group('Rolling Window').waitFor();
  assert.equal(await page.locator('details[open]').count(), 0);
  assert.equal(await page.getByText('LIVE: stranger stream').count(), 0);
  await search.fill('hand');
  await text('2 ignored videos found.').waitFor();
  assert.equal(await group('Global Filter').count(), 0);
  // Only this channel's titles: neither its own name nor another channel's video is found.
  for (const other of [channelName, 'stranger']) {
    await search.fill(other);
    await text('No ignored video found.').waitFor();
  }
  await shot('channel-ignored');

  // All channels: Filter.
  await page.goto(`${url}/settings/filters/`);
  const topics = page.getByRole('navigation', { name: 'Settings' });
  await topics.waitFor();
  assert.deepEqual(await topics.getByRole('link').allTextContents(), [
    'General',
    'Video',
    'Audio',
    'Sources',
    'Filters',
    'System',
    'System Information',
  ]);
  await page.getByRole('heading', { name: 'Global Title Filter', exact: true }).waitFor();
  await text('No global title filter set.').waitFor();
  await page.getByText('Applies in addition to each channel’s own filter.').waitFor();
  const global = page.getByRole('textbox', { name: 'Ignore Titles Matching, in Every Channel' });
  await global.fill('^LIVE');
  await text('Matches 12 of 126 titles in 2 of 2 channels.').waitFor();
  await page.getByRole('navigation', { name: 'Title Pages' }).getByText('1–50 of 126').waitFor();
  await pinned('settings-filter');
  // Titles and channel names; an indexed channel links to its page.
  await search.fill('stranger');
  await text('1 title found.').waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.getByRole('link').count(), 0);
  await rows.getByText('Stranger channel').waitFor();
  await search.fill(channelName);
  await text('125 titles found.').waitFor();
  assert.equal(
    await rows.first().getByRole('link', { name: channelName }).getAttribute('href'),
    `/channel/${channelId}`,
  );
  await shot('settings-filter');
  await page.getByRole('button', { name: 'Save Filter', exact: true }).click();
  await text('Saved.').waitFor();
  // Apply covers the whole scope, not the search in view or the page shown.
  await search.fill('stranger');
  await text('1 title found.').waitFor();
  // While the videos to delete load, the pattern they belong to cannot change under the confirmation.
  let release;
  const held = new Promise(resolve => (release = resolve));
  await page.route(url + '/api/title-filter/titles/', async route => {
    if (route.request().postDataJSON()?.targets) await held;
    await route.fallback();
  });
  const targetsAsked = page.waitForRequest(
    request =>
      request.url().endsWith('/api/title-filter/titles/') && request.postDataJSON()?.targets,
  );
  await page.getByRole('button', { name: 'Save Filter & Apply' }).click();
  await targetsAsked;
  assert.equal(
    await page.locator('#title-filter').isDisabled(),
    true,
    'editor rests while targets load',
  );
  assert.equal(await page.getByRole('button', { name: 'Save Filter & Apply' }).isDisabled(), true);
  assert.equal(await page.getByRole('alertdialog').count(), 0);
  release();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByText('Delete 10 Videos?').waitFor();
  assert.equal(await dialog.locator('li').count(), 10);
  await dialog.getByRole('button', { name: 'Delete 10 Videos', exact: true }).click();
  await text('10 videos deleted.').waitFor();
  await text('Matches 12 of 126 titles in 2 of 2 channels.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save Filter & Apply' }).isDisabled(), true);

  // All channels: Ignored Videos.
  await page
    .getByRole('navigation', { name: 'Filters' })
    .getByRole('link', { name: 'Ignored Videos' })
    .click();
  await page.waitForURL(`${url}/settings/filters/ignored/`);
  await group('Global Filter').getByText('12', { exact: true }).waitFor();
  assert.deepEqual(await groups.locator('h3').allTextContents(), [
    'By Hand2',
    'Global Filter12',
    'Rolling Window1',
  ]);
  // Every group starts folded: nothing is listed until asked for.
  assert.equal(await page.locator('details').count(), 3);
  assert.equal(await page.locator('details[open]').count(), 0);
  assert.equal(await page.getByRole('button', { name: /^Add to Queue/ }).count(), 0);
  await shot('settings-ignored');
  await search.fill('stranger channel');
  await text('1 ignored video found.').waitFor();
  assert.equal(await groups.count(), 1);
  await group('Global Filter').getByText('List 1 video').click();
  // A channel that is not indexed has no page to link to, and its rows are still actionable.
  const strangerRow = group('Global Filter');
  await strangerRow.getByRole('link', { name: 'LIVE: stranger stream', exact: true }).waitFor();
  await strangerRow.getByText('Stranger channel', { exact: true }).waitFor();
  assert.equal(await strangerRow.getByRole('link', { name: 'Stranger channel' }).count(), 0);
  await pinned('settings-ignored');
  await strangerRow.getByRole('button', { name: /^Add to Queue/ }).click();
  await text('No ignored video found.').waitFor();
  await search.fill('');
  await group('Global Filter').getByText('11', { exact: true }).waitFor();
  await group('By Hand').getByText('List 2 videos').click();
  await group('By Hand')
    .getByRole('button', { name: /^Forget/ })
    .first()
    .click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Forget' }).click();
  await group('By Hand').getByText('List 1 video').waitFor();
  const indexed = group('By Hand').getByRole('link', { name: channelName });
  assert.equal(await indexed.first().getAttribute('href'), `/channel/${channelId}`);

  // Sources has no ignored video totals.
  await topics.getByRole('link', { name: 'Sources' }).click();
  await page.getByRole('heading', { name: 'Checks and Downloads' }).waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Ignored Videos' }).count(), 0);

  // Other accounts get neither the topics nor the tabs.
  const state = await fetch(url + '/__preview__/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'ordinary' }),
  });
  assert.equal(state.ok, true);
  for (const topic of ['filters', 'filters/ignored']) {
    await page.goto(`${url}/settings/${topic}/`);
    await page.waitForURL(`${url}/settings/general/`);
  }
  await page.goto(`${url}/channel/${channelId}/ignored/`);
  await tabs.getByRole('link', { name: 'About' }).waitFor();
  assert.equal(await tabs.getByRole('link', { name: 'Ignored Videos' }).count(), 0);
  assert.equal(await page.getByRole('searchbox', { name: 'Search' }).count(), 0);
  console.log(
    'Filter and Ignored Videos work for one channel and for all: live matches, search, paging, apply, folded groups, row actions, admin gating.',
  );
} finally {
  await browser?.close();
  await preview.close();
}
