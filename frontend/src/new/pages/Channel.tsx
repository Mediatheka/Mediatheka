import { useConfirm } from '../components/useConfirm';
import { useEffect, useRef, useState } from 'react';
import { ExternalLinkIcon } from 'lucide-react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import loadChannelById from '../../api/loader/loadChannelById';
import loadChannelNav from '../../api/loader/loadChannelNav';
import loadChannelAggs from '../../api/loader/loadChannelAggs';
import loadVideoListByFilter, {
  WatchTypesEnum,
  type VideoTypes,
} from '../../api/loader/loadVideoListByPage';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import applyChannelPreset from '../../api/actions/applyChannelPreset';
import updateChannelOverwrites from '../../api/actions/updateChannelOverwrite';
import updateUserConfig from '../../api/actions/updateUserConfig';
import deleteChannel from '../../api/actions/deleteChannel';
import queueReindex, { ReindexTypeEnum } from '../../api/actions/queueReindex';
import updateWatchedState from '../../api/actions/updateWatchedState';
import useCanManageApp from '../../functions/useCanManageApp';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { NativeSelect } from '../ui/native-select';
import type { VideoType } from '../../pages/Home';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import VideoCollection from '../components/VideoCollection';
import EmbeddableVideoPlayer from '../components/EmbeddableVideoPlayer';
import PlaylistList from '../components/PlaylistList';
import { PlayerText } from '../components/PlayerText';
import { useTaskStore } from '../lib/tasks';
import { requestedPage, nextPage } from '../pagination';
import NewRoutes from '../routes';
import { errorMessage, isoDate } from '../videoMetadata';
import { useFilterBarTempConf } from '../../stores/FilterbarTempConf';
import VideoFilters from '../components/VideoFilters';
import { ChannelConfiguration } from '../components/ChannelConfiguration';
import { ChannelCheckSchedule } from '../components/ChannelCheckSchedule';
import { PresetMenu } from '../components/PresetMenu';

type ChannelResponse = Awaited<ReturnType<typeof loadChannelById>>;
const assertResponse = (r: { status: number; error?: { error: string } }) => {
  if (r.error || r.status < 200 || r.status >= 300)
    throw new Error(r.error?.error ?? `Request failed (${r.status})`);
};
type Channel = NonNullable<ChannelResponse['data']>;
type PageInfo = import('../../components/Pagination').PaginationType;

