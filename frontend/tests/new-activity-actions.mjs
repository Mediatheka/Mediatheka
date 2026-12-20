import assert from 'node:assert/strict';
import test from 'node:test';
import { create, find, flush, jsxRuntime, loader, mount, text } from './fixtures/interactive.mjs';

// Clicks through the Activity page: the real components and stores, with the API at the edge.
process.env.TZ = 'UTC';

const run = overrides => ({
  task_id: 't',
  name: 'rescan_filesystem',
  title: 'Rescan filesystem',
  status: 'FAILURE',
  command: null,
  api_stop: false,
  messages: [],
  progress: null,
  result: null,
  traceback: null,
  date_done: '2026-12-10T03:05:00.000Z',
  ...overrides,
});
const errors = [
  run({ task_id: 'e1', name: 'update_subscribed', title: 'Check subscriptions', result: '429' }),
  run({ task_id: 'e2', name: 'download_pending', title: 'Downloading', result: 'Disk full' }),
];

function page({
  admin = true,
  requestJson,
  updateDownloadQueue,
  apiClient,
  loadNotifications,
} = {}) {
  const never = () => new Promise(() => {});
  const get = loader({
    'api/loader/loadNotifications': { default: loadNotifications ?? never },
    'api/actions/updateDownloadQueue': { default: updateDownloadQueue ?? never },
    'api/actions/updateTaskByName': { default: never },
    'functions/APIClient': { default: apiClient ?? never },
    'functions/useCanManageApp': { default: () => true },
    'functions/useIsAdmin': { default: () => admin },
    'stores/UserConfigStore': {
      useUserConfigStore: () => ({ userConfig: { view_style_downloads: 'list' } }),
    },
    'stores/AppSettingsStore': { useAppSettingsStore: create(() => ({})) },
    'new/lib/settings': {
      requestJson: requestJson ?? never,
      settingsError: error => (error instanceof Error ? error.message : 'Request failed.'),
    },
    'new/components/DownloadItem': { DownloadItem: () => null },
    'new/components/Collection': {
      Collection: ({ children }) => children,
      CollectionImage: () => null,
    },
    'react-router-dom': {
      useSearchParams: () => [new URLSearchParams(), () => {}],
      useNavigate: () => () => {},
      useLocation: () => ({ pathname: '/activity/' }),
      Link: ({ to, children }) => jsxRuntime.jsx('a', { href: to, children }),
    },
  });
  return get;
}

const buttons = (tree, label) =>
  find(tree, node => node.type === 'Button' && (node.props['aria-label'] ?? text(node)) === label);

test('Add to Queue opens its dialog, sends both options, keeps the dialog open on failure and closes on success', async () => {
  const calls = [];
  let answer;
  const get = page({
    updateDownloadQueue: async request => {
      calls.push(JSON.stringify(request));
      return answer;
    },
  });
  const { AddMedia } = get('new/components/AddMedia.tsx');
  const view = mount(() => jsxRuntime.jsx(AddMedia, {}));
  const dialog = () => find(view.render(), node => node.type === 'DialogContent')[0];
  assert.equal(dialog(), undefined);
  find(
    view.render(),
    node => node.type === 'DialogTrigger' && text(node).trim() === 'Add Media',
  )[0].props.onClick();
  assert.match(text(dialog()), /Paste links or IDs of videos, channels or playlists/);
  const submit = () => buttons(dialog(), 'Add to Queue')[0];
  assert.equal(submit().props.type, 'submit');
  assert.equal(submit().props.disabled, true);
  find(dialog(), node => node.type === 'Textarea')[0].props.onChange({
    target: { value: ' https://youtu.be/a\nb ' },
  });
  for (const label of ['Re-Download', 'Download Right Away'])
    find(
      find(dialog(), node => node.type === 'label' && text(node) === label)[0],
      node => node.type === 'Checkbox',
    )[0].props.onCheckedChange(true);
  assert.equal(submit().props.disabled, false);
  const send = () =>
    find(dialog(), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} });

  answer = { status: 400, error: { error: 'Invalid link' } };
  send();
  await flush();
  assert.ok(dialog(), 'a failed request keeps the dialog open');
  assert.match(text(find(dialog(), node => node.props.role === 'alert')[0]), /Invalid link/);
  assert.equal(
    find(dialog(), node => node.type === 'Textarea')[0].props.value,
    ' https://youtu.be/a\nb ',
  );

  answer = { status: 200 };
  send();
  await flush();
  assert.equal(dialog(), undefined, 'success closes the dialog');
  assert.match(text(view.render()), /Queue updated/);
  const request =
    '{"youtubeIdStrings":"https://youtu.be/a\\nb","flat":false,"force":true,"autostart":true}';
  assert.deepEqual(calls, [request, request]);
  find(
    view.render(),
    node => node.type === 'DialogTrigger' && text(node).trim() === 'Add Media',
  )[0].props.onClick();
  find(dialog(), node => node.type === 'Textarea')[0].props.onChange({
    target: { value: 'https://youtu.be/abcdefghijk' },
  });
  answer = { status: 200, data: { library_message: 'Already in the archive as Original.' } };
  send();
  await flush();
  assert.match(text(dialog()), /Already in the archive as Original/);
});

