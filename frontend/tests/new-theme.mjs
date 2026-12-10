// Run after npm run build: node --test tests/new-theme.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import ts from 'typescript';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
test('only modern entry builds CSS and runtime variable bridges', () => {
  const manifest = JSON.parse(read('../dist/.vite/manifest.json'));
  const modern = manifest['index.html'];
  assert.deepEqual(
    Object.keys(manifest).filter(key => manifest[key].isEntry),
    ['index.html'],
  );
  assert.equal(manifest['old/index.html'], undefined);
  assert.equal(existsSync(new URL('../dist/old/index.html', import.meta.url)), false);
  const css = read(`../dist/${modern.css[0]}`);
  // Alucard (light) and Dracula (dark) from foerge-theme.
  assert.match(css, /--primary:#6355b1/);
  assert.match(css, /--primary:#bd93f9/);
  assert.match(css, /font-family:Roboto/);
  // All subsets of every bundled weight; nothing loads from the CDN at runtime.
  for (const weight of [400, 500, 600, 700])
    for (const subset of ['latin', 'latin-ext', 'cyrillic', 'greek', 'vietnamese'])
      assert.match(css, new RegExp(`roboto-${subset}-${weight}-normal\\.[\\w-]+\\.woff2`));
  assert.doesNotMatch(css, /https?:\/\/[^/]+\/theme\/shadcn/);
  // The pinned foerge-theme app rules reach the bundle: focus outline and the admin tint.
  // The minifier drops the default currentColor from the outline shorthand.
  assert.match(css, /\[data-slot=badge\]\):focus-visible\{[^}]*outline:2px solid[;}]/);
  assert.match(css, /\[data-variant=admin\]/);
  assert.doesNotMatch(css, /data:font\//);
  assert.match(css, /--radius:\.625rem/);
  assert.match(css, /font-family:var\(--theme-font-sans\)/);
  assert.match(css, /var\(--theme-shadow-sm\)/);
  assert.match(css, /var\(--theme-spacing\)/);
  assert.match(css, /border-radius:calc\(var\(--radius\)/);
  assert.doesNotMatch(css, /@import\s+url\(/);
});
test('saved theme uses the current key and reads pre-rename preferences', () => {
  const exports = {};
  // Fixture from browsers that saved a theme before the storage key changed.
  const values = new Map([['ta-new-theme', 'dark']]);
  const source = ts.transpileModule(read('../src/new/lib/theme.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  runInNewContext(source, {
    exports,
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
  });
  assert.equal(exports.readTheme(), 'dark');
  exports.saveTheme('system');
  assert.equal(values.get('theme'), 'system');
  assert.equal(exports.readTheme(), 'system');
});
test('stock Progress announces known value through Radix', () => {
  const exports = {};
  const require = createRequire(import.meta.url);
  const source = ts.transpileModule(read('../src/new/ui/progress.tsx'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  runInNewContext(source, {
    exports,
    require: name =>
      name === '../lib/utils'
        ? { cn: (...values) => values.filter(Boolean).join(' ') }
        : require(name),
  });
  const html = renderToStaticMarkup(
    createElement(exports.Progress, { value: 20, 'aria-label': 'Watch progress' }),
  );
  assert.match(html, /aria-valuenow="20"/);
  assert.match(html, /data-state="loading"/);
});
