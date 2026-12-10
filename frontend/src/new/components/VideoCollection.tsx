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
import humanFileSize from '../../functions/humanFileSize';
import VideoCard from './VideoCard';
import { Collection, CollectionItem } from './Collection';
import { togglePageSelection } from './BulkSelection';
import { errorMessage, assertResponse, isoDate } from '../videoMetadata';
import { duration, videoTypeLabel } from '../lib/videoMetadata';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Skeleton } from '../ui/skeleton';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '../ui/table';

// One icon per playlist move, the same as on the video card.
const playlistIcons = {
  top: <ArrowUpToLine aria-hidden="true" />,
  up: <ArrowUp aria-hidden="true" />,
  down: <ArrowDown aria-hidden="true" />,
  bottom: <ArrowDownToLine aria-hidden="true" />,
  remove: <ListX aria-hidden="true" />,
};

const number = new Intl.NumberFormat();
const plurals = new Intl.PluralRules();
const bitrateNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function bitrate(bits?: number) {
  if (!bits || !Number.isFinite(bits) || bits < 0) return '—';
  return bits >= 1_000_000
    ? `${bitrateNumber.format(bits / 1_000_000)} Mbit/s`
    : `${bitrateNumber.format(bits / 1_000)} kbit/s`;
}

function VideoDate({ value }: { value?: string | number | null }) {
  const date = value == null || value === '' ? undefined : isoDate(value);
  return date && date !== 'Unknown date' ? <time dateTime={date}>{date}</time> : '—';
}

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
  reorder?: boolean;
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
  const columns: { title: string; sortBy?: SortByType }[] = [
    ...(selecting ? [{ title: 'Select' }] : []),
    { title: 'Title' },
    { title: 'Channel' },
    { title: 'Type' },
    { title: 'Published', sortBy: 'published' },
    { title: 'Downloaded', sortBy: 'downloaded' },
    { title: 'Duration', sortBy: 'duration' },
    { title: 'Watched' },
    { title: 'Resolution', sortBy: sort?.by === 'width' ? 'width' : 'height' },
    { title: 'Media size', sortBy: 'mediasize' },
    { title: 'Video codec' },
    { title: 'Video bitrate' },
    { title: 'Audio codec' },
    { title: 'Audio bitrate' },
    ...(isAdmin && reorder && playlistId ? [{ title: 'Playlist order' }] : []),
  ];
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
    const single = plurals.select(ids.length) === 'one';
    setPending(true);
    setError('');
    setMessage('');
    try {
      if (
        !(await confirm({
          title: single ? 'Redownload selected video?' : 'Redownload selected videos?',
          description: single
            ? 'The existing media file will be replaced when the new download completes.'
            : `The existing media files for ${number.format(ids.length)} videos will be replaced when the new downloads complete.`,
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
        <div className="overflow-x-auto rounded-xl border">
          <Table className="w-full text-left text-xs">
            <TableHeader className="bg-muted">
              <TableRow>
                {columns.map(({ title, sortBy }) => {
                  const direction =
                    sort && sort.by === sortBy
                      ? sort.order === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : undefined;
                  return (
                    <TableHead key={title} scope="col" aria-sort={direction}>
                      <span className="inline-flex items-center gap-1">
                        {title}
                        {direction === 'ascending' && <ArrowUp aria-hidden="true" size={14} />}
                        {direction === 'descending' && <ArrowDown aria-hidden="true" size={14} />}
                      </span>
                    </TableHead>
                  );
                })}
              </TableRow>
            </TableHeader>
            <TableBody>
              {videos.map(video => {
                const videoStream = video.streams?.find(stream => stream.type === 'video');
                const audioStream = video.streams?.find(stream => stream.type === 'audio');
                return (
                  <TableRow key={video.youtube_id} className="border-t align-top">
                    {selecting && <TableCell className="p-2">{checkbox(video)}</TableCell>}
                    <TableCell className="min-w-48 max-w-md p-2">
                      <Link
                        className="line-clamp-3 hover:underline"
                        to={NewRoutes.Video(video.youtube_id)}
                      >
                        {video.title}
                      </Link>
                    </TableCell>
                    <TableCell className="min-w-28 p-2">
                      <Link to={NewRoutes.Channel(video.channel.channel_id)}>
                        {video.channel.channel_name}
                      </Link>
                    </TableCell>
                    <TableCell>{videoTypeLabel(video.vid_type) ?? '—'}</TableCell>
                    <TableCell>
                      <VideoDate value={video.published} />
                    </TableCell>
                    <TableCell>
                      <VideoDate value={video.date_downloaded} />
                    </TableCell>
                    <TableCell>{duration(video.player.duration)}</TableCell>
                    <TableCell>{video.player.watched ? 'Watched' : 'Unwatched'}</TableCell>
                    {[
                      `${videoStream?.width || '-'}×${videoStream?.height || '-'}`,
                      humanFileSize(video.media_size),
                      videoStream?.codec || '-',
                      bitrate(videoStream?.bitrate),
                      audioStream?.codec || '-',
                      bitrate(audioStream?.bitrate),
                    ].map((value, index) => (
                      <TableCell key={index} className="whitespace-nowrap p-2">
                        {value}
                      </TableCell>
                    ))}
                    {isAdmin && reorder && playlistId && (
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {(['top', 'up', 'down', 'bottom', 'remove'] as const).map(direction => (
                            <Button
                              key={direction}
                              variant={direction === 'remove' ? 'destructive' : 'secondary'}
                              disabled={pending}
                              onClick={() => void reorderVideo(video, direction)}
                            >
                              {playlistIcons[direction]}
                              {direction === 'remove' ? 'Remove' : `Move ${direction}`}
                            </Button>
                          ))}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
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
