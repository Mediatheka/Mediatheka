import { StrictMode, useEffect, useState, type ReactElement } from 'react';
import '@fontsource/roboto/400.css';
import '@fontsource/roboto/500.css';
import '@fontsource/roboto/600.css';
import '@fontsource/roboto/700.css';
import {
  Video as VideoIcon,
  ListVideo,
  Activity as ActivityIcon,
  Settings as SettingsIcon,
  Monitor,
  Sun,
  Moon,
  LogOut,
  BookHeadphones,
} from 'lucide-react';
import { Tooltip } from 'radix-ui';
import { createRoot } from 'react-dom/client';
import {
  createBrowserRouter,
  RouterProvider,
  Outlet,
  Navigate,
  Link,
  redirect,
  useLocation,
  type LoaderFunctionArgs,
} from 'react-router-dom';
import useIsAdmin from '../functions/useIsAdmin';
import { AddMedia } from './components/AddMedia';
import loadAuth from '../api/loader/loadAuth';
import loadUserConfig from '../api/loader/loadUserConfig';
import loadUserAccount from '../api/loader/loadUserAccount';
import loadAppsettingsConfig from '../api/loader/loadAppsettingsConfig';
import logOut from '../api/actions/logOut';
import { useAuthStore } from '../stores/AuthDataStore';
import { useUserConfigStore } from '../stores/UserConfigStore';
import { useUserAccountStore } from '../stores/UserAccountStore';
import { useAppSettingsStore } from '../stores/AppSettingsStore';
import useCanManageApp from '../functions/useCanManageApp';
import type { AuthenticationType } from '../pages/Base';
import NewRoutes from './routes';
import { activityRedirect, indexRedirect, loginHref } from './lib/navigation';
import { applyTheme, readTheme } from './lib/theme';
import { chooseTheme, useThemeStore } from './lib/themeStore';
import { applyCustomTheme, restoreCustomTheme } from './lib/customTheme';
import { legacySettingsPath } from './lib/settingsTopics';
import { startTaskPolling } from './lib/tasks';
import { ActivityIndicator } from './components/ActivityIndicator';
import { ExtensionIndicator } from './components/ExtensionIndicator';
import SettingsNav, { SectionNav } from './components/SettingsNav';
import { SearchSpotlight } from './components/SearchSpotlight';
import { Button } from './ui/button';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetTrigger,
} from './ui/sheet';
import { Home } from './Home';
import { Start } from './pages/Start';
import Video from './pages/Video';
import Films from './pages/Films';
import Channels from './pages/Channels';
import Channel from './pages/Channel';
import Playlists from './pages/Playlists';
import Playlist from './pages/Playlist';
import Search from './pages/Search';
import Podcasts from './pages/Podcasts';
import Activity from './pages/Activity';
import Audiobooks from './pages/Audiobooks';
import { AudiobookPlayer } from './components/AudiobookPlayer';
import { loadAudiobooksFeature, useAudiobooksFeature } from './lib/audiobooks';
import Login from './pages/Login';
import Setup from './pages/Setup';
import { needsSetup } from './lib/setup';
import Settings from './pages/Settings';
import NotFound from './pages/NotFound';
import ErrorPage from './pages/ErrorPage';
import './style.css';

applyTheme(readTheme());
restoreCustomTheme();
useAppSettingsStore.subscribe(({ appSettingsConfig }) =>
  applyCustomTheme(appSettingsConfig.application.custom_theme),
);

async function bootstrap({ request }: LoaderFunctionArgs) {
  const authResponse = await loadAuth();
  // A fresh install answers every API request this way until its web setup is done.
  if (needsSetup(authResponse)) return redirect(NewRoutes.Setup);
  if (authResponse.status === 401 || authResponse.status === 403) {
    const url = new URL(request.url);
    return redirect(loginHref(url.pathname + url.search));
  }
  if (!authResponse.ok) throw new Error('Unable to check session.');
  const auth = (await authResponse.json()) as AuthenticationType;
  const [config, account, settings] = await Promise.all([
    loadUserConfig(),
    loadUserAccount(),
    loadAppsettingsConfig(),
  ]);
  for (const response of [config, account, settings]) {
    if (response.status === 403) throw new Response('Access denied', { status: 403 });
    if (response.status < 200 || response.status >= 300 || response.error || !response.data)
      throw new Error('Unable to load account preferences.');
  }
  useAuthStore.getState().setAuth(auth);
  useUserConfigStore.getState().setUserConfig(config.data!);
  useUserAccountStore.getState().setUserAccount(account.data!);
  useAppSettingsStore.getState().setAppSettingsConfig(settings.data!);
  return true;
}

function ThemeRoot() {
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => applyTheme(readTheme());
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return <Outlet />;
}

