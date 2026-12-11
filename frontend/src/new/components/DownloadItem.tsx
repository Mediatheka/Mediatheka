import { ListPlus, Trash2, EyeOff, Ban, Download } from 'lucide-react';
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
import { downloadStatusLabel, taskPercent, type DownloadRecord } from '../lib/download';
import type { Task } from '../lib/tasks';
import { Progress } from '../ui/progress';

export function DownloadItem({
  download,
  refresh,
  task,
  grid = false,
}: {
  download: DownloadRecord;
  task?: Task;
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
        <a
          className="shrink-0"
          href={`https://www.youtube.com/watch?v=${encodeURIComponent(download.youtube_id)}`}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${name} on YouTube`}
        >
          <CollectionImage src={download.vid_thumb_url ?? ''} compact={!grid} />
        </a>
      }
      metadata={
        <>
          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {download.channel_indexed ? (
              <Link to={NewRoutes.Channel(download.channel_id)}>{channelName}</Link>
            ) : (
              <span>{channelName}</span>
            )}
            <span>{downloadStatusLabel(download)}</span>
            <span>{videoTypeLabel(download.vid_type) ?? download.vid_type}</span>
            {download.auto_start && <span>Auto download</span>}
          </div>
        </>
      }
      title={
        <a
          className="font-medium hover:underline"
          href={`https://www.youtube.com/watch?v=${encodeURIComponent(download.youtube_id)}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          {name}
        </a>
      }
      actions={
        <div className="flex flex-wrap gap-1">
          {ignored ? (
            <>
              <Button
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
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  void run(() => updateDownloadQueueStatusById(download.youtube_id, 'ignore-force'))
                }
              >
                <Ban aria-hidden="true" />
                Force ignore
                <span className="sr-only">: {name}</span>
              </Button>
              <Button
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
            </>
          )}
          {download.message && (
            <Button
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
      <p className="text-xs text-muted-foreground">
        {download.published && `${isoDate(download.published)} · `}
        {download.duration} · {download.youtube_id}
      </p>
      {task && (
        // The video's own download progress; the task itself shows under Now on the Activity page.
        <div className="space-y-1">
          <Progress value={taskPercent(task.progress)} aria-label={`${name} progress`} />
          <p className="text-xs text-muted-foreground">
            {taskPercent(task.progress)}% · {task.messages.at(-1)}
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
