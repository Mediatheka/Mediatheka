// Run against an isolated backend serving the built UI, with no scheduler or worker.
// Seed a subscribed channel with a fallback prediction and playlist cron `15 8,21 1-5`.
// Set the SCHEDULE_TEST_* variables below.
import assert from 'node:assert/strict';

const {
  SCHEDULE_TEST_URL,
  SCHEDULE_TEST_CHANNEL,
  SCHEDULE_TEST_USER,
  SCHEDULE_TEST_PASSWORD,
  SCHEDULE_TEST_PLAYWRIGHT,
  SCHEDULE_TEST_CHROMIUM,
} = process.env;
assert.ok(
  [
    SCHEDULE_TEST_URL,
    SCHEDULE_TEST_CHANNEL,
    SCHEDULE_TEST_USER,
    SCHEDULE_TEST_PASSWORD,
    SCHEDULE_TEST_PLAYWRIGHT,
    SCHEDULE_TEST_CHROMIUM,
  ].every(Boolean),
);
const base = new URL(SCHEDULE_TEST_URL);
assert.ok(['localhost', '127.0.0.1'].includes(base.hostname));
const { chromium } = await import(SCHEDULE_TEST_PLAYWRIGHT);
const browser = await chromium.launch({ executablePath: SCHEDULE_TEST_CHROMIUM });
try {
  const page = await browser.newPage();
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort(),
  );
  const settings = '/settings/downloads/';
  const channel = `/channel/${encodeURIComponent(SCHEDULE_TEST_CHANNEL)}/configuration/`;
  const checks = 'Channel checks';
  const playlists = 'Playlist scans';
  // Settings: summary row with its editor in a popover.
  const editor = page.locator('[data-slot="popover-content"]');
  const edit = title => page.getByRole('button', { name: `Edit ${title}`, exact: true }).click();
  const editorMode = editor.getByRole('combobox', { name: 'Schedule mode' });
  async function saveEditor(summary) {
    await editor.getByRole('button', { name: 'Save schedule' }).click();
    await editor.waitFor({ state: 'detached' });
    await page.getByText(summary).waitFor();
  }
  async function checkPlaylists() {
    await page.getByText(/Custom 15 8,21 1-5/).waitFor();
    await edit(playlists);
    assert.equal(
      await editor.getByRole('textbox', { name: /Custom cron/ }).inputValue(),
      '15 8,21 1-5',
    );
  }
  // Channel page: the full schedule card.
  const panel = title =>
    page
      .locator('[data-slot="card"]')
      .filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  const mode = title => panel(title).getByRole('combobox', { name: 'Schedule mode' });
  const save = async title => {
    await panel(title).getByRole('button', { name: 'Save schedule' }).click();
    await panel(title).getByText('Schedule saved.', { exact: true }).waitFor();
  };
  async function checkMode(title, value) {
    await mode(title).waitFor();
    assert.equal(await mode(title).inputValue(), value);
  }
  const cron = title => panel(title).getByRole('textbox', { name: /Custom cron/ });
  await page.goto(new URL('/login/', base).href);
  await page.getByLabel('Username').fill(SCHEDULE_TEST_USER);
  await page.getByLabel('Password').fill(SCHEDULE_TEST_PASSWORD);
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/user/login/') && response.ok()),
    page.getByRole('button', { name: 'Login' }).click(),
  ]);
  await page.waitForURL(url => !url.pathname.startsWith('/login'));
  await page.goto(new URL(settings, base).href);
  await page.getByText('Auto', { exact: true }).waitFor();
  await checkPlaylists();
  assert.deepEqual(await editorMode.locator('option').allTextContents(), [
    'Daily',
    'Weekly',
    'Custom',
    'Off',
  ]);
  await page.goto(new URL(channel, base).href);
  await checkMode(checks, 'inherit');
  await panel(checks).getByText('Effective schedule: Auto (global setting)').waitFor();
  await panel(checks).getByText('Reason: No reliable cadence; check within 6 hours').waitFor();
  await page.goto(new URL(settings, base).href);
  await edit(checks);
  await editorMode.selectOption('daily');
  await editor.getByLabel('Time (HH:MM)').fill('19:45');
  await saveEditor('Daily 19:45');
  await page.reload();
  await page.getByText('Daily 19:45').waitFor();
  await checkPlaylists();
  await saveEditor(/Custom 15 8,21 1-5/);
  await page.goto(new URL(channel, base).href);
  await checkMode(checks, 'inherit');
  await panel(checks).getByText('Effective schedule: Daily (global setting)').waitFor();
  await panel(checks)
    .getByText(/Next due: \d{4}-\d{2}-\d{2} 19:45/)
    .waitFor();
  await panel(checks)
    .getByText(/Scheduler time zone: /)
    .waitFor();
  await mode(checks).selectOption('custom');
  await cron(checks).fill('15 8/2 *');
  await panel(checks).getByRole('button', { name: 'Save schedule' }).click();
  await panel(checks)
    .getByRole('alert')
    .getByText(/step expressions are unsupported/)
    .waitFor();
  await mode(checks).selectOption('auto');
  await save(checks);
  await page.reload();
  await checkMode(checks, 'auto');
  await panel(checks).getByText('Effective schedule: Auto (channel override)').waitFor();
  await panel(checks)
    .getByText(/Prediction pending/)
    .waitFor();
  await mode(checks).selectOption('off');
  await save(checks);
  await page.reload();
  await checkMode(checks, 'off');
  await panel(checks).getByText('Effective schedule: Off (channel override)').waitFor();
  assert.equal(
    await panel(checks)
      .getByText(/Next due:/)
      .count(),
    0,
  );
  await mode(checks).selectOption('inherit');
  await save(checks);
  await panel(checks).getByText('Effective schedule: Daily (global setting)').waitFor();
  console.log('Scheduling and channel configuration read, save, reload and validation passed.');
} finally {
  await browser.close();
}
