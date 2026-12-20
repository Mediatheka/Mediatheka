import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// The setup screens and their logic, rendered without a browser: components are plain functions of their props.

function load(path, requireStub = () => ({})) {
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const exports = {};
  runInNewContext(source, { exports, require: requireStub, URL, setTimeout, Number, JSON });
  return exports;
}

const setup = load('../src/new/lib/setup.ts');
const plural = load('../src/new/lib/plural.ts');
const origins = load('../src/new/lib/origins.ts', () => ({ requestJson: () => {} }));
const jsx = (type, props) => ({ type, props });
const screens = load('../src/new/components/SetupSteps.tsx', name => {
  if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
  if (name === '../lib/setup') return setup;
  if (name === '../lib/plural') return plural;
  // UI components and icons render as their names.
  return new Proxy({}, { get: (_, key) => key });
});

function nodes(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  // Function components render in place, as React would.
  if (typeof node.type === 'function') return nodes(node.type(node.props));
  return [node, ...nodes(node.props?.children)];
}

function text(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  if (typeof node.type === 'function') return text(node.type(node.props));
  return text(node.props?.children);
}

const owner = { uid: 99, gid: 100 };
const ASK = {
  mode: 'ask',
  host: null,
  port: null,
  role: 'mediatheka',
  database: 'mediatheka',
};
const writable = folder => ({
  folder,
  hostFolder: null,
  writable: true,
  reason: null,
  command: null,
});
const locked = (folder, command) => ({
  folder,
  hostFolder: null,
  writable: false,
  reason: 'EACCES',
  command,
});
const folders = (media, cache, count = 0) => ({
  owner,
  media,
  cache,
  lockedChannels: { count, named: count ? ['UC1'] : [] },
});

test('the stepper names four steps and marks the current one', () => {
  const steps = setup.setupSteps({
    folders: folders(writable('/media'), writable('/cache')),
    database: null,
    databaseStep: {
      mode: 'ask',
      host: null,
      port: null,
      role: 'mediatheka',
      database: 'mediatheka',
    },
    accountStep: true,
  });
  const tree = nodes(screens.SetupStepper({ current: 'database', steps }));
  const list = tree.find(node => node.type === 'ol');
  assert.equal(list.props['aria-label'], 'Setup steps');
  const items = tree.filter(node => node.type === 'li');
  assert.deepEqual(
    items.map(item => text(item).replace(/\s+/g, ' ').trim()),
    ['1. Folders(done)', '2. Database', '3. Account', '4. Done'],
  );
  assert.deepEqual(
    items.map(item => item.props['aria-current']),
    [undefined, 'step', undefined, undefined],
  );
});

test('folders: old layout shows the server reason once without ownership advice', () => {
  const reason = 'Move the folders first.';
  const media = { ...locked('/media', null), reason, reasonCode: 'old_media_layout' };
  const screen = screens.FoldersStep({
    folders: folders(media, writable('/cache')),
    checking: false,
    onCheck: () => {},
    onContinue: () => {},
  });
  assert.equal(text(screen).split(reason).length, 2);
  assert.doesNotMatch(text(screen), /chown/);
});

test('folders: an unwritable root shows its exact command and blocks Continue', () => {
  const command = 'chown -R 99:100 /mnt/user/appdata/mediatheka/cache/';
  const tree = nodes(
    screens.FoldersStep({
      folders: folders(writable('/media'), locked('/cache', command), 1),
      checking: false,
      onCheck: () => {},
      onContinue: () => {},
    }),
  );
  assert(tree.some(node => node.type === 'code' && text(node) === command));
  const buttons = tree.filter(node => node.type === 'Button');
  assert.deepEqual(buttons.map(text), ['Check again', 'Continue']);
  assert.equal(buttons[1].props.disabled, true);
  assert.equal(buttons[0].props.disabled, false);
  assert.match(
    text(tree.find(node => node.props?.role === 'note')),
    /1 channel folder in the media folder is not\s+writable: UC1/,
  );
});

test('folders: locked channel folders under a writable media folder show its command too', () => {
  const command = 'chown -R 99:100 /mnt/user/youtube/';
  const media = { ...writable('/media'), command };
  const tree = nodes(
    screens.FoldersStep({
      folders: folders(media, writable('/cache'), 1),
      checking: false,
      onCheck: () => {},
      onContinue: () => {},
    }),
  );
  const note = tree.find(node => node.props?.role === 'note');
  assert(nodes(note).some(node => node.type === 'code' && text(node) === command));
  // Both roots are writable, so the user may still continue.
  assert.equal(tree.filter(node => node.type === 'Button')[1].props.disabled, false);
});

