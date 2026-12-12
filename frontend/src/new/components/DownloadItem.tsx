import { ListPlus, Trash2, EyeOff, Download } from 'lucide-react';
import { type Confirmation, useConfirm } from './useConfirm';
import { useState } from 'react';
import { isoDate } from '../videoMetadata';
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
import { TypeBadge } from './TypeBadge';
import { Progress } from '../ui/progress';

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
  const channelName = download.channel_name.trim() || download.channel_id || 'Unknown channel';
  const channel = download.channel_indexed ? (
    <Link to={NewRoutes.Channel(download.channel_id)}>{channelName}</Link>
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
        runState ? undefined : (
          <a
            className="shrink-0"
            href={`https://www.youtube.com/watch?v=${encodeURIComponent(download.youtube_id)}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${name} on YouTube`}
          >
            <CollectionImage src={download.vid_thumb_url ?? ''} compact={!grid} />
          </a>
        )
      }
      top={
        runState &&
        task && <Progress value={taskPercent(task.progress)} aria-label={`${name} progress`} />
      }
      metadata={
        <>
          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {!runState && channel}
            {/* The video being downloaded says so once, in its progress line below. */}
            {!task && !runState && <span>{downloadStatusLabel(download)}</span>}
            {!runState && <TypeBadge type={download.vid_type} />}
            {download.auto_start && <span>Auto download</span>}
          </div>
        </>
      }
      title={
        // In a run's list the channel and title give way, truncated, so the type and state pills always show.
        <span
          className={
            runState
              ? 'flex min-w-0 items-center gap-2'
              : 'inline-flex max-w-full items-center gap-2'
          }
        >
          {runState && (
            <span className="min-w-0 max-w-1/2 truncate font-normal text-muted-foreground">
              {channel}
            </span>
          )}
          <a
            className={
              runState
                ? 'min-w-0 truncate font-medium hover:underline'
                : 'font-medium hover:underline'
            }
            href={`https://www.youtube.com/watch?v=${encodeURIComponent(download.youtube_id)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {name}
          </a>
          {runState && (
            <>
              <TypeBadge type={download.vid_type} />
              <Badge variant={runState === 'Running' ? 'secondary' : 'outline'}>{runState}</Badge>
            </>
          )}
        </span>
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
                Add to queue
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
                  Download now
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
      {task && (
        // The video's own download progress; the task itself shows under Now on the Activity page.
        <div className="space-y-1">
          {!runState && (
            <Progress value={taskPercent(task.progress)} aria-label={`${name} progress`} />
          )}
          <p className="text-xs text-muted-foreground">
            {[
              task.progress === undefined || task.progress === null
                ? undefined
                : `${taskPercent(task.progress)}%`,
              downloadStep(task.messages),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      )}
      {download.message && <p className="text-sm text-foreground">{download.message}</p>}
      {error && (
        <p role="alert" className="text-xs text-foreground">
          {error}
        </p>
      )}
    </CollectionItem>
  );
}
