import { useConfirm } from './useConfirm';
import { type ReactNode, useState } from 'react';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  CheckCheck,
  Eraser,
  HardDriveDownload,
  ListChecks,
  ListX,
} from 'lucide-react';
import NewRoutes from '../routes';
import { Link } from 'react-router-dom';
import type { VideoType } from '../../pages/Home';
import type { SortByType, SortOrderType } from '../../api/loader/loadVideoListByPage';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import useCanManageApp from '../../functions/useCanManageApp';
import updateDownloadQueue from '../../api/actions/updateDownloadQueue';
import updateCustomPlaylist from '../../api/actions/updateCustomPlaylist';
import { ContentTable } from './ContentTable';
import { videoRow } from './contentRows';
import updateWatchedState from '../../api/actions/updateWatchedState';
import { Circle, CircleCheck } from 'lucide-react';
import VideoCard from './VideoCard';
import { Collection, CollectionItem } from './Collection';
import { togglePageSelection } from './BulkSelection';
import { errorMessage, assertResponse } from '../videoMetadata';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Skeleton } from '../ui/skeleton';
import { countOf, plural } from '../lib/plural';

// One icon per playlist move, the same as on the video card.
const playlistIcons = {
  top: <ArrowUpToLine aria-hidden="true" />,
  up: <ArrowUp aria-hidden="true" />,
  down: <ArrowDown aria-hidden="true" />,
  bottom: <ArrowDownToLine aria-hidden="true" />,
  remove: <ListX aria-hidden="true" />,
};

const number = new Intl.NumberFormat();
export function VideoCollectionSkeleton({
  view,
  count,
  label = 'Loading videos…',
}: {
  view: string;
  count: number;
  label?: string;
}) {
  const compact = view !== 'grid';
  return (
    <>
      <p role="status" className="sr-only">
        {label}
      </p>
      <div aria-hidden="true">
        <Collection grid={!compact}>
          {Array.from({ length: count }, (_, index) => (
            <CollectionItem
              key={index}
              compact={compact}
              media={
                <Skeleton className={compact ? 'h-10 w-16' : 'aspect-video w-full rounded-none'} />
              }
              title={<Skeleton className="h-4 w-3/4 max-w-48" />}
              metadata={<Skeleton className="h-3 w-24" />}
              actions={<Skeleton className="mt-2 h-9 w-24" />}
            />
          ))}
        </Collection>
      </div>
    </>
  );
}