test('folders: without a known host folder the command names what to replace', () => {
  assert.equal(
    setup.chownAdvice(locked('/media', null), owner),
    'chown -R 99:100 <the host folder you mapped to /media>',
  );
  const tree = nodes(
    screens.FoldersStep({
      folders: folders(writable('/media'), writable('/cache')),
      checking: false,
      onCheck: () => {},
      onContinue: () => {},
    }),
  );
  assert.equal(tree.filter(node => node.type === 'Button')[1].props.disabled, false);
  assert.equal(
    text(tree.find(node => node.props?.role === 'status')),
    'Both folders are writable.',
  );
});

function labelled(tree) {
  const labels = new Map(
    tree.filter(node => node.type === 'Label').map(node => [node.props.htmlFor, text(node)]),
  );
  return tree
    .filter(node => node.type === 'Input')
    .map(input => ({ label: labels.get(input.props.id), input }));
}

test('database: every field has a label, errors are tied to their field and announced', () => {
  const tree = nodes(
    screens.DatabaseStep({
      step: ASK,
      form: { host: 'db', port: '5432', username: 'postgres', password: 'secret' },
      errors: { password: 'PostgreSQL refused the administrator name or password.' },
      error: 'PostgreSQL refused the administrator name or password.',
      busy: false,
      prepared: null,
      onChange: () => {},
      onSubmit: () => {},
      onKeep: () => {},
    }),
  );
  const fields = labelled(tree);
  assert.deepEqual(
    fields.map(field => field.label),
    ['Host', 'Port', 'Administrator name', 'Administrator password'],
  );
  const password = fields.at(-1).input;
  assert.equal(password.props.type, 'password');
  assert.equal(password.props['aria-invalid'], true);
  assert.equal(password.props['aria-describedby'], 'setup-db-password-error');
  assert(tree.some(node => node.props?.id === 'setup-db-password-error'));
  assert(tree.some(node => node.props?.role === 'alert' && /refused/.test(text(node))));
  assert.match(text(tree), /administrator\s+password is used once and never stored/);
});

test('database: a database from an earlier run can be kept', () => {
  let kept = false;
  const tree = nodes(
    screens.DatabaseStep({
      step: ASK,
      form: { host: '', port: '5432', username: 'postgres', password: '' },
      errors: {},
      error: '',
      busy: false,
      prepared: {
        host: 'db',
        port: 5432,
        database: 'mediatheka',
        username: 'mediatheka',
      },
      onChange: () => {},
      onSubmit: () => {},
      onKeep: () => {
        kept = true;
      },
    }),
  );
  const keep = tree.find(
    node => node.type === 'Button' && text(node) === 'Continue with this database',
  );
  keep.props.onClick();
  assert.equal(kept, true);
  // The prepared database is final: no form offers to replace it.
  assert(!tree.some(node => node.type === 'form'));
  assert(!tree.some(node => node.type === 'Button' && /Set up/.test(text(node))));
});

test('account: three labelled fields with password autocomplete', () => {
  const tree = nodes(
    screens.AccountStep({
      form: { username: '', password: '', confirm: '' },
      errors: { confirm: 'The passwords do not match.' },
      error: '',
      busy: true,
      onChange: () => {},
      onSubmit: () => {},
    }),
  );
  const fields = labelled(tree);
  assert.deepEqual(
    fields.map(field => field.label),
    ['Username', 'Password', 'Repeat password'],
  );
  assert.deepEqual(
    fields.map(field => field.input.props.autoComplete),
    ['username', 'new-password', 'new-password'],
  );
  assert.equal(fields[2].input.props['aria-describedby'], 'setup-account-confirm-error');
  assert.equal(fields[1].input.props['aria-describedby'], 'setup-account-password-hint');
  assert.equal(text(tree.find(node => node.props?.role === 'status')), 'Creating the account…');
});

