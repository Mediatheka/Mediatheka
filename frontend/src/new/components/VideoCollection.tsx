import { useConfirm } from './useConfirm';
import { type ReactNode, useState } from 'react';
import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, ListX } from 'lucide-react';
import NewRoutes from '../routes';
import { Link } from 'react-router-dom';
import type { VideoType } from '../../pages/Home';
import type { SortByType, SortOrderType } from '../../api/loader/loadVideoListByPage';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import useCanManageApp from '../../functions/useCanManageApp';
import updateCustomPlaylist from '../../api/actions/updateCustomPlaylist';
import { ContentTable } from './ContentTable';
import { videoRow } from './contentRows';
import updateWatchedState from '../../api/actions/updateWatchedState';
import { Circle, CircleCheck } from 'lucide-react';
import VideoCard from './VideoCard';
import { playlistActions } from './playlistActions';
import { Collection, CollectionItem } from './Collection';
import { errorMessage, assertResponse } from '../videoMetadata';
import { Button } from '../ui/button';
import { useCoarsePointer } from '../lib/buttonSize';
import { Skeleton } from '../ui/skeleton';

// One icon per playlist move, the same as on the video card.
const playlistIcons = {
  top: <ArrowUpToLine aria-hidden="true" />,
  up: <ArrowUp aria-hidden="true" />,
  down: <ArrowDown aria-hidden="true" />,
  bottom: <ArrowDownToLine aria-hidden="true" />,
  remove: <ListX aria-hidden="true" />,
};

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
        <Collection grid={!compact} horizontalOnMobile>
          {Array.from({ length: count }, (_, index) => (
            <CollectionItem
              key={index}
              compact={compact}
              media={
                <Skeleton className={compact ? 'h-10 w-16' : 'aspect-video w-full rounded-none'} />
              }
              title={<Skeleton className="h-4 w-3/4 max-w-48" />}
              metadata={<Skeleton className="h-3 w-24" />}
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
  loading = false,
  empty,
  sort,
  onVideoRefresh,
  toolbar,
}: {
  videos: VideoType[];
  refresh: () => void;
  playlistId?: string;
  reorder?: boolean | 'remove-only';
  view?: string;
  loading?: boolean;
  empty?: ReactNode;
  sort?: { by: SortByType; order: SortOrderType };
  onVideoRefresh?: (video: VideoType) => void;
  toolbar?: ReactNode;
}) {
  const { confirm, dialog } = useConfirm();
  const { userConfig } = useUserConfigStore();
  const isAdmin = useCanManageApp();
  const style = view ?? userConfig.view_style_home;
  const coarse = useCoarsePointer();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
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
          title: 'Remove Video?',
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
      {toolbar}
      {error && (
        <p role="alert" className="text-foreground">
          {error}
        </p>
      )}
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
                size={coarse ? 'icon-lg' : 'icon-sm'}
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
            subtitle:
              video.kind === 'film' ? (
                video.channel.channel_name
              ) : (
                <Link to={NewRoutes.Owner(video.channel.channel_id, video.kind)}>
                  {video.channel.channel_name}
                </Link>
              ),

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
                      aria-label={playlistActions[direction].label}
                      title={playlistActions[direction].label}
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
        <Collection grid={style === 'grid'} horizontalOnMobile>
          {videos.map(video => (
            <VideoCard
              key={video.youtube_id}
              video={video}
              refresh={onVideoRefresh ? () => onVideoRefresh(video) : refresh}
              compact={style !== 'grid'}
              playlistId={playlistId}
              reorder={reorder}
            />
          ))}
        </Collection>
      )}
    </div>
  );
}
