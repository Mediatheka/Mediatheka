import { ListPlus, Trash2, EyeOff, Download } from 'lucide-react';
import { type Confirmation, useConfirm } from './useConfirm';
import { useState } from 'react';
import { isoDate } from '../videoMetadata';
import { videoTypeLabel } from '../lib/videoMetadata';
import { Link } from 'react-router-dom';
import deleteDownloadById from '../../api/actions/deleteDownloadById';
import updateDownloadQueueStatusById from '../../api/actions/updateDownloadQueueStatusById';
import NewRoutes from '../routes';
import { Button } from '../ui/button';
import { CollectionImage, CollectionItem } from './Collection';
import {
  downloadStatusLabel,
  downloadStep,
  taskPercent,
  type DownloadRecord,
} from '../lib/download';
import type { Task } from '../lib/tasks';
import { Badge } from '../ui/badge';
import { CoverTypeBadge, TypeBadge } from './TypeBadge';
import { ProgressPie } from './ProgressPie';
import { Availability, SourceBadges } from './SourceBadges';
import { failureText, sourceOf } from '../lib/sources';

export function DownloadItem({
  download,
  refresh,
  task,
  grid = false,
  runState,
}: {
  download: DownloadRecord;
  task?: Task;
  /** In a download run's list: the row says where the video stands in the run instead of showing its cover. */
  runState?: 'Running' | 'Waiting';
  refresh: () => void;
  grid?: boolean;
}) {
  const { confirm, dialog } = useConfirm();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const ignored = download.status === 'ignore';
  // Untitled rows still need a name for their links, actions and confirmations.
  const name = download.title.trim() || download.youtube_id;
  // A members-only lookup can store a channel without its name.
  const channelName = download.channel_name.trim() || download.channel_id || 'Unknown Channel';
  const source = sourceOf(download);
  const page = source.videoUrl(download);
  const failure = failureText(download.failure_reason);
  const channel =
    download.kind === 'film' ? (
      <Link to={NewRoutes.Films}>{channelName}</Link>
    ) : download.channel_indexed ? (
      <Link to={NewRoutes.Owner(download.channel_id, download.kind)}>{channelName}</Link>
    ) : (
      <span>{channelName}</span>
    );
  const run = async (
    operation: () => Promise<unknown>,
    consent?: Confirmation,
  ): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError('');
    try {
      if (consent && !(await confirm(consent))) return false;
      const result = (await operation()) as { status?: number; error?: { error: string } };
      if (
        result.error ||
        (result.status !== undefined && (result.status < 200 || result.status >= 300))
      )
        throw new Error(result.error?.error ?? `Request failed (${result.status})`);
      refresh();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Update failed');
      return false;
    } finally {
      setPending(false);
    }
  };
  return (
    <CollectionItem
      compact={!grid}
      media={
        runState ? undefined : page ? (
          <a
            className="relative block shrink-0"
            href={page}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${name} on ${source.label}`}
            aria-description={grid ? videoTypeLabel(download.vid_type) : undefined}
          >
            <CollectionImage src={download.vid_thumb_url ?? ''} compact={!grid} />
            {grid && <CoverTypeBadge type={download.vid_type} />}
          </a>
        ) : (
          <span className="relative block shrink-0">
            <CollectionImage src={download.vid_thumb_url ?? ''} compact={!grid} />
            {grid && <CoverTypeBadge type={download.vid_type} />}
          </span>
        )
      }
      metadata={
        <>
          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {!runState && channel}
            {/* The video being downloaded says so once, in its progress line below. */}
            {!task && !runState && <span>{downloadStatusLabel(download)}</span>}
            {download.auto_start && <span>Auto Download</span>}
            <SourceBadges item={download} />
          </div>
        </>
      }
      title={
        // In a run's list the channel and title give way, truncated, so the type and state pills always show.
        <span className="flex min-w-0 items-center gap-2">
          {runState && (
            <span className="min-w-0 max-w-1/2 truncate font-normal text-muted-foreground">
              {channel}
            </span>
          )}
          {page ? (
            <a
              className="min-w-0 truncate font-medium hover:underline"
              title={name}
              href={page}
              target="_blank"
              rel="noopener noreferrer"
            >
              {name}
            </a>
          ) : (
            <span className="min-w-0 truncate font-medium" title={name}>
              {name}
            </span>
          )}
        </span>
      }
      titleBadge={
        !grid && (
          <>
            <TypeBadge type={download.vid_type} />
            {runState && (
              <Badge variant={runState === 'Running' ? 'secondary' : 'outline'}>{runState}</Badge>
            )}
          </>
        )
      }
      actions={
        <div className="flex flex-wrap gap-1">
          {ignored ? (
            <>
              <Button
                size={runState ? 'sm' : 'default'}
                variant="default"
                disabled={pending}
                onClick={() =>
                  void run(() => updateDownloadQueueStatusById(download.youtube_id, 'pending'))
                }
              >
                <ListPlus aria-hidden="true" />
                Add to Queue
                <span className="sr-only">: {name}</span>
              </Button>
              <Button
                size={runState ? 'sm' : 'default'}
                variant="destructive"
                disabled={pending}
                onClick={() => {
                  const id = download.youtube_id;
                  void run(() => deleteDownloadById(id), {
                    title: `Forget ${name}?`,
                    description: `Remove ${id} from ignored downloads.`,
                    actionLabel: 'Forget',
                    variant: 'destructive',
                    icon: Trash2,
                  });
                }}
              >
                <Trash2 aria-hidden="true" />
                Forget
                <span className="sr-only">: {name}</span>
              </Button>
            </>
          ) : (
            <>
              <Button
                size={runState ? 'sm' : 'default'}
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  void run(() => updateDownloadQueueStatusById(download.youtube_id, 'ignore'))
                }
              >
                <EyeOff aria-hidden="true" />
                Ignore
                <span className="sr-only">: {name}</span>
              </Button>
              {!task && (
                <Button
                  size={runState ? 'sm' : 'default'}
                  variant="default"
                  disabled={pending}
                  onClick={() =>
                    void run(() => updateDownloadQueueStatusById(download.youtube_id, 'priority'))
                  }
                >
                  <Download aria-hidden="true" />
                  Download Now
                  <span className="sr-only">: {name}</span>
                </Button>
              )}
            </>
          )}
          {download.message && (
            <Button
              size={runState ? 'sm' : 'default'}
              variant="destructive"
              disabled={pending}
              onClick={() => {
                const id = download.youtube_id;
                void run(() => deleteDownloadById(id), {
                  title: `Delete ${name}?`,
                  description: `Remove ${id} from downloads.`,
                  actionLabel: 'Delete',
                  variant: 'destructive',
                  icon: Trash2,
                });
              }}
            >
              <Trash2 aria-hidden="true" />
              Delete
              <span className="sr-only">: {name}</span>
            </Button>
          )}
        </div>
      }
    >
      {dialog}
      {!runState && (
        <p className="text-xs text-muted-foreground">
          {download.published && `${isoDate(download.published)} · `}
          {download.duration} · {download.youtube_id}
        </p>
      )}
      <Availability item={download} />
      {task && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {task.progress != null && (
            <ProgressPie value={taskPercent(task.progress)} aria-label={name + ' Progress'} />
          )}
          <span>{downloadStep(task.messages)}</span>
        </div>
      )}
      {failure && <p className="text-sm font-medium text-foreground">{failure}</p>}
      {download.message && <p className="text-sm text-foreground">{download.message}</p>}
      {error && (
        <p role="alert" className="text-xs text-foreground">
          {error}
        </p>
      )}
    </CollectionItem>
  );
}
