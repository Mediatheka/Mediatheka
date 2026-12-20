import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, ArrowRight, CircleAlert, LoaderCircle, RotateCcw } from 'lucide-react';
import loadDownloadQueue from '../../api/loader/loadDownloadQueue';
import {
  assertDownloadResponse,
  downloadStep,
  isRunDownload,
  type DownloadRecord,
} from '../lib/download';
import { useTaskStore, type Task } from '../lib/tasks';
import { useTaskStop } from '../lib/useTaskStop';
import NewRoutes from '../routes';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { CollectionImage } from './Collection';
import { TaskItem } from './TaskItem';
import { countOf } from '../lib/plural';

const QUEUE_PREVIEW = 5;

/**
 * A running task of /api/notification/ as TaskItem shows it. A download run's video names its step as the queue
 * does, not yt-dlp's raw transfer line; other tasks, audiobook downloads too, keep their own text. @public Rendered by new-activity.mjs.
 */
export function NotificationItem({
  task,
  stopping,
  stop,
}: {
  task: Task;
  stopping?: string;
  stop: (id: string) => void;
}) {
  const stoppable = task.api_stop && task.command !== 'STOP' && task.command !== 'KILL';
  return (
    <TaskItem
      title={task.title}
      state={task.command === 'STOP' ? 'stopping' : 'running'}
      progress={task.progress}
      messages={isRunDownload(task) ? [downloadStep(task.messages)] : task.messages}
      detail="compact"
      onStop={stoppable ? () => stop(task.id) : undefined}
      stopPending={stopping === task.id}
      stopDisabled={stopping !== undefined}
    />
  );
}

/** The activity popover in the header: the short form of the Activity page. */
export function ActivityIndicator({ current }: { current: boolean }) {
  const { tasks, errors, errorsError, error: loadError, advanced, youtubeWarning } = useTaskStore();
  const { error, stopping, stop } = useTaskStop();
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const key = `${advanced}:${retry}`;
  const [result, setResult] = useState<{
    key: string;
    items?: DownloadRecord[];
    total?: number;
    error?: string;
  }>();
  const queue = result?.key === key ? result : { key };
  useEffect(() => {
    if (!open) return;
    let current = true;
    void loadDownloadQueue()
      .then(raw => {
        const data = assertDownloadResponse(raw);
        if (current)
          setResult({
            key,
            items: data.data.slice(0, QUEUE_PREVIEW),
            total: data.paginate.total_hits,
          });
      })
      .catch(caught => {
        if (current)
          setResult({
            key,
            error: caught instanceof Error ? caught.message : 'Could not load queue',
          });
      });
    return () => {
      current = false;
    };
  }, [open, key]);
  const failed =
    !!youtubeWarning ||
    !!loadError ||
    errors.length > 0 ||
    !!errorsError ||
    tasks.some(task => task.level === 'error');
  const label = youtubeWarning
    ? youtubeWarning.title
    : errors.length
      ? `Activity: ${countOf(errors.length, 'error', 'errors')}`
      : errorsError
        ? 'Activity: open errors could not be loaded'
        : loadError
          ? 'Activity: error'
          : tasks.length
            ? `Activity: ${tasks.length} running`
            : 'Activity: idle';
  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (next) setRetry(value => value + 1);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-current={current ? 'page' : undefined}
          aria-label={label}
          title={label}
        >
          {failed ? (
            <CircleAlert className="text-destructive" />
          ) : tasks.length ? (
            <LoaderCircle className="motion-safe:animate-spin" />
          ) : (
            <Activity />
          )}
          {tasks.length > 0 && (
            <span className="max-[22rem]:hidden" aria-hidden="true">
              {tasks.length}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 p-3">
        {youtubeWarning && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>{youtubeWarning.title}</AlertTitle>
            <AlertDescription>{youtubeWarning.messages.join(' ')}</AlertDescription>
          </Alert>
        )}
        {errorsError && (
          <p role="alert" className="text-sm text-destructive">
            Open errors could not be loaded: {errorsError}
          </p>
        )}
        {errors.length > 0 && (
          <section aria-label="Open Errors" className="space-y-3">
            {errors.map(run => (
              <TaskItem
                key={run.task_id}
                title={run.title}
                state="failed"
                result={run.result}
                finishedAt={run.date_done}
                detail="compact"
              />
            ))}
          </section>
        )}
        <section
          aria-label="Running Tasks"
          className={errors.length > 0 ? 'space-y-3 border-t pt-3' : 'space-y-3'}
        >
          {(loadError || error) && (
            <p role="alert" className="text-sm text-destructive">
              {error || loadError}
            </p>
          )}
          {tasks.length === 0 && !loadError && (
            <p className="text-sm text-muted-foreground">No tasks running.</p>
          )}
          {tasks.map(task => (
            <NotificationItem
              key={task.id}
              task={task}
              stopping={stopping}
              stop={id => void stop(id)}
            />
          ))}
        </section>
        <section aria-label="Up Next" className="space-y-2 border-t pt-3">
          <h2 className="text-sm font-medium">
            Up Next{queue.total !== undefined ? ` · ${queue.total} queued` : ''}
          </h2>
          {queue.error && (
            <p role="alert" className="text-sm text-destructive">
              {queue.error}{' '}
              <Button variant="default" onClick={() => setRetry(value => value + 1)}>
                <RotateCcw aria-hidden="true" />
                Retry
              </Button>
            </p>
          )}
          {!queue.items && !queue.error && (
            <p role="status" className="text-sm text-muted-foreground">
              Loading queue…
            </p>
          )}
          {queue.items?.length === 0 && (
            <p className="text-sm text-muted-foreground">Queue is empty.</p>
          )}
          <ul className="space-y-2">
            {queue.items?.map(item => (
              <li key={item.youtube_id} className="flex gap-2">
                <CollectionImage src={item.vid_thumb_url ?? ''} compact />
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-1 text-sm">{item.title}</p>
                  <p className="line-clamp-1 text-xs text-muted-foreground">{item.channel_name}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
        <Button variant="secondary" className="w-full" asChild>
          <Link to={NewRoutes.Activity} onClick={() => setOpen(false)}>
            <ArrowRight aria-hidden="true" />
            Open Activity
          </Link>
        </Button>
      </PopoverContent>
    </Popover>
  );
}
