import assert from 'node:assert/strict';
import { createPreviewServer } from '../new-ui-browser-server.mjs';

const { SCHEDULE_TEST_PLAYWRIGHT, SCHEDULE_TEST_CHROMIUM, PREVIEW_DIST } = process.env;
const { chromium } = await import(SCHEDULE_TEST_PLAYWRIGHT);
const preview = createPreviewServer({ videoCount: 1, dist: PREVIEW_DIST });
const { port } = await preview.listen(0);
const origin = 'http://127.0.0.1:' + port;
let browser;
try {
  browser = await chromium.launch({ executablePath: SCHEDULE_TEST_CHROMIUM });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const url = origin + '/audiobooks/library/?book=1';
  await page.goto(url);
  const book = page.locator('[role="dialog"]').filter({ hasText: 'Blindsight' });
  const focused = target => target.and(page.locator(':focus')).waitFor({ state: 'attached' });
  const close = dialog => dialog.getByRole('button', { name: 'Close', exact: true });
  // The dialog library attaches a new layer's Escape handling on the frame after it takes focus.
  const painted = () =>
    page.evaluate(
      () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
  const search = page.getByRole('dialog', { name: 'Search Archive' });
  const input = search.locator('input');
  await book.locator(':focus').waitFor({ state: 'attached' });
  await book.locator('a').first().focus();
  for (const key of ['Shift+Tab', 'Tab']) {
    await page.keyboard.press(key);
    assert.ok(await book.evaluate(el => el.contains(document.activeElement)), key);
  }

  await page.keyboard.press('/');
  await focused(input);
  assert.equal(page.url(), url);
  await painted();
  await page.keyboard.press('Escape');
  await search.waitFor({ state: 'detached' });
  assert.ok(await book.isVisible());
  assert.equal(page.url(), url);

  await close(book).focus();
  await focused(close(book));
  await page.keyboard.press('Escape');
  await book.waitFor({ state: 'detached' });
  await page.waitForURL(origin + '/audiobooks/library/');

  const dialog = page.getByRole('dialog');
  const mediaType = dialog.getByRole('combobox', { name: 'Media Type' });
  for (const [action, target] of [
    ['Add Media', mediaType],
    ['Menu', close(dialog)],
    ['Search', input],
  ]) {
    const trigger = page.getByRole('button', { name: action, exact: true });
    await trigger.click();
    await focused(target);
    if (action === 'Menu') {
      const mobile = dialog.getByRole('navigation', { name: 'Mobile' });
      assert.deepEqual(await mobile.getByRole('link').allTextContents(), [
        'Video',
        'Audio',
        'Playlists',
        'Settings',
      ]);
    }
    if (action === 'Add Media') assert.equal(await mediaType.inputValue(), 'audiobook');
    assert.equal(page.url(), origin + '/audiobooks/library/');
    await painted();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await focused(trigger);
  }

  await page.goto(origin + '/audiobooks/?book=1&add=%20');
  await close(book).click();
  await page.waitForURL(origin + '/audiobooks/');

  async function currentVisible(nav, name) {
    const active = nav.locator('[aria-current]');
    await nav.getByRole('link', { name, exact: true }).and(active).waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.ok(
      await active.evaluate(link => {
        const row = link.parentElement.getBoundingClientRect();
        const tab = link.getBoundingClientRect();
        return tab.left >= row.left && tab.right <= row.right;
      }),
      name,
    );
  }
  await page.goto(origin + '/settings/info/');
  const settingsRow = page.getByRole('navigation', { name: 'Settings', exact: true });
  await currentVisible(settingsRow, 'System Information');
  await settingsRow.getByRole('link', { name: 'General' }).evaluate(link => link.click());
  await currentVisible(settingsRow, 'General');

  await page.goto(origin + '/channel/UC_LOCAL_FIXTURE/about/');
  const section = page.getByRole('navigation', { name: 'Video', exact: true });
  const channel = page.getByRole('navigation', { name: 'Channel Sections' });
  await channel.getByRole('link', { name: 'About' }).waitFor();
  assert.equal(await section.locator('[aria-current="true"]').innerText(), 'Channels');
  assert.equal(await channel.locator('[aria-current="page"]').innerText(), 'About');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await currentVisible(section, 'Channels');
  await currentVisible(channel, 'About');
  const position = () => channel.evaluate(row => row.scrollLeft);
  const initial = await position();
  assert.ok(initial > 0);
  await channel.hover();
  await page.mouse.wheel(-Math.ceil(initial / 2), 0);
  await page.waitForFunction(
    left => document.querySelector('nav[aria-label="Channel Sections"]').scrollLeft < left,
    initial,
  );
  await painted();
  const manual = await position();
  assert.ok(manual > 0 && manual < initial);

  // The pending mutation re-renders Channel without changing the route.
  let finish;
  const pending = new Promise(resolve => (finish = resolve));
  await page.route('**/api/channel/*/follow/', async route => {
    await pending;
    await route.fulfill({ json: {} });
  });
  const follow = page.getByRole('button', { name: /^(Unfollow|Follow)$/ });
  await follow.click();
  await page.getByRole('button', { name: 'Saving…' }).first().waitFor();
  await painted();
  finish();
  await follow.waitFor();
  await painted();
  assert.equal(await position(), manual);
  await channel.getByRole('link', { name: 'Videos', exact: true }).evaluate(link => link.click());
  await currentVisible(channel, 'Videos');
  for (const row of [section, channel]) {
    const underline = await row.locator('[aria-current]').evaluate(link => {
      const style = getComputedStyle(link);
      return [style.borderBottomWidth, style.borderBottomColor];
    });
    assert.equal(underline[0], '2px');
    assert.notEqual(underline[1], 'rgba(0, 0, 0, 0)');
    const box = await row.boundingBox();
    assert.ok(box.height <= 48 && box.x >= 0 && box.x + box.width <= 390);
  }

  const videoLink = page.locator('a[href^="/video/"]').first();
  await page.request.post(origin + '/__preview__/state', { data: { taskMode: 'running' } });
  for (const path of [
    '/films/',
    '/',
    '/activity/?channel=UC_LOCAL_FIXTURE',
    '/playlist/PL_LOCAL_FIXTURE',
  ]) {
    await page.goto(origin + path);
    if (path === '/films/') {
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await input.fill('Local fixture video');
      await search.getByText('Local fixture video', { exact: true }).first().click();
    } else {
      if (path.startsWith('/playlist/')) await page.getByText(/All Playlist Entries/).click();
      await videoLink.click();
    }
    // Without a Back button to wait for, the video page must be reached before going back.
    await page.waitForURL(origin + '/video/local-video');
    if (path.startsWith('/playlist/')) {
      await page.getByRole('link', { name: /Next.*Local second video/ }).click();
      await page.waitForURL(origin + '/video/local-second');
      await page.goBack();
      await page.waitForURL(origin + '/video/local-video');
    }
    await page.goBack();
    await page.waitForURL(origin + path);
  }

  for (const [kind, tab] of [
    ['film', '/films/'],
    ['episode', '/series/'],
  ]) {
    await page.route(
      '**/api/video/local-video/',
      async route => {
        const response = await route.fetch();
        await route.fulfill({ json: { ...(await response.json()), kind } });
      },
      { times: 1 },
    );
    await page.goto(origin + '/video/local-video');
    await page.getByText('Local fixture video', { exact: true }).first().waitFor();
    await currentVisible(section, kind === 'film' ? 'Films' : 'Series');
    assert.equal(await page.locator('main#main').count(), 1);
    assert.ok(await section.evaluate(nav => nav.nextElementSibling?.matches('main#main')));
    await page.locator(`nav[aria-label="Video"] a[aria-current="true"][href="${tab}"]`).click();
    await page.waitForURL(origin + tab);
  }

  await page.goto(origin + '/videos/');
  const header = page.locator('header').first();
  const trigger = header.getByRole('button', { name: 'Search', exact: true });
  const add = header.getByRole('button', { name: 'Add Media', exact: true });
  const openPage = search.getByRole('button', { name: 'Open Search Page' });
  for (const width of [320, 390, 767, 768, 880, 1280, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await trigger.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const main = header.getByRole('navigation', { name: 'Main', exact: true });
    const menu = header.getByRole('button', { name: 'Menu' });
    const settings = header.getByRole('link', { name: 'Settings' });
    const expanded = width >= 768;
    assert.equal(await menu.isVisible(), !expanded);
    assert.equal(await main.isVisible(), expanded);
    assert.equal(await settings.isVisible(), expanded);
    if (expanded) {
      assert.deepEqual(await main.getByRole('link').allTextContents(), [
        'Video',
        'Audio',
        'Playlists',
      ]);
    }
    const searchBox = await trigger.boundingBox();
    const controls = [
      ...(expanded ? await main.getByRole('link').all() : [menu]),
      trigger,
      header.getByRole('button', { name: /^Browser Extension:/ }),
      header.getByRole('button', { name: /^Activity:/ }),
      ...(expanded ? [settings] : []),
      add,
    ];
    let right = 0;
    for (const control of controls) {
      const box = await control.boundingBox();
      assert.ok(box && box.width > 0 && box.x >= right, 'visible and ordered at ' + width);
      assert.equal(box.y, searchBox.y);
      right = box.x + box.width;
    }
    assert.ok(right <= width);
    assert.ok(await add.locator('svg').isVisible());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const field = await page.locator('main input[type="search"]').first().boundingBox();
    assert.equal(field.height, searchBox.height);
    const labelled = width >= 640 && (!expanded || width >= 880);
    assert.equal(await trigger.locator('kbd').isVisible(), labelled);
    if (labelled) {
      const hint = await trigger.locator('kbd').boundingBox();
      assert.ok(hint.y >= searchBox.y && hint.y + hint.height <= searchBox.y + searchBox.height);
    }
    await trigger.click();
    await focused(input);
    await openPage.focus();
    await search.evaluate(el =>
      Promise.all(el.getAnimations().map(animation => animation.finished)),
    );
    const row = await search.locator('[data-slot="command-input-wrapper"]').boundingBox();
    const button = await openPage.boundingBox();
    assert.ok(button.y >= row.y + 3 && button.y + button.height + 3 <= row.y + row.height);
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'detached' });
  }
} finally {
  await browser?.close();
  await preview.close();
}
