import { useRevealCurrentTab } from '../lib/revealCurrentTab';
import { useCollection } from '../lib/useCollection';
import { videoSorts, channelSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { ResponsiveButton } from '../components/ResponsiveButton';
import { useMobile } from '../lib/buttonSize';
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
import loadVideoListByFilter, { type VideoTypes } from '../../api/loader/loadVideoListByPage';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import { previewChannelRetention, saveChannelRetention } from '../../api/actions/channelRetention';
import updateChannelOverwrites from '../../api/actions/updateChannelOverwrite';
import deleteChannel from '../../api/actions/deleteChannel';
import queueReindex from '../../api/actions/queueReindex';
import useCanManageApp from '../../functions/useCanManageApp';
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
import NewRoutes, { sectionRedirect } from '../routes';
import { errorMessage, isoDate } from '../videoMetadata';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import { IgnoredVideos } from '../components/IgnoredVideos';
import { TitleFilter } from '../components/TitleFilter';
import { SettingsGroup, SettingsRow } from '../components/SettingsRows';
import { ChannelConfiguration, type ChannelReload } from '../components/ChannelConfiguration';
import { ChannelCheckSchedule } from '../components/ChannelCheckSchedule';
import { PresetMenu } from '../components/PresetMenu';
import { countOf } from '../lib/plural';
import {
  channelProfile,
  channelTabs,
  channelVideoTypes,
  episodeGroups,
  sourceOf,
  type ChannelProfile,
} from '../lib/sources';

type ChannelResponse = Awaited<ReturnType<typeof loadChannelById>>;
const assertResponse = (r: { status: number; error?: { error: string } }) => {
  if (r.error || r.status < 200 || r.status >= 300)
    throw new Error(r.error?.error ?? `Request failed (${r.status})`);
};
type Channel = NonNullable<ChannelResponse['data']>;

const episodeSorts = [['season', 'Season and Episode', 'asc'], ...videoSorts] as const;
export default function Channel({
  preview,
  series = false,
}: { series?: boolean; preview?: { limit: number; id: string } } = {}) {
  const paramsId = useParams().channelId;
  const channelId = preview?.id ?? paramsId ?? '';
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const videoId = params.get('videoId');
  const admin = Boolean(useCanManageApp());
  const mobile = useMobile();
  const headerAction = mobile
    ? 'border border-foreground/30 bg-background text-foreground hover:bg-background/70'
    : undefined;
  const lastSegment = location.pathname.split('/').filter(Boolean).at(-1);
  const section = [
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
  const tab = section === 'streams' || section === 'shorts' ? 'videos' : section;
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
  const loaded = nav?.id === channelId ? nav.data : undefined;
  // A channel still loading counts as YouTube's until its source is known.
  const types: VideoTypes[] = channelVideoTypes(
    sourceOf(channelResult?.id === channelId ? channelResult.data : undefined),
    loaded,
  );
  const type =
    section === 'podcasts'
      ? 'podcasts'
      : section === 'streams' || section === 'shorts'
        ? section
        : undefined;
  const [aggs, setAggs] = useState<{
    id: string;
    data?: Awaited<ReturnType<typeof loadChannelAggs>>['data'];
  }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const sorts = series ? episodeSorts : videoSorts;
  const videos = useCollection<'season' | (typeof videoSorts)[number][0]>(sorts, {
    kind: 'videos',
    viewKey: 'view_style_home',
    watched: 'hide_watched_channel',
    types: type === 'podcasts' ? [] : types,
    initialType: type === 'podcasts' ? undefined : type,
    videoSort: !series,
  });
  const playlists = useCollection(channelSorts, {
    kind: 'playlists',
    viewKey: 'view_style_playlist',
  });
  const listsTab = !['about', 'configuration', 'filter', 'ignored'].includes(tab ?? '');
  const videoList = usePagedList<VideoType>({
    full: true,
    enabled:
      Boolean(channelId && loaded) &&
      (tab === 'podcasts' || (tab === 'videos' && types.length > 0)),
    query: JSON.stringify([channelId, tab, types, videos.key]),
    revision: JSON.stringify([count]),
    failure: 'Could not load channel content',
    load: async page => {
      const r = await loadVideoListByFilter({
        channel: channelId,
        page,
        type: type === 'podcasts' ? 'podcasts' : (videos.state.videoType ?? types.join(',')),
        status: videos.state.status,
        q: videos.state.terms,
        sort: videos.state.by,
        order: videos.state.order,
      });
      assertResponse(r);
      if (!Array.isArray(r.data?.data)) throw new Error('Video or aggregate response missing');
      return { items: r.data.data, pagination: r.data.paginate };
    },
  });
  const sorting = playlists.state;
  const playlistList = usePagedList<PlaylistType>({
    enabled: Boolean(channelId) && tab === 'playlists',
    query: JSON.stringify([playlists.key, channelId]),
    revision: String(count),
    failure: 'Could not load channel content',
    load: async page => {
      if (sorting.subscribed === 'none') return { items: [] };
      const r = await loadPlaylistList({
        sorting,
        channel: channelId,
        page,
        subscribed: sorting.subscribed,
        q: sorting.terms,
        type: sorting.category,
        status: sorting.status,
        progress: true,
      });
      assertResponse(r);
      if (!Array.isArray(r.data?.data)) throw new Error('Playlist response missing');
      return { items: r.data.data, pagination: r.data.paginate };
    },
  });
  const channel = channelResult?.id === channelId ? channelResult.data : undefined;
  const currentRef = useRevealCurrentTab(channel ? tab : undefined);
  const refresh = () => setCount(n => n + 1);
  // Every settled reload, also a failed one that keeps the old channel, so settings waiting for one can go on.
  const [reload, setReload] = useState<ChannelReload>({ settled: 0, failed: false });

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
        setReload(previous => ({ settled: previous.settled + 1, failed: true }));
        return;
      }
      setChannelResult({ id: channelId, data: c.data });
      setNav({ id: channelId, data: n.data });
      setAggs({ id: channelId, data: a.data });
      setReload(previous => ({ settled: previous.settled + 1, failed: false }));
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
  const redirect = sectionRedirect(
    channelId,
    channel.kind,
    series,
    location.pathname.replace(/^\/(channel|series)\/[^/]+/, '') + location.search + location.hash,
  );
  if (redirect) return <Navigate to={redirect} replace />;
  const profile = channelProfile(channel);
  const outbound = profile.source.channelUrl(channel);
  const seasons = episodeGroups(profile.source, videoList.items, videos.state, sorts);
  const overwrite = async (field: string, value: string | boolean | number | string[] | null) =>
    mutate(() => updateChannelOverwrites(channelId, field, value));
  const tabPath = (name: string) =>
    series
      ? NewRoutes.Show(channelId) +
        (name === 'videos' ? '' : `/${name === 'playlists' ? 'playlist' : name}/`)
      : name === 'streams'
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
  const tabs = channelTabs(profile, loaded, admin);
  if (!preview && tab === 'videos' && !videoId && !tabs.includes('videos'))
    return <Navigate to={tabPath(tabs[0])} replace />;
  return (
    <div className="space-y-4">
      {!preview && <title>{`Mediatheka | ${channel.channel_name}`}</title>}
      <header className="max-sm:overflow-hidden max-sm:rounded-xl max-sm:bg-muted sm:space-y-3">
        <img
          className="max-h-64 w-full object-cover max-sm:aspect-[7/2] sm:rounded-lg"
          src={channel.channel_banner_url || channel.channel_thumb_url}
          alt=""
        />
        <div className="flex flex-wrap items-center gap-3 max-sm:p-3">
          <img
            className="size-10 shrink-0 rounded-full object-cover sm:size-12"
            src={channel.channel_thumb_url}
            alt=""
          />
          <div className="min-w-0 flex-1 sm:basis-48">
            {mobile ? (
              <h1 className="text-xl font-bold tracking-tight [overflow-wrap:anywhere]">
                {channel.channel_name}
              </h1>
            ) : (
              <ContentHeading title={channel.channel_name} />
            )}
            {aggs?.id === channelId && aggs.data && (
              <p className="text-sm text-muted-foreground">
                {series
                  ? countOf(aggs.data.total_items.value, 'episode', 'episodes')
                  : countOf(aggs.data.total_items.value, 'video', 'videos')}{' '}
                · {aggs.data.total_duration.value_str} · {humanFileSize(aggs.data.total_size.value)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
            <Button
              variant="default"
              className="max-sm:mr-auto"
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
              profile.subscribable &&
              (channel.channel_subscribed ? (
                <ResponsiveButton
                  variant="secondary"
                  className={headerAction}
                  disabled={pending}
                  onClick={() => void mutate(() => updateChannelSubscription(channelId, false))}
                >
                  <BellOff aria-hidden="true" />
                  <span>{pending ? 'Saving…' : 'Unsubscribe'}</span>
                </ResponsiveButton>
              ) : (
                <PresetMenu
                  admin
                  compact={mobile}
                  className={headerAction}
                  label={pending ? 'Saving…' : 'Subscribe'}
                  icon={BellPlus}
                  ariaLabel={`Subscribe to ${channel.channel_name}`}
                  disabled={pending}
                  onSelect={choice =>
                    void mutate(() => updateChannelSubscription(channelId, true, choice))
                  }
                />
              ))}
            {outbound && (
              <ResponsiveButton variant="secondary" className={headerAction} asChild>
                <a href={outbound} target="_blank" rel="noopener noreferrer">
                  <ExternalLinkIcon aria-hidden="true" />
                  <span>{profile.source.label}</span>
                </a>
              </ResponsiveButton>
            )}
          </div>
          {profile.followOnly && (
            <p className="w-full text-sm text-muted-foreground max-sm:px-3 max-sm:pb-3">
              {profile.followOnly}
            </p>
          )}
        </div>
      </header>
      <nav
        aria-label={series ? 'Series Sections' : 'Channel Sections'}
        className="flex gap-1 overflow-x-auto border-b text-sm font-medium"
      >
        {tabs
          .map(t => ({
            key: t,
            to: tabPath(t),
            label:
              t === 'videos' && series
                ? 'Episodes'
                : t === 'ignored'
                  ? 'Ignored Videos'
                  : t === 'configuration'
                    ? 'Settings'
                    : t[0].toUpperCase() + t.slice(1),
            current: tab === t,
          }))
          .map(item => (
            <Link
              key={item.key}
              to={item.to}
              ref={item.current ? currentRef : undefined}
              aria-current={item.current ? 'page' : undefined}
              className="-mb-px flex h-9 shrink-0 items-center border-b-2 border-transparent px-3 whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-[current=page]:border-primary aria-[current=page]:text-foreground"
            >
              {item.label}
            </Link>
          ))}
      </nav>
      {loadError && <p role="alert">{loadError}</p>}
      {error && <p role="alert">{error}</p>}
      {tab === 'filter' && admin && loaded?.has_pending && (
        <nav aria-label="Channel Download Queue" className="flex flex-wrap gap-2">
          <Button asChild variant="secondary">
            <Link to={NewRoutes.ActivityByChannelId(channelId)}>
              <Download aria-hidden="true" />
              Pending Downloads
            </Link>
          </Button>
        </nav>
      )}
      {listsTab && (
        <>
          {tab === 'playlists' && (
            <CollectionToolbar collection={playlists} previewGrid={Boolean(preview)} />
          )}
          {!preview && <VideoQueryRedirect />}
          {tab === 'playlists' ? (
            <>
              {playlistList.loading && playlistList.items.length === 0 ? (
                <p role="status">Loading playlists…</p>
              ) : (
                <PlaylistList
                  view={preview ? 'grid' : playlists.view}
                  playlists={playlistList.items}
                  refresh={refresh}
                />
              )}
              {!preview && (
                <CollectionFooter list={playlistList} noun={['playlist', 'playlists']} />
              )}
            </>
          ) : seasons && !preview ? (
            <>
              <div className="space-y-3">
                <CollectionToolbar collection={videos} searchLabel="Search Episodes" />
                {seasons.map(group => (
                  <section key={String(group.season)} className="space-y-2">
                    <h2 className="text-lg font-semibold">{group.label}</h2>
                    <VideoCollection videos={group.videos} refresh={refresh} view={videos.view} />
                  </section>
                ))}
              </div>
              <CollectionFooter list={videoList} noun={['episode', 'episodes']} />
            </>
          ) : (
            <>
              <VideoCollection
                toolbar={
                  <CollectionToolbar
                    collection={videos}
                    searchLabel={series ? 'Search Episodes' : undefined}
                    previewGrid={Boolean(preview)}
                  />
                }
                key={channelId}
                videos={preview ? videoList.items.slice(0, preview.limit) : videoList.items}
                refresh={refresh}
                view={preview ? 'grid' : videos.view}
                empty={series ? <p>No episodes found.</p> : undefined}
                loading={videoList.loading && videoList.items.length === 0}
              />
              {!preview && (
                <CollectionFooter
                  list={videoList}
                  noun={series ? ['episode', 'episodes'] : ['video', 'videos']}
                />
              )}
            </>
          )}
        </>
      )}
      {tab === 'about' && <About key={channelId} channel={channel} profile={profile} />}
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
            profile={profile}
            values={channel.channel_overwrites ?? {}}
            reload={reload}
            pending={pending}
            error={error}
            overwrite={overwrite}
            previewRetention={async (keepLatest, type) => {
              const r = await previewChannelRetention(channelId, keepLatest, type);
              assertResponse(r);
              if (!r.data) throw new Error('Retention preview response missing');
              return r.data;
            }}
            saveRetention={async (keepLatest, confirmation, type) => {
              setPending(true);
              try {
                const r = await saveChannelRetention(channelId, keepLatest, confirmation, type);
                assertResponse(r);
                if (!r.data) throw new Error('Retention save response missing');
                setError('');
                refresh();
                return r.data;
              } finally {
                setPending(false);
              }
            }}
            checks={
              profile.subscribable && (
                <ChannelCheckSchedule
                  key={`schedule-${channelId}`}
                  channelId={channelId}
                  revision={count}
                />
              )
            }
            actions={
              <ChannelActions
                channel={channel}
                profile={profile}
                pending={pending}
                mutate={mutate}
                navigate={navigate}
              />
            }
          />
        </>
      )}
    </div>
  );
}

function About({ channel, profile }: { channel: Channel; profile: ChannelProfile }) {
  const outbound = profile.source.channelUrl(channel);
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
              {desc ? 'Show Less' : 'Show More'}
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
            <dt className="text-muted-foreground">On {profile.source.label}</dt>
            <dd>
              {channel.channel_active ? (
                outbound ? (
                  <a
                    className="underline underline-offset-4"
                    href={outbound}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Active
                  </a>
                ) : (
                  'Active'
                )
              ) : (
                'Deactivated'
              )}
            </dd>
            <dt className="text-muted-foreground">Channel ID</dt>
            <dd>
              <code className="[overflow-wrap:anywhere]">{channel.channel_id}</code>
            </dd>
            <dt className="text-muted-foreground">Last Refreshed</dt>
            <dd>{isoDate(channel.channel_last_refresh)}</dd>
          </dl>
        </section>
      </Card>
    </div>
  );
}

function ChannelActions({
  channel,
  profile,
  pending: operationPending,
  mutate,
  navigate,
}: {
  channel: Channel;
  profile: ChannelProfile;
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
      <SettingsRow label="Refresh Channel" help={profile.source.refreshHelp}>
        <Button
          variant="secondary"
          disabled={pending}
          onClick={() => void mutate(() => queueReindex([channel.channel_id], 'channel'))}
        >
          <RefreshCw aria-hidden="true" />
          Refresh Channel
        </Button>
      </SettingsRow>
      <SettingsRow
        label="Delete Channel"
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
                  title: 'Delete Channel?',
                  description: `Delete ${name} including all videos?`,
                  actionLabel: 'Delete Channel',
                  variant: 'destructive',
                  icon: Trash2,
                })
              )
                await mutate(
                  () => deleteChannel(id),
                  () => navigate(channel.kind === 'series' ? NewRoutes.Series : NewRoutes.Channels),
                );
            } finally {
              setConfirming(false);
            }
          }}
        >
          <Trash2 aria-hidden="true" />
          Delete Channel
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}
