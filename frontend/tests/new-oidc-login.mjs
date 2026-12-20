import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const source = ts.transpileModule(
  readFileSync(new URL('../src/new/pages/Login.tsx', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
).outputText;

function render(
  options,
  query = 'next=/video/test/',
  {
    anonymous = false,
    effects = [],
    window = { location: { origin: 'https://example.com' } },
  } = {},
) {
  let stateIndex = 0;
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  runInNewContext(source, {
    exports,
    window,
    require: name => {
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === 'react')
        return {
          useEffect: effect => effects.push(effect),
          useState: initial => {
            const index = stateIndex++;
            return [index === 7 ? options : index === 8 ? anonymous : initial, () => {}];
          },
        };
      if (name === 'react-router-dom')
        return { useSearchParams: () => [new URLSearchParams(query)] };
      if (name === '../lib/navigation') return { safeReturnTo: () => '/video/test/' };
      return new Proxy({}, { get: (_, key) => key });
    },
  });
  return exports.default();
}

function nodes(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return [node, ...nodes(node.props?.children)];
}

function isSignInLink(node) {
  return (
    node.type === 'a' &&
    [node.props.children]
      .flat()
      .filter(child => typeof child === 'string')
      .join('')
      .trim() === 'Sign In with Single Sign-On'
  );
}

test('OIDC login exposes exact same-origin Authentik link and no password form', () => {
  const tree = nodes(
    render({
      oidc_enabled: true,
      oidc_login_url: '/api/user/oidc/login/',
      local_login_enabled: false,
    }),
  );
  assert(
    tree.some(
      node =>
        isSignInLink(node) && node.props.href === '/api/user/oidc/login/?next=%2Fvideo%2Ftest%2F',
    ),
  );
  assert(!tree.some(node => node.type === 'form'));
  assert(!tree.some(node => node.type === 'h2'));
  assert(!tree.some(node => node.props?.type === 'password' || node.props?.id === 'password'));
});

test('unconfigured or unexpected login URL cannot create external SSO link', () => {
  for (const options of [
    null,
    { oidc_enabled: false },
    { oidc_enabled: true, oidc_login_url: 'https://evil.example/', local_login_enabled: true },
  ]) {
    const tree = nodes(render(options));
    assert(!tree.some(isSignInLink));
    assert(tree.some(node => node.type === 'form'));
  }
});

function silentTarget(query, options, anonymous = true) {
  const effects = [];
  const locations = [];
  const window = {
    location: { replace: url => locations.push(url), origin: 'https://example.com' },
  };
  render(options, query, { anonymous, effects, window });
  // Last effect is the silent redirect; earlier ones load data.
  effects.at(-1)();
  return locations;
}

const oidc = { oidc_enabled: true, oidc_login_url: '/api/user/oidc/login/' };

test('anonymous visit with OIDC forwards once with prompt=none and keeps next', () => {
  assert.deepEqual(silentTarget('next=/video/test/', oidc), [
    '/api/user/oidc/login/?prompt=none&next=%2Fvideo%2Ftest%2F',
  ]);
});

test('error, logout and failed silent visits keep the login page', () => {
  for (const query of ['oidc_error=1', 'logged_out=1', 'oidc_silent=1'])
    assert.deepEqual(silentTarget(query, oidc), []);
});

test('no silent redirect when authenticated, undecided or OIDC disabled', () => {
  assert.deepEqual(silentTarget('', oidc, false), []);
  assert.deepEqual(silentTarget('', null), []);
  assert.deepEqual(silentTarget('', { oidc_enabled: false, oidc_login_url: null }), []);
});

test('?local is not special: anonymous visit still forwards to Authentik', () => {
  assert.deepEqual(silentTarget('local=1', oidc), [
    '/api/user/oidc/login/?prompt=none&next=%2Fvideo%2Ftest%2F',
  ]);
});
