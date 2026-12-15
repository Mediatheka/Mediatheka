import { progressLabels } from '../lib/collectionQuery';
import { playlistRow } from './contentRows';
import { BellOff, BellPlus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import NewRoutes from '../routes';
import { assertResponse, errorMessage, isoDate } from '../videoMetadata';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import updatePlaylistSubscription from '../../api/actions/updatePlaylistSubscription';
import useCanManageApp from '../../functions/useCanManageApp';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { Button } from '../ui/button';
import { Collection, CollectionImage, CollectionItem } from './Collection';
import { ContentTable } from './ContentTable';

export function PlaylistList({
  playlists,
  refresh,
  view: override,
}: {
  playlists: PlaylistType[];
  refresh: () => void;
  view?: 'grid' | 'list' | 'table';
}) {
  const preference = useUserConfigStore(state => state.userConfig.view_style_playlist);
  const view = override ?? preference;
  const rows = playlists.map(playlist => (
    <PlaylistListItem
      key={playlist.playlist_id}
      playlist={playlist}
      refresh={refresh}
      view={view}
    />
  ));
  if (view === 'table')
    return (
      <ContentTable
        kind="Playlist"
        actionLabel="subscription status"
        rows={playlists.map(playlist => ({
          ...playlistRow(
            playlist,
            <PlaylistListItem playlist={playlist} view="table" refresh={refresh} />,
          ),
          link: <Link to={NewRoutes.Playlist(playlist.playlist_id)}>{playlist.playlist_name}</Link>,
        }))}
      />
    );
  return <Collection grid={view === 'grid'}>{rows}</Collection>;
}

function PlaylistListItem({
  playlist,
  refresh,
  view,
}: {
  playlist: PlaylistType;
  refresh: () => void;
  view: string;
}) {
  const isAdmin = useCanManageApp();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const subscribed = async (value: boolean) => {
    setPending(true);
    setError('');
    try {
      const response = await updatePlaylistSubscription(playlist.playlist_id, value);
      assertResponse(response);
      refresh();
    } catch (caught) {
      setError(errorMessage(caught, 'Subscription update failed'));
    } finally {
      setPending(false);
    }
  };
  const playlistHref = NewRoutes.Playlist(playlist.playlist_id);
  // Playlists have no action for everyone yet; admin actions sit on the right as on channel cards.
  const action = playlist.playlist_type !== 'custom' && isAdmin && (
    <div className="flex w-full justify-end">
      <Button
        variant="secondary"
        size={view === 'table' ? 'icon-sm' : 'default'}
        title={playlist.playlist_subscribed ? 'Unsubscribe' : 'Subscribe'}
        disabled={pending}
        aria-label={`${playlist.playlist_subscribed ? 'Unsubscribe from' : 'Subscribe to'} ${playlist.playlist_name}`}
        onClick={() => void subscribed(!playlist.playlist_subscribed)}
      >
        {playlist.playlist_subscribed ? (
          <BellOff aria-hidden="true" />
        ) : (
          <BellPlus aria-hidden="true" />
        )}
        {view !== 'table' &&
          (pending ? 'Saving…' : playlist.playlist_subscribed ? 'Unsubscribe' : 'Subscribe')}
      </Button>
    </div>
  );
  if (view === 'table')
    return (
      <div>
        {action}
        {error && (
          <p role="alert" className="whitespace-normal text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  return (
    <CollectionItem
      compact={view !== 'grid'}
      media={
        <Link to={playlistHref} aria-label={`Open ${playlist.playlist_name}`}>
          <CollectionImage
            src={playlist.playlist_thumbnail || '/img/default-playlist-thumb.jpg'}
            compact={view !== 'grid'}
          />
        </Link>
      }
      title={
        <Link to={playlistHref} title={playlist.playlist_name}>
          {playlist.playlist_name}
        </Link>
      }
      metadata={
        <>
          {playlist.progress_status && <span>{progressLabels[playlist.progress_status]} · </span>}
          {playlist.playlist_type !== 'custom' && (
            <Link to={NewRoutes.Channel(playlist.playlist_channel_id)}>
              {playlist.playlist_channel}
            </Link>
          )}
          <span className="inline-flex items-center gap-2">
            {playlist.playlist_type !== 'custom' && playlist.playlist_channel && (
              <span aria-hidden="true">·</span>
            )}
            Last refreshed: {isoDate(playlist.playlist_last_refresh)}
          </span>
        </>
      }
      actions={action}
    >
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}
        </p>
      )}
    </CollectionItem>
  );
}
