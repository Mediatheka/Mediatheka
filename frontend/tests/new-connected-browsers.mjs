import assert from 'node:assert/strict';
import test from 'node:test';
import { find, flush, loader, mount, react, text } from './fixtures/interactive.mjs';
import { createPreviewServer } from './new-ui-browser-server.mjs';

const phone = {
  id: 2,
  name: 'Safari on iPhone',
  created: '2026-12-30T08:05:00.000Z',
  last_used: '2026-12-31T21:07:00.000Z',
};
const laptop = { id: 1, name: 'Firefox', created: '2026-12-01T10:00:00.000Z', last_used: null };

const local = iso => {
  const date = new Date(iso);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** The section with its list request run once, as an effect would. */
async function open(answer, { accept = true, fail } = {}) {
  const requests = [];
  const confirmations = [];
  const effects = [];
  const load = loader({
    react: {
      ...react,
      // Each effect once per component instance, after the render that declared it.
      useEffect(effect) {
        const seen = react.useRef(false);
        if (!seen.current) effects.push(effect);
        seen.current = true;
      },
    },
    'functions/APIClient': {
      default: async (path, { method }) => {
        requests.push([method, path]);
        if (method === 'DELETE')
          return fail ? { status: 500, error: { error: fail } } : { status: 204 };
        return answer();
      },
    },
    'new/components/useConfirm': {
      useConfirm: () => ({
        dialog: null,
        confirm: async options => {
          confirmations.push(options);
          return accept;
        },
      }),
    },
  });
  const { ConnectedBrowsers } = load('new/components/ConnectedBrowsers.tsx');
  const view = mount(() => ({ type: ConnectedBrowsers, props: {} }));
  const tree = () => {
    const rendered = view.render();
    for (const effect of effects.splice(0)) effect();
    return rendered;
  };
  tree();
  await flush();
  tree();
  return { requests, confirmations, tree };
}
const listed = data => () => ({ status: 200, data: { data } });
const buttons = tree => find(tree, node => node.type === 'Button' && text(node).includes('Revoke'));

test('lists each browser with its dates and a named Revoke button', async () => {
  const { tree, requests } = await open(listed([phone, laptop]));
  assert.deepEqual(requests, [['GET', '/api/user/extension-key/']]);
  const list = find(tree(), node => node.type === 'ul')[0];
  assert.equal(list.props['aria-label'], 'Connected Browsers');
  const rows = find(list, node => node.type === 'li').map(text);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].includes('Safari on iPhone'));
  assert.ok(rows[0].includes('Connected ' + local(phone.created)));
  assert.ok(rows[0].includes('Last used ' + local(phone.last_used)));
  assert.ok(rows[1].includes('Not used yet'));
  assert.deepEqual(
    buttons(tree()).map(button => button.props['aria-label']),
    [phone, laptop].map(item => `Revoke ${item.name}, connected ${local(item.created)}`),
  );
});

test('an account without browsers sees where to connect one', async () => {
  const { tree } = await open(listed([]));
  assert.match(
    text(tree()),
    /No browsers connected\. Connect one in the Mediatheka browser extension\./,
  );
  assert.equal(find(tree(), node => node.type === 'ul').length, 0);
});

test('a failed or malformed list offers a retry instead of the empty state', async () => {
  for (const answer of [
    () => ({ status: 500, error: { error: 'Database unavailable' } }),
    listed([{ ...phone, id: 'x' }]),
    () => ({ status: 200, data: {} }),
  ]) {
    const { tree } = await open(answer);
    assert.equal(find(tree(), node => node.props.role === 'alert').length, 1);
    assert.match(text(tree()), /Retry/);
    assert.doesNotMatch(text(tree()), /No browsers connected/);
  }
});

test('revoking asks first, removes only that browser and says so', async () => {
  const refused = await open(listed([phone, laptop]), { accept: false });
  await buttons(refused.tree())[0].props.onClick();
  await flush();
  assert.equal(refused.requests.length, 1);

  const { tree, requests, confirmations } = await open(listed([phone, laptop]));
  buttons(tree())[0].props.onClick();
  await flush();
  assert.equal(confirmations[0].title, 'Revoke Safari on iPhone?');
  assert.equal(confirmations[0].variant, 'destructive');
  assert.deepEqual(requests.at(-1), ['DELETE', '/api/user/extension-key/2/']);
  const rows = find(tree(), node => node.type === 'li').map(text);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].includes('Firefox'));
  assert.ok(
    find(tree(), node => node.props.role === 'status')
      .map(text)
      .includes('Revoked Safari on iPhone.'),
  );
});

test('a failed revocation keeps the browser and shows why', async () => {
  const { tree } = await open(listed([phone]), { fail: 'Database unavailable' });
  buttons(tree())[0].props.onClick();
  await flush();
  assert.equal(find(tree(), node => node.type === 'li').length, 1);
  assert.match(text(tree()), /Database unavailable/);
});

test('the preview server serves the section', async () => {
  const server = createPreviewServer();
  try {
    const { port } = await server.listen(0);
    const base = `http://127.0.0.1:${port}/api/user/extension-key/`;
    const { data } = await (await fetch(base)).json();
    assert.equal(data.length, 2);
    assert.equal((await fetch(`${base}${data[0].id}/`, { method: 'DELETE' })).status, 204);
    assert.equal((await (await fetch(base)).json()).data.length, 1);
  } finally {
    await server.close();
  }
});