test('Dismiss removes the error for an administrator; a failed request keeps it with the error', async () => {
  const calls = [];
  let answer;
  const get = page({
    requestJson: (path, init) => {
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      return answer;
    },
  });
  const { default: Activity } = get('new/pages/Activity.tsx');
  get('new/lib/tasks.ts').useTaskStore.setState({ errors });
  const view = mount(() => jsxRuntime.jsx(Activity, {}));
  const history = () =>
    text(find(view.render(), node => node.props?.['aria-labelledby'] === 'activity-history')[0]);
  assert.match(history(), /2 errors/);

  answer = Promise.resolve(null);
  buttons(view.render(), 'Dismiss Check subscriptions Error')[0].props.onClick();
  assert.equal(buttons(view.render(), 'Dismiss Downloading Error')[0].props.disabled, true);
  await flush();
  assert.deepEqual(calls, ['POST /api/task/errors/e1/dismiss/']);
  assert.equal(buttons(view.render(), 'Dismiss Check subscriptions Error').length, 0);
  assert.doesNotMatch(history(), /Check subscriptions/);
  assert.match(history(), /1 error/);

  answer = Promise.reject(new Error('Request failed (500)'));
  answer.catch(() => {});
  buttons(view.render(), 'Dismiss Downloading Error')[0].props.onClick();
  await flush();
  assert.equal(buttons(view.render(), 'Dismiss Downloading Error').length, 1);
  assert.match(history(), /Disk full/);
  assert.match(
    text(find(view.render(), node => node.props.role === 'alert')[0]),
    /Request failed \(500\)/,
  );
});

test('accounts that are not administrators see open errors without Dismiss', () => {
  const get = page({ admin: false });
  const { HistorySection } = get('new/pages/Activity.tsx');
  const tree = mount(() => jsxRuntime.jsx(HistorySection, { errors, canDismiss: false })).render();
  assert.match(text(tree), /Check subscriptions[\s\S]*Downloading/);
  assert.equal(find(tree, node => /^Dismiss/.test(node.props?.['aria-label'] ?? '')).length, 0);
});

test('while a stop request is pending every Stop waits; the stopped row reads Stopping…', async () => {
  let finish;
  const calls = [];
  const get = page({
    apiClient: (...args) => {
      calls.push(args[0]);
      return new Promise(resolve => {
        finish = resolve;
      });
    },
  });
  const { NowSection } = get('new/pages/Activity.tsx');
  const running = (task_id, title) =>
    run({
      task_id,
      title,
      status: 'STARTED',
      api_stop: true,
      date_done: null,
      messages: ['Working'],
    });
  const runs = {
    waiting: [],
    running: [running('r1', 'Downloading'), running('r2', 'Rescan')],
    finished: [],
  };
  const view = mount(() => jsxRuntime.jsx(NowSection, { runs }));
  const stop = title => buttons(view.render(), `Stop ${title}`)[0];
  stop('Downloading').props.onClick();
  assert.deepEqual(
    [stop('Downloading').props.disabled, stop('Rescan').props.disabled],
    [true, true],
  );
  assert.match(text(stop('Downloading')), /Stopping…/);
  assert.match(text(stop('Rescan')), /^Stop$/);
  stop('Rescan').props.onClick();
  assert.deepEqual(calls, ['/api/task/by-id/r1/']);
  finish({ status: 204 });
  await flush();
  assert.deepEqual(
    [stop('Downloading').props.disabled, stop('Rescan').props.disabled],
    [false, false],
  );
});

test('Open Activity stays available while idle, running and reporting errors', () => {
  for (const state of [{}, { tasks: [run({ id: 'r1', status: 'STARTED' })] }, { errors }]) {
    const get = page();
    const { ActivityIndicator } = get('new/components/ActivityIndicator.tsx');
    get('new/lib/tasks.ts').useTaskStore.setState(state);
    const view = mount(() => jsxRuntime.jsx(ActivityIndicator, { current: false }));
    find(view.render(), node => node.type === 'PopoverTrigger')[0].props.onClick();
    const content = find(view.render(), node => node.type === 'PopoverContent')[0];
    const links = find(content, node => node.type === 'a' && text(node).trim() === 'Open Activity');
    assert.deepEqual(
      links.map(link => link.props.href),
      ['/activity/'],
    );
  }
});

