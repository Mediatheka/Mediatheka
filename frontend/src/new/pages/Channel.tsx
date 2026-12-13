import { usePageSort, channelSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { useConfirm } from '../components/useConfirm';
import humanFileSize from '../../functions/humanFileSize';
import { useEffect, useState } from 'react';
import {
  ExternalLinkIcon,
  UserMinus,
  UserPlus,
  BellOff,
  BellPlus,
  Download,
  ChevronUp,
  ChevronDown,
  RefreshCw,
  Trash2,
  Check,
  Undo2,
} from 'lucide-react';
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import loadChannelById from '../../api/loader/loadChannelById';
import loadChannelNav from '../../api/loader/loadChannelNav';
import loadChannelAggs from '../../api/loader/loadChannelAggs';
import loadVideoListByFilter, { WatchTypesEnum } from '../../api/loader/loadVideoListByPage';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import { previewChannelRetention, saveChannelRetention } from '../../api/actions/channelRetention';
import updateChannelOverwrites from '../../api/actions/updateChannelOverwrite';
import deleteChannel from '../../api/actions/deleteChannel';
import queueReindex from '../../api/actions/queueReindex';
import updateWatchedState from '../../api/actions/updateWatchedState';
import useCanManageApp from '../../functions/useCanManageApp';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import type { VideoType } from '../../pages/Home';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import { VideoCollection } from '../components/VideoCollection';
import VideoQueryRedirect from '../components/VideoQueryRedirect';
import { PlaylistList } from '../components/PlaylistList';
import { PlayerText } from '../components/PlayerText';
import { useTaskStore } from '../lib/tasks';
import NewRoutes from '../routes';
import { errorMessage, isoDate } from '../videoMetadata';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import { IgnoredVideos } from '../components/IgnoredVideos';
import { TitleFilter } from '../components/TitleFilter';
import { SettingsGroup, SettingsRow } from '../components/SettingsRows';
import { ChannelConfiguration } from '../components/ChannelConfiguration';
import { ChannelCheckSchedule } from '../components/ChannelCheckSchedule';
import { PresetMenu } from '../components/PresetMenu';
import { countOf } from '../lib/plural';

type ChannelResponse = Awaited<ReturnType<typeof loadChannelById>>;
const assertResponse = (r: { status: number; error?: { error: string } }) => {
  if (r.error || r.status < 200 || r.status >= 300)
    throw new Error(r.error?.error ?? `Request failed (${r.status})`);
};
type Channel = NonNullable<ChannelResponse['data']>;

export default function Channel({ preview }: { preview?: { limit: number; id: string } } = {}) {
  const paramsId = useParams().channelId;
  const channelId = preview?.id ?? paramsId ?? '';
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const videoId = params.get('videoId');
  const { userConfig } = useUserConfigStore();
  const admin = Boolean(useCanManageApp());
  const lastSegment = location.pathname.split('/').filter(Boolean).at(-1);
  const tab = [
    'streams',
    'shorts',
    'podcasts',
    'playlist',
    'about',
    'configuration',
    'filter',
    'ignored',
  ].includes(lastSegment ?? '')
    ? lastSegment === 'playlist'
      ? 'playlists'
      : lastSegment
    : 'videos';
  const type = tab === 'streams' || tab === 'shorts' || tab === 'podcasts' ? tab : 'videos';
  const [manualCount, setCount] = useState(0);
  const count = manualCount + useTaskStore(state => state.finished);
  const [channelResult, setChannelResult] = useState<{
    id: string;
    data?: Channel;
    error?: string;
  }>();
  const [nav, setNav] = useState<{
    id: string;
    data?: Awaited<ReturnType<typeof loadChannelNav>>['data'];
  }>();
  const [aggs, setAggs] = useState<{
    id: string;
    data?: Awaited<ReturnType<typeof loadChannelAggs>>['data'];
  }>();
  const [pending, setPending] = useState(false);
  const { confirm, dialog } = useConfirm();
  const [error, setError] = useState('');
  const subscribedPlaylists = userConfig.show_subed_only_playlists;
  const listsTab = !['about', 'configuration', 'filter', 'ignored'].includes(tab ?? '');
  const videoList = usePagedList<VideoType>({
    full: true,
    enabled: Boolean(channelId) && listsTab && tab !== 'playlists',
    query: JSON.stringify([
      channelId,
      type,
      userConfig.hide_watched_channel,
      userConfig.sort_by,
      userConfig.sort_order,
    ]),
    revision: JSON.stringify([count]),
    failure: 'Could not load channel content',
    load: async page => {
      const r = await loadVideoListByFilter({
        channel: channelId,
        page,
        type,
        watch:
          userConfig.hide_watched_channel === null
            ? null
            : userConfig.hide_watched_channel
              ? (WatchTypesEnum.Watched as 'watched')
              : (WatchTypesEnum.Unwatched as 'unwatched'),
        sort: userConfig.sort_by,
        order: userConfig.sort_order,
      });
      assertResponse(r);
      if (!Array.isArray(r.data?.data)) throw new Error('Video or aggregate response missing');
      return { items: r.data.data, pagination: r.data.paginate };
    },
  });
  const sorting = usePageSort(channelSorts);
  const playlistList = usePagedList<PlaylistType>({
    enabled: Boolean(channelId) && tab === 'playlists',
    query: JSON.stringify([sorting.by, sorting.order, channelId, subscribedPlaylists]),
    revision: String(count),
    failure: 'Could not load channel content',
    load: async page => {
      const r = await loadPlaylistList({
        sorting,
        channel: channelId,
        page,
        subscribed: subscribedPlaylists,
      });
      assertResponse(r);
      if (!Array.isArray(r.data?.data)) throw new Error('Playlist response missing');
      return { items: r.data.data, pagination: r.data.paginate };
    },
  });
  const channel = channelResult?.id === channelId ? channelResult.data : undefined;
  const refresh = () => setCount(n => n + 1);

  useEffect(() => {
    let active = true;
    const failed = (caught: unknown) => ({
      data: undefined,
      status:
        caught &&
        typeof caught === 'object' &&
        'status' in caught &&
        typeof caught.status === 'number'
          ? caught.status
          : 0,
      error: { error: errorMessage(caught, 'Could not load channel') },
    });
    void Promise.all([
      loadChannelById(channelId).catch(failed),
      loadChannelNav(channelId).catch(failed),
      loadChannelAggs(channelId).catch(failed),
    ]).then(([c, n, a]) => {
      if (!active) return;
      const responses = [c, n, a];
      const rejected = responses.find(r => [401, 403, 404, 410].includes(r.status));
      const failure = rejected ?? responses.find(r => r.error || r.status < 200 || r.status >= 300);
      if (failure || !c.data || !n.data) {
        setChannelResult(previous => ({
          id: channelId,
          data: !rejected && previous?.id === channelId ? previous.data : undefined,
          error:
            failure?.error?.error ??
            (failure ? `Request failed (${failure.status})` : 'Channel response missing'),
        }));
        return;
      }
      setChannelResult({ id: channelId, data: c.data });
      setNav({ id: channelId, data: n.data });
      setAggs({ id: channelId, data: a.data });
    });
    return () => {
      active = false;
    };
  }, [channelId, count]);

  const mutate = async (
    operation: () => Promise<{ status: number; error?: { error: string } }>,
    done?: () => void,
  ) => {
    if (pending) return false;
    setPending(true);
    setError('');
    try {
      const r = await operation();
      assertResponse(r);
      done?.();
      refresh();
      return true;
    } catch (e) {
      setError(errorMessage(e, 'Request failed'));
      return false;
    } finally {
      setPending(false);
    }
  };
  const loadError = channelResult?.id === channelId ? channelResult.error : undefined;
  if (!channel) return loadError ? <p role="alert">{loadError}</p> : <p>Loading channel…</p>;
  const overwrite = async (field: string, value: string | boolean | number | null) =>
    mutate(() => updateChannelOverwrites(channelId, field, value));
  const tabPath = (name: string) =>
    name === 'streams'
      ? NewRoutes.ChannelStream(channelId)
      : name === 'shorts'
        ? NewRoutes.ChannelShorts(channelId)
        : name === 'podcasts'
          ? NewRoutes.ChannelPodcasts(channelId)
          : name === 'playlists'
            ? NewRoutes.ChannelPlaylist(channelId)
            : name === 'about'
              ? NewRoutes.ChannelAbout(channelId)
              : name === 'configuration'
                ? NewRoutes.ChannelConfiguration(channelId)
                : name === 'filter'
                  ? NewRoutes.ChannelFilter(channelId)
                  : name === 'ignored'
                    ? NewRoutes.ChannelIgnored(channelId)
                    : NewRoutes.Channel(channelId);
  const loaded = nav?.id === channelId ? nav.data : undefined;
  const tabs = [
    // Types that checks skip for this channel have no tab; the server decides, also for accounts.
    ...(loaded?.videos_on === false ? [] : ['videos']),
    ...(nav?.id === channelId && nav.data?.has_streams === true ? ['streams'] : []),
    ...(nav?.id === channelId && nav.data?.has_shorts === true ? ['shorts'] : []),
    ...(nav?.id === channelId && nav.data?.has_podcasts === true ? ['podcasts'] : []),
    ...(nav?.id === channelId && nav.data?.has_playlists === true ? ['playlists'] : []),
    ...(admin ? ['filter', 'ignored', 'configuration'] : []),
    'about',
  ];
  if (!preview && tab === 'videos' && !videoId && !tabs.includes('videos'))
    return <Navigate to={tabPath(tabs[0])} replace />;
  return (
    <main className="space-y-4">
      {dialog}
      {!preview && <title>{`YouTube Archivar | ${channel.channel_name}`}</title>}
      <header className="space-y-3">
        <img
          className="max-h-64 w-full rounded-lg object-cover"
          src={channel.channel_banner_url || channel.channel_thumb_url}
          alt=""
        />
        <div className="flex flex-wrap items-center gap-3">
          <img
            className="size-12 shrink-0 rounded-full object-cover"
            src={channel.channel_thumb_url}
            alt=""
          />
          <div className="min-w-0 flex-1 basis-48">
            <ContentHeading title={channel.channel_name} />
            {aggs?.id === channelId && aggs.data && (
              <p className="text-sm text-muted-foreground">
                {countOf(aggs.data.total_items.value, 'video', 'videos')} ·{' '}
                {aggs.data.total_duration.value_str} · {humanFileSize(aggs.data.total_size.value)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="default"
              disabled={pending}
              onClick={() =>
                void mutate(() => updateChannelFollow(channelId, !channel.channel_followed))
              }
            >
              {channel.channel_followed ? (
                <UserMinus aria-hidden="true" />
              ) : (
                <UserPlus aria-hidden="true" />
              )}
              {pending ? 'Saving…' : channel.channel_followed ? 'Unfollow' : 'Follow'}
            </Button>
            {admin &&
              (channel.channel_subscribed ? (
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => void mutate(() => updateChannelSubscription(channelId, false))}
                >
                  <BellOff aria-hidden="true" />
                  {pending ? 'Saving…' : 'Unsubscribe'}
                </Button>
              ) : (
                <PresetMenu
                  admin
                  label={pending ? 'Saving…' : 'Subscribe'}
                  icon={BellPlus}
                  ariaLabel={`Subscribe to ${channel.channel_name}`}
                  disabled={pending}
                  onSelect={choice =>
                    void mutate(() => updateChannelSubscription(channelId, true, choice))
                  }
                />
              ))}
            <Button variant="secondary" asChild>
              <a
                href={`https://www.youtube.com/channel/${channelId}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLinkIcon aria-hidden="true" />
                YouTube
              </a>
            </Button>
          </div>
        </div>
      </header>
      <nav
        aria-label="Channel sections"
        className="flex gap-1 overflow-x-auto border-b text-sm font-medium"
      >
        {tabs
          .map(t => ({
            key: t,
            to: tabPath(t),
            label:
              t === 'streams'
                ? 'Live streams'
                : t === 'ignored'
                  ? 'Ignored videos'
                  : t === 'configuration'
                    ? 'Settings'
                    : t[0].toUpperCase() + t.slice(1),
            current: tab === t,
          }))
          .map(item => (
            <Link
              key={item.key}
              to={item.to}
              aria-current={item.current ? 'page' : undefined}
              className="-mb-px flex h-9 shrink-0 items-center border-b-2 border-transparent px-3 whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-[current=page]:border-primary aria-[current=page]:text-foreground pointer-coarse:h-11"
            >
              {item.label}
            </Link>
          ))}
      </nav>
      {loadError && <p role="alert">{loadError}</p>}
      {error && <p role="alert">{error}</p>}
      {tab === 'filter' && admin && loaded?.has_pending && (
        <nav aria-label="Channel download queue" className="flex flex-wrap gap-2">
          <Button asChild variant="secondary">
            <Link to={NewRoutes.ActivityByChannelId(channelId)}>
              <Download aria-hidden="true" />
              Pending downloads
            </Link>
          </Button>
        </nav>
      )}
      {listsTab && (
        <>
          {tab !== 'playlists' && (
            <CollectionToolbar
              scope={{ kind: 'channelVideos', items: videoList.items }}
              watched="hide_watched_channel"
              sort
              view="view_style_home"
              previewGrid={Boolean(preview)}
            >
              {[true, false].map(watched => (
                <Button
                  key={String(watched)}
                  variant={watched ? 'secondary' : 'destructive'}
                  disabled={pending}
                  onClick={async () => {
                    if (pending) return;
                    // Unwatching every video discards which ones were watched, so it asks first.
                    if (
                      !watched &&
                      !(await confirm({
                        title: 'Mark all as unwatched?',
                        description: `Marks every video of ${channel.channel_name} as unwatched for your account. This deletes which of them you watched, when, and where you stopped in each. Other accounts keep theirs.`,
                        actionLabel: 'Mark all as unwatched',
                        variant: 'destructive',
                        icon: Undo2,
                      }))
                    )
                      return;
                    void mutate(() => updateWatchedState({ id: channelId, is_watched: watched }));
                  }}
                >
                  {watched ? <Check aria-hidden="true" /> : <Undo2 aria-hidden="true" />}
                  {watched ? 'Mark all as watched' : 'Mark all as unwatched'}
                </Button>
              ))}
            </CollectionToolbar>
          )}
          {tab === 'playlists' && (
            <CollectionToolbar
              pageSort={sorting}
              scope={{ kind: 'channelPlaylists', items: playlistList.items }}
              subscribed="show_subed_only_playlists"
              view="view_style_playlist"
              previewGrid={Boolean(preview)}
            />
          )}
          {!preview && <VideoQueryRedirect />}
          {tab === 'playlists' ? (
            <>
              {playlistList.loading && playlistList.items.length === 0 ? (
                <p role="status">Loading playlists…</p>
              ) : (
                <PlaylistList playlists={playlistList.items} refresh={refresh} />
              )}
              {!preview && (
                <CollectionFooter list={playlistList} noun={['playlist', 'playlists']} />
              )}
            </>
          ) : (
            <>
              <VideoCollection
                key={JSON.stringify([channelId, type, userConfig.hide_watched_channel])}
                videos={preview ? videoList.items.slice(0, preview.limit) : videoList.items}
                refresh={refresh}
                view={preview ? 'grid' : userConfig.view_style_home}
                loading={videoList.loading && videoList.items.length === 0}
              />
              {!preview && <CollectionFooter list={videoList} noun={['video', 'videos']} />}
            </>
          )}
        </>
      )}
      {tab === 'about' && <About key={channelId} channel={channel} />}
      {tab === 'filter' && admin && (
        <TitleFilter
          key={channelId}
          channelId={channelId}
          stored={channel.channel_overwrites?.auto_ignore_filter ?? ''}
          pending={pending}
          save={pattern => overwrite('auto_ignore_filter', pattern)}
          refresh={refresh}
        />
      )}
      {tab === 'ignored' && admin && (
        <IgnoredVideos key={channelId} channelId={channelId} revision={count} refresh={refresh} />
      )}
      {tab === 'configuration' && admin && (
        <>
          <ChannelConfiguration
            key={channelId}
            values={channel.channel_overwrites ?? {}}
            pending={pending}
            error={error}
            overwrite={overwrite}
            previewRetention={async keepLatest => {
              const r = await previewChannelRetention(channelId, keepLatest);
              assertResponse(r);
              if (!r.data) throw new Error('Retention preview response missing');
              return r.data;
            }}
            saveRetention={async (keepLatest, confirmation) => {
              let saved: Awaited<ReturnType<typeof saveChannelRetention>>['data'];
              const ok = await mutate(async () => {
                const r = await saveChannelRetention(channelId, keepLatest, confirmation);
                saved = r.data;
                return r;
              });
              return ok ? (saved ?? null) : null;
            }}
            checks={
              <ChannelCheckSchedule
                key={`schedule-${channelId}`}
                channelId={channelId}
                revision={count}
              />
            }
            actions={
              <ChannelActions
                channel={channel}
                pending={pending}
                mutate={mutate}
                navigate={navigate}
              />
            }
          />
        </>
      )}
    </main>
  );
}

function About({ channel }: { channel: Channel }) {
  const [desc, setDesc] = useState(false);
  return (
    <div className="space-y-4">
      <Card className="space-y-6 p-4">
        <h2 className="sr-only">About</h2>
        {channel.channel_description && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Description</h3>
            <p className={`max-w-prose text-sm ${desc ? '' : 'line-clamp-4'}`}>
              <PlayerText>{channel.channel_description}</PlayerText>
            </p>
            <Button variant="secondary" aria-expanded={desc} onClick={() => setDesc(v => !v)}>
              {desc ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
              {desc ? 'Show less' : 'Show more'}
            </Button>
          </section>
        )}
        {channel.channel_tags && channel.channel_tags.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Tags</h3>
            <ul className="flex flex-wrap gap-2">
              {channel.channel_tags.map(tag => (
                <li key={tag}>
                  <Badge variant="secondary">{tag}</Badge>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Details</h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
            <dt className="text-muted-foreground">On YouTube</dt>
            <dd>
              {channel.channel_active ? (
                <a
                  className="underline underline-offset-4"
                  href={`https://www.youtube.com/channel/${encodeURIComponent(channel.channel_id)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Active
                </a>
              ) : (
                'Deactivated'
              )}
            </dd>
            <dt className="text-muted-foreground">Channel ID</dt>
            <dd>
              <code className="[overflow-wrap:anywhere]">{channel.channel_id}</code>
            </dd>
            <dt className="text-muted-foreground">Last refreshed</dt>
            <dd>{isoDate(channel.channel_last_refresh)}</dd>
          </dl>
        </section>
      </Card>
    </div>
  );
}

function ChannelActions({
  channel,
  pending: operationPending,
  mutate,
  navigate,
}: {
  channel: Channel;
  pending: boolean;
  mutate: (
    operation: () => Promise<{ status: number; error?: { error: string } }>,
    done?: () => void,
  ) => Promise<boolean>;
  navigate: ReturnType<typeof useNavigate>;
}) {
  const { confirm, dialog } = useConfirm();
  const [confirming, setConfirming] = useState(false);
  const pending = operationPending || confirming;
  return (
    <SettingsGroup title="Channel">
      {dialog}
      <SettingsRow
        label="Refresh channel"
        help="Fetches the name, description, pictures and tags from YouTube again, corrects which archived videos count as videos, Shorts or live streams, and on a subscribed channel looks for playlists that hold archived videos. Settings and videos stay. This also happens by itself on the schedule “Refresh channels and playlists”."
      >
        <Button
          variant="secondary"
          disabled={pending}
          onClick={() => void mutate(() => queueReindex([channel.channel_id], 'channel'))}
        >
          <RefreshCw aria-hidden="true" />
          Refresh channel
        </Button>
      </SettingsRow>
      <SettingsRow
        label="Delete channel"
        help="Removes the channel from this server with all its videos and files, its playlists, and everyone's follows and watch states. This cannot be undone."
      >
        <Button
          variant="destructive"
          disabled={pending}
          onClick={async () => {
            if (pending) return;
            const id = channel.channel_id;
            const name = channel.channel_name;
            setConfirming(true);
            try {
              if (
                await confirm({
                  title: 'Delete channel?',
                  description: `Delete ${name} including all videos?`,
                  actionLabel: 'Delete channel',
                  variant: 'destructive',
                  icon: Trash2,
                })
              )
                await mutate(
                  () => deleteChannel(id),
                  () => navigate(NewRoutes.Channels),
                );
            } finally {
              setConfirming(false);
            }
          }}
        >
          <Trash2 aria-hidden="true" />
          Delete channel
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
