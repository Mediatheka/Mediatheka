import { PlayOverlay } from './PlaybackControl';
import { useContext, useId, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  CircleCheck,
  ListX,
  RotateCcw,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import type { VideoType } from '../../pages/Home';
import updateCustomPlaylist from '../../api/actions/updateCustomPlaylist';
import useCanManageApp from '../../functions/useCanManageApp';
import NewRoutes from '../routes';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { CoverTypeBadge, TypeBadge } from './TypeBadge';
import { ProgressPie } from './ProgressPie';
import { assertResponse, progress } from '../videoMetadata';
import { duration, publishedAt, videoTypeLabel } from '../lib/videoMetadata';
import { useConfirm } from './useConfirm';
import { CollectionImage, CollectionItem } from './Collection';
import { CollectionCardFocus } from './collectionLayout';
import { Availability, SourceBadges } from './SourceBadges';

type CardAction = {
  run: () => Promise<{ status: number; error?: { error: string } }>;
  failure: string;
};

// One icon per playlist move, the same as in the table view.
const playlistIcons = {
  top: <ArrowUpToLine aria-hidden="true" />,
  up: <ArrowUp aria-hidden="true" />,
  down: <ArrowDown aria-hidden="true" />,
  bottom: <ArrowDownToLine aria-hidden="true" />,
  remove: <ListX aria-hidden="true" />,
};

const playlistActions = {
  top: { label: 'Move top', failure: 'Could not move the video to the top of the playlist.' },
  up: { label: 'Move up', failure: 'Could not move the video up in the playlist.' },
  down: { label: 'Move down', failure: 'Could not move the video down in the playlist.' },
  bottom: {
    label: 'Move bottom',
    failure: 'Could not move the video to the bottom of the playlist.',
  },
  remove: { label: 'Remove', failure: 'Could not remove the video from the playlist.' },
} as const;

export default function VideoCard({
  video,
  refresh,
  compact = false,
  playlistId,
  reorder = false,
}: {
  video: VideoType;
  refresh: () => void;
  compact?: boolean;
  playlistId?: string;
  reorder?: boolean | 'remove-only';
}) {
  const { confirm, dialog } = useConfirm();
  const isAdmin = useCanManageApp();
  const cardFocus = useContext(CollectionCardFocus);
  const actionSize = cardFocus?.horizontal ? 'sm' : 'default';
  const showPlaylistActions = isAdmin && reorder && playlistId;
  const tabIndex = cardFocus?.tabIndex;
  const thumbnailId = useId();
  const instructionsId = useId();
  const retryId = useId();
  const [failed, setFailed] = useState<CardAction>();
  const [pending, setPending] = useState(false);
  const hasProgress = video.player.position > 0;
  const typeLabel = video.vid_type !== 'videos' ? videoTypeLabel(video.vid_type) : undefined;
  const href = NewRoutes.Video(video.youtube_id);
  const run = async (action: CardAction) => {
    if (pending) return;
    setPending(true);
    try {
      assertResponse(await action.run());
      const focused = document.activeElement?.id;
      if (focused === retryId) document.getElementById(thumbnailId)?.focus({ preventScroll: true });
      setFailed(undefined);
      refresh();
    } catch {
      setFailed(action);
    } finally {
      setPending(false);
    }
  };

  return (
    <CollectionItem
      compact={compact}
      actionsBelow={Boolean(cardFocus?.horizontal && showPlaylistActions)}
      onVideoFocus={cardFocus?.activate}
      media={
        <div className="relative">
          <Link
            id={thumbnailId}
            data-video-link
            to={href}
            tabIndex={tabIndex}
            aria-label={`Play ${video.title}`}
            aria-description={
              [!compact && typeLabel, video.player.watched && 'Watched']
                .filter(Boolean)
                .join(', ') || undefined
            }
            aria-describedby={cardFocus ? instructionsId : undefined}
            aria-keyshortcuts={
              cardFocus ? 'ArrowUp ArrowDown ArrowLeft ArrowRight Home End' : undefined
            }
            className="group/play relative block shrink-0 overflow-hidden rounded-sm outline-none after:pointer-events-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50 focus-visible:after:ring-inset"
          >
            <div className={video.player.watched ? 'opacity-55' : undefined}>
              <CollectionImage src={video.vid_thumb_url} compact={compact} />
            </div>
            {!compact && typeLabel && <CoverTypeBadge type={video.vid_type} />}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 grid place-items-center opacity-0 group-hover/play:opacity-100 group-focus-visible/play:opacity-100"
            >
              <PlayOverlay compact={compact} />
            </span>
            {video.player.watched && (
              <CircleCheck
                role="img"
                aria-label={`Watched: ${video.title}`}
                className={`pointer-events-none absolute bottom-1 rounded-full bg-background/95 text-foreground ${compact ? 'left-0.5 size-3.5' : 'left-1 size-5'}`}
              />
            )}
            <span
              className={`pointer-events-none absolute right-0.5 bottom-1 rounded bg-background/95 px-1 font-medium text-foreground tabular-nums ${compact ? 'text-[10px]' : 'text-xs'}`}
            >
              {duration(video.player.duration)}
            </span>
          </Link>
        </div>
      }
      title={
        <Link
          to={href}
          title={video.title}
          tabIndex={tabIndex}
          className="focus-visible:outline-none"
        >
          {video.title}
        </Link>
      }
      titleBadge={compact && typeLabel && <TypeBadge type={video.vid_type} />}
      metadata={
        <>
          {video.kind === 'film' ? (
            <span className="[overflow-wrap:anywhere]">{video.channel.channel_name}</span>
          ) : (
            <Link
              to={NewRoutes.Owner(video.channel.channel_id, video.kind)}
              tabIndex={tabIndex}
              className="rounded-sm outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
            >
              {video.channel.channel_name}
            </Link>
          )}
          <span className="inline-flex items-center gap-2">
            {video.channel.channel_name && (
              <span aria-hidden="true" className="max-sm:group-data-horizontal/cards:hidden">
                ·
              </span>
            )}
            <time dateTime={video.published}>
              {video.kind === 'film'
                ? video.published?.slice(0, 4) || 'Unknown year'
                : publishedAt(video.published)}
            </time>
          </span>
          <SourceBadges item={video} />
          <Availability item={video} />
        </>
      }
      actions={
        showPlaylistActions && (
          <div className="flex flex-wrap gap-1">
            {(['top', 'up', 'down', 'bottom', 'remove'] as const)
              .filter(action => reorder !== 'remove-only' || action === 'remove')
              .map(action => (
                <Button
                  key={action}
                  size={actionSize}
                  type="button"
                  variant={action === 'remove' ? 'destructive' : 'secondary'}
                  tabIndex={tabIndex}
                  aria-disabled={pending}
                  onClick={async () => {
                    if (pending) return;
                    if (
                      action === 'remove' &&
                      !(await confirm({
                        title: 'Remove video?',
                        description: `Remove ${video.title} from playlist?`,
                        actionLabel: 'Remove',
                        variant: 'destructive',
                        icon: ListX,
                      }))
                    )
                      return;
                    await run({
                      run: () => updateCustomPlaylist(action, playlistId, video.youtube_id),
                      failure: playlistActions[action].failure,
                    });
                  }}
                >
                  {playlistIcons[action]}
                  {playlistActions[action].label}
                </Button>
              ))}
          </div>
        )
      }
    >
      {cardFocus && (
        <span id={instructionsId} hidden>
          Use the arrow keys to move between videos. Home and End go to the first and last video.
          {showPlaylistActions && "Tab moves through this video's actions."}
        </span>
      )}
      {dialog}
      {hasProgress && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          {video.player.duration > 0 && (
            <ProgressPie
              aria-label={`Watch progress for ${video.title}`}
              aria-valuetext={`${duration(video.player.position)} / ${duration(video.player.duration)}`}
              value={progress(video.player.position, video.player.duration)}
            />
          )}
          <span>
            {duration(video.player.position)} / {duration(video.player.duration)}
          </span>
        </div>
      )}
      {pending && (
        <p role="status" className="sr-only">
          Saving…
        </p>
      )}
      {failed && (
        <div className="space-y-1">
          <Alert variant="destructive" className="px-2 py-1">
            <AlertCircle aria-hidden="true" />
            <AlertDescription>{failed.failure} Try again.</AlertDescription>
          </Alert>
          <Button
            id={retryId}
            variant="default"
            type="button"
            tabIndex={tabIndex}
            aria-disabled={pending}
            onClick={() => void run(failed)}
          >
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}
    </CollectionItem>
  );
}