test('the popover names open errors it could not load, in its button and inside', () => {
  const get = page();
  const { ActivityIndicator } = get('new/components/ActivityIndicator.tsx');
  get('new/lib/tasks.ts').useTaskStore.setState({ errorsError: 'Request failed (404)' });
  const view = mount(() => jsxRuntime.jsx(ActivityIndicator, {}));
  const trigger = find(view.render(), node => node.type === 'PopoverTrigger')[0];
  assert.equal(
    find(trigger, node => node.type === 'Button')[0].props['aria-label'],
    'Activity: open errors could not be loaded',
  );
  trigger.props.onClick();
  const content = find(view.render(), node => node.type === 'PopoverContent')[0];
  assert.match(text(content), /Open errors could not be loaded: Request failed \(404\)/);
});

test('the errors poll and the notifications poll apply their results independently', async () => {
  let notifications;
  let errorsAnswer;
  const get = page({
    loadNotifications: async () => notifications,
    requestJson: async () => errorsAnswer,
  });
  const { startTaskPolling, useTaskStore } = get('new/lib/tasks.ts');
  const task = { id: 'r1', title: 'Downloading', api_stop: true, level: 'info', messages: [] };
  useTaskStore.setState({ tasks: [task] });

  // Notifications fail, errors arrive: the errors update and the notification error shows.
  notifications = { status: 500, error: { error: 'Request failed (500)' } };
  errorsAnswer = errors;
  let stop = startTaskPolling();
  await flush();
  stop();
  let state = useTaskStore.getState();
  assert.deepEqual(
    state.errors.map(run => run.task_id),
    ['e1', 'e2'],
  );
  assert.equal(state.errorsError, '');
  assert.equal(state.error, 'Request failed (500)');
  assert.deepEqual(
    state.tasks.map(item => item.id),
    ['r1'],
  );

  // Errors fail, notifications arrive: the tasks update, the errors keep their last list and say why.
  notifications = { status: 200, data: [] };
  errorsAnswer = Promise.reject(new Error('Request failed (404)'));
  errorsAnswer.catch(() => {});
  stop = startTaskPolling();
  await flush();
  stop();
  state = useTaskStore.getState();
  assert.deepEqual(state.tasks, []);
  assert.equal(state.error, '');
  assert.equal(state.errorsError, 'Request failed (404)');
  assert.equal(state.errors.length, 2);
});

test('an open history sheet stays open when the latest run becomes an open error', () => {
  const get = page();
  const { HistorySection } = get('new/pages/Activity.tsx');
  const finished = run({
    task_id: 'f1',
    title: 'Index Backup',
    status: 'SUCCESS',
    result: 'Backed up',
  });
  const failed = run({ task_id: 'f2', title: 'Rescan filesystem', result: 'Disk full' });
  const props = {
    errors: [],
    runs: { waiting: [], running: [], finished: [[failed], [finished]] },
    canDismiss: true,
  };
  const view = mount(() => jsxRuntime.jsx(HistorySection, { ...props }));
  const sheet = () => find(view.render(), node => node.type === 'SheetContent')[0];
  find(view.render(), node => node.type === 'SheetTrigger')[0].props.onClick();
  assert.match(text(sheet()), /Index Backup/);
  // A poll lists the failure as an open error, then every finished run, then none again.
  for (const errors of [[failed], [failed, { ...finished, status: 'FAILURE' }], []]) {
    props.errors = errors;
    props.runs = {
      ...props.runs,
      finished: [[failed], [errors.length === 2 ? errors[1] : finished]],
    };
    assert.ok(sheet(), `open with ${errors.length} open errors`);
    assert.equal(find(view.render(), node => node.type === 'SheetTrigger').length, 1);
  }
});

test('Library copies are opt-in and submit edited details for one YouTube link', async () => {
  for (const [kind, url, number, expected] of [
    ['series', 'https://www.youtube.com/playlist?list=PL1234567890123456', '3', { season: 3 }],
    ['film', 'https://youtu.be/abcdefghijk', '1999', { year: 1999 }],
  ]) {
    const { AddToQueueForm } = page()('new/components/AddMedia.tsx');
    const calls = [];
    const view = mount(() =>
      jsxRuntime.jsx(AddToQueueForm, {
        pending: false,
        onSubmit: async request => {
          calls.push(request);
          return false;
        },
      }),
    );
    const field = type => find(view.render(), node => node.type === type)[0];
    const change = (node, value) => node.props.onChange({ target: { value } });
    change(field('Textarea'), url);
    const option = find(
      view.render(),
      node =>
        node.type === 'label' &&
        text(node) === (kind === 'series' ? 'Add as Series' : 'Add as Film'),
    )[0];
    const checkbox = find(option, node => node.type === 'Checkbox')[0];
    assert.equal(checkbox.props.checked, false);
    checkbox.props.onCheckedChange(true);
    for (const input of find(view.render(), node => node.type === 'Input'))
      change(input, input.props.name === 'title' ? 'Example' : number);
    field('form').props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].library)), {
      kind,
      title: 'Example',
      ...expected,
    });
    change(field('Textarea'), url + '\n' + url);
    assert.doesNotMatch(text(view.render()), /Add as/);
  }
});
