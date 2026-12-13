import { usePageSort, playlistSorts } from '../lib/pageSort';
import { ContentHeading } from '../components/ContentHeading';
import { BellPlus, Plus } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { assertResponse } from '../videoMetadata';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import type { PlaylistType } from '../../api/loader/loadPlaylistById';
import updateBulkPlaylistSubscriptions from '../../api/actions/updateBulkPlaylistSubscriptions';
import createCustomPlaylist from '../../api/actions/createCustomPlaylist';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import useCanManageApp from '../../functions/useCanManageApp';
import { AdminFormDialog } from '../components/AdminFormDialog';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import CollectionToolbar from '../components/CollectionToolbar';
import CollectionFooter from '../components/CollectionFooter';
import { usePagedList } from '../lib/usePagedList';
import { PlaylistList } from '../components/PlaylistList';
import { useTaskStore } from '../lib/tasks';

export default function Playlists({ preview }: { preview?: { limit: number } } = {}) {
  const { userConfig } = useUserConfigStore();
  const isAdmin = useCanManageApp();
  const [searchParams, setSearchParams] = useSearchParams();
  const [manualRevision, setRevision] = useState(0);
  const revision = manualRevision + useTaskStore(state => state.finished);
  const [notice, setNotice] = useState('');
  const refresh = () => setRevision(value => value + 1);
  const category =
    searchParams.get('type') === 'custom'
      ? 'custom'
      : searchParams.get('type') === 'regular'
        ? 'regular'
        : undefined;
  const sorting = usePageSort(playlistSorts);
  const list = usePagedList<PlaylistType>({
    query: JSON.stringify([
      sorting.by,
      sorting.order,
      userConfig.show_subed_only_playlists,
      category,
    ]),
    revision: String(revision),
    failure: 'Could not load playlists',
    load: async page => {
      const response = await loadPlaylistList({
        sorting,
        page,
        subscribed: userConfig.show_subed_only_playlists,
        type: category,
      });
      assertResponse(response);
      if (!Array.isArray(response.data?.data)) throw new Error('Playlist response missing data');
      return { items: response.data.data, pagination: response.data.paginate };
    },
  });

  return (
    <div className="space-y-4">
      {!preview && <title>YouTube Archivar | Playlists</title>}
      <ContentHeading title="Playlists" count={list.total}>
        {isAdmin && (
          <>
            <AdminFormDialog
              trigger="Add playlists"
              icon={BellPlus}
              title="Add playlists"
              description="One YouTube playlist ID or URL per line."
              label="Playlist IDs or URLs"
              placeholder="https://www.youtube.com/playlist?list=…"
              submit="Subscribe"
              pendingSubmit="Subscribing…"
              failure="Could not subscribe to the playlists"
              multiline
              onSubmit={async ids => {
                setNotice('');
                assertResponse(await updateBulkPlaylistSubscriptions(ids, true));
                setNotice('Subscribing in the background.');
                refresh();
              }}
            />
            <AdminFormDialog
              trigger="New playlist"
              icon={Plus}
              title="New playlist"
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
          </>
        )}
      </ContentHeading>
      {notice && <p role="status">{notice}</p>}
      <CollectionToolbar
        pageSort={sorting}
        subscribed="show_subed_only_playlists"
        view="view_style_playlist"
        previewGrid={Boolean(preview)}
      >
        <ToggleGroup
          type="single"
          aria-label="Playlist type"
          value={category ?? 'all'}
          onValueChange={value => {
            if (!value) return;
            setSearchParams(previous => {
              const next = new URLSearchParams(previous);
              next.delete('page');
              if (value === 'all') next.delete('type');
              else next.set('type', value);
              return next;
            });
          }}
        >
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="regular">YouTube</ToggleGroupItem>
          <ToggleGroupItem value="custom">Custom</ToggleGroupItem>
        </ToggleGroup>
      </CollectionToolbar>
      {list.loading && list.items.length === 0 ? (
        <p role="status">Loading playlists…</p>
      ) : list.items.length ? (
        <PlaylistList
          view={preview ? 'grid' : undefined}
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