test('done: offers the rescan only for an existing library', () => {
  const props = {
    phase: 'ready',
    signedIn: true,
    accountFromEnvironment: false,
    rescan: 'idle',
    onRescan: () => {},
  };
  const withVideos = nodes(screens.DoneStep({ ...props, mediaHasVideos: true }));
  assert(
    withVideos.some(node => node.type === 'Button' && text(node) === 'Start the filesystem rescan'),
  );
  assert(
    withVideos.some(
      node => node.type === 'a' && node.props.href === '/videos/' && text(node) === 'Go to Videos',
    ),
  );
  const empty = nodes(screens.DoneStep({ ...props, mediaHasVideos: false }));
  assert(!empty.some(node => node.type === 'Button' && !node.props.asChild));
  assert(empty.some(node => node.type === 'a' && node.props.href === '/videos/'));
  const starting = nodes(screens.DoneStep({ ...props, phase: 'starting', mediaHasVideos: true }));
  assert.equal(
    text(starting.find(node => node.props?.role === 'status')),
    'Mediatheka is starting…',
  );
  assert(!starting.some(node => node.type === 'Button'));
});

test('validation mirrors the server rules', () => {
  assert.deepEqual(
    Object.keys(
      setup.validateDatabase({ host: 'http://db/', port: '0', username: ' ', password: '' }),
    ),
    ['host', 'port', 'username', 'password'],
  );
  // Objects from the module's context compare by their keys.
  assert.deepEqual(
    Object.keys(
      setup.validateDatabase({
        host: '192.168.1.10',
        port: '5432',
        username: 'postgres',
        password: 'x',
      }),
    ),
    [],
  );
  assert.deepEqual(
    Object.keys(setup.validateAccount({ username: 'a', password: 'short', confirm: 'short' })),
    ['password'],
  );
  assert.deepEqual(
    Object.keys(
      setup.validateAccount({ username: 'a', password: 'long enough', confirm: 'other' }),
    ),
    ['confirm'],
  );
  assert.deepEqual(
    Object.keys(
      setup.validateAccount({ username: 'robin', password: 'long enough', confirm: 'long enough' }),
    ),
    [],
  );
});

test('the steps follow what the container settings give', () => {
  const ready = folders(writable('/media'), writable('/cache'));
  const blocked = folders(writable('/media'), locked('/cache', null));
  const state = overrides => ({
    complete: false,
    folders: ready,
    database: null,
    databaseStep: ASK,
    accountStep: true,
    accountName: null,
    ...overrides,
  });
  const ids = value => Array.from(setup.setupSteps(value), step => step.id);
  // Nothing given: the full setup.
  assert.deepEqual(ids(state({})), ['folders', 'database', 'account', 'done']);
  assert.equal(setup.firstStep(state({})), 'folders');
  assert.equal(setup.afterFolders(state({})), 'database');
  // A database from an earlier run resumes at the account.
  assert.equal(setup.firstStep(state({ database: { host: 'db' } })), 'account');
  assert.equal(setup.firstStep(state({ folders: blocked, database: { host: 'db' } })), 'folders');
  // The environment names a missing database and gives the account: only the database screen.
  const environment = { ...ASK, mode: 'environment', host: 'db', port: 5432 };
  assert.deepEqual(ids(state({ databaseStep: environment, accountStep: false })), [
    'database',
    'done',
  ]);
  assert.equal(
    setup.firstStep(state({ databaseStep: environment, accountStep: false })),
    'database',
  );
  // ...and the folder screen first while a folder is not writable.
  const lockedEnvironment = state({
    databaseStep: environment,
    accountStep: false,
    folders: blocked,
  });
  assert.deepEqual(ids(lockedEnvironment), ['folders', 'database', 'done']);
  assert.equal(setup.firstStep(lockedEnvironment), 'folders');
  assert.equal(setup.afterFolders(lockedEnvironment), 'database');
  // A ready database from the environment: only the account.
  const accountOnly = state({ databaseStep: null, database: { host: 'db' } });
  assert.deepEqual(ids(accountOnly), ['account', 'done']);
  assert.equal(setup.firstStep(accountOnly), 'account');
});

