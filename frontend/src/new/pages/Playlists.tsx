import { useMediaAdded } from '../lib/mediaAdded';
import { useCollection } from '../lib/useCollection';
import { playlistSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { Plus } from 'lucide-react';
import { useState } from 'react';
import { assertResponse } from '../videoMetadata';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import createCustomPlaylist from '../../api/actions/createCustomPlaylist';
import useCanManageApp from '../../functions/useCanManageApp';
import { AdminFormDialog } from '../components/AdminFormDialog';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import { PlaylistList } from '../components/PlaylistList';
import { useTaskStore } from '../lib/tasks';

export default function Playlists({ preview }: { preview?: { limit: number } } = {}) {
  const isAdmin = useCanManageApp();
  const [manualRevision, setRevision] = useState(0);
  const revision = manualRevision + useTaskStore(state => state.finished);
  const [notice, setNotice] = useState('');
  const refresh = () => setRevision(value => value + 1);
  useMediaAdded(kind => kind === 'playlists' && refresh());
  const collection = useCollection(playlistSorts, {
    kind: 'playlists',
    viewKey: 'view_style_playlist',
  });
  const sorting = collection.state;
  const list = usePagedList<PlaylistType>({
    query: collection.key,
    revision: String(revision),
    failure: 'Could not load playlists',
    load: async page => {
      if (sorting.subscribed === 'none') return { items: [] };
      const response = await loadPlaylistList({
        sorting,
        page,
        subscribed: sorting.subscribed,
        status: sorting.status,
        q: sorting.terms,
        progress: true,
        type: sorting.category,
      });
      assertResponse(response);
      if (!Array.isArray(response.data?.data)) throw new Error('Playlist response missing data');
      return { items: response.data.data, pagination: response.data.paginate };
    },
  });

  return (
    <div className="space-y-4">
      {!preview && <title>Mediatheka | Playlists</title>}
      <ContentHeading title="Playlists" count={list.total}>
        {isAdmin && (
          <AdminFormDialog
            trigger="New playlist"
            icon={Plus}
            title="New Playlist"
            description="Create a custom playlist and add videos to it from their pages."
            label="Playlist name"
            submit="Create"
            pendingSubmit="Creating…"
            failure="Could not create the playlist"
            onSubmit={async playlistName => {
              setNotice('');
              assertResponse(await createCustomPlaylist(playlistName));
              setNotice(`Created ${playlistName}.`);
              refresh();
            }}
          />
        )}
      </ContentHeading>
      {notice && <p role="status">{notice}</p>}
      <CollectionToolbar collection={collection} previewGrid={Boolean(preview)} />
      {list.loading && list.items.length === 0 ? (
        <p role="status">Loading playlists…</p>
      ) : list.items.length ? (
        <PlaylistList
          view={preview ? 'grid' : collection.view}
          playlists={preview ? list.items.slice(0, preview.limit) : list.items}
          refresh={refresh}
        />
      ) : (
        !list.error && <p>No playlists found.</p>
      )}
      {list.invalidPage && <p role="alert">Invalid page. Showing the first page.</p>}
      {!preview && <CollectionFooter list={list} noun={['playlist', 'playlists']} />}
    </div>
  );
}
