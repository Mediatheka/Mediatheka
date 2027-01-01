import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const read = path => readFileSync(new URL(`../src/new/${path}`, import.meta.url), 'utf8');
// Every Button, AlertDialogAction and AlertDialogCancel in the modern UI, outside the stock ui/ copies.
function sourceFiles(dir = new URL('../src/new/', import.meta.url)) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? entry.name === 'ui'
        ? []
        : sourceFiles(new URL(entry.name + '/', dir))
      : entry.name.endsWith('.tsx')
        ? [fileURLToPath(new URL(entry.name, dir))]
        : [],
  );
}
const iconLike = text =>
  /^<(?:[A-Z]\w*|request\.icon)\b[^>]*\/>$/.test(text) ||
  /^\{[^{}]*\?\s*\(?\s*<[A-Z]\w*[^>]*\/>\s*\)?\s*:\s*\(?\s*<[A-Z]\w*[^>]*\/>\s*\)?\s*\}$/.test(
    text,
  ) ||
  /^\{playlistIcons\[\w+\]\}$/.test(text);
const controlClasses = [];
function collect() {
  const all = [];
  for (const path of sourceFiles()) {
    const file = path.slice(path.indexOf('/src/new/') + '/src/new/'.length);
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = node => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        /^(NativeSelect|Input|Textarea|ToggleGroup|ToggleGroupItem|Switch|Checkbox|Slider)$/.test(
          node.tagName.getText(source),
        )
      ) {
        const attr = node.attributes.properties.find(
          prop => ts.isJsxAttribute(prop) && prop.name.getText(source) === 'className',
        );
        if (attr) controlClasses.push([file, attr.getText(source)]);
      }
      if (
        ts.isJsxElement(node) &&
        /^(Button|ResponsiveButton|AlertDialogAction|AlertDialogCancel)$/.test(
          node.openingElement.tagName.getText(source),
        )
      ) {
        const attrs = Object.fromEntries(
          node.openingElement.attributes.properties
            .filter(ts.isJsxAttribute)
            .map(prop => [prop.name.getText(source), prop.initializer?.getText(source) ?? true]),
        );
        // asChild buttons render their only element child, so the icon and text live there.
        const host = attrs.asChild ? node.children.find(ts.isJsxElement) : node;
        const children = (host?.children ?? []).filter(child => child.getText(source).trim());
        const parts = children.map(child => child.getText(source).replace(/\s+/g, ' ').trim());
        if (node.openingElement.tagName.getText(source) === 'ResponsiveButton') {
          assert.equal(parts.length, 2, file + ': expected icon and label');
          assert.match(parts[1], /^<span>.+<\/span>$/, file + ': responsive label');
          parts[1] = parts[1].slice('<span>'.length, -'</span>'.length);
        }
        const wrapped =
          children[0] &&
          ts.isJsxElement(children[0]) &&
          children[0].openingElement.tagName.getText(source) === 'span'
            ? children[0].children
                .filter(child => child.getText(source).trim())
                .map(child => child.getText(source).replace(/\s+/g, ' ').trim())
            : undefined;
        const icon = iconLike(parts[0] ?? '')
          ? parts[0]
          : wrapped && iconLike(wrapped[0])
            ? wrapped[0]
            : undefined;
        const text = (wrapped ?? parts)
          .filter(part => !iconLike(part))
          .join(' ')
          .concat(wrapped ? ' ' + parts.slice(1).join(' ') : '')
          .trim();
        all.push({
          file,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          attrs,
          icon,
          text,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return all;
}
const all = collect();
function button(file, text) {
  const found = all.filter(entry => entry.file === file && entry.text.includes(text));
  assert.equal(found.length, 1, file + ': ' + text + ' (' + found.length + ')');
  return found[0];
}
// Controls the rule set leaves alone: pagination, the main nav menu, field-like toolbar triggers,
// the inline description link, and header chrome that is an icon itself.
const exempt = entry =>
  entry.file === 'main.tsx' ||
  entry.file === 'components/PageNav.tsx' ||
  (entry.file === 'components/ContentTable.tsx' && entry.attrs.title === "{'Sort by ' + field}") ||
  (!entry.text && entry.icon) ||
  /^(Previous|Next|Last|\{(previous|next)Page\})/.test(entry.text) ||
  (entry.file === 'components/CollectionToolbar.tsx' &&
    entry.attrs['aria-label'] === '"Filter and Sort"') ||
  (entry.file === 'components/VideoDetails.tsx' && entry.attrs['aria-expanded'] === '{expanded}') ||
  (entry.file === 'components/ActivityIndicator.tsx' && entry.attrs['aria-label'] === '{label}') ||
  (entry.file === 'components/SearchSpotlight.tsx' && entry.attrs['aria-label'] === '"Search"');

test('controls use stock heights and padding, including on touch screens', () => {
  const buttons = all.map(({ file, line, attrs }) => [file + ':' + line, attrs.className ?? '']);
  for (const [location, classes] of [...buttons, ...controlClasses]) {
    assert.doesNotMatch(
      classes,
      /(?:^|[\s'":])(?:(?:min-|max-)?h-|size-|p[xy]?-)(?:\d|\[|auto\b)/,
      location,
    );
  }
  assert.doesNotMatch(read('ui/toggle-group.tsx'), /pointer-coarse:/);
});

test('every text button uses primary, secondary or destructive and leads with an icon', () => {
  assert.ok(all.length > 100, 'collected ' + all.length + ' buttons');
  const variants = new Set(['default', 'secondary', 'destructive']);
  for (const entry of all.filter(entry => !exempt(entry))) {
    const where = entry.file + ':' + entry.line + ' ' + entry.text;
    const variant = entry.attrs.variant;
    // A variant computed elsewhere (ActionRow, useConfirm, the bulk list) is checked by its own case below.
    const literals =
      typeof variant === 'string'
        ? [...variant.matchAll(/^"(\w+)"$|[?:]\s*'(\w+)'/g)].map(m => m[1] ?? m[2])
        : [];
    if (typeof variant === 'string' && literals.length)
      for (const value of literals) assert.ok(variants.has(value), where + ': ' + variant);
    assert.equal(
      entry.attrs['data-variant'],
      undefined,
      where + ': admin actions use the secondary variant',
    );
    assert.ok(entry.icon, where + ': no leading icon');
    assert.match(entry.icon, /aria-hidden="true"|playlistIcons/, where);
  }
  assert.doesNotMatch(all.map(entry => JSON.stringify(entry.attrs)).join(''), /data-variant/);
});

test('one icon per action across the app', () => {
  const rules = [
    [/^(?!Play \/).*\bRetry\b/, /RotateCcw/],
    [/^Play \/ Retry/, /<Play /],
    [/\b(Delete|Forget|forget)\b/, /Trash2/],
    [/\bRefresh(ing)?\b/, /RefreshCw/],
    [/\b(Unfollow|Follow)\b/, /UserMinus|UserPlus/],
    [/\b(Uns|S)ubscribe\b/, /BellOff|BellPlus/],
    [/^Cancel$|^Dismiss$/, /<X /],
    [/^(?!Watched$).*[Ww]atched/, /<Check |<Undo2 /],
    [/^Watched$/, /<CircleCheck |<Circle /],
    [/autoplay/, /CirclePlay|CirclePause/],
    [/^(Download File|Download Now|Download|Start Download)\b/, /Download/],
    [/\bShow (more|less)|advanced/, /Chevron(Up|Down)/],
    [/\bRevoke\b/, /ShieldOff/],
  ];
  let checked = 0;
  for (const entry of all.filter(entry => !exempt(entry)))
    for (const [label, icon] of rules)
      if (label.test(entry.text)) {
        checked++;
        assert.match(entry.icon, icon, entry.file + ':' + entry.line + ' ' + entry.text);
      }
  assert.ok(checked > 40, 'checked ' + checked);
});

test('toggles keep one variant in both states; primary actions stay primary', () => {
  for (const [file, text] of [
    ['pages/Channel.tsx', "channel.channel_followed ? 'Unfollow' : 'Follow'"],
    ['components/ChannelDiscover.tsx', "channel.channel_followed ? 'Unfollow' : 'Follow'"],
    ['components/VideoDetails.tsx', "channel.channel_followed ? 'Unfollow' : 'Follow'"],
    ['components/ChannelsList.tsx', "followed ? 'Unfollow' : 'Follow'"],
    ['pages/Activity.tsx', 'Check Subscriptions Now'],
    ['pages/Activity.tsx', 'Start Download'],
    ['pages/Login.tsx', "'Sign In'"],
    ['components/VideoActions.tsx', 'Download File'],
  ])
    assert.equal(button(file, text).attrs.variant, '"default"', file + ': ' + text);
  assert.equal(button('components/AddMedia.tsx', 'Add Media').attrs.variant, '"default"');
  assert.equal(button('components/AddMedia.tsx', "'Add to Queue'").attrs.variant, '"default"');
  const autoplay = button('pages/Video.tsx', "'Turn Off Autoplay'");
  assert.equal(autoplay.attrs.variant, '"default"');
  assert.match(autoplay.attrs['aria-pressed'], /autoplayPlaylist ===/);
  assert.equal(branch(autoplay.icon, true), '<CirclePause aria-hidden="true" />');
  assert.equal(branch(autoplay.icon, false), '<CirclePlay aria-hidden="true" />');
  assert.equal(branch(autoplay.text, true), "'Turn Off Autoplay'");
  assert.equal(branch(autoplay.text, false), "'Turn On Autoplay'");
});

// The branch of a `{condition ? a : b}` expression that applies when the condition is `state`.
function branch(expression, state) {
  const match = expression.match(
    /^\{[^?]+\?\s*\(?\s*([\s\S]+?)\s*\)?\s*:\s*\(?\s*([\s\S]+?)\s*\)?\s*\}$/,
  );
  assert.ok(match, expression);
  return state ? match[1] : match[2];
}

test('only the video page keeps the muted watched toggle in both states', () => {
  const file = 'components/VideoActions.tsx';
  const found = all.filter(entry => entry.file === file && entry.text === 'Watched');
  assert.equal(found.length, 1, file);
  const [toggle] = found;
  // No primary colour in either state: the secondary variant is fixed, aria-pressed carries the state.
  assert.equal(toggle.attrs.variant, '"secondary"', file);
  assert.equal(toggle.attrs['aria-pressed'], '{video.player.watched}', file);
  assert.equal(branch(toggle.icon, true), '<CircleCheck aria-hidden="true" />', file);
  assert.equal(branch(toggle.icon, false), '<Circle aria-hidden="true" />', file);
  assert.doesNotMatch(read(file), /Mark as (Un)?watched/, file);
  assert.doesNotMatch(read('components/VideoCard.tsx'), /updateWatchedState/);
});

test('replacing the cookie is destructive; adding it is not', () => {
  const trigger = button('components/CookieSetting.tsx', "{replace ? 'Replace' : 'Add'}");
  assert.equal(trigger.attrs.variant, "{replace ? 'destructive' : 'secondary'}");
  const submit = button('components/CookieSetting.tsx', "'Replace Cookie' : 'Save Cookie'");
  assert.equal(submit.attrs.variant, "{replace ? 'destructive' : 'default'}");
  assert.equal(branch(submit.icon, true), '<Replace aria-hidden="true" />');
  assert.equal(branch(submit.icon, false), '<Save aria-hidden="true" />');
});

test('settings task dialogs: secondary trigger and primary action, destructive on both when dangerous', () => {
  const source = read('components/ActionRow.tsx');
  const flows = danger => ({
    trigger: danger ? 'destructive' : 'secondary',
    action: danger ? 'destructive' : 'default',
  });
  assert.match(source, /const variant = danger \? 'destructive' : 'default';/);
  assert.match(source, /const trigger = danger \? 'destructive' : 'secondary';/);
  assert.equal(button('components/ActionRow.tsx', '{action} …').attrs.variant, '{trigger}');
  const action = all.filter(
    entry => entry.file === 'components/ActionRow.tsx' && entry.text === '{action}',
  );
  assert.equal(action.length, 1);
  assert.equal(action[0].attrs.variant, '{variant}');
  const library = read('components/LibrarySettings.tsx');
  const rows = library
    .split('<ActionRow')
    .slice(1)
    .map(row => row.split('/>')[0]);
  const importRow = rows.find(row => row.includes('action="Import"'));
  const rescanRow = rows.find(row => row.includes('action="Rescan"'));
  assert.deepEqual(flows(/\bdanger\b/.test(importRow)), {
    trigger: 'secondary',
    action: 'default',
  });
  assert.deepEqual(flows(/\bdanger\b/.test(rescanRow)), {
    trigger: 'destructive',
    action: 'destructive',
  });
});

test('secondary and admin actions share the muted secondary variant', () => {
  for (const [file, text] of [
    ['components/VideoDetails.tsx', "channel.channel_subscribed ? 'Unsubscribe' : 'Subscribe'"],
    ['components/PlaylistList.tsx', "playlist.playlist_subscribed ? 'Unsubscribe' : 'Subscribe'"],
    ['pages/Playlist.tsx', "'Unsubscribe Channel' : 'Subscribe Channel'"],
    ['pages/Playlist.tsx', "'Unsubscribe Playlist' : 'Subscribe Playlist'"],
    ['pages/Channel.tsx', "'Saving…' : 'Unsubscribe'"],
    ['components/ChannelsList.tsx', "'Saving…' : 'Unsubscribe'"],
    ['pages/Channels.tsx', 'Follow All'],
    ['pages/Channels.tsx', 'Subscribe All'],
    ['components/ChannelRequests.tsx', 'Reject'],
    ['components/DownloadItem.tsx', 'Ignore <span'],
    ['components/SettingsBackups.tsx', 'Download'],
    ['pages/Activity.tsx', 'Show History'],
    ['pages/Activity.tsx', 'Dismiss'],
    ['components/ActivityIndicator.tsx', 'Open Activity'],
    ['components/TaskItem.tsx', "'Stopping…' : 'Stop'"],
  ])
    assert.equal(button(file, text).attrs.variant, '"secondary"', file + ': ' + text);
  // The admin dialog trigger is secondary; its submit is the dialog's main action, so primary.
  assert.equal(button('components/AdminFormDialog.tsx', '{trigger}').attrs.variant, '"secondary"');
  assert.equal(button('components/AdminFormDialog.tsx', 'Cancel').attrs.variant, '"secondary"');
  assert.equal(
    button('components/AdminFormDialog.tsx', '{pending ? pendingSubmit : submit}').attrs.variant,
    '"default"',
  );
  assert.match(
    read('pages/Playlist.tsx'),
    /deletes which of them you watched, when, and where you stopped in each/,
  );
  assert.match(read('components/PresetMenu.tsx'), /variant=\{admin \? 'secondary' : 'default'\}/);
  // Ignoring is reversible from the ignored list, so neither Ignore nor Force ignore asks first.
  assert.doesNotMatch(read('components/DownloadItem.tsx'), /Force-ignore/);
});

test('Unsubscribe and Delete Channel are disabled while a channel save is pending', () => {
  for (const text of ["'Saving…' : 'Unsubscribe'", 'Delete Channel'])
    assert.equal(button('pages/Channel.tsx', text).attrs.disabled, '{pending}');
  assert.match(read('pages/Channel.tsx'), /<ChannelActions\b[^>]*pending=\{pending\}/);
});

test('destructive actions are red and confirmed; reversible ones are not', () => {
  for (const [file, text] of [
    ['pages/Playlist.tsx', 'Mark as Unwatched'],
    ['pages/Channel.tsx', 'Delete Channel'],
    ['components/VideoActions.tsx', 'Delete Video'],
    ['components/SettingsBackups.tsx', "'Working…' : 'Delete'"],
    ['components/ApiTokenSetting.tsx', 'Revoke'],
    ['components/CookieSetting.tsx', 'Revoke'],
    ['components/ConnectedBrowsers.tsx', 'Revoke'],
  ])
    assert.equal(button(file, text).attrs.variant, '"destructive"', file + ': ' + text);
  assert.doesNotMatch(read('pages/Channel.tsx'), /updateWatchedState|Mark All as/);
  // Each destructive confirm states its own destructive variant.
  for (const [file, label] of [
    ['components/VideoCollection.tsx', "actionLabel: 'Remove', variant: 'destructive'"],
    [
      'pages/Playlist.tsx',
      "actionLabel: 'Mark as Unwatched',\n                    variant: 'destructive'",
    ],
  ])
    assert.ok(
      read(file).replace(/\s+/g, ' ').includes(label.replace(/\s+/g, ' ')),
      file + ': ' + label,
    );
  // Keep videos: Save is the section's main action; deleting files confirms in red with Trash2,
  // queueing missing videos confirms in the primary look.
  assert.equal(button('components/ChannelConfiguration.tsx', 'Save').attrs.variant, '"default"');
  assert.match(
    read('components/ChannelConfiguration.tsx'),
    /\.\.\.deletionRequest\(preview, shorts\),\s+variant: 'destructive',\s+icon: Trash2,/,
  );
  assert.match(
    read('components/ChannelConfiguration.tsx'),
    /actionLabel: 'Queue and Save',\s+variant: 'default',\s+icon: ListPlus,/,
  );
  assert.match(read('components/LibrarySettings.tsx'), /action="Rescan"[\s\S]*?\bdanger\b/);
  assert.match(
    read('components/ActionRow.tsx'),
    /const variant = danger \? 'destructive' : 'default';/,
  );
});

test('a confirm dialog repeats the variant and icon of the action it confirms', () => {
  const confirm = read('components/useConfirm.tsx');
  // No default: every caller states the variant, so a harmless confirm cannot turn red by accident.
  assert.match(
    confirm,
    /variant: 'default' \| 'secondary' \| 'destructive';\n\s+icon: LucideIcon;/,
  );
  assert.equal(
    button('components/useConfirm.tsx', "request.actionLabel ?? 'Confirm'").attrs.variant,
    '{request.variant}',
  );
  assert.equal(
    button('components/useConfirm.tsx', "request.actionLabel ?? 'Confirm'").icon,
    '<request.icon aria-hidden="true" />',
  );
  assert.match(
    read('lib/bulkChannels.ts'),
    /actionLabel: 'Follow All',\s+variant: 'secondary' as const,\s+icon: UserPlus,/,
  );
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

test('every button variant gets the visible foerge-theme focus outline', () => {
  const app = read('foerge-app.css');
  // Solid outline in the control's own text colour, inset so neighbours and clipping cannot hide it.
  assert.match(
    app,
    /:is\(:is\(button, a, \[role="button"\]\)\[data-variant\], a\[data-slot="badge"\]\):focus-visible \{[^}]*outline: 2px solid currentColor;[^}]*outline-offset: -3px;/,
  );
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
  const block = read('ui/button.tsx').split('variant: {')[1].split('size: {')[0];
  const variants = [...block.matchAll(/^ {8}(\w+):/gm)].map(([, name]) => name);
  assert.deepEqual(variants, ['default', 'destructive', 'outline', 'secondary', 'ghost', 'link']);
  for (const variant of variants) {
    const html = renderToStaticMarkup(createElement(exports.Button, { variant }, 'Go'));
    assert.match(html, new RegExp(`^<button[^>]*data-variant="${variant}"`), variant);
  }
  const admin = renderToStaticMarkup(
    createElement(exports.Button, { 'data-variant': 'admin' }, 'Subscribe'),
  );
  assert.match(admin, /^<button[^>]*data-variant="admin"/);
  const link = renderToStaticMarkup(
    createElement(
      exports.Button,
      { asChild: true, variant: 'outline' },
      createElement('a', { href: '/' }, 'Videos'),
    ),
  );
  assert.match(link, /^<a[^>]*data-variant="outline"/);
});

// WCAG relative luminance: hex or OKLCH → linear sRGB, gamut clip, encoded-sRGB alpha compositing.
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
// foerge-app.css paints these variants with color-mix in sRGB: hover and pressed mix 8 % foreground
// into the fill; admin and link ink mix 52 % primary with the foreground.
const mix = (a, b, weight) =>
  a.map((v, i) => linear(encoded(v) * weight + encoded(b[i]) * (1 - weight)));
test('primary, destructive and admin button text meets 4.5:1 on page/card/popover, normal and hover, both themes', () => {
  const css = read('foerge-theme.css');
  const app = read('foerge-app.css');
  assert.match(
    read('style.css'),
    /@import '\.\/foerge-theme\.css';\s*(?:\/\*[\s\S]*?\*\/\s*)?@import '\.\/foerge-app\.css';/,
  );
  assert.match(app, /color-mix\(in srgb, var\(--primary\) 92%, var\(--foreground\)\)/);
  assert.match(app, /color-mix\(in srgb, var\(--destructive\) 92%, var\(--foreground\)\)/);
  assert.match(app, /color: var\(--destructive-foreground\);/);
  assert.match(app, /color-mix\(in srgb, var\(--primary\) 52%, var\(--foreground\)\)/);
  assert.match(app, /color-mix\(in srgb, var\(--primary\) 14%, transparent\)/);
  for (const [theme, block] of [
    ['light', css.split('\n:root {')[1].split('}')[0]],
    ['dark', css.split('\n.dark {')[1].split('}')[0]],
  ]) {
    const colors = Object.fromEntries(
      [...block.matchAll(/--([\w-]+): (?:oklch\(([^)]+)\)|#([\da-f]{6}));/g)].map(
        ([, name, value, hex]) => [
          name,
          hex
            ? [0, 2, 4].map(i => linear(parseInt(hex.slice(i, i + 2), 16) / 255))
            : rgb(value.split(' ').map(Number)),
        ],
      ),
    );
    const adminInk = mix(colors.primary, colors.foreground, 0.52);
    // [variant, text, fill, fill alpha normal, fill alpha hover, fill on hover]
    const variants = [
      [
        'primary',
        colors['primary-foreground'],
        colors.primary,
        1,
        1,
        mix(colors.primary, colors.foreground, 0.92),
      ],
      [
        'destructive',
        colors['destructive-foreground'],
        colors.destructive,
        1,
        1,
        mix(colors.destructive, colors.foreground, 0.92),
      ],
      ['admin', adminInk, colors.primary, 0.1, 0.14, colors.primary],
    ];
    for (const [variant, foreground, fill, normal, hover, hoverFill] of variants) {
      for (const [state, alpha, paint] of [
        ['normal', normal, fill],
        ['hover', hover, hoverFill],
      ]) {
        const ratios = ['background', 'card', 'popover'].map(surface => {
          const background = mix(paint, colors[surface], alpha);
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
