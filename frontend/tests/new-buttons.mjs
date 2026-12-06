import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const read = path => readFileSync(new URL(`../src/new/${path}`, import.meta.url), 'utf8');
function button(path, label) {
  const source = ts.createSourceFile(
    path,
    read(path),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found = [];
  function visit(node) {
    if (
      ts.isJsxElement(node) &&
      node.openingElement.tagName.getText(source).match(/^(Button|AlertDialogAction)$/)
    ) {
      if (
        node.children
          .map(child => child.getText(source))
          .join('')
          .replace(/\s+/g, ' ')
          .trim() === label
      ) {
        found.push(
          Object.fromEntries(
            node.openingElement.attributes.properties
              .filter(ts.isJsxAttribute)
              .map(prop => [prop.name.getText(source), prop.initializer?.getText(source)]),
          ),
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(found.length, 1, `${path}: ${label}`);
  return found[0];
}

test('constructive actions are primary; utilities and destructive consent stay distinct', () => {
  for (const label of ['Rescan subscriptions', 'Start download', 'Add to queue']) {
    const props = button('pages/Download.tsx', label);
    assert.equal(props.variant, '"default"', label);
    assert.match(props.disabled, /pending/);
  }
  assert.equal(button('pages/Download.tsx', 'Refresh').variant, '"outline"');
  assert.equal(button('pages/Download.tsx', 'Confirm forget').variant, '"destructive"');
  assert.equal(
    button('components/useConfirm.tsx', "{request.actionLabel ?? 'Confirm'}").variant,
    "{request.variant ?? 'destructive'}",
  );
  assert.equal(button('pages/Login.tsx', "{busy ? 'Signing in…' : 'Login'}").variant, '"default"');
  // Schedules save on change: no Edit popover, no separate Save button.
  for (const file of ['components/ScheduleRow.tsx', 'components/ChannelCheckSchedule.tsx'])
    assert.doesNotMatch(read(file), /Save schedule|>\s*Edit\s*</);
  const toggle = button(
    'components/VideoActions.tsx',
    "{video.player.watched ? 'Mark unwatched' : 'Mark watched'}",
  );
  assert.equal(toggle.variant, "{video.player.watched ? 'secondary' : 'default'}");
  assert.equal(toggle['aria-pressed'], undefined);
  const subscription = button(
    'components/PlaylistList.tsx',
    "{pending ? 'Saving…' : playlist.playlist_subscribed ? 'Unsubscribe' : 'Subscribe'}",
  );
  assert.equal(subscription.variant, "{playlist.playlist_subscribed ? 'outline' : 'default'}");
  assert.equal(subscription['aria-pressed'], undefined);
  const follow = button(
    'components/VideoDetails.tsx',
    "{channel.channel_followed ? 'Unfollow' : 'Follow'}",
  );
  assert.equal(follow.variant, "{channel.channel_followed ? 'secondary' : 'default'}");
});

test('video cards and the inline player show watched and unwatched apart', () => {
  for (const [component, watched] of [
    ['VideoCard', 'video.player.watched'],
    ['EmbeddableVideoPlayer', 'current.player.watched'],
  ]) {
    // Prettier wraps the icon choice in parentheses once the line gets long.
    const path = `components/${component}.tsx`;
    const wrapped = /\? \(\s*<Check/.test(read(path));
    const toggle = button(
      path,
      wrapped
        ? `{${watched} ? ( <Check aria-hidden="true" /> ) : ( <Circle aria-hidden="true" /> )}<span>Watched</span>`
        : `{${watched} ? <Check aria-hidden="true" /> : <Circle aria-hidden="true" />}<span>Watched</span>`,
    );
    assert.equal(toggle.variant, `{${watched} ? 'default' : 'outline'}`);
    assert.equal(toggle['aria-pressed'], `{${watched}}`);
  }
});

test('admin-only actions use the admin color tokens', () => {
  const actions = read('lib/adminActions.ts');
  assert.match(actions, /bg-admin text-admin-foreground/);
  assert.match(actions, /text-admin/);
  for (const [path, uses] of [
    ['components/ChannelsList.tsx', /adminOutline[\s\S]*adminFilled/],
    ['components/PlaylistList.tsx', /adminOutline : adminFilled/],
    ['pages/Channels.tsx', /<AdminFormDialog[\s\S]*className=\{adminOutline\}/],
    ['pages/Playlists.tsx', /<AdminFormDialog[\s\S]*<AdminFormDialog/],
  ])
    assert.match(read(path), uses, path);
});

test('database backup deletion stays destructive; download stays utility', () => {
  assert.equal(
    button(
      'components/SettingsBackups.tsx',
      "{pending === backup.filename ? 'Working…' : 'Delete'}",
    ).variant,
    '"destructive"',
  );
  assert.equal(button('components/SettingsBackups.tsx', 'Download').variant, '"outline"');
});

test('stock button renders semantic variant, pressed state, and native disabled guard', () => {
  const exports = {};
  const require = createRequire(import.meta.url);
  runInNewContext(
    ts.transpileModule(read('ui/button.tsx'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    {
      exports,
      require: name =>
        name === '../lib/utils'
          ? { cn: (...values) => values.filter(Boolean).join(' ') }
          : require(name),
    },
  );
  const html = renderToStaticMarkup(
    createElement(exports.Button, { disabled: true, 'aria-pressed': true }, 'Save'),
  );
  assert.match(html, /data-variant="default"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /disabled:opacity-50/);
});

// WCAG relative luminance: OKLCH → linear sRGB, gamut clip, encoded-sRGB alpha compositing.
const linear = v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const encoded = v => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
function rgb([L, C, h]) {
  const a = C * Math.cos((h * Math.PI) / 180),
    b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map(v => Math.max(0, Math.min(1, v)));
}
const luminance = rgb =>
  rgb.reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
test('primary, destructive and admin button text meets 4.5:1 on page/card/popover, normal and hover, both themes', () => {
  const css = read('style.css');
  assert.match(read('ui/button.tsx'), /text-destructive-foreground.*dark:text-background/);
  for (const [theme, block] of [
    ['light', css.split(':root.new-ui {')[1].split('}')[0]],
    ['dark', css.split('.new-ui.dark {')[1].split('}')[0]],
  ]) {
    const colors = Object.fromEntries(
      [...block.matchAll(/--([\w-]+): oklch\(([^)]+)\)/g)].map(([, name, value]) => [
        name,
        rgb(value.split(' ').map(Number)),
      ]),
    );
    // Outlined admin buttons put admin-colored text on the page surfaces.
    for (const surface of ['background', 'card', 'popover']) {
      const values = [luminance(colors.admin), luminance(colors[surface])].sort((a, b) => a - b);
      const ratio = (values[1] + 0.05) / (values[0] + 0.05);
      assert.ok(ratio >= 4.5, `${theme} admin text on ${surface}: ${ratio}`);
    }
    for (const variant of ['primary', 'destructive', 'admin']) {
      const foreground =
        variant === 'destructive' && theme === 'dark'
          ? colors.background
          : colors[`${variant}-foreground`];
      for (const state of ['normal', 'hover']) {
        const alpha = state === 'hover' ? 0.9 : 1;
        const ratios = ['background', 'card', 'popover'].map(surface => {
          const background = colors[variant].map((v, i) =>
            linear(encoded(v) * alpha + encoded(colors[surface][i]) * (1 - alpha)),
          );
          const values = [luminance(foreground), luminance(background)].sort((a, b) => a - b);
          return (values[1] + 0.05) / (values[0] + 0.05);
        });
        const minimum = Math.min(...ratios);
        console.log(`${theme} ${variant} ${state}: ${minimum.toFixed(2)}:1 minimum`);
        assert.ok(minimum >= 4.5, `${theme} ${variant} ${state}: ${minimum}`);
      }
    }
  }
});