test('database: the environment fixes the server, setup asks only for the administrator', () => {
  const tree = nodes(
    screens.DatabaseStep({
      step: {
        mode: 'environment',
        host: 'db.example.com',
        port: 5433,
        role: 'mediatheka',
        database: 'archive',
      },
      form: { host: '', port: '5432', username: 'postgres', password: '' },
      errors: {},
      error: '',
      busy: false,
      prepared: null,
      onChange: () => {},
      onSubmit: () => {},
      onKeep: () => {},
    }),
  );
  assert.deepEqual(
    labelled(tree).map(field => field.label),
    ['Administrator name', 'Administrator password'],
  );
  const codes = tree.filter(node => node.type === 'code').map(text);
  assert.deepEqual(codes, ['db.example.com:5433', 'mediatheka', 'archive']);
  assert.deepEqual(
    Object.keys(
      setup.validateDatabase({ host: '', port: '', username: 'postgres', password: 'x' }, true),
    ),
    [],
  );
});

test('done: an account from the container settings signs in itself', () => {
  const tree = nodes(
    screens.DoneStep({
      phase: 'ready',
      signedIn: false,
      accountFromEnvironment: true,
      mediaHasVideos: true,
      rescan: 'idle',
      onRescan: () => {},
    }),
  );
  assert.match(text(tree), /container settings \(APP_USERNAME\)/);
  assert.match(text(tree), /filesystem rescan under Settings → System/);
  assert(tree.some(node => node.type === 'a' && node.props.href === '/login/'));
  assert(!tree.some(node => node.type === 'Button'));
});

test('a refused step returns to the folders or the database screen', () => {
  const refused = step => new setup.SetupError('refused', null, step, 409);
  assert.equal(setup.stepAfterFailure(refused('folders')), 'folders');
  assert.equal(setup.stepAfterFailure(refused('database')), 'database');
  assert.equal(setup.stepAfterFailure(refused('account')), null);
  assert.equal(setup.stepAfterFailure(new Error('offline')), null);
});

test('setup mode is recognised by status and header together', () => {
  const response = (status, header) => ({
    status,
    headers: new Map(header ? [['X-Setup-Required', '1']] : []),
  });
  assert.equal(setup.needsSetup(response(503, true)), true);
  assert.equal(setup.needsSetup(response(503, false)), false);
  assert.equal(setup.needsSetup(response(403, true)), false);
});

test('requests send JSON and surface the server message, field and step', async () => {
  const calls = [];
  const fetcher = async (path, init) => {
    calls.push({ path, init });
    return {
      ok: false,
      status: 400,
      json: async () => ({
        error: 'Cannot reach PostgreSQL at db:5432 (ECONNREFUSED).',
        field: 'host',
      }),
    };
  };
  await assert.rejects(
    setup.submitDatabase(
      { host: ' db ', port: '5432', username: 'postgres', password: ' pw ' },
      false,
      fetcher,
    ),
    error =>
      error.message.startsWith('Cannot reach PostgreSQL') &&
      error.field === 'host' &&
      error.status === 400,
  );
  assert.equal(calls[0].path, '/api/setup/database/');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  // Names are trimmed, the password is sent as typed.
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    host: 'db',
    port: 5432,
    username: 'postgres',
    password: ' pw ',
  });
  const unreachable = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(setup.loadSetup(unreachable), error => error.status === 0);
  const finished = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: 'Setup is already finished.', step: 'complete' }),
  });
  await assert.rejects(setup.loadSetup(finished), error => setup.setupFinished(error));
});

test('waiting for the app rides out the closed port and accepts the session', async () => {
  const answers = ['down', 'down', { ok: false, status: 503 }, { ok: true, status: 200 }];
  const fetcher = async () => {
    const next = answers.shift();
    if (next === 'down') throw new TypeError('connection refused');
    return next;
  };
  assert.equal(await setup.waitForApp({ fetcher, sleep: async () => {}, attempts: 10 }), true);
  assert.equal(answers.length, 0);
  const never = async () => {
    throw new TypeError('connection refused');
  };
  assert.equal(
    await setup.waitForApp({ fetcher: never, sleep: async () => {}, attempts: 3 }),
    false,
  );
});

test('web addresses are normalised to origins', () => {
  assert.equal(origins.originOf('https://YouTube.example.com/'), 'https://youtube.example.com');
  assert.equal(origins.originOf('youtube.example.com'), 'https://youtube.example.com');
  assert.equal(origins.originOf('http://192.168.1.10:8000'), 'http://192.168.1.10:8000');
  for (const bad of [
    '',
    'ftp://example.com',
    'https://example.com/path',
    'https://user@example.com',
  ])
    assert.equal(origins.originOf(bad), null, bad);
});
