import { useContext, useId, useState } from 'react';
import { AlertCircle, Check, Circle, Play } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import type { VideoType } from '../../pages/Home';
import updateWatchedState from '../../api/actions/updateWatchedState';
import updateCustomPlaylist from '../../api/actions/updateCustomPlaylist';
import useCanManageApp from '../../functions/useCanManageApp';
import NewRoutes from '../routes';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Progress } from '../ui/progress';
import { assertResponse, isoDate, progress } from '../videoMetadata';
import { duration, videoTypeLabel } from '../lib/videoMetadata';
import { useConfirm } from './useConfirm';
import { CollectionImage, CollectionItem } from './Collection';
import { CollectionCardFocus } from './collectionLayout';

type CardAction = {
  run: () => Promise<{ status: number; error?: { error: string } }>;
  failure: string;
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
  selection,
}: {
  video: VideoType;
  refresh: () => void;
  compact?: boolean;
  playlistId?: string;
  reorder?: boolean;
  selection?: React.ReactNode;
}) {
  const { confirm, dialog } = useConfirm();
  const isAdmin = useCanManageApp();
  const [, setSearchParams] = useSearchParams();
  const cardFocus = useContext(CollectionCardFocus);
  const tabIndex = cardFocus?.tabIndex;
  const thumbnailId = useId();
  const instructionsId = useId();
  const retryId = useId();
  const [failed, setFailed] = useState<CardAction>();
  const [pending, setPending] = useState(false);
  const hasProgress = video.player.position > 0;
  const typeLabel = video.vid_type === 'videos' ? undefined : videoTypeLabel(video.vid_type);
  const href = NewRoutes.Video(video.youtube_id);
  const playInline: React.MouseEventHandler<HTMLAnchorElement> = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    setSearchParams(
      previous => {
        const next = new URLSearchParams(previous);
        next.set('videoId', video.youtube_id);
        next.delete('t');
        return next;
      },
      { state: { inlinePlayerOpener: { id: thumbnailId, videoId: video.youtube_id, compact } } },
    );
  };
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
      onVideoFocus={cardFocus?.activate}
      media={
        <Link
          id={thumbnailId}
          data-inline-video={video.youtube_id}
          data-compact={compact || undefined}
          to={href}
          tabIndex={tabIndex}
          onClick={playInline}
          aria-label={`Play ${video.title}`}
          aria-describedby={cardFocus ? instructionsId : undefined}
          aria-keyshortcuts={
            cardFocus ? 'ArrowUp ArrowDown ArrowLeft ArrowRight Home End' : undefined
          }
          className="group/play relative block shrink-0 overflow-hidden rounded-sm outline-none after:pointer-events-none after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50 focus-visible:after:ring-inset"
        >
          <div className={video.player.watched ? 'opacity-55' : undefined}>
            <CollectionImage src={video.vid_thumb_url} compact={compact} />
          </div>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 grid place-items-center opacity-0 group-hover/play:opacity-100 group-focus-visible/play:opacity-100"
          >
            <span className="rounded-full bg-background/90 p-1.5 text-foreground">
              <Play className={compact ? 'size-3' : 'size-6'} />
            </span>
          </span>
          <span
            className={`pointer-events-none absolute right-0.5 bottom-1 rounded bg-background/95 px-1 font-medium text-foreground tabular-nums ${compact ? 'text-[10px]' : 'text-xs'}`}
          >
            {duration(video.player.duration)}
          </span>
          {hasProgress && (
            <Progress
              aria-label={`Watch progress for ${video.title}`}
              aria-valuetext={`${duration(video.player.position)} / ${duration(video.player.duration)}`}
              value={progress(video.player.position, video.player.duration)}
              className="pointer-events-none absolute inset-x-0 bottom-0 h-1 rounded-none bg-background/75"
            />
          )}
        </Link>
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
      metadata={
        <>
          <Link
            to={NewRoutes.Channel(video.channel.channel_id)}
            tabIndex={tabIndex}
            className="rounded-sm outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            {video.channel.channel_name}
          </Link>
          {typeLabel && <Badge variant="secondary">{typeLabel}</Badge>}
          <time dateTime={video.published}>{isoDate(video.published)}</time>
        </>
      }
      actions={
        <div className="flex flex-wrap gap-1">
          <Button
            variant={video.player.watched ? 'default' : 'outline'}
            size="sm"
            type="button"
            tabIndex={tabIndex}
            aria-label={`Watched: ${video.title}`}
            aria-pressed={video.player.watched}
            aria-disabled={pending}
            className="aria-disabled:opacity-50"
            onClick={() =>
              void run({
                run: () =>
                  updateWatchedState({ id: video.youtube_id, is_watched: !video.player.watched }),
                failure: video.player.watched
                  ? 'Could not mark the video as unwatched.'
                  : 'Could not mark the video as watched.',
              })
            }
          >
            {video.player.watched ? <Check aria-hidden="true" /> : <Circle aria-hidden="true" />}
            <span>Watched</span>
          </Button>
          {isAdmin &&
            reorder &&
            playlistId &&
            (['top', 'up', 'down', 'bottom', 'remove'] as const).map(action => (
              <Button
                key={action}
                type="button"
                variant={action === 'remove' ? 'destructive' : 'outline'}
                size="sm"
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
                    }))
                  )
                    return;
                  await run({
                    run: () => updateCustomPlaylist(action, playlistId, video.youtube_id),
                    failure: playlistActions[action].failure,
                  });
                }}
              >
                {playlistActions[action].label}
              </Button>
            ))}
        </div>
      }
    >
      {cardFocus && (
        <span id={instructionsId} hidden>
          Use the arrow keys to move between videos. Home and End go to the first and last video.
          Tab moves through this video's actions.
        </span>
      )}
      {dialog}
      {selection}
      {hasProgress && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {duration(video.player.position)} / {duration(video.player.duration)}
        </p>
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
            variant="outline"
            size="sm"
            type="button"
            tabIndex={tabIndex}
            aria-disabled={pending}
            onClick={() => void run(failed)}
          >
            Retry
          </Button>
        </div>
      )}
    </CollectionItem>
  );
}
