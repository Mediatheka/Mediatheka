import { useConfirm } from '../components/useConfirm';
import { useEffect, useState } from 'react';
import { ExternalLinkIcon } from 'lucide-react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import loadChannelById from '../../api/loader/loadChannelById';
import loadChannelNav from '../../api/loader/loadChannelNav';
import loadChannelAggs from '../../api/loader/loadChannelAggs';
import loadVideoListByFilter, { WatchTypesEnum } from '../../api/loader/loadVideoListByPage';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import updateChannelFollow from '../../api/actions/updateChannelFollow';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import applyChannelPreset from '../../api/actions/applyChannelPreset';
import updateChannelOverwrites from '../../api/actions/updateChannelOverwrite';
import deleteChannel from '../../api/actions/deleteChannel';
import queueReindex from '../../api/actions/queueReindex';
import updateWatchedState from '../../api/actions/updateWatchedState';
import useCanManageApp from '../../functions/useCanManageApp';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import type { VideoType } from '../../pages/Home';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import { VideoCollection } from '../components/VideoCollection';
import EmbeddableVideoPlayer from '../components/EmbeddableVideoPlayer';
import { PlaylistList } from '../components/PlaylistList';
import { PlayerText } from '../components/PlayerText';
import { useTaskStore } from '../lib/tasks';
import NewRoutes from '../routes';
import { errorMessage, isoDate } from '../videoMetadata';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import { ChannelConfiguration } from '../components/ChannelConfiguration';
import { ChannelCheckSchedule } from '../components/ChannelCheckSchedule';
import { PresetMenu } from '../components/PresetMenu';

type ChannelResponse = Awaited<ReturnType<typeof loadChannelById>>;
const assertResponse = (r: { status: number; error?: { error: string } }) => {
  if (r.error || r.status < 200 || r.status >= 300)
    throw new Error(r.error?.error ?? `Request failed (${r.status})`);
};
type Channel = NonNullable<ChannelResponse['data']>;

export default function Channel() {
  const { channelId = '' } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const videoId = params.get('videoId');
  const { userConfig } = useUserConfigStore();
  const admin = Boolean(useCanManageApp());
  const lastSegment = location.pathname.split('/').filter(Boolean).at(-1);
  const tab = ['streams', 'shorts', 'podcasts', 'playlist', 'about', 'configuration'].includes(
    lastSegment ?? '',
  )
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
  const [error, setError] = useState('');
  const subscribedPlaylists = userConfig.show_subed_only_playlists;
  const listsTab = tab !== 'about' && tab !== 'configuration';
  const videoList = usePagedList<VideoType>({
    enabled: Boolean(channelId) && listsTab && tab !== 'playlists',
    query: JSON.stringify([
      channelId,
      type,
      userConfig.hide_watched_channel,
      userConfig.sort_by,
      userConfig.sort_order,
    ]),
    revision: JSON.stringify([count, videoId]),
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
  const playlistList = usePagedList<PlaylistType>({
    enabled: Boolean(channelId) && tab === 'playlists',
    query: JSON.stringify([channelId, subscribedPlaylists]),
    revision: String(count),
    failure: 'Could not load channel content',
    load: async page => {
      const r = await loadPlaylistList({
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
                : NewRoutes.Channel(channelId);
  const tabs = [
    'videos',
    ...(nav?.id === channelId && nav.data?.has_streams === true ? ['streams'] : []),
    ...(nav?.id === channelId && nav.data?.has_shorts === true ? ['shorts'] : []),
    ...(nav?.id === channelId && nav.data?.has_podcasts === true ? ['podcasts'] : []),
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

      <Card className="p-3">
        <div className="flex flex-wrap items-center gap-3">
          <img
            className="size-12 rounded-full object-cover"
            src={channel.channel_thumb_url}
            alt=""
          />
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
          {tab !== 'playlists' && (
            <CollectionToolbar watched="hide_watched_channel" sort view="view_style_home" />
          )}
          {tab === 'playlists' && (
            <CollectionToolbar subscribed="show_subed_only_playlists" view="view_style_playlist" />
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
          {tab === 'playlists' ? (
            <>
              {playlistList.loading && playlistList.items.length === 0 ? (
                <p role="status">Loading playlists…</p>
              ) : (
                <PlaylistList playlists={playlistList.items} refresh={refresh} />
              )}
              <CollectionFooter list={playlistList} noun="playlists" />
            </>
          ) : (
            <>
              <VideoCollection
                key={JSON.stringify([channelId, type, userConfig.hide_watched_channel])}
                videos={videoList.items}
                refresh={refresh}
                view={userConfig.view_style_home}
                loading={videoList.loading && videoList.items.length === 0}
              />
              <CollectionFooter list={videoList} noun="videos" />
            </>
          )}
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
              onClick={() => void mutate(() => queueReindex([channel.channel_id], 'channel'))}
            >
              Refresh channel
            </Button>
          </div>
        )}
      </Card>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
