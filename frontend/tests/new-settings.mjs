import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
function load(path, imports = {}) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports, require: name => imports[name] || {} },
  );
  return exports;
}
const application = load('../src/new/lib/settingsApplication.ts');
const { schedulePayload, scheduleConfig, scheduleSummary, scheduleTimestamp } = load(
  '../src/new/lib/settingsSchedule.ts',
  { './settingsApplication': application },
);
test('schedule timestamps use the same ISO local time as backups', () => {
  const value = '2026-10-18T15:30:00+02:00';
  assert.equal(scheduleTimestamp(value), application.isoDateTime(value));
  assert.match(scheduleTimestamp(value), /^2026-10-1[789] \d{2}:\d{2}$/);
  assert.equal(scheduleTimestamp(null), 'Never');
  assert.equal(scheduleTimestamp('10/18/2026'), 'Unknown');
});
test('schedule summary names mode, weekday and 24-hour time', () => {
  for (const [schedule, summary] of [
    ['off', 'Off'],
    ['auto', 'Auto'],
    ['0 6 *', 'Daily 06:00'],
    ['30 3 0', 'Sunday 03:30'],
    ['30 3 7', 'Sunday 03:30'],
    ['5 23 1', 'Monday 23:05'],
    ['custom:0 */6 *', 'Custom 0 */6 *'],
  ])
    assert.equal(scheduleSummary(schedule), summary);
});
const values = load('../src/new/lib/settingsValues.ts');
test('setting drafts parse to stored values; rates keep kB precision', () => {
  assert.equal(values.optionalText('  '), null);
  assert.equal(values.optionalText(' en '), 'en');
  assert.equal(values.optionalWhole(''), null);
  assert.equal(values.optionalWhole('0'), 0);
  assert.equal(values.whole('30', 1), 30);
  for (const invalid of ['', '-1', '1.5', '1e2', 'abc', '2147483648'])
    assert.throws(() => values.whole(invalid, 0), /whole number/);
  assert.throws(() => values.whole('0', 1), /at least 1/);
  assert.equal(values.optionalMegabytes(''), null);
  assert.equal(values.optionalMegabytes('0.1'), 100);
  assert.equal(values.optionalMegabytes('2,5'), 2500);
  assert.equal(values.optionalMegabytes('0.001'), 1);
  for (const invalid of ['-1', '0.0001', '1e2', 'abc', '9999999'])
    assert.throws(() => values.optionalMegabytes(invalid), /three decimals/);
  assert.equal(values.megabytesText(null), '');
  assert.equal(values.megabytesText(1500), '1.5');
});
test('sizes always use SI units', () => {
  const { default: size, humanRate, humanBitrate } = load('../src/functions/humanFileSize.ts');
  assert.equal(size(0), '0 B');
  assert.equal(size(999), '999 B');
  assert.equal(size(999.6), '1.0 kB');
  assert.equal(size(1000), '1.0 kB');
  assert.equal(size(1024 * 1024), '1.0 MB');
  assert.equal(size(2_500_000_000), '2.5 GB');
  assert.equal(size(3_210_000_000_000), '3.2 TB');
  assert.equal(size(999_960), '1.0 MB');
  assert.equal(humanRate(512.4), '512 B/s');
  assert.equal(humanRate(3_200_000), '3.2 MB/s');
  assert.equal(humanRate(45_000), '45.0 kB/s');
  assert.equal(humanRate(1_500_000_000), '1.5 GB/s');
  // Media bitrates stay in bits per second.
  assert.equal(humanBitrate(999), '999 bit/s');
  assert.equal(humanBitrate(128_000), '128 kbit/s');
  assert.equal(humanBitrate(2_000_000), '2 Mbit/s');
  assert.equal(humanBitrate(2_456_789), '2.46 Mbit/s');
  assert.equal(humanBitrate(1_200_000_000), '1.2 Gbit/s');
});
const { validateStats, statsProgress } = load('../src/new/lib/settingsStats.ts');
test('watch progress ratio formats as percent', () => {
  assert.equal(
    statsProgress(0.5),
    new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(0.5),
  );
  assert.match(statsProgress(0.5), /50/);
  assert.match(statsProgress(1), /100/);
});
const { backupDate } = load('../src/new/lib/settingsBackup.ts', {
  './settingsApplication': load('../src/new/lib/settingsApplication.ts'),
});
test('native backup timestamps display ISO local time; malformed dates fail closed', () => {
  const date = new Date('2024-02-29T12:30:00Z');
  const expected = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  assert.equal(backupDate('20240229T123000Z'), expected);
  for (const value of ['20260229T120000Z', '20240229', 'bad'])
    assert.equal(backupDate(value), 'Unknown Date');
});
test('scheduler preserves cron protocol and both config keys without defaults', () => {
  assert.equal(JSON.stringify(scheduleConfig('days', '90')), '{"config":{"days":90}}');
  assert.equal(JSON.stringify(scheduleConfig('rotate', '0')), '{"config":{"rotate":0}}');
  assert.equal(JSON.stringify(schedulePayload(' 0 15 * ')), '{"schedule":"0 15 *"}');
  assert.equal(
    JSON.stringify(schedulePayload('auto', 'days', '90')),
    '{"schedule":"auto","config":{"days":90}}',
  );
  assert.equal(
    JSON.stringify(schedulePayload('0 18 0', 'rotate', '0')),
    '{"schedule":"0 18 0","config":{"rotate":0}}',
  );
  for (const cron of ['', '* 15 *', '60 15 *', '0 0 * * *'])
    assert.throws(() => schedulePayload(cron));
  for (const number of ['', '-1', '1.5', '9007199254740992'])
    assert.throws(() => schedulePayload('auto', 'days', number));
});
test('statistics rejects missing, nonfinite and negative data rather than inventing zero values', () => {
  const stats = {
    doc_count: 0,
    watched: { progress: 25, duration_str: '01:00' },
    history: [{ date: '2026-01-01', count: 1 }],
  };
  assert.equal(validateStats(stats), stats);
  assert.equal(validateStats({ watched: null }).watched, null);
  assert.equal(validateStats([]).length, 0);
  assert.throws(() => validateStats({}, ['doc_count']));
  assert.throws(() => validateStats([], ['doc_count']));
  for (const invalid of [
    null,
    undefined,
    'failed',
    { count: -1 },
    { count: Infinity },
    { count: false },
  ])
    assert.throws(() => validateStats(invalid));
});
