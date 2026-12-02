import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function load(path) {
  const exports = {};
  runInNewContext(
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports, require: () => ({}) },
  );
  return exports;
}
const { requireData, validateAppSettings, validateCookie, isoDateTime } = load(
  '../src/new/lib/settingsApplication.ts',
);
const validSettings = {
  subscriptions: {
    channel_size: 50,
    live_channel_size: 0,
    shorts_channel_size: 0,
    auto_start: false,
    default_preset: 'keep_latest',
    default_keep_latest: 30,
  },
  downloads: {
    limit_speed: null,
    sleep_interval: 10,
    format: null,
    format_sort: null,
    subtitle: null,
    subtitle_source: 'user',
    subtitle_index: false,
    cookie_import: false,
    pot_provider_url: null,
    throttledratelimit: null,
    integrate_sponsorblock: false,
  },
  application: { enable_snapshot: false, enable_cast: false },
};

test('application settings validates every section without a metadata embedding setting', () => {
  assert.equal(validateAppSettings(validSettings), validSettings);
  assert.throws(
    () =>
      validateAppSettings({
        ...validSettings,
        subscriptions: { ...validSettings.subscriptions, auto_start: 1 },
      }),
    /auto_start/,
  );
  for (const [key, value] of [
    ['default_preset', 'nope'],
    ['default_keep_latest', 0],
    ['default_keep_latest', '30'],
    ['podcast_detection', 'true'],
  ])
    assert.throws(
      () =>
        validateAppSettings({
          ...validSettings,
          subscriptions: { ...validSettings.subscriptions, [key]: value },
        }),
      new RegExp(key),
    );
});
test('application settings accept an explicit podcast detection value', () => {
  const config = {
    ...validSettings,
    subscriptions: { ...validSettings.subscriptions, podcast_detection: true },
  };
  assert.equal(validateAppSettings(config).subscriptions.podcast_detection, true);
});
test('API response data requires success status and data', () => {
  const data = { ok: true };
  assert.equal(requireData({ status: 200, data }, 'settings'), data);
  assert.throws(() => requireData({ status: 403, data }, 'settings'), /request failed/);
  assert.throws(() => requireData({ status: 200 }, 'settings'), /request failed/);
});
test('cookie validation accepts absent optional fields and rejects malformed fields', () => {
  assert.equal(validateCookie({ cookie_enabled: false }).cookie_enabled, false);
  assert.throws(
    () => validateCookie({ cookie_enabled: true, validated: Infinity }),
    /cookie status/,
  );
});
test('epoch and ISO instants render local ISO date-time, invalid date values fail closed', () => {
  const expected = date =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  assert.equal(isoDateTime(0), expected(new Date(0)));
  assert.equal(isoDateTime('2024-03-01T12:34:56Z'), expected(new Date('2024-03-01T12:34:56Z')));
  assert.equal(isoDateTime('yesterday'), 'Unknown');
});
