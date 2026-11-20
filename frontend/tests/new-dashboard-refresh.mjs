import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

// Execute the real components with persistent hook slots and reconciliation.
// Unlike source assertions, this exercises controls and loading renders.
test('recent size and collection sorts survive refresh while stale rows are hidden', async () => {
  const source = readFileSync(
    new URL('../src/new/pages/SettingsDashboard.tsx', import.meta.url),
    'utf8',
  );
  const exports = {};
  const slots = new Map();
  let mounted = new Set();
  let current,
    index,
    effects = [],
    revision = 0;
  const jsx = (type, props) => ({ type, props: props || {} });
  const react = {
    useState(initial) {
      const slot = index++;
      const state = slots.get(current);
      if (!(slot in state)) state[slot] = initial;
      return [
        state[slot],
        value => {
          state[slot] = typeof value === 'function' ? value(state[slot]) : value;
        },
      ];
    },
    useEffect(fn, deps) {
      const slot = index++,
        state = slots.get(current);
      if (!state[slot] || deps.some((value, i) => value !== state[slot][i])) {
        state[slot] = deps;
        effects.push(fn);
      }
    },
  };
  const stats = {
    '/api/stats/downloadhist/': [
      { date: '2026-01-01', count: 2, media_size: 900 },
      { date: '2026-01-02', count: 1, media_size: 1100 },
    ],
    '/api/stats/channel/': {
      doc_count: 9,
      active_true: 9,
      active_false: 0,
      subscribed_true: 9,
      subscribed_false: 0,
    },
    '/api/stats/playlist/': {
      doc_count: 11,
      active_true: 11,
      active_false: 0,
      subscribed_true: 11,
      subscribed_false: 0,
    },
  };
  runInNewContext(
    ts.transpileModule(source + '\nexport { Group };', {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    {
      exports,
      AbortController,
      require(path) {
        if (path === 'react') return react;
        if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
        if (path.endsWith('/settings'))
          return { requestJson: async endpoint => stats[endpoint] || {}, settingsError: String };
        if (path.endsWith('/settingsStats')) return { validateStats: value => value };
        if (path.endsWith('/UserConfigStore'))
          return { useUserConfigStore: fn => fn({ userConfig: {} }) };
        if (path.endsWith('/humanFileSize'))
          return { __esModule: true, default: value => `${value} bytes` };
        if (path.endsWith('/routes')) return { default: { Channel: String } };
        return new Proxy({}, { get: () => 'div' });
      },
    },
  );
  function render(node, path = 'root') {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((item, i) => render(item, `${path}.${i}`));
    if (typeof node.type === 'function') {
      mounted.add(path);
      current = path;
      index = 0;
      if (!slots.has(path)) slots.set(path, []);
      return render(node.type(node.props), `${path}.child`);
    }
    return {
      ...node,
      props: { ...node.props, children: render(node.props.children, `${path}.children`) },
    };
  }
  const all = (node, predicate) => {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(item => all(item, predicate));
    return [...(predicate(node) ? [node] : []), ...all(node.props.children, predicate)];
  };
  const text = node =>
    typeof node === 'object'
      ? !node
        ? ''
        : Array.isArray(node)
          ? node.map(text).join('')
          : text(node.props.children)
      : String(node ?? '');
  const draw = () => {
    mounted = new Set();
    const tree = render(jsx(exports.default, { revision }));
    for (const path of slots.keys()) if (!mounted.has(path)) slots.delete(path);
    return tree;
  };
  let tree = draw();
  async function settle() {
    effects.splice(0).forEach(fn => fn());
    await new Promise(resolve => setImmediate(resolve));
    tree = draw();
  }
  await settle();
  const tables = () => all(tree, node => node.type === 'table');
  const findTable = label => tables().find(table => text(table).includes(label));
  for (const [label, heading] of [
    ['2026-01-01', 'Media size'],
    ['Collection', 'Total'],
  ]) {
    const table = findTable(label);
    all(table, node => node.type === 'button' && text(node).startsWith(heading))[0].props.onClick();
  }
  tree = draw();
  const before = ['2026-01-01', 'Collection'].map(label => text(findTable(label)));
  all(tree, node => text(node) === 'Refresh statistics' && node.props.onClick)[0].props.onClick();
  tree = draw();
  assert.equal(all(tree, node => node.props.hidden === true).length > 0, true);
  await settle();
  assert.deepEqual(
    ['2026-01-01', 'Collection'].map(label => text(findTable(label))),
    before,
  );
  assert.match(before[0], /Media size ↑/);
  assert.match(before[1], /Total ↑/);
});
