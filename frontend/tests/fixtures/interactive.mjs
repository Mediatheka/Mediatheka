// A small stand-in for React to click through components without a DOM: the real component modules run with
// hooks kept per component instance, stub UI primitives, and a module loader that stubs the edges (API calls,
// stores of other features, lucide icons). Effects do not run; tests drive state through handlers.
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const Fragment = Symbol('Fragment');
const instances = new Map();
let current;

const slot = initial => {
  const hooks = instances.get(current.id) ?? [];
  instances.set(current.id, hooks);
  const index = current.cursor++;
  if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
  return [hooks, index];
};

export const react = {
  Fragment,
  useState(initial) {
    const [hooks, index] = slot(initial);
    return [
      hooks[index],
      value => {
        hooks[index] = typeof value === 'function' ? value(hooks[index]) : value;
      },
    ];
  },
  useRef(initial) {
    const [hooks, index] = slot(() => ({ current: initial }));
    return hooks[index];
  },
  useEffect() {},
  useLayoutEffect() {},
  useCallback: fn => fn,
  useMemo: fn => fn(),
  useId: () => current.id,
  createContext(defaultValue) {
    const context = { defaultValue };
    context.Provider = { context };
    return context;
  },
  useContext: context =>
    current.context.has(context) ? current.context.get(context) : context.defaultValue,
};
const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
export const jsxRuntime = { jsx, jsxs: jsx, Fragment };

function expand(node, path, context) {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (Array.isArray(node))
    return node.flatMap((child, i) => expand(child, `${path}.${i}`, context));
  if (typeof node !== 'object') return [String(node)];
  const { type, props, key } = node;
  const id = `${path}/${typeof type === 'function' ? type.name : String(type?.toString?.())}${key == null ? '' : '#' + key}`;
  if (type === Fragment) return expand(props.children, id, context);
  if (type && typeof type === 'object' && type.context)
    return expand(props.children, id, new Map(context).set(type.context, props.value));
  if (typeof type === 'function') {
    current = { id, cursor: 0, context };
    const out = type(props);
    current = undefined;
    return expand(out, id, context);
  }
  const { children, ...rest } = props;
  return [{ type, props: rest, children: expand(children, id, context) }];
}

/** Renders element() from scratch, keeping hook state between calls. */
export function mount(element) {
  instances.clear();
  const render = () => ({
    type: 'root',
    props: {},
    children: expand(element(), 'root', new Map()),
  });
  return { render };
}

export const nodes = node =>
  typeof node === 'string' ? [] : [node, ...node.children.flatMap(nodes)];
export const text = node => (typeof node === 'string' ? node : node.children.map(text).join(''));
export const find = (tree, predicate) => nodes(tree).filter(predicate);
export const flush = () => new Promise(resolve => setImmediate(resolve));

// UI primitives: plain elements named after the component; Dialog, Sheet and Popover keep open state.
const openable = name => {
  const context = react.createContext({ open: false, setOpen: () => {} });
  function Root({ open, onOpenChange, children }) {
    const [inner, setInner] = react.useState(false);
    const value = {
      open: open ?? inner,
      setOpen: next => (onOpenChange ? onOpenChange(next) : setInner(next)),
    };
    return jsx(context.Provider, { value, children });
  }
  function Trigger({ children }) {
    const { setOpen } = react.useContext(context);
    return jsx(name + 'Trigger', { onClick: () => setOpen(true), children });
  }
  function Content({ children }) {
    const { open } = react.useContext(context);
    return open ? jsx(name + 'Content', { children }) : null;
  }
  return { [name]: Root, [name + 'Trigger']: Trigger, [name + 'Content']: Content };
};
const primitive = name => {
  const component = ({ asChild, ...props }) => (asChild ? props.children : jsx(name, props));
  Object.defineProperty(component, 'name', { value: name });
  return component;
};
const primitives = new Proxy(
  { ...openable('Dialog'), ...openable('Sheet'), ...openable('Popover') },
  { get: (target, name) => target[name] ?? primitive(String(name)) },
);
const icons = new Proxy({}, { get: (_, name) => primitive('icon:' + String(name)) });

/** A zustand create() without React: the hook reads the current state through its selector. */
export function create(init) {
  let state;
  const api = {
    getState: () => state,
    setState: partial => {
      state = { ...state, ...(typeof partial === 'function' ? partial(state) : partial) };
    },
  };
  state = init(api.setState, api.getState, api);
  const initial = state;
  const hook = (selector = value => value) => selector(state);
  return Object.assign(hook, api, { getInitialState: () => initial });
}

const nodeRequire = createRequire(import.meta.url);
const extensions = ['.ts', '.tsx', '/index.ts', '/index.tsx', ''];

/**
 * A loader for modules of src with their real relative imports, except those whose path (from src, without
 * extension) stubs names; ui/* are primitives, lucide-react icons, react this stand-in. Modules loaded through one
 * loader share their instances.
 */
export function loader(stubs = {}, transform = source => source) {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const cache = new Map();
  const bare = {
    react,
    'react/jsx-runtime': jsxRuntime,
    'lucide-react': icons,
    zustand: { create },
    ...stubs,
  };
  function loadFile(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const output = ts.transpileModule(transform(readFileSync(file, 'utf8'), file), {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: false,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    runInNewContext(output, {
      module,
      exports: module.exports,
      require: name => resolveImport(name, dirname(file)),
      URL,
      URLSearchParams,
      localStorage: { getItem: () => null },
      AbortController,
      setTimeout,
      clearTimeout,
      setImmediate,
      console,
      Intl,
      Error,
      TypeError,
      Promise,
      Set,
      Map,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Symbol,
      Math,
      Date,
      RegExp,
      encodeURIComponent,
      decodeURIComponent,
    });
    return module.exports;
  }
  function resolveImport(name, from) {
    if (name in bare) return bare[name];
    if (!name.startsWith('.')) return nodeRequire(name);
    const absolute = resolve(from, name);
    const key = absolute.slice(src.length);
    if (key in stubs) return stubs[key];
    if (key.startsWith('new/ui/')) return primitives;
    const file = extensions
      .map(ext => absolute + ext)
      .find(candidate => existsSync(candidate) && candidate.match(/\.tsx?$/));
    if (!file) throw new Error('cannot resolve ' + name + ' from ' + from);
    return loadFile(file);
  }
  return path => loadFile(resolve(src, path));
}
