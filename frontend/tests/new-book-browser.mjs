import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const { SCHEDULE_TEST_PLAYWRIGHT, SCHEDULE_TEST_CHROMIUM, PREVIEW_DIST } = process.env;
test('book keyboard navigation and header dialogs in Chromium', t => {
  const dist = resolve(PREVIEW_DIST || fileURLToPath(new URL('../dist/', import.meta.url)));
  const index = join(dist, 'index.html');
  if (!existsSync(index)) return t.skip(`Missing ${index}. Run npm run build in frontend.`);
  const entry = readFileSync(index, 'utf8').match(/src="\/(assets\/[^"]+\.js)"/)?.[1];
  if (!entry || !existsSync(join(dist, entry)))
    return t.skip(`Missing frontend bundle in ${dist}. Run npm run build in frontend.`);
  if (!SCHEDULE_TEST_PLAYWRIGHT || !SCHEDULE_TEST_CHROMIUM || !existsSync(SCHEDULE_TEST_CHROMIUM)) {
    return t.skip('Set SCHEDULE_TEST_PLAYWRIGHT and SCHEDULE_TEST_CHROMIUM');
  }
  t.diagnostic(`Testing ${join(dist, entry)}`);
  // Bound launch and teardown too, even if a browser or server handle stays open.
  const fixture = fileURLToPath(new URL('./fixtures/new-book-browser.mjs', import.meta.url));
  execFileSync(process.execPath, [fixture], {
    env: { ...process.env, PREVIEW_DIST: dist },
    timeout: 30000,
    killSignal: 'SIGKILL',
  });
});
