import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// Every item type keeps its palette colour across the app.
async function withServer(body) {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    await body(path => server.ssrLoadModule(path));
  } finally {
    await server.close();
  }
}

test('each item type is a pill with its label in its own chart colour, never chart-4', async () => {
  await withServer(async load => {
    const { TypeBadge } = await load('/src/new/components/TypeBadge.tsx');
    const colours = new Set();
    for (const [type, label, colour] of [
      ['videos', 'Video', 'chart-5'],
      ['shorts', 'Short', 'chart-2'],
      ['streams', 'Live stream', 'chart-1'],
      ['audiobook', 'Audiobook', 'chart-3'],
    ]) {
      const html = renderToStaticMarkup(createElement(TypeBadge, { type }));
      assert.match(html, new RegExp(`>${label}<`), type);
      assert.match(html, new RegExp(`bg-${colour}/15 text-${colour}`), type);
      assert.doesNotMatch(html, /chart-4/, type);
      colours.add(colour);
    }
    assert.equal(colours.size, 4);
  });
});

test('every place that names an item type uses TypeBadge', () => {
  const root = new URL('../src/new/', import.meta.url);
  const read = path => readFileSync(new URL(path, root), 'utf8');
  for (const path of [
    'components/VideoCard.tsx',
    'components/VideoCollection.tsx',
    'components/DownloadItem.tsx',
  ])
    assert.match(read(path), /<TypeBadge\b/, path);
  // The label alone, as plain text or in another badge, names a type without its colour.
  const files = dir =>
    readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap(entry =>
      entry.isDirectory()
        ? files(`${dir}${entry.name}/`)
        : /\.tsx$/.test(entry.name)
          ? [`${dir}${entry.name}`]
          : [],
    );
  for (const path of files('')) {
    if (path === 'components/TypeBadge.tsx') continue;
    assert.doesNotMatch(
      read(path),
      /\{videoTypeLabel\([^)]*\)( \?\?[^}]*)?\}|>\{typeLabel\}</,
      path,
    );
  }
});