export function VideoCollection({
  videos,
  refresh,
  playlistId,
  reorder = false,
  view,
  bulk = true,
  loading = false,
  empty,
  sort,
  onVideoRefresh,
}: {
  videos: VideoType[];
  refresh: () => void;
  playlistId?: string;
  reorder?: boolean | 'remove-only';
  view?: string;
  bulk?: boolean;
  loading?: boolean;
  empty?: ReactNode;
  sort?: { by: SortByType; order: SortOrderType };
  onVideoRefresh?: (video: VideoType) => void;
}) {
  const { confirm, dialog } = useConfirm();
  const { userConfig } = useUserConfigStore();
  const isAdmin = useCanManageApp();
  const style = view ?? userConfig.view_style_home;
  const [selection, setSelection] = useState<string[]>([]);
  const [showSelection, setShowSelection] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const loadedIds = videos.map(video => video.youtube_id);
  const allLoadedSelected = loadedIds.every(id => selection.includes(id));
  const selecting = bulk && isAdmin && showSelection;
  const sortIndex =
    sort &&
    { published: 1, duration: 2, height: 3, width: 3, mediasize: undefined, downloaded: undefined }[
      sort.by
    ];
  const toggleWatched = async (video: VideoType) => {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      assertResponse(
        await updateWatchedState({ id: video.youtube_id, is_watched: !video.player.watched }),
      );
      if (onVideoRefresh) onVideoRefresh(video);
      else refresh();
    } catch (caught) {
      setError(errorMessage(caught, 'Could not update watched status'));
    } finally {
      setPending(false);
    }
  };
  const toggle = (id: string) =>
    setSelection(ids => (ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id]));
  const checkbox = (video: VideoType) =>
    selecting && (
      <label className="flex items-center gap-2 text-xs">
        <Checkbox
          checked={selection.includes(video.youtube_id)}
          onCheckedChange={() => toggle(video.youtube_id)}
          disabled={pending}
          aria-label={`Select ${video.title}`}
        />
        Select
      </label>
    );
  const apply = async () => {
    if (!selecting || pending || !selection.length) return;
    const ids = [...selection];
    const single = plural(ids.length, true, false);
    setPending(true);
    setError('');
    setMessage('');
    try {
      if (
        !(await confirm({
          title: single ? 'Redownload selected video?' : 'Redownload selected videos?',
          description: single
            ? 'The existing media file will be replaced when the new download completes.'
            : `The existing media files for ${countOf(ids.length, 'video', 'videos')} will be replaced when the new downloads complete.`,
          actionLabel: 'Redownload',
          variant: 'destructive',
          icon: HardDriveDownload,
        }))
      )
        return;
      assertResponse(
        await updateDownloadQueue({
          youtubeIdStrings: ids.join('\n'),
          autostart: true,
          force: true,
        }),
      );
      setSelection([]);
      setMessage('Task scheduled.');
      refresh();
    } catch (caught) {
      setError(errorMessage(caught, 'Bulk action failed'));
    } finally {
      setPending(false);
    }
  };
  const reorderVideo = async (
    video: VideoType,
    direction: 'top' | 'up' | 'down' | 'bottom' | 'remove',
  ) => {
    if (!isAdmin || !playlistId || pending) return;
    const targetPlaylist = playlistId;
    const targetVideo = video.youtube_id;
    const title = video.title;
    setPending(true);
    setError('');
    try {
      if (
        direction === 'remove' &&
        !(await confirm({
          title: 'Remove video?',
          description: `Remove ${title} from playlist?`,
          actionLabel: 'Remove',
          variant: 'destructive',
          icon: ListX,
        }))
      )
        return;
      assertResponse(await updateCustomPlaylist(direction, targetPlaylist, targetVideo));
      refresh();
    } catch (caught) {
      setError(errorMessage(caught, 'Could not reorder playlist'));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="space-y-3">
      {dialog}
      {bulk && isAdmin && (
        <fieldset disabled={pending} className="flex flex-wrap items-center gap-2 text-sm">
          <Button
            variant="secondary"
            aria-expanded={showSelection}
            onClick={() => setShowSelection(value => !value)}
          >
            <ListChecks aria-hidden="true" />
            {showSelection ? 'Hide selection' : 'Select videos'}
          </Button>
          {showSelection && (
            <>
              <Button
                variant="secondary"
                disabled={!loadedIds.length}
                onClick={() => setSelection(ids => togglePageSelection(ids, loadedIds))}
              >
                <CheckCheck aria-hidden="true" />
                {allLoadedSelected && loadedIds.length
                  ? `Clear loaded selection (${number.format(loadedIds.length)})`
                  : `Select all loaded (${number.format(loadedIds.length)})`}
              </Button>
              <span role="status">{number.format(selection.length)} selected</span>
              <Button variant="secondary" onClick={() => setSelection([])}>
                <Eraser aria-hidden="true" />
                Clear
              </Button>
              <Button
                variant="destructive"
                disabled={!selection.length}
                onClick={() => void apply()}
              >
                <HardDriveDownload aria-hidden="true" />
                {pending ? 'Scheduling…' : 'Redownload'}
              </Button>
            </>
          )}
        </fieldset>
      )}
      {error && (
        <p role="alert" className="text-foreground">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {loading && !videos.length ? (
        <VideoCollectionSkeleton view={style} count={5} />
      ) : !videos.length ? (
        empty === undefined ? (
          <p>No videos found.</p>
        ) : (
          empty
        )
      ) : style === 'table' ? (
        <ContentTable
          key={JSON.stringify(sort)}
          kind="Video"
          actionLabel="watched status"
          activeSort={
            sort && sortIndex ? { index: sortIndex, desc: sort.order === 'desc' } : undefined
          }
          rows={videos.map(video => ({
            ...videoRow(
              video,
              <Button
                size="icon-sm"
                className="pointer-coarse:size-10"
                variant="secondary"
                disabled={pending}
                title="Watched"
                aria-label={'Watched: ' + video.title}
                aria-pressed={video.player.watched}
                onClick={() => void toggleWatched(video)}
              >
                {video.player.watched ? (
                  <CircleCheck aria-hidden="true" />
                ) : (
                  <Circle aria-hidden="true" />
                )}
              </Button>,
            ),
            link: <Link to={NewRoutes.Video(video.youtube_id)}>{video.title}</Link>,
            subtitle: (
              <Link to={NewRoutes.Channel(video.channel.channel_id)}>
                {video.channel.channel_name}
              </Link>
            ),
            selection: checkbox(video),
            extra: isAdmin && reorder && playlistId && (
              <div className="flex flex-wrap gap-1">
                {(['top', 'up', 'down', 'bottom', 'remove'] as const)
                  .filter(direction => reorder !== 'remove-only' || direction === 'remove')
                  .map(direction => (
                    <Button
                      key={direction}
                      variant={direction === 'remove' ? 'destructive' : 'secondary'}
                      size="icon-sm"
                      disabled={pending}
                      aria-label={direction === 'remove' ? 'Remove' : 'Move ' + direction}
                      title={direction === 'remove' ? 'Remove' : 'Move ' + direction}
                      onClick={() => void reorderVideo(video, direction)}
                    >
                      {playlistIcons[direction]}
                    </Button>
                  ))}
              </div>
            ),
          }))}
        />
      ) : (
        <Collection grid={style === 'grid'}>
          {videos.map(video => (
            <VideoCard
              key={video.youtube_id}
              video={video}
              refresh={onVideoRefresh ? () => onVideoRefresh(video) : refresh}
              compact={style !== 'grid'}
              playlistId={playlistId}
              reorder={reorder}
              selection={checkbox(video)}
            />
          ))}
        </Collection>
      )}
    </div>
  );
}