export default function Channel() {
  const { channelId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const videoId = params.get('videoId');
  const { userConfig, setUserConfig } = useUserConfigStore();
  const { filterHeight } = useFilterBarTempConf();
  const admin = Boolean(useCanManageApp());
  const lastSegment = location.pathname.split('/').filter(Boolean).at(-1);
  const tab = ['streams', 'shorts', 'playlist', 'about', 'configuration'].includes(
    lastSegment ?? '',
  )
    ? lastSegment === 'playlist'
      ? 'playlists'
      : lastSegment
    : 'videos';
  const type = (
    tab === 'streams' ? 'streams' : tab === 'shorts' ? 'shorts' : 'videos'
  ) as VideoTypes;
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
  const [content, setContent] = useState<{
    key: string;
    videos?: VideoType[];
    playlists?: PlaylistType[];
    pagination?: PageInfo;
    error?: string;
  }>();
  const [aggs, setAggs] = useState<{
    id: string;
    data?: Awaited<ReturnType<typeof loadChannelAggs>>['data'];
  }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const page = requestedPage(params.get('page'), userConfig.page_size) ?? 1;
  const subscribedPlaylists = userConfig.show_subed_only_playlists;
  const key = JSON.stringify([
    channelId,
    type,
    userConfig.hide_watched_channel,
    filterHeight,
    page,
    tab,
    tab === 'playlists' ? subscribedPlaylists : undefined,
    count,
    videoId,
    tab === 'playlists' ? userConfig.view_style_playlist : undefined,
    userConfig.sort_by,
    userConfig.sort_order,
  ]);
  const channel = channelResult?.id === channelId ? channelResult.data : undefined;
  const refresh = () => setCount(n => n + 1);
  const previousSubscriptionFilter = useRef(subscribedPlaylists);
  useEffect(() => {
    if (previousSubscriptionFilter.current === subscribedPlaylists) return;
    previousSubscriptionFilter.current = subscribedPlaylists;
    setParams(p => {
      p.delete('page');
      return p;
    });
  }, [subscribedPlaylists, setParams]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      loadChannelById(channelId),
      loadChannelNav(channelId),
      loadChannelAggs(channelId),
    ])
      .then(([c, n, a]) => {
        assertResponse(c);
        assertResponse(n);
        assertResponse(a);
        if (!c.data || !n.data) throw new Error('Channel response missing');
        if (active) {
          setChannelResult({ id: channelId, data: c.data });
          setNav({ id: channelId, data: n.data });
          setAggs({ id: channelId, data: a.data });
        }
      })
      .catch(
        e =>
          active &&
          setChannelResult({
            id: channelId,
            error: errorMessage(e, 'Could not load channel'),
          }),
      );
    return () => {
      active = false;
    };
  }, [channelId, count]);

  useEffect(() => {
    if (!channelId || tab === 'about' || tab === 'configuration') return;
    let active = true;
    const fetchData = async () => {
      try {
        if (tab === 'playlists') {
          const r = await loadPlaylistList({
            channel: channelId,
            page,
            subscribed: subscribedPlaylists,
          });
          assertResponse(r);
          if (!Array.isArray(r.data?.data)) throw new Error('Playlist response missing');
          if (active)
            setContent({ key, playlists: r.data.data ?? [], pagination: r.data.paginate });
        } else {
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
            height: filterHeight,
          });
          assertResponse(r);
          if (!Array.isArray(r.data?.data)) throw new Error('Video or aggregate response missing');
          if (active) {
            setContent({ key, videos: r.data.data ?? [], pagination: r.data.paginate });
          }
        }
      } catch (e) {
        if (active)
          setContent({
            key,
            error: errorMessage(e, 'Could not load channel content'),
          });
      }
    };
    void fetchData();
    return () => {
      active = false;
    };
  }, [
    key,
    channelId,
    tab,
    page,
    type,
    count,
    videoId,
    userConfig.hide_watched_channel,
    userConfig.sort_by,
    userConfig.sort_order,
    subscribedPlaylists,
    userConfig.view_style_playlist,
    userConfig.view_style_channel,
    filterHeight,
  ]);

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
  if (channelResult?.id === channelId && channelResult.error)
    return <p role="alert">{channelResult.error}</p>;
  if (!channel) return <p>Loading channel…</p>;
  const videos = content?.key === key ? (content.videos ?? []) : [];
  const playlists = content?.key === key ? (content.playlists ?? []) : [];
  const pagination = content?.key === key ? content.pagination : undefined;
  const overwrite = async (field: string, value: string | boolean | number | null) =>
    mutate(() => updateChannelOverwrites(channelId, field, value));
  const tabPath = (name: string) =>
    name === 'streams'
      ? NewRoutes.ChannelStream(channelId)
      : name === 'shorts'
        ? NewRoutes.ChannelShorts(channelId)
        : name === 'playlists'
          ? NewRoutes.ChannelPlaylist(channelId)
          : name === 'about'
            ? NewRoutes.ChannelAbout(channelId)
            : name === 'configuration'
              ? NewRoutes.ChannelConfiguration(channelId)
              : NewRoutes.Channel(channelId);
  const tabs = [
    'videos',
    ...(nav?.id === channelId && nav.data?.has_streams === true ? ['streams'] : []),
    ...(nav?.id === channelId && nav.data?.has_shorts === true ? ['shorts'] : []),
    ...(nav?.id === channelId && nav.data?.has_playlists === true ? ['playlists'] : []),
    'about',
    ...(admin ? ['configuration'] : []),
  ];
  return (
    <main className="space-y-4">
      <h1 className="text-xl font-semibold">{channel.channel_name}</h1>
      <img
        className="max-h-64 w-full rounded-lg object-cover"
        src={channel.channel_banner_url || channel.channel_thumb_url}
        alt=""
      />
      <nav aria-label="Channel sections" className="flex flex-wrap gap-2">
        {tabs.map(t => (
          <Button key={t} variant={tab === t ? 'secondary' : 'outline'} asChild>
            <Link aria-current={tab === t ? 'page' : undefined} to={tabPath(t)}>
              {t[0].toUpperCase() + t.slice(1)}
            </Link>
          </Button>
        ))}
        {admin && nav?.data?.has_pending && (
          <Link to={NewRoutes.DownloadsByChannelId(channelId)}>Downloads</Link>
        )}
        {admin && nav?.data?.has_ignored && (
          <Link to={NewRoutes.IgnoredByChannelId(channelId)}>Ignored</Link>
        )}
      </nav>
      {error && <p role="alert">{error}</p>}
      {content?.key === key && content.error && <p role="alert">{content.error}</p>}
      <Card className="p-3">
        <div className="flex flex-wrap items-center gap-3">
          <img
            className="size-12 rounded-full object-cover"
            src={channel.channel_thumb_url}
            alt=""
          />
          <span>{channel.channel_subs.toLocaleString()} subscribers</span>
          <Button
            variant={channel.channel_followed ? 'secondary' : 'default'}
            disabled={pending}
            onClick={() =>
              void mutate(() => updateChannelFollow(channelId, !channel.channel_followed))
            }
          >
            {pending ? 'Saving…' : channel.channel_followed ? 'Unfollow' : 'Follow'}
          </Button>
          <Button variant="outline" asChild>
            <a
              href={`https://www.youtube.com/channel/${channelId}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              YouTube
              <ExternalLinkIcon aria-hidden="true" />
            </a>
          </Button>
          {admin &&
            (channel.channel_subscribed ? (
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() => void mutate(() => updateChannelSubscription(channelId, false))}
              >
                {pending ? 'Saving…' : 'Unsubscribe'}
              </Button>
            ) : (
              <PresetMenu
                label={pending ? 'Saving…' : 'Subscribe'}
                ariaLabel={`Subscribe to ${channel.channel_name}`}
                disabled={pending}
                onSelect={choice =>
                  void mutate(
                    () => updateChannelSubscription(channelId, true, choice),
                    () => {
                      if (choice.preset === 'custom')
                        navigate(NewRoutes.ChannelConfiguration(channelId));
                    },
                  )
                }
              />
            ))}
        </div>
      </Card>
      {tab !== 'about' && tab !== 'configuration' && (
        <>
          {tab !== 'playlists' && <VideoFilters hideWatched="hide_watched_channel" />}
          {tab === 'playlists' && (
            <Card className="flex flex-wrap items-center gap-3 p-3">
              <label>
                Playlist subscription filter
                <NativeSelect
                  value={subscribedPlaylists === null ? '' : String(subscribedPlaylists)}
                  disabled={pending}
                  onChange={e => {
                    const value = e.target.value === '' ? null : e.target.value === 'true';
                    void mutate(
                      () => updateUserConfig({ show_subed_only_playlists: value }),
                      () => {
                        setUserConfig({ ...userConfig, show_subed_only_playlists: value });
                        setParams(previous => {
                          const next = new URLSearchParams(previous);
                          next.delete('page');
                          return next;
                        });
                      },
                    );
                  }}
                >
                  <option value="">All subscription states</option>
                  <option value="true">Subscribed only</option>
                  <option value="false">Unsubscribed only</option>
                </NativeSelect>
              </label>
              <Button
                variant={userConfig.view_style_playlist === 'grid' ? 'secondary' : 'outline'}
                aria-pressed={userConfig.view_style_playlist === 'grid'}
                disabled={pending}
                onClick={() =>
                  void mutate(async () => {
                    const response = await updateUserConfig({ view_style_playlist: 'grid' });
                    assertResponse(response);
                    if (!response.data) throw new Error('Configuration response missing');
                    setUserConfig(response.data);
                    return response;
                  })
                }
              >
                Grid
              </Button>
              <Button
                variant={userConfig.view_style_playlist === 'list' ? 'secondary' : 'outline'}
                aria-pressed={userConfig.view_style_playlist === 'list'}
                disabled={pending}
                onClick={() =>
                  void mutate(async () => {
                    const response = await updateUserConfig({ view_style_playlist: 'list' });
                    assertResponse(response);
                    if (!response.data) throw new Error('Configuration response missing');
                    setUserConfig(response.data);
                    return response;
                  })
                }
              >
                List
              </Button>
            </Card>
          )}
          {tab !== 'playlists' && <EmbeddableVideoPlayer videoId={videoId} />}
          {tab !== 'playlists' && aggs?.id === channelId && aggs.data && (
            <Card className="p-4">
              <p>
                {aggs.data.total_items.value} videos · {aggs.data.total_duration.value_str} playback
                · {new Intl.NumberFormat().format(aggs.data.total_size.value)} bytes
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="default"
                  disabled={pending}
                  onClick={() =>
                    void mutate(() => updateWatchedState({ id: channelId, is_watched: true }))
                  }
                >
                  Mark as watched
                </Button>
                <Button
                  variant="default"
                  disabled={pending}
                  onClick={() =>
                    void mutate(() => updateWatchedState({ id: channelId, is_watched: false }))
                  }
                >
                  Mark as unwatched
                </Button>
              </div>
            </Card>
          )}
          {content?.key === key && !content.error && tab === 'playlists' ? (
            <PlaylistList playlists={playlists} refresh={refresh} />
          ) : null}
          {tab !== 'playlists' && (
            <VideoCollection
              key={JSON.stringify([channelId, type, userConfig.hide_watched_channel, filterHeight])}
              videos={videos}
              refresh={refresh}
              view={userConfig.view_style_home}
              loading={content?.key !== key || Boolean(content?.error)}
            />
          )}
          {content?.key !== key && <p>Loading…</p>}
          <nav aria-label="Pagination" className="flex flex-wrap items-center gap-3">
            <Button
              variant="outline"
              disabled={page <= 1}
              onClick={() =>
                setParams(p => {
                  if (page <= 2) p.delete('page');
                  else p.set('page', String(page - 1));
                  return p;
                })
              }
            >
              Previous
            </Button>
            <span>Page {pagination?.current_page || page || 1}</span>
            <Button
              variant="outline"
              disabled={nextPage(pagination) === undefined}
              onClick={() =>
                setParams(p => {
                  const n = nextPage(pagination);
                  if (n !== undefined) p.set('page', String(n));
                  return p;
                })
              }
            >
              Next
            </Button>
          </nav>
        </>
      )}
      {tab === 'about' && aggs?.id === channelId && aggs.data && (
        <Card className="p-3 text-sm">
          <p>
            {aggs.data.total_items.value.toLocaleString()} videos ·{' '}
            {aggs.data.total_duration.value_str} playback ·{' '}
            {aggs.data.total_size.value.toLocaleString()} bytes
          </p>
        </Card>
      )}
      {tab === 'about' && (
        <About
          key={channelId}
          channel={channel}
          admin={admin}
          pending={pending}
          error={error}
          mutate={mutate}
          navigate={navigate}
        />
      )}
      {tab === 'configuration' && admin && (
        <>
          <ChannelCheckSchedule
            key={`schedule-${channelId}`}
            channelId={channelId}
            revision={count}
          />
          <ChannelConfiguration
            key={channelId}
            channelName={channel.channel_name}
            values={channel.channel_overwrites ?? {}}
            pending={pending}
            error={error}
            overwrite={overwrite}
            applyPreset={choice => mutate(() => applyChannelPreset(channelId, choice))}
          />
        </>
      )}
    </main>
  );
}

function About({
  channel,
  admin,
  pending: operationPending,
  error,
  mutate,
  navigate,
}: {
  channel: Channel;
  admin: boolean;
  pending: boolean;
  error: string;
  mutate: (
    operation: () => Promise<{ status: number; error?: { error: string } }>,
    done?: () => void,
  ) => Promise<boolean>;
  navigate: ReturnType<typeof useNavigate>;
}) {
  const { confirm, dialog } = useConfirm();
  const [confirming, setConfirming] = useState(false);
  const pending = operationPending || confirming;
  const [desc, setDesc] = useState(false);
  return (
    <div className="space-y-4">
      {dialog}
      <Card className="space-y-3 p-4">
        <h2 className="font-semibold">About</h2>
        <p>Last refreshed: {isoDate(channel.channel_last_refresh)}</p>
        <p>
          Channel ID: <code>{channel.channel_id}</code>
        </p>
        <p>
          Youtube:{' '}
          {channel.channel_active ? (
            <a
              href={`https://www.youtube.com/channel/${encodeURIComponent(channel.channel_id)}`}
              target="_blank"
              rel="noreferrer"
            >
              Active
            </a>
          ) : (
            'Deactivated'
          )}
        </p>
        <p className={desc ? '' : 'line-clamp-4'}>
          <PlayerText>{channel.channel_description ?? ''}</PlayerText>
        </p>
        {channel.channel_description && (
          <Button variant="outline" aria-expanded={desc} onClick={() => setDesc(v => !v)}>
            {desc ? 'Show less' : 'Show more'}
          </Button>
        )}
        {channel.channel_tags && channel.channel_tags.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {channel.channel_tags.map(tag => (
              <span key={tag} className="rounded bg-muted px-2 py-1 text-sm">
                {tag}
              </span>
            ))}
          </div>
        )}
        {admin && (
          <div className="flex flex-wrap gap-2">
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
              Delete Channel
            </Button>
            <Button
              variant="default"
              disabled={pending}
              onClick={() =>
                void mutate(() =>
                  queueReindex([channel.channel_id], ReindexTypeEnum.channel as 'channel'),
                )
              }
            >
              Reindex
            </Button>
            <Button
              variant="default"
              disabled={pending}
              onClick={() =>
                void mutate(() =>
                  queueReindex([channel.channel_id], ReindexTypeEnum.channel as 'channel', true),
                )
              }
            >
              Reindex Videos
            </Button>
          </div>
        )}
      </Card>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
