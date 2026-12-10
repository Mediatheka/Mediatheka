// Run with: node --test tests/channel-rolling-window.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Buttons lead with an icon; find them by their text.
const buttonText = node =>
  [node?.props?.children]
    .flat()
    .filter(child => typeof child === 'string')
    .join('');

// Exercise real component handlers without adding a DOM or test-framework dependency.
const source = readFileSync(new URL('../src/new/pages/Channel.tsx', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(
  readFileSync(new URL('../src/new/components/ChannelConfiguration.tsx', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
);
const presets = {};
runInNewContext(
  ts.transpileModule(
    readFileSync(new URL('../src/new/lib/channelPresets.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } },
  ).outputText,
  { exports: presets },
);

const metadata = {};
runInNewContext(
  ts.transpileModule(
    readFileSync(new URL('../src/new/videoMetadata.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    },
  ).outputText,
  { exports: metadata },
);

// Run actual parent mutation handler: failures must reach About's alert, not only return false.
const channelAst = ts.createSourceFile('Channel.tsx', source, ts.ScriptTarget.Latest, true);
const channel = channelAst.statements.find(
  node => ts.isFunctionDeclaration(node) && node.name?.text === 'Channel',
);
const mutate = channel.body.statements.find(
  node =>
    ts.isVariableStatement(node) && node.declarationList.declarations[0].name.text === 'mutate',
);
const parentHandler = ts.transpileModule(
  mutate.getText(channelAst) + '\nexports.mutate = mutate;',
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  },
).outputText;

function mount(initialValue) {
  const state = [];
  const calls = [];
  const applied = [];
  let cursor = 0;
  let response = { status: 200 };
  let error = '';
  const parent = {};
  runInNewContext(parentHandler, {
    exports: parent,
    pending: false,
    setPending() {},
    setError: value => {
      error = value;
    },
    refresh() {},
    assertResponse: metadata.assertResponse,
    errorMessage: metadata.errorMessage,
  });
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  runInNewContext(outputText, {
    exports,
    require(name) {
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === 'react')
        return {
          useState(initial) {
            const index = cursor++;
            if (!(index in state)) state[index] = initial;
            return [
              state[index],
              value => {
                state[index] = value;
              },
            ];
          },
        };
      if (name === '../videoMetadata') return metadata;
      if (name === '../lib/channelPresets') return presets;
      if (name === './useConfirm') return { useConfirm: () => ({ confirm: async () => true }) };
      return {};
    },
  });
  function render() {
    cursor = 0;
    return exports.ChannelConfiguration({
      channelName: 'Example Channel',
      values: { rolling_window_size: initialValue },
      applyPreset: async choice => {
        applied.push(choice);
        return true;
      },
      pending: false,
      error,
      overwrite: (...args) =>
        parent.mutate(async () => {
          calls.push(['channel-id', ...args]);
          const result = await response;
          if (result instanceof Error) throw result;
          return result;
        }),
    });
  }
  function nodes(node) {
    if (!node || typeof node !== 'object') return [];
    return [node, ...[node.props?.children].flat(Infinity).flatMap(child => nodes(child))];
  }
  return {
    calls,
    applied,
    preset(name) {
      nodes(render())
        .find(node => node.props?.type === 'radio' && node.props?.value === name)
        .props.onChange();
    },
    response(value) {
      response = value;
    },
    input(value) {
      nodes(render())
        .find(node => node.props?.inputMode === 'numeric')
        .props.onChange({ target: { value } });
    },
    submit() {
      return nodes(render())
        .find(node => buttonText(node) === 'Save rolling window')
        .props.onClick();
    },
    reset() {
      return nodes(render())
        .find(node => buttonText(node) === 'Reset (off)')
        .props.onClick();
    },
    nodesFor(label) {
      return nodes(render()).find(node => buttonText(node) === label);
    },
    hasRole(role) {
      return nodes(render()).some(node => node.props?.role === role);
    },
    value() {
      return nodes(render()).find(node => node.props?.inputMode === 'numeric').props.value;
    },
    disabled() {
      return nodes(render()).find(node => buttonText(node) === 'Save rolling window').props
        .disabled;
    },
    text() {
      return JSON.stringify(render());
    },
  };
}

test('validates positive whole numbers without sending invalid requests', async () => {
  const ui = mount();
  assert.equal(ui.text().includes('inputMode'), false);
  ui.preset('keep_latest');
  // literal default, not a placeholder; the result line follows the draft
  assert.equal(ui.value(), '30');
  assert.equal(ui.text().includes('placeholder'), false);
  assert.match(ui.text(), /Keeps the .*"30".* latest regular videos of .*Example Channel/);
  assert.match(ui.text(), /Videos in subscribed playlists are kept/);
  assert.equal(ui.text().includes('Warning: permanent deletion'), false);
  for (const value of [
    '0',
    '-1',
    '1.5',
    '1e2',
    'Infinity',
    'abc',
    '2147483648',
    '9007199254740992',
  ]) {
    ui.input(value);
    await ui.submit();
    assert.equal(ui.hasRole('alert'), true, value);
    assert.equal(ui.calls.length, 0, value);
  }
  ui.input('12');
  assert.match(ui.text(), /Keeps the .*"12".* latest/);
  await ui.submit();
  assert.deepEqual(ui.calls[0], ['channel-id', 'rolling_window_size', 12]);
  assert.equal(ui.hasRole('status'), true);
  assert.match(ui.text(), /Saved policy:.*12/);
  ui.input('2147483647');
  await ui.submit();
  assert.deepEqual(ui.calls.at(-1), ['channel-id', 'rolling_window_size', 2147483647]);
  assert.equal(ui.hasRole('status'), true);
});

test('blank Keep latest saves the default, reset saves null; failures preserve saved state', async () => {
  const ui = mount(8);
  assert.equal(ui.value(), '8');
  ui.input('4');
  for (const response of [
    { status: 500 },
    { status: 200, error: { error: 'failure' } },
    new Error('offline'),
  ]) {
    ui.response(response);
    await ui.submit();
    assert.equal(ui.hasRole('alert'), true);
    assert.match(ui.text(), /Request failed \(500\)|failure|offline/);
    assert.equal(ui.hasRole('status'), false);
    assert.match(ui.text(), /Saved policy:.*8/);
  }
  ui.response({ status: 200 });
  ui.input('');
  await ui.submit();
  assert.equal(ui.calls.at(-1)[2], 30);
  assert.equal(ui.value(), '30');
  assert.equal(ui.hasRole('status'), true);
  ui.input('7');
  await ui.submit();
  ui.reset();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.calls.at(-1)[2], null);
  assert.equal(ui.value(), '');
  assert.match(ui.text(), /Saved policy: ","Off"/);
});

test('pending save disables controls and ignores another submit', async () => {
  const ui = mount();
  ui.preset('keep_latest');
  let finish;
  ui.response(
    new Promise(resolve => {
      finish = resolve;
    }),
  );
  ui.input('5');
  const pending = ui.submit();
  assert.equal(ui.disabled(), true);
  await ui.submit();
  assert.equal(ui.calls.length, 1);
  finish({ status: 200 });
  await pending;
  assert.equal(ui.disabled(), false);
  assert.equal(ui.hasRole('status'), true);
});

test('preset is derived from stored overrides and Archive all applies through the preset action', async () => {
  assert.match(mount(8).text(), /"value":"keep_latest","checked":true/);
  assert.match(mount().text(), /"value":"archive_all","checked":true/);
  const ui = mount();
  ui.nodesFor('Apply Archive all').props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(ui.applied), '[{"preset":"archive_all"}]');
  assert.equal(ui.calls.length, 0);
});

test('Keep latest, then Archive all, then Custom shows Off with an empty draft', async () => {
  const ui = mount(30);
  assert.match(ui.text(), /Saved policy: ","30"/);
  ui.preset('archive_all');
  ui.nodesFor('Apply Archive all').props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.stringify(ui.applied), '[{"preset":"archive_all"}]');
  ui.preset('custom');
  assert.match(ui.text(), /Saved policy: ","Off"/);
  assert.equal(ui.value(), '');
});

test('untouched Keep latest saves 30; Custom keeps blank as no window', async () => {
  const ui = mount();
  ui.preset('keep_latest');
  await ui.submit();
  assert.deepEqual(ui.calls, [['channel-id', 'rolling_window_size', 30]]);
  assert.match(ui.text(), /Saved policy: ","30"/);
  const custom = mount();
  custom.preset('custom');
  assert.equal(custom.value(), '');
  assert.match(custom.text(), /No rolling window/);
  await custom.submit();
  assert.equal(custom.calls.at(-1)[2], null);
});