function HeaderAction({ label, children }: { label: string; children: ReactElement }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild className="focus-visible:ring-foreground">
        {children}
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          sideOffset={6}
          className="z-50 rounded-md border bg-popover px-2 py-1 text-sm text-popover-foreground shadow-md"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

const videoTabs = [
  { label: 'Library', href: NewRoutes.Videos },
  { label: 'Channels', href: NewRoutes.Channels },
  { label: 'Series', href: NewRoutes.Series },
  { label: 'Films', href: NewRoutes.Films },
];
const audioTabs = [
  { label: 'Library', href: NewRoutes.Audio },
  { label: 'Audiobooks', href: NewRoutes.Audiobooks },
  { label: 'Podcasts', href: NewRoutes.Podcasts },
];

function App() {
  const admin = useIsAdmin();
  const canManageApp = useCanManageApp();
  const location = useLocation();
  const [error, setError] = useState('');
  const [loggingOut, setLoggingOut] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const theme = useThemeStore(state => state.theme);
  useEffect(() => (canManageApp ? startTaskPolling() : undefined), [canManageApp]);
  const audiobooks = useAudiobooksFeature(state => state.enabled !== false);
  useEffect(() => {
    // Only an explicit off setting hides Audio. Its pages handle their own load errors.
    loadAudiobooksFeature().catch(() => {});
  }, []);
  const nextTheme = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
  const ThemeIcon = { system: Monitor, light: Sun, dark: Moon }[theme];
  const themeLabel = `Theme: ${theme}. Switch to ${nextTheme}`;
  const path = location.pathname.replace(/\/?$/, '/');
  const audio = path.startsWith(NewRoutes.Audiobooks);
  const bookOpen = audio && new URLSearchParams(location.search).has('book');
  const video = path.startsWith('/video/') || videoTabs.some(tab => path.startsWith(tab.href));
  const links = [
    { label: 'Video', href: NewRoutes.Videos, icon: VideoIcon, active: video },
    ...(audiobooks
      ? [{ label: 'Audio', href: NewRoutes.Audio, icon: BookHeadphones, active: audio }]
      : []),
    { label: 'Playlists', href: NewRoutes.Playlists, icon: ListVideo },
    ...(canManageApp ? [{ label: 'Activity', href: NewRoutes.Activity, icon: ActivityIcon }] : []),
    { label: 'Settings', href: NewRoutes.Settings, icon: SettingsIcon },
  ];
  const navigation = links.map(link => {
    const { label, href, icon: Icon } = link;
    const isActive = 'active' in link ? link.active : path.startsWith(href);
    return (
      <Link
        aria-current={isActive ? (path === href && !bookOpen ? 'page' : 'true') : undefined}
        key={href}
        to={href}
        onClick={() => setMenuOpen(false)}
        className={`inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring ${isActive ? 'bg-secondary text-secondary-foreground' : 'hover:bg-accent hover:text-accent-foreground'}`}
      >
        <Icon className="size-4" aria-hidden="true" />
        {label}
      </Link>
    );
  });
  async function logout() {
    setLoggingOut(true);
    setError('');
    try {
      const response = await logOut();
      if (response.status < 200 || response.status >= 300 || response.error)
        throw new Error('Sign-out failed.');
      // Federated accounts also end the provider session.
      const url = response.data?.logout_url;
      window.location.assign(url?.startsWith('https://') ? url : NewRoutes.Login);
    } catch {
      setError('Sign-out failed. Try again.');
      setLoggingOut(false);
    }
  }
  return (
    <>
      <a className="sr-only focus:not-sr-only focus:block focus:p-2" href="#main">
        Skip to content
      </a>
      <header className="border-b">
        <div className="mx-auto flex max-w-screen-2xl flex-wrap items-center gap-2 px-4 py-2">
          <Link
            to={NewRoutes.Home}
            className="mr-2 inline-flex items-center gap-2 font-semibold tracking-tight"
          >
            <img src="/favicon/logo.svg" alt="" width="28" height="28" />
            <span className="sr-only sm:not-sr-only">Mediatheka</span>
          </Link>
          <nav aria-label="Main" className="hidden items-center gap-1 xl:flex">
            {navigation}
          </nav>
          <div className="xl:hidden">
            <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
              <SheetTrigger asChild>
                <Button variant="outline">Menu</Button>
              </SheetTrigger>
              <SheetContent side="left">
                <SheetHeader>
                  <SheetTitle>Mediatheka</SheetTitle>
                  <SheetDescription>Browse your archive.</SheetDescription>
                </SheetHeader>
                <nav
                  aria-label="Mobile"
                  className="flex flex-col items-stretch gap-1 overflow-y-auto p-4"
                >
                  {navigation}
                </nav>
              </SheetContent>
            </Sheet>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {(canManageApp || admin) && (
              <AddMedia
                key={path}
                audio={audio}
                video={Boolean(canManageApp)}
                books={Boolean(admin && audiobooks)}
              />
            )}
            <SearchSpotlight />
            {canManageApp && <ActivityIndicator />}
            {/* Unmounting removes the extension's meta element as soon as sign-out starts. */}
            {!loggingOut && <ExtensionIndicator />}
            <Tooltip.Provider>
              <HeaderAction label={themeLabel}>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={themeLabel}
                  onClick={() => chooseTheme(nextTheme)}
                >
                  <ThemeIcon aria-hidden="true" />
                </Button>
              </HeaderAction>
              <HeaderAction label="Sign out">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Sign out"
                  disabled={loggingOut}
                  onClick={logout}
                >
                  <LogOut aria-hidden="true" />
                </Button>
              </HeaderAction>
            </Tooltip.Provider>
          </div>
        </div>
      </header>
      {location.pathname.startsWith(NewRoutes.Settings) && <SettingsNav />}
      {videoTabs.some(tab => path === tab.href) && <SectionNav label="Video" links={videoTabs} />}
      {audio && audiobooks && <SectionNav detail={bookOpen} label="Audio" links={audioTabs} />}
      <main id="main" className="mx-auto max-w-screen-2xl space-y-4 p-4">
        {error && <p role="alert">{error}</p>}
        {audio && !audiobooks ? <Audiobooks /> : <Outlet />}
      </main>
      <AudiobookPlayer />
    </>
  );
}

const router = createBrowserRouter([
  {
    element: <ThemeRoot />,
    errorElement: <ErrorPage />,
    hydrateFallbackElement: (
      <p role="status" className="p-6">
        Loading Mediatheka…
      </p>
    ),
    children: [
      { path: NewRoutes.Login, element: <Login /> },
      { path: NewRoutes.Setup, element: <Setup /> },
      {
        path: '/',
        loader: bootstrap,
        element: <App />,
        errorElement: <ErrorPage />,
        children: [
          {
            index: true,
            // "/" was the Videos page: its old links (?videoId=, ?page=, filters) keep going there.
            loader: ({ request }) => indexRedirect(request.url),
            element: <Start />,
          },
          ...(import.meta.env.DEV
            ? [
                { path: 'dummy', lazy: () => import('./pages/Dummy') },
                { path: 'dummy/control-bar', lazy: () => import('./pages/DummyControlBar') },
                { path: 'dummy/headers', lazy: () => import('./pages/DummyHeaders') },
                { path: 'dummy/audiobooks', lazy: () => import('./pages/DummyAudiobooks') },
                {
                  path: 'dummy/audiobooks/prototype',
                  lazy: () => import('./pages/DummyAudiobookPrototype'),
                },
              ]
            : []),
          { path: 'videos', element: <Home /> },
          { path: 'video/:videoId', element: <Video /> },
          { path: 'films', element: <Films /> },
          { path: 'series', element: <Channels key="series" series /> },
          { path: 'series/:channelId/:tab?', element: <Channel series /> },
          { path: 'channel', element: <Channels /> },
          { path: 'channel/:channelId', element: <Channel /> },
          { path: 'channel/:channelId/streams', element: <Channel /> },
          { path: 'channel/:channelId/shorts', element: <Channel /> },
          { path: 'channel/:channelId/podcasts', element: <Channel /> },
          { path: 'channel/:channelId/playlist', element: <Channel /> },
          { path: 'channel/:channelId/about', element: <Channel /> },
          { path: 'channel/:channelId/configuration', element: <Channel /> },
          { path: 'channel/:channelId/filter', element: <Channel /> },
          { path: 'channel/:channelId/ignored', element: <Channel /> },
          { path: 'playlist', element: <Playlists /> },
          { path: 'playlist/:playlistId', element: <Playlist /> },
          { path: 'search', element: <Search /> },
          { path: 'activity', element: <Activity /> },
          { path: 'audiobooks/library', element: <Audiobooks /> },
          {
            path: 'audiobooks/podcasts',
            element: <Podcasts />,
          },
          { path: 'audiobooks', element: <Audiobooks /> },
          ...['downloads', 'settings/tasks'].map(path => ({
            path,
            loader: ({ request }: LoaderFunctionArgs) => redirect(activityRedirect(request.url)),
          })),
          // The former Dashboard lives on as Settings → System information.
          { path: 'dashboard', element: <Navigate to={NewRoutes.SettingsTopic('info')} replace /> },
          { path: 'settings', element: <Settings /> },
          { path: 'settings/:topic', element: <Settings /> },
          ...['user', 'application', 'scheduling', 'actions', 'subscriptions', 'library'].map(
            section => ({
              path: `settings/${section}`,
              loader: () => redirect(legacySettingsPath(section)!),
            }),
          ),
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
]);
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
