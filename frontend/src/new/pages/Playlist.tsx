import { usePageSort, playlistVideoSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import {
  BellOff,
  BellPlus,
  ChevronUp,
  ChevronDown,
  RotateCcw,
  Check,
  Undo2,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useConfirm } from '../components/useConfirm';
import { PlayerText } from '../components/PlayerText';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import NewRoutes from '../routes';
import { currentResult, assertResponse, errorMessage, isoDate } from '../videoMetadata';
import loadPlaylistById from '../../api/loader/loadPlaylistById';
import loadChannelById from '../../api/loader/loadChannelById';
import updateChannelSubscription from '../../api/actions/updateChannelSubscription';
import loadVideoListByFilter, {
  WatchTypesEnum,
  type WatchTypes,
} from '../../api/loader/loadVideoListByPage';
import updatePlaylistSubscription from '../../api/actions/updatePlaylistSubscription';
import deletePlaylist from '../../api/actions/deletePlaylist';
import queueReindex from '../../api/actions/queueReindex';
import updateWatchedState from '../../api/actions/updateWatchedState';
import updatePlaylistSortOrder from '../../api/actions/updatePlaylistSortOrder';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import useCanManageApp from '../../functions/useCanManageApp';
import { Button } from '../ui/button';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import type { VideoType } from '../../pages/Home';
import { NativeSelect } from '../ui/native-select';
import { VideoCollection } from '../components/VideoCollection';
import VideoQueryRedirect from '../components/VideoQueryRedirect';

export default function Playlist({ preview }: { preview?: { limit: number; id: string } } = {}) {
  const { confirm, dialog } = useConfirm();
  const paramsId = useParams().playlistId;
  const playlistId = preview?.id ?? paramsId ?? '';
  const navigate = useNavigate();
  const { userConfig } = useUserConfigStore();
  const isAdmin = useCanManageApp();

  const [playlist, setPlaylist] = useState<Awaited<ReturnType<typeof loadPlaylistById>>['data']>();
  const [revision, setRevision] = useState(0);
  const requestKey = JSON.stringify([playlistId, revision]);
  const sorting = usePageSort(playlistVideoSorts);
  const videoList = usePagedList<VideoType>({
    full: true,
    query: JSON.stringify([
      sorting.by,
      sorting.order,
      playlistId,
      userConfig.hide_watched_playlist,
      userConfig.vid_type_filter,
    ]),
    revision: requestKey,
    failure: 'Could not load playlist videos',
    load: async page => {
      const v = await loadVideoListByFilter({
        playlist: playlistId,
        ...(sorting.by === 'position' ? {} : { playlistSort: sorting.by, order: sorting.order }),
        page,
        watch:
          userConfig.hide_watched_playlist == null
            ? null
            : ((userConfig.hide_watched_playlist
                ? WatchTypesEnum.Watched
                : WatchTypesEnum.Unwatched) as WatchTypes),
        type: userConfig.vid_type_filter ?? undefined,
      });
      assertResponse(v);
      if (!Array.isArray(v.data?.data)) throw new Error('Video response missing data');
      return { items: v.data.data, pagination: v.data.paginate };
    },
  });
  const [channelResult, setChannelResult] = useState<{
    key: string;
    data: Awaited<ReturnType<typeof loadChannelById>>['data'];
  }>();
  const channel =
    playlist?.playlist_id === playlistId
      ? currentResult(channelResult, playlist.playlist_channel_id)?.data
      : undefined;
  const [loadError, setLoadError] = useState<{ key: string; message: string }>();
  const currentLoadError = currentResult(loadError, requestKey);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [deleteChoice, setDeleteChoice] = useState(false);
  const [scheduled, setScheduled] = useState(false);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    let active = true;
    void loadPlaylistById(playlistId)
      .then(async p => {
        assertResponse(p);
        if (!p.data) throw new Error('Playlist response missing data');
        if (active) {
          setPlaylist(p.data);
          setError('');
        }
        if (p.data?.playlist_type !== 'custom') {
          const c = await loadChannelById(p.data?.playlist_channel_id ?? '');
          assertResponse(c);
          if (active) setChannelResult({ key: p.data.playlist_channel_id, data: c.data });
        }
      })
      .catch(caught => {
        if (active)
          setLoadError({
            key: requestKey,
            message: errorMessage(caught, 'Could not load playlist'),
          });
      });
    return () => {
      active = false;
    };
  }, [requestKey, playlistId]);
  const mutate = async (action: () => Promise<{ status: number; error?: { error: string } }>) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      assertResponse(await action());
      refresh();
    } catch (caught) {
      setError(errorMessage(caught, 'Playlist update failed'));
    } finally {
      setPending(false);
    }
  };
  if (currentLoadError && playlist?.playlist_id !== playlistId)
    return (
      <section className="space-y-3">
        <h1 className="text-xl font-semibold">Playlist unavailable</h1>
        <p role="alert">{currentLoadError.message}</p>
        <Button variant="default" onClick={refresh}>
          <RotateCcw aria-hidden="true" />
          Retry
        </Button>
      </section>
    );
  if (!playlist || playlist.playlist_id !== playlistId)
    return <p role="status">Loading playlist…</p>;
  const custom = playlist.playlist_type === 'custom';
  const entries = playlist.playlist_entries ?? [];
  const archived = entries.filter(video => video.downloaded).length;
  const scheduleReindex = async () => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      assertResponse(await queueReindex([playlistId], 'playlist'));
      setScheduled(true);
    } catch (caught) {
      setError(errorMessage(caught, 'Refresh failed'));
    } finally {
      setPending(false);
    }
  };
  const remove = async (allVideos: boolean) => {
    if (pending || !isAdmin) return;
    const target = playlistId;
    const name = playlist.playlist_name;
    setPending(true);
    try {
      if (
        !(await confirm({
          title: 'Delete playlist?',
          description: `Delete ${name}${allVideos ? ' and all downloaded videos' : ' metadata'}?`,
          actionLabel: allVideos ? 'Delete all' : 'Delete metadata',
          variant: 'destructive',
          icon: Trash2,
        }))
      )
        return;
      setError('');
      assertResponse(await deletePlaylist(target, allVideos));
      void navigate(NewRoutes.Playlists);
    } catch (caught) {
      setError(errorMessage(caught, 'Playlist deletion failed'));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="space-y-4">
      {dialog}
      {!preview && <title>{`YouTube Archivar | ${playlist.playlist_name}`}</title>}
      <header className="space-y-2">
        <ContentHeading title={playlist.playlist_name} count={entries.length} />
        <p className="text-sm text-muted-foreground">
          Last refreshed: {isoDate(playlist.playlist_last_refresh)}
        </p>
        {!custom && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
            <Link
              className="font-medium hover:underline"
              to={NewRoutes.Channel(playlist.playlist_channel_id)}
            >
              {channel?.channel_name ?? playlist.playlist_channel}
            </Link>
            {isAdmin && channel && (
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  void mutate(() =>
                    updateChannelSubscription(channel.channel_id, !channel.channel_subscribed),
                  )
                }
              >
                {channel.channel_subscribed ? (
                  <BellOff aria-hidden="true" />
                ) : (
                  <BellPlus aria-hidden="true" />
                )}
                {channel.channel_subscribed ? 'Unsubscribe channel' : 'Subscribe channel'}
              </Button>
            )}
            <span>Playlist {playlist.playlist_subscribed ? 'subscribed' : 'not subscribed'}</span>
            {isAdmin && (
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  void mutate(() =>
                    updatePlaylistSubscription(playlistId, !playlist.playlist_subscribed),
                  )
                }
              >
                {playlist.playlist_subscribed ? (
                  <BellOff aria-hidden="true" />
                ) : (
                  <BellPlus aria-hidden="true" />
                )}
                {playlist.playlist_subscribed ? 'Unsubscribe playlist' : 'Subscribe playlist'}
              </Button>
            )}
            <span>
              YouTube:{' '}
              {playlist.playlist_active ? (
                <a
                  href={`https://www.youtube.com/playlist?list=${encodeURIComponent(playlist.playlist_id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                >
                  Active
                </a>
              ) : (
                'Deactivated'
              )}
            </span>
          </div>
        )}
        {playlist.playlist_description !== null && (
          <section className="space-y-2 rounded-lg border p-3">
            <p
              className={`whitespace-pre-wrap text-sm ${descriptionExpanded ? '' : 'line-clamp-4'}`}
            >
              <PlayerText>{playlist.playlist_description}</PlayerText>
            </p>
            <Button
              variant="secondary"
              aria-expanded={descriptionExpanded}
              onClick={() => setDescriptionExpanded(value => !value)}
            >
              {descriptionExpanded ? (
                <ChevronUp aria-hidden="true" />
              ) : (
                <ChevronDown aria-hidden="true" />
              )}
              {descriptionExpanded ? 'Show less' : 'Show more'}
            </Button>
          </section>
        )}
      </header>
      {currentLoadError && (
        <p role="alert">
          {currentLoadError.message}{' '}
          <Button variant="default" onClick={refresh}>
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}
        </p>
      )}
      <section className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
        <span>
          Archived videos: {archived}/{entries.length}
        </span>
        {archived > 0 && (
          <>
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() =>
                void mutate(() => updateWatchedState({ id: playlistId, is_watched: true }))
              }
            >
              <Check aria-hidden="true" />
              Mark as watched
            </Button>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={async () => {
                if (pending) return;
                if (
                  !(await confirm({
                    title: 'Mark as unwatched?',
                    description: `Marks every video of ${playlist.playlist_name} as unwatched for your account. This deletes which of them you watched, when, and where you stopped in each. Other accounts keep theirs.`,
                    actionLabel: 'Mark as unwatched',
                    variant: 'destructive',
                    icon: Undo2,
                  }))
                )
                  return;
                void mutate(() => updateWatchedState({ id: playlistId, is_watched: false }));
              }}
            >
              <Undo2 aria-hidden="true" />
              Mark as unwatched
            </Button>
          </>
        )}
        {isAdmin && (
          <>
            {scheduled ? (
              <p role="status">Refresh scheduled</p>
            ) : (
              <Button
                variant="secondary"
                disabled={pending || custom}
                onClick={() => void scheduleReindex()}
              >
                <RefreshCw aria-hidden="true" />
                Refresh playlist
              </Button>
            )}
            {!custom && (
              <label className="flex items-center gap-2">
                Sort order{' '}
                <NativeSelect
                  disabled={pending}
                  value={playlist.playlist_sort_order}
                  onChange={e =>
                    void mutate(() =>
                      updatePlaylistSortOrder(playlistId, e.target.value as 'top' | 'bottom'),
                    )
                  }
                >
                  <option value="top">Top</option>
                  <option value="bottom">Bottom</option>
                </NativeSelect>
              </label>
            )}
            {!deleteChoice ? (
              <Button
                variant="destructive"
                disabled={pending}
                onClick={() => setDeleteChoice(true)}
              >
                <Trash2 aria-hidden="true" />
                Delete playlist
              </Button>
            ) : (
              <>
                <span>Delete {playlist.playlist_name}?</span>
                <Button variant="destructive" disabled={pending} onClick={() => void remove(false)}>
                  <Trash2 aria-hidden="true" />
                  Delete metadata
                </Button>
                <Button variant="destructive" disabled={pending} onClick={() => void remove(true)}>
                  <Trash2 aria-hidden="true" />
                  Delete all
                </Button>
                <Button variant="secondary" onClick={() => setDeleteChoice(false)}>
                  <X aria-hidden="true" />
                  Cancel
                </Button>
              </>
            )}
          </>
        )}
      </section>
      <section className="space-y-3">
        <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-medium">
            All playlist entries ({entries.length.toLocaleString()}) · Missing (
            {(entries.length - archived).toLocaleString()})
          </summary>
          <ol className="mt-3 space-y-2">
            {entries.map(entry => (
              <li key={entry.youtube_id} className="flex flex-wrap items-center gap-2">
                <span>{entry.idx.toLocaleString()}.</span>
                {entry.downloaded ? (
                  <Link
                    className="min-w-0 flex-1 hover:underline"
                    to={NewRoutes.Video(entry.youtube_id)}
                  >
                    {entry.title}
                  </Link>
                ) : (
                  <a
                    className="min-w-0 flex-1 hover:underline"
                    href={`https://www.youtube.com/watch?v=${encodeURIComponent(entry.youtube_id)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {entry.title}
                  </a>
                )}
                <span className="text-muted-foreground">
                  {entry.downloaded ? 'Downloaded' : 'Not archived'}
                </span>
              </li>
            ))}
          </ol>
        </details>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Videos ({entries.length})</h2>
        </div>
        {!preview && <VideoQueryRedirect />}
        <CollectionToolbar
          pageSort={sorting}
          scope={{ kind: 'playlistVideos', items: entries }}
          watched="hide_watched_playlist"
          type
          view="view_style_home"
          previewGrid={Boolean(preview)}
        />
        <VideoCollection
          key={JSON.stringify([
            playlistId,
            userConfig.hide_watched_playlist,
            userConfig.vid_type_filter,
          ])}
          view={preview ? 'grid' : undefined}
          videos={preview ? videoList.items.slice(0, preview.limit) : videoList.items}
          refresh={refresh}
          playlistId={playlistId}
          reorder={custom && (sorting.by === 'position' || 'remove-only')}
          loading={videoList.loading && videoList.items.length === 0}
        />
        {playlist && entries.length === 0 && (
          <p>{custom ? 'Add videos from Videos.' : 'No videos in this playlist yet.'}</p>
        )}
        {!preview && <CollectionFooter list={videoList} noun={['video', 'videos']} />}
      </section>
    </div>
  );
}
