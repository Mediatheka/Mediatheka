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

const plural = {};
runInNewContext(
  ts.transpileModule(readFileSync(new URL('../src/new/lib/plural.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText,
  { exports: plural },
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

// Exercise the real page callbacks and HTTP request builders. Only the HTTP response is supplied.
const channelAst = ts.createSourceFile('Channel.tsx', source, ts.ScriptTarget.Latest, true);
const handlers = [];
function visit(node) {
  if (ts.isJsxAttribute(node) && ['previewRetention', 'saveRetention'].includes(node.name.text)) {
    handlers.push(
      `exports.${node.name.text} = ${node.initializer.expression.getText(channelAst)};`,
    );
  }
  ts.forEachChild(node, visit);
}
visit(channelAst);
const parentHandler = ts.transpileModule(handlers.join('\n'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;
const apiSource = ts.transpileModule(
  readFileSync(new URL('../src/api/actions/channelRetention.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  },
).outputText;

const settle = () => new Promise(resolve => setImmediate(resolve));

function mount(saved, overrides = {}, globalShorts = 50) {
  let selected = 'videos';
  const values = { rolling_window_size: saved ?? null, ...overrides };
  const types = [];
  const state = [];
  const previews = [];
  const saves = [];
  const confirms = [];
  let cursor = 0;
  let preview = { delete_count: 0, missing_count: 0, confirmation: 'c', queue_count: null };
  let response = { status: 200, data: { deleted: 0, removed: 0 } };
  let answer = true;
  const api = {};
  runInNewContext(apiSource, {
    exports: api,
    require: () => ({
      __esModule: true,
      default: async (url, options) => {
        const query = new URL(url, 'https://example.com').searchParams;
        if (options?.method === 'POST') {
          const { type, keep_latest, confirmation = null } = options.body;
          types.push(type);
          saves.push([keep_latest, confirmation]);
          const result = await response;
          if (result instanceof Error) throw result;
          if (result.status === 200)
            values[type === 'shorts' ? 'rolling_window_shorts_size' : 'rolling_window_size'] =
              keep_latest;
          return result;
        }
        types.push(query.get('type'));
        const keep = query.get('keep_latest');
        previews.push(keep === '' ? null : Number(keep));
        const data = await preview;
        if (data instanceof Error) throw data;
        return { status: 200, data };
      },
    }),
  });
  const parent = {};
  let pending = false;
  let error = '';
  runInNewContext(parentHandler, {
    exports: parent,
    ...api,
    channelId: 'example',
    setPending(value) {
      pending = value;
    },
    setError(value) {
      error = value;
    },
    refresh() {},
    assertResponse: metadata.assertResponse,
  });
  const exports = {};
  const jsx = (type, props) => (type?.name === 'KeepWindow' ? type(props) : { type, props });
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
      if (name === '../lib/useApplicationSettings')
        return {
          useApplicationSettings: () => ({
            settings: { subscriptions: { shorts_channel_size: globalShorts } },
          }),
        };
      if (name === '../videoMetadata') return metadata;
      if (name === '../lib/channelPresets') return presets;
      if (name === '../lib/plural') return plural;
      if (name === 'lucide-react') return new Proxy({}, { get: (_, icon) => icon });
      if (name === './useConfirm')
        return {
          useConfirm: () => ({
            confirm: async request => {
              confirms.push(request);
              return answer;
            },
          }),
        };
      return {};
    },
  });
  function render() {
    cursor = 0;
    return exports.ChannelConfiguration({
      values,
      pending,
      error,
      overwrite: async () => true,
      ...parent,
    });
  }
  function nodes(node) {
    if (!node || typeof node !== 'object') return [];
    return [node, ...[node.props?.children].flat(Infinity).flatMap(child => nodes(child))];
  }
  const group = () =>
    nodes(render()).find(
      node => node.props?.title === (selected === 'videos' ? 'Keep Videos' : 'Keep Shorts'),
    );
  const saveButton = () => nodes(group()).find(node => buttonText(node) === 'Save');
  return {
    types,
    pageError(value) {
      if (value !== undefined) error = value;
      return error;
    },
    pending() {
      return pending;
    },
    downloadsDisabled() {
      return nodes(render()).find(
        node =>
          node.type === 'fieldset' &&
          node.props.children?.props?.title === 'Download Settings for This Channel',
      ).props.disabled;
    },
    switchTo(type) {
      selected = type;
    },
    previews,
    saves,
    confirms,
    choose(value) {
      nodes(group())
        .find(node => node.props?.type === 'radio' && node.props?.value === value)
        .props.onChange();
    },
    input(value) {
      nodes(group())
        .find(node => node.props?.inputMode === 'numeric')
        .props.onChange({ target: { value } });
    },
    preview(value) {
      preview = value;
    },
    response(value) {
      response = value;
    },
    answer(value) {
      answer = value;
    },
    // The handler is fire-and-forget (void save()); settle lets its promise chain finish.
    save() {
      saveButton().props.onClick();
      return settle();
    },
    disabled() {
      return saveButton().props.disabled;
    },
    focusable() {
      return nodes(group()).filter(
        node =>
          node.props?.type === 'radio' || node.props?.inputMode === 'numeric' || buttonText(node),
      );
    },
    checked() {
      return nodes(group()).find(node => node.props?.type === 'radio' && node.props?.checked).props
        .value;
    },
    value() {
      return nodes(group()).find(node => node.props?.inputMode === 'numeric').props.value;
    },
    status() {
      return nodes(group())
        .filter(node => node.props?.role === 'status')
        .map(node => node.props.children)
        .join(' | ');
    },
    alert() {
      return nodes(render())
        .filter(node => node.props?.role === 'alert')
        .map(node => node.props.children)
        .join(' | ');
    },
    buttons() {
      return nodes(group()).map(buttonText).filter(Boolean);
    },
    groupText() {
      return JSON.stringify(group());
    },
    text() {
      return JSON.stringify(render());
    },
  };
}

test('Keep Videos offers two choices and one Save; Cancel, Reset and Custom are gone', () => {
  const ui = mount(8);
  assert.equal(ui.checked(), 'latest');
  assert.equal(ui.value(), '8');
  assert.match(ui.text(), /"Keep Everything"/);
  assert.match(ui.text(), /"Keep the latest"[\s\S]*"regular videos"/);
  assert.deepEqual(
    ui.buttons().filter(text => /Save|Cancel|Reset|Archive all/.test(text)),
    ['Save'],
  );
  assert.doesNotMatch(ui.text(), /Custom|Preset|Reset \(off\)|Apply Archive all|Cancel/);
  // Download Settings for This Channel are always shown.
  assert.match(ui.text(), /"title":"Download Settings for This Channel"/);
  assert.equal(mount().checked(), 'everything');
  assert.equal(mount().value(), '30');
});

test('Save is enabled only when the choice differs from the saved one', () => {
  const ui = mount(8);
  assert.equal(ui.disabled(), true);
  ui.input('5');
  assert.equal(ui.disabled(), false);
  ui.input('8');
  assert.equal(ui.disabled(), true);
  ui.choose('everything');
  assert.equal(ui.disabled(), false);
  const all = mount();
  assert.equal(all.disabled(), true);
  all.choose('latest');
  assert.equal(all.disabled(), false);
});

test('invalid numbers are refused before anything is counted', async () => {
  const ui = mount(8);
  for (const value of ['', '0', '-1', '1.5', '1e2', 'abc', '2147483648']) {
    ui.input(value);
    await ui.save();
    assert.match(ui.alert(), /Enter a whole number of videos to keep/, value);
  }
  assert.deepEqual(ui.previews, []);
  assert.deepEqual(ui.saves, []);
});

test('a window that deletes nothing saves without a modal', async () => {
  const ui = mount();
  ui.choose('latest');
  ui.input('12');
  ui.preview({ delete_count: 0, missing_count: 0, confirmation: 'none', queue_count: null });
  await ui.save();
  assert.deepEqual(ui.previews, [12]);
  assert.deepEqual(ui.confirms, []);
  assert.deepEqual(ui.saves, [[12, 'none']]);
  assert.equal(ui.status(), 'Saved');
});

test('a window that deletes files asks in red and saves with its confirmation', async () => {
  const ui = mount(8);
  ui.input('5');
  ui.preview({ delete_count: 3, missing_count: 0, confirmation: 'three', queue_count: null });
  ui.response({ status: 200, data: { deleted: 3, removed: 3 } });
  ui.answer(false);
  await ui.save();
  assert.equal(ui.confirms.length, 1);
  const [request] = ui.confirms;
  assert.equal(
    request.description,
    'This will delete 3 video files that are outside the rolling window. Videos in subscribed and custom playlists are kept.',
  );
  assert.equal(request.actionLabel, 'Delete 3 Videos and Save');
  assert.equal(request.variant, 'destructive');
  assert.equal(request.icon, 'Trash2');
  // Declining saves and deletes nothing.
  assert.deepEqual(ui.saves, []);
  ui.answer(true);
  await ui.save();
  assert.deepEqual(ui.saves, [[5, 'three']]);
  assert.equal(ui.status(), 'Saved. Deleted 3 video files.');
  const one = mount(8);
  one.input('7');
  one.preview({ delete_count: 1, missing_count: 0, confirmation: 'one', queue_count: null });
  await one.save();
  assert.equal(
    one.confirms[0].description,
    'This will delete 1 video file that is outside the rolling window. Videos in subscribed and custom playlists are kept.',
  );
  assert.equal(one.confirms[0].actionLabel, 'Delete 1 Video and Save');
});

test('the file confirmation names queued videos and the notice uses the actual number removed', async () => {
  const ui = mount(8);
  ui.input('5');
  ui.preview({ delete_count: 2, missing_count: 1, queued_count: 4, confirmation: 'mixed' });
  ui.response({ status: 200, data: { deleted: 2, removed: 3, dequeued: 1 } });
  await ui.save();
  assert.match(ui.confirms[0].description, /remove 4 videos from the queue/);
  assert.equal(ui.status(), 'Saved. Deleted 2 video files. Removed 1 video from the queue.');
});

test('removing only queued videos saves without a confirmation', async () => {
  const ui = mount();
  ui.choose('latest');
  ui.preview({ delete_count: 0, missing_count: 0, queued_count: 1, confirmation: 'empty' });
  ui.response({ status: 200, data: { deleted: 0, removed: 0, dequeued: 3 } });
  await ui.save();
  assert.deepEqual(ui.confirms, []);
  assert.deepEqual(ui.saves, [[30, 'empty']]);
  assert.equal(ui.status(), 'Saved. Removed 3 videos from the queue.');
});

test('missing entries are named beside deleted files, and alone save without a modal', async () => {
  const both = mount(8);
  both.input('5');
  both.preview({ delete_count: 2, missing_count: 1, confirmation: 'mixed', queue_count: null });
  // The server reports the files it actually removed.
  both.response({ status: 200, data: { deleted: 1, removed: 3 } });
  await both.save();
  assert.equal(
    both.confirms[0].description,
    'This will delete 2 video files that are outside the rolling window and remove 1 entry whose file is already missing. Videos in subscribed and custom playlists are kept.',
  );
  assert.equal(both.confirms[0].actionLabel, 'Delete 2 Videos and Save');
  assert.deepEqual(both.saves, [[5, 'mixed']]);
  assert.equal(both.status(), 'Saved. Deleted 1 video file.');
  // Only entries whose files are already gone: no modal, the confirmation still goes along.
  const gone = mount(8);
  gone.input('5');
  gone.preview({ delete_count: 0, missing_count: 2, confirmation: 'gone', queue_count: null });
  gone.response({ status: 200, data: { deleted: 0, removed: 2, failed: 0 } });
  await gone.save();
  assert.deepEqual(gone.confirms, []);
  assert.deepEqual(gone.saves, [[5, 'gone']]);
  assert.equal(gone.status(), 'Saved');
});

test('files that could not be deleted are reported instead of Saved', async () => {
  const ui = mount(8);
  ui.input('5');
  ui.preview({ delete_count: 3, missing_count: 0, confirmation: 'three', queue_count: null });
  ui.response({ status: 200, data: { deleted: 2, removed: 3, failed: 1 } });
  await ui.save();
  assert.equal(ui.status(), '1 file could not be deleted; the filesystem rescan lists them.');
  const many = mount(8);
  many.input('5');
  many.preview({ delete_count: 3, missing_count: 0, confirmation: 'three', queue_count: null });
  many.response({ status: 200, data: { deleted: 0, removed: 3, failed: 4 } });
  await many.save();
  assert.equal(many.status(), '4 files could not be deleted; the filesystem rescan lists them.');
});

test('tabbing through the unchanged form selects nothing and leaves Save disabled', () => {
  for (const saved of [undefined, 8]) {
    const ui = mount(saved);
    const before = ui.checked();
    // Keyboard focus visits every control; only choosing or typing may change the window.
    for (const node of ui.focusable()) node.props.onFocus?.({ target: node });
    assert.equal(ui.checked(), before);
    assert.equal(ui.disabled(), true);
  }
});

test('Keep Everything names the videos it queues in a primary confirm', async () => {
  const ui = mount(8);
  ui.choose('everything');
  ui.preview({ delete_count: 0, missing_count: 0, confirmation: null, queue_count: 12 });
  await ui.save();
  assert.deepEqual(ui.previews, [null]);
  assert.equal(ui.confirms[0].description, 'This queues 12 missing videos for download.');
  assert.equal(ui.confirms[0].variant, 'default');
  assert.deepEqual(ui.saves, [[null, null]]);
  assert.equal(ui.status(), 'Saved');
});

test('refusals and failed counts reach the alert; nothing is reported as saved', async () => {
  const ui = mount(8);
  ui.input('5');
  ui.preview({ delete_count: 2, missing_count: 0, confirmation: 'two', queue_count: null });
  ui.response({
    status: 409,
    error: { error: 'The videos outside the window changed since they were counted.' },
  });
  await ui.save();
  assert.match(ui.alert(), /changed since they were counted/);
  assert.equal(ui.status(), '');
  const failed = mount(8);
  failed.input('5');
  failed.preview(new Error("Could not list the channel's videos on YouTube (unavailable)."));
  await failed.save();
  assert.match(failed.alert(), /Could not list the channel's videos/);
  assert.deepEqual(failed.saves, []);
});

test('while counting, Save is disabled and another click is ignored', async () => {
  const ui = mount(8);
  ui.input('5');
  let finish;
  ui.preview(
    new Promise(resolve => {
      finish = resolve;
    }),
  );
  const first = ui.save();
  assert.equal(ui.disabled(), true);
  assert.equal(ui.status(), 'Counting videos…');
  await ui.save();
  assert.deepEqual(ui.previews, [5]);
  finish({ delete_count: 0, missing_count: 0, confirmation: 'five', queue_count: null });
  await first;
  await settle();
  assert.deepEqual(ui.saves, [[5, 'five']]);
});

test('only one group counts, confirms or saves and the page is busy during the save', async () => {
  const ui = mount(8);
  ui.pageError('Earlier failure');
  ui.input('5');
  ui.switchTo('shorts');
  ui.input('7');
  const count = Promise.withResolvers();
  const confirm = Promise.withResolvers();
  const save = Promise.withResolvers();
  ui.preview(count.promise);
  ui.answer(confirm.promise);
  ui.response(save.promise);
  await ui.save();
  ui.switchTo('videos');
  assert.equal(ui.disabled(), true);
  await ui.save();
  count.resolve({ delete_count: 1, missing_count: 0, confirmation: 'short' });
  await settle();
  assert.equal(ui.confirms.length, 1);
  assert.equal(ui.disabled(), true);
  await ui.save();
  confirm.resolve(true);
  await settle();
  assert.equal(ui.pending(), true);
  assert.equal(ui.downloadsDisabled(), true);
  assert.equal(ui.disabled(), true);
  await ui.save();
  save.resolve({ status: 200, data: { deleted: 1 } });
  await settle();
  assert.deepEqual(ui.types, ['shorts', 'shorts']);
  assert.equal(ui.pending(), false);
  assert.equal(ui.downloadsDisabled(), false);
  assert.equal(ui.pageError(), '');
  assert.equal(ui.value(), '5');
  assert.equal(ui.disabled(), false);
});

test('a failed save stays in its own group and releases the other draft', async () => {
  const ui = mount(8);
  ui.switchTo('shorts');
  ui.input('4');
  ui.switchTo('videos');
  ui.input('6');
  ui.response({ status: 409, error: { error: 'Changed since counting' } });
  await ui.save();
  assert.match(ui.groupText(), /Changed since counting/);
  assert.equal(ui.pageError(), '');
  assert.equal(ui.pending(), false);
  ui.switchTo('shorts');
  assert.doesNotMatch(ui.groupText(), /Changed since counting/);
  assert.equal(ui.value(), '4');
  assert.equal(ui.disabled(), false);
});

test('independent drafts, confirmations and saves for both tabs', async () => {
  const ui = mount(8);
  ui.input('6');
  ui.switchTo('shorts');
  assert.equal(ui.checked(), 'everything');
  assert.match(ui.groupText(), /Keep All Downloaded Shorts/);
  assert.doesNotMatch(ui.groupText(), /video/i);
  ui.input('0');
  await ui.save();
  assert.match(ui.alert(), /whole number of Shorts/);
  ui.input('4');
  ui.preview({ delete_count: 2, missing_count: 1, queued_count: 3, confirmation: 'short' });
  ui.response({ status: 200, data: { deleted: 2, dequeued: 3 } });
  await ui.save();
  assert.match(ui.confirms[0].description, /remove 3 Shorts/);
  assert.doesNotMatch(JSON.stringify(ui.confirms[0]), /video/i);
  assert.match(ui.status(), /Deleted 2 Shorts. Removed 3 Shorts/);
  ui.input('5');
  ui.switchTo('videos');
  assert.equal(ui.value(), '6');
  assert.equal(ui.status(), '');
  ui.preview({ delete_count: 0, confirmation: 'regular' });
  await ui.save();
  ui.switchTo('shorts');
  assert.equal(ui.value(), '5');
  assert.deepEqual(ui.types, ['shorts', 'shorts', 'videos', 'videos']);
  assert.deepEqual(ui.saves, [
    [4, 'short'],
    [6, 'regular'],
  ]);
});

test('Shorts off locally or globally keeps the number visible and allows clearing without confirmation', async () => {
  for (const [own, global] of [
    [0, 5],
    [null, 0],
  ]) {
    const ui = mount(
      8,
      { rolling_window_shorts_size: 4, subscriptions_shorts_channel_size: own },
      global,
    );
    ui.switchTo('shorts');
    assert.equal(ui.value(), '4');
    assert.match(ui.groupText(), /Shorts are off for this channel/);
    assert.ok(
      ui
        .focusable()
        .filter(node => node.props.inputMode || node.props.value === 'latest')
        .every(node => node.props.disabled),
    );
    ui.choose('everything');
    ui.preview({ delete_count: 0, queue_count: 0, confirmation: null });
    await ui.save();
    assert.deepEqual(ui.confirms, []);
    assert.deepEqual(ui.saves, [[null, null]]);
  }
  const enabled = mount(8, { subscriptions_shorts_channel_size: 3 }, 0);
  enabled.switchTo('shorts');
  assert.doesNotMatch(enabled.groupText(), /Shorts are off/);
  enabled.choose('latest');
  assert.equal(enabled.disabled(), false);
});
