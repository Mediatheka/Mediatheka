import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const exports = {};
runInNewContext(
  ts.transpileModule(
    readFileSync(new URL('../src/new/lib/downloadFormat.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText,
  { exports },
);
const { audioQualities, codecChoices, compileFormat, parseFormat, videoQualities } = exports;

test('every preset combination survives the round trip', () => {
  const seen = new Set();
  for (const [video] of videoQualities)
    for (const [audio] of audioQualities)
      for (const [codecs] of codecChoices) {
        const format = compileFormat({ video, audio, codecs });
        assert.deepEqual({ ...parseFormat(format) }, { video, audio, codecs });
        seen.add(format);
      }
  assert.equal(seen.size, videoQualities.length * audioQualities.length * codecChoices.length);
});

// backend/download/tests/test_src/test_format_presets.py runs these strings through yt-dlp.
test('presets produce the strings verified against yt-dlp', () => {
  const python = readFileSync(
    new URL('../../backend/download/tests/test_src/test_format_presets.py', import.meta.url),
    'utf8',
  ).replace(/"\s*\n\s*"/g, '');
  for (const preset of [
    { video: '1080', audio: 'best', codecs: 'any' },
    { video: '1080', audio: '128', codecs: 'h264' },
    { video: 'best', audio: '64', codecs: 'any' },
  ])
    assert.ok(python.includes(`"${compileFormat(preset)}"`), compileFormat(preset));
});

test('default stays unset and foreign strings stay custom', () => {
  assert.equal(compileFormat({ video: 'best', audio: 'best', codecs: 'any' }), null);
  assert.equal(parseFormat('').video, 'best');
  assert.equal(parseFormat('bestvideo[height<=1080]+bestaudio/best'), undefined);
});
