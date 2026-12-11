import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

// useTaskStop drives Stop in TaskItem on the Activity page and in the activity popover.
const source = ts.transpileModule(
  readFileSync(new URL('../src/new/lib/useTaskStop.ts', import.meta.url), 'utf8'),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: false,
    },
  },
).outputText;

test('Stop is cooperative only, sends one request at a time and surfaces failure', async () => {
  const state = [],
    calls = [],
    exports = {};
  let cursor = 0,
    response = { status: 204 };
  runInNewContext(source, {
    exports,
    Error,
    require: name => {
      if (name === 'react')
        return {
          useState: initial => {
            const i = cursor++;
            if (!(i in state)) state[i] = initial;
            return [
              state[i],
              value => {
                state[i] = value;
              },
            ];
          },
        };
      if (name.endsWith('/APIClient'))
        return {
          default: async (...args) => {
            calls.push(args);
            return response;
          },
        };
      return {};
    },
  });
  const render = () => {
    cursor = 0;
    return exports.useTaskStop();
  };
  let finish;
  response = new Promise(resolve => {
    finish = resolve;
  });
  void render().stop('task/id');
  assert.equal(render().stopping, 'task/id');
  void render().stop('other');
  assert.equal(calls.length, 1);
  finish({ status: 503, error: { error: 'Stop request failed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().error, 'Stop request failed');
  assert.equal(render().stopping, undefined);
  assert.equal(calls[0][0], '/api/task/by-id/task%2Fid/');
  // Built in another realm, so compare its JSON.
  assert.equal(JSON.stringify(calls[0][1]), '{"method":"POST","body":{"command":"stop"}}');
  response = { status: 204 };
  await render().stop('task/id');
  assert.equal(render().error, '');
  assert.ok(!calls.some(([, init]) => /kill/i.test(JSON.stringify(init))));
});
