import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryRouter, matchRoutes } from 'react-router-dom';
import {
  create,
  find,
  flush,
  jsxRuntime,
  loader,
  mount,
  react,
  text,
} from './fixtures/interactive.mjs';
import { previewData } from './fixtures/preview-data.mjs';

const { jsx } = jsxRuntime;
function shell({ admin = true, enabled = true } = {}) {
  let app;
  let pages;
  const calls = [];
  let status = 200;
  let data;
  const router = createMemoryRouter([{ path: '*', element: null }]);
  const location = () => router.state.location;
  const video = previewData().videos[0];
  const get = loader(
    {
      react: { ...react, useEffectEvent: fn => fn },
      'react-dom/client': {},
      'configuration/getApiUrl': { default: () => '' },
      'radix-ui': { Tooltip: {} },
      'react-router-dom': {
        createBrowserRouter: routes => {
          const root = routes[0].children.find(route => route.path === '/');
          app = root.element;
          pages = root.children;
        },
        useLocation: location,
        useSearchParams: () => [new URLSearchParams(location().search)],
        useNavigate: () => router.navigate,
        useParams: () => ({ videoId: location().pathname.split('/')[2] }),
        Link: ({ to, state, children, ...rest }) =>
          jsx('a', { ...rest, children, href: to, onClick: () => router.navigate(to, { state }) }),
      },
      'functions/APIClient': {
        default: async (url, options) => {
          calls.push(JSON.parse(JSON.stringify([url, options])));
          return { status, data };
        },
      },
      'functions/useIsAdmin': { default: () => admin },
      'functions/useCanManageApp': { default: () => admin },
      'stores/UserConfigStore': {
        useUserConfigStore: create(() => ({
          userConfig: { view_style_home: 'grid', page_size: 24 },
        })),
      },
      'new/lib/navigation': { hasAppHistory: () => router.state.historyAction === 'PUSH' },
      'new/lib/usePagedList': { usePagedList: () => ({ items: [video], total: 1 }) },
      'new/lib/buttonSize': { useMobile: () => false, useCoarsePointer: () => false },
      'new/components/Collection': {
        Collection: ({ children }) => children,
        CollectionItem: ({ media, title }) => [media, title],
      },
      'new/components/VideoPlayer': {},
      'new/components/VideoDetails': {},
      'new/components/CollectionToolbar': {},
      'new/components/CollectionFooter': {},
      'new/components/SearchSpotlight': {},
      'new/components/ExtensionIndicator': {},
      'new/components/ActivityIndicator': {},
      'new/components/AudiobookPlayer': {},
      'new/lib/tasks': {},
      ...Object.fromEntries(
        [
          'Start',
          'Films',
          'Channels',
          'Channel',
          'Playlists',
          'Playlist',
          'Search',
          'Activity',
          'Audiobooks',
          'Login',
          'Setup',
          'Settings',
          'NotFound',
          'ErrorPage',
        ].map(name => ['new/pages/' + name, {}]),
      ),
    },
    (source, file) =>
      file.endsWith('/new/main.tsx')
        ? source
            .split('createRoot(document')[0]
            .replace(/^import .*\.css';$/gm, '')
            .replace(
              /applyTheme\(readTheme\(\)\);[\s\S]*?function bootstrap/,
              'async function bootstrap',
            )
            .replace('import.meta.env.DEV', 'false')
        : source.replaceAll('import.meta.env', '({})'),
  );
  get('new/main.tsx');
  get('new/lib/audiobooks.ts').useAudiobooksFeature.setState({ enabled });
  const view = mount(() => app);
  const page = () => matchRoutes(pages, location()).at(-1).route.element;
  const visible = node =>
    typeof node === 'string'
      ? node
      : { ...node, children: node.props.hidden ? [] : node.children.map(visible) };
  const nodes = type => find(visible(view.render()), n => n.type === type);
  const trigger = () => nodes('DialogTrigger').find(n => text(n).trim() === 'Add media');
  const select = label => nodes('NativeSelect').find(n => n.props['aria-label'] === label)?.props;
  const field = label => nodes('Textarea').find(n => n.props['aria-label'] === label)?.props;
  return {
    respond: (code, body) => {
      status = code;
      data = body;
    },
    page,
    router,
    location,
    trigger,
    select,
    field,
    nodes,
    calls,
    get,
    video,
  };
}
const change = (input, value) => input.onChange({ target: { value } });
const submit = form => form.props.onSubmit({ preventDefault() {} });
test('shell opens in place on every section and keeps both drafts across mode and action changes', async () => {
  const { router, trigger, location, select, field, nodes, calls } = shell();
  for (const path of [
    '/',
    '/activity/',
    '/videos/',
    '/series/',
    '/films/',
    '/channel/',
    '/video/abcdefghijk',
    '/audiobooks/',
    '/audiobooks/library/',
    '/audiobooks/podcasts/',
    '/audiobooks/?book=7',
  ]) {
    await router.navigate(path);
    const before = location();
    trigger().props.onClick();
    assert.equal(location(), before);
    assert.equal(nodes('DialogContent').length, 1);
    assert.deepEqual(
      nodes('Textarea').map(n => n.props['aria-label']),
      [path.startsWith('/audiobooks') ? 'YouTube links' : 'Video, channel, or playlist URLs'],
    );
    assert.equal(
      select('Media type').value,
      path.startsWith('/audiobooks') ? 'audiobook' : 'video',
      path,
    );
  }
  const book = 'YouTube links',
    links = 'Video, channel, or playlist URLs';
  change(field(book), 'book link');
  change(select('Media type'), 'video');
  const url = 'https://youtu.be/abcdefghijk';
  change(field(links), 'https://www.youtube.com/playlist?list=PLabc');
  assert.match(text(nodes('DialogContent')[0]), /Add as series/);
  change(field(links), url);
  assert.match(text(nodes('DialogContent')[0]), /Add as film/);
  change(select('Action'), 'channels');
  assert.equal(field('Channel IDs, URLs, or video URLs').value, url);
  change(select('Action'), 'playlists');
  assert.equal(field('Playlist IDs or URLs').value, url);
  change(select('Media type'), 'audiobook');
  assert.equal(field(book).value, 'book link');
  submit(nodes('form')[0]);
  await flush();
  assert.deepEqual(calls[0], [
    '/api/audiobooks/lookup/',
    { method: 'POST', body: { links: 'book link' } },
  ]);
  change(select('Media type'), 'video');
  change(select('Action'), 'video');
  assert.equal(field(links).value, url);
  submit(nodes('form').at(-1));
  await flush();
  assert.deepEqual(calls[1], [
    '/api/download/',
    { method: 'POST', body: { data: [{ youtube_id: url, status: 'pending' }] } },
  ]);
  assert.equal(nodes('DialogContent').length, 0);
  assert.ok(nodes('span').some(n => n.props.role === 'status' && text(n) === 'Queue updated'));
  trigger().props.onClick();
  assert.ok(nodes('span').some(n => n.props.role === 'status' && !text(n)));
  router.dispose();
});
test('shell hides Add media without permission and omits the switch with only video available', () => {
  const viewer = shell({ admin: false });
  assert.equal(viewer.trigger(), undefined);
  viewer.router.dispose();
  const admin = shell({ enabled: false });
  admin.trigger().props.onClick();
  assert.equal(admin.select('Media type'), undefined);
  assert.ok(admin.select('Action'));
  admin.router.dispose();
});
test('Library card and video Back control preserve the filtered tab', async () => {
  const { router, page, location, video } = shell();
  const path = '/videos/?view=grid&query=example';
  await router.navigate(path);
  const view = mount(page);
  const link = find(view.render(), n => n.type === 'a' && n.props['data-video-link'])[0];
  await link.props.onClick();
  assert.equal(location().pathname, '/video/' + video.youtube_id);
  const item = mount(page);
  await find(item.render(), n => n.type === 'Button' && text(n) === 'Back')[0].props.onClick();
  assert.equal(location().pathname + location().search, path);
  router.dispose();
});
test('subscription failures stay in the dialog and success sends the existing requests', async () => {
  const { trigger, select, field, nodes, calls, respond, router } = shell({ enabled: false });
  for (const [kind, label, failure] of [
    ['channel', 'Channel IDs, URLs, or video URLs', 'Could not subscribe'],
    ['playlist', 'Playlist IDs or URLs', 'Could not subscribe to the playlists'],
  ]) {
    trigger().props.onClick();
    change(select('Action'), kind + 's');
    change(field(label), 'example');
    respond(400);
    submit(nodes('form')[0]);
    await flush();
    assert.ok(nodes('p').some(n => n.props.role === 'alert' && text(n).startsWith(failure)));
    respond(200);
    submit(nodes('form')[0]);
    await flush();
    assert.equal(nodes('DialogContent').length, 0);
    assert.deepEqual(calls.at(-1), [
      '/api/' + kind + '/',
      {
        method: 'POST',
        body: { data: [{ [kind + '_id']: 'example', [kind + '_subscribed']: true }] },
      },
    ]);
  }
  router.dispose();
});
test('creating a proposed audiobook opens the new book from Podcasts and posts the original source and details', async () => {
  const { router, location, trigger, respond, calls, nodes, field } = shell();
  await router.navigate('/audiobooks/podcasts/');
  trigger().props.onClick();
  const details = {
    title: 'Book',
    author: 'Author',
    narrator: null,
    series: null,
    volume: null,
    year: null,
    language: null,
    description: '',
  };
  const proposal = {
    source_kind: 'video',
    playlist_id: null,
    youtube_title: 'Book',
    channel_name: 'Author',
    parts: [{ youtube_id: 'abcdefghijk', title: 'Book', duration: 60, available: true }],
    details,
  };
  respond(200, { ...proposal, files: [], folder: 'Book' });
  change(field('YouTube links'), 'https://youtu.be/abcdefghijk');
  submit(nodes('form')[0]);
  await flush();
  respond(200, {
    id: 7,
    title: 'Book',
    status: 'queued',
    part_count: 1,
    cover_url: '',
    parts: [],
    library_folder: 'Book',
  });
  submit(nodes('form').find(n => n.props['aria-label'] === 'Proposed audiobook'));
  await flush();
  assert.deepEqual(calls.at(-1), ['/api/audiobooks/', { method: 'POST', body: proposal }]);
  assert.equal(location().pathname + location().search, '/audiobooks/?book=7');
  assert.equal(nodes('DialogContent').length, 0);
  router.dispose();
});

test('Audio tabs stay visible until confirmed off and mark book parents as current', async () => {
  const { router, get, nodes } = shell();
  const feature = get('new/lib/audiobooks.ts').useAudiobooksFeature;
  const tabs = () => nodes('nav').find(n => n.props['aria-label'] === 'Audio');
  for (const path of ['/audiobooks/', '/audiobooks/library/', '/audiobooks/podcasts/']) {
    await router.navigate(path);
    for (const error of ['', 'Unavailable']) {
      feature.setState({ enabled: undefined, error });
      assert.equal(find(tabs(), n => n.props.href === path)[0].props['aria-current'], 'page');
    }
    feature.setState({ enabled: false });
    assert.equal(tabs(), undefined);
    feature.setState({ enabled: true, error: '' });
    if (!path.includes('podcasts')) {
      await router.navigate(path + '?book=7');
      assert.equal(find(tabs(), n => n.props.href === path)[0].props['aria-current'], 'true');
    }
  }
  router.dispose();
});

test('Audio navigation and Add media stay available until confirmed off', async () => {
  const { router, get, trigger, select, nodes } = shell();
  const feature = get('new/lib/audiobooks.ts').useAudiobooksFeature;
  for (const path of ['/audiobooks/', '/audiobooks/library/', '/audiobooks/podcasts/']) {
    await router.navigate(path);
    const link = () => nodes('a').find(n => text(n).trim() === 'Audio');
    for (const error of ['', 'Unavailable']) {
      feature.setState({ enabled: undefined, error });
      assert.ok(link());
      trigger().props.onClick();
      assert.equal(select('Media type').value, 'audiobook');
      change(select('Media type'), 'video');
      change(select('Action'), 'channels');
      feature.setState({ enabled: true, error: '' });
      assert.equal(select('Media type').value, 'video');
      assert.equal(select('Action').value, 'channels');
    }
    feature.setState({ enabled: false });
    assert.equal(link(), undefined);
    assert.equal(select('Media type'), undefined);
  }
  router.dispose();
});
