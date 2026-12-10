import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function loadTheme(stored = new Map()) {
  const exports = {};
  let style;
  runInNewContext(
    ts.transpileModule(
      readFileSync(new URL('../src/new/lib/customTheme.ts', import.meta.url), 'utf8'),
      {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
      },
    ).outputText,
    {
      exports,
      document: {
        getElementById: id => (style?.id === id ? style : undefined),
        createElement(tag) {
          assert.equal(tag, 'style');
          return {
            remove: () => {
              style = undefined;
            },
          };
        },
        head: {
          append: element => {
            style = element;
          },
        },
      },
      localStorage: {
        getItem: key => stored.get(key),
        setItem: (key, value) => stored.set(key, value),
        removeItem: key => stored.delete(key),
      },
    },
  );
  return { ...exports, style: () => style };
}

const custom = {
  url: 'https://tweakcn.com/themes/example-theme',
  name: 'Example theme',
  light: { background: '#fff', 'theme-font-sans': '"Local Font", sans-serif' },
  dark: { background: 'oklch(0.2 0 0 / 90%)', radius: '0.5rem' },
};
const light =
  ':root.new-ui:not(.dark){--background:#fff;--theme-font-sans:"Local Font", sans-serif;}';
const dark = ':root.new-ui.dark{--background:oklch(0.2 0 0 / 90%);--radius:0.5rem;}';

test('custom CSS uses independent light and dark selectors and only accepted declaration tokens', () => {
  const { customThemeCss } = loadTheme();
  assert.equal(customThemeCss(custom), light + dark);
  assert.equal(
    customThemeCss({ light: { background: '#fff' }, dark: {} }),
    ':root.new-ui:not(.dark){--background:#fff;}',
  );
  assert.equal(
    customThemeCss({
      ...custom,
      light: {
        ...custom.light,
        admin: '#fff',
        'admin-foreground': '#fff',
        'evil;--background': '#222',
        primary: 'url(https://example.com/image)',
        card: '#fff; } @import "https://example.com/style"',
        border: '#fff\n',
      },
    }),
    light + dark,
  );
  assert.equal(customThemeCss({ light: ['#fff'], dark: {} }), '');
});

test('one managed stylesheet updates, restores on sign-in and clears with Default', () => {
  const stored = new Map([['theme', 'dark']]);
  const main = loadTheme(stored);
  main.applyCustomTheme(custom);
  assert.equal(main.style().textContent, light + dark);
  assert.doesNotMatch(stored.get('installation-theme'), /tweakcn|Example theme/);
  const original = main.style();
  main.applyCustomTheme({ ...custom, dark: {} });
  assert.equal(main.style(), original);
  assert.equal(main.style().textContent, light);

  const signIn = loadTheme(stored);
  signIn.restoreCustomTheme();
  assert.equal(signIn.style().textContent, light);
  signIn.applyCustomTheme(undefined);
  assert.equal(signIn.style(), undefined);
  assert.deepEqual([...stored], [['theme', 'dark']]);

  const nextLoad = loadTheme(stored);
  nextLoad.restoreCustomTheme();
  assert.equal(nextLoad.style(), undefined);
});
