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
const { checkedUserConfig, pageSizePayload } = load('../src/new/lib/settingsUser.ts');
test('accepts valid user configuration and rejects failed or malformed responses', () => {
  const config = {
    stylesheet: 'dark.css',
    page_size: 12,
  };
  assert.equal(checkedUserConfig({ status: 200, data: config }), config);
  assert.throws(() => checkedUserConfig({ status: 500 }), /request failed/);
  assert.throws(
    () => checkedUserConfig({ status: 200, data: { ...config, stylesheet: 'invalid' } }),
    /invalid/,
  );
});
test('page size maps current draft to payload; empty, fractional, nonfinite and out-of-range values reject', () => {
  assert.deepEqual({ ...pageSizePayload('12') }, { page_size: 12 });
  assert.deepEqual({ ...pageSizePayload('1000') }, { page_size: 1000 });
  for (const invalid of ['', '0', '-1', '1.5', 'NaN', '1001', '9007199254740992'])
    assert.throws(() => pageSizePayload(invalid), /whole number from 1 to 1000/);
});
