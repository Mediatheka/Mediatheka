import {
  RotateCcw,
  BellRing,
  DownloadIcon,
  ChevronUp,
  ChevronDown,
  ListPlus,
  X,
  History as HistoryIcon,
  CalendarCog,
} from 'lucide-react';
import NewRoutes from '../routes';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import updateDownloadQueue from '../../api/actions/updateDownloadQueue';
import updateTaskByName from '../../api/actions/updateTaskByName';
import useCanManageApp from '../../functions/useCanManageApp';
import useIsAdmin from '../../functions/useIsAdmin';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import { Card } from '../ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '../ui/sheet';
import {
  type LibraryAdd,
  libraryKind,
  pollWhileActive,
  queueRequest,
  runDownloadTask,
} from '../lib/download';
import { requestJson, settingsError } from '../lib/settings';
import {
  isDownloadRun,
  keyFinishedGroups,
  retryRunVideo,
  retryTaskRun,
  runState,
  runStoppable,
  runVideosKey,
  runVideosLabel,
  scheduledMessage,
  lastCheckedLabel,
  validateDueChannels,
  type DueChannel,
  scheduleSettingsPath,
  validateRunVideos,
  validateTaskRuns,
  FINISHED_GROUP_LIMIT,
  type FinishedVideo,
  type TaskRun,
  type TaskRuns,
} from '../lib/taskRuns';
import { Badge } from '../ui/badge';
import { DownloadItem } from '../components/DownloadItem';
import { Collection } from '../components/Collection';
import { useTaskStop } from '../lib/useTaskStop';
import { TaskItem } from '../components/TaskItem';
import { dismissTaskError, useTaskStore, type Task } from '../lib/tasks';
import { countOf } from '../lib/plural';
import { linkExamples, linkHelp } from '../lib/sources';

const number = new Intl.NumberFormat();
// Links into the old queue filter, such as a channel's pending downloads, open the first download run.
const QUEUE_LINK_PARAMS = ['channel', 'vid-type', 'error'];

function List({ children }: { children: ReactNode }) {
  return <Card className="gap-0 divide-y py-0">{children}</Card>;
}

function Row({ children }: { children: ReactNode }) {
  return <div className="px-4 py-2">{children}</div>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-2 text-sm text-muted-foreground">{children}</p>;
}

/** A finished run in its full form; a folded row lists its earlier runs inside. */
function FinishedRun({
  run,
  runs,
  children,
}: {
  run: TaskRun;
  runs?: number;
  children?: ReactNode;
}) {
  return (
    <TaskItem
      title={run.title}
      state={runState(run)}
      messages={run.messages}
      result={run.result}
      traceback={run.traceback}
      finishedAt={run.date_done}
      runs={runs}
    >
      {children}
    </TaskItem>
  );
}

/** The full history in a sheet from the right: folded runs, newest first, with their error details. */
function HistorySheet({
  groups,
  retry,
}: {
  groups: TaskRuns['finished'];
  retry: (run: TaskRun) => ReactNode;
}) {
  const [history, setHistory] = useState(() => ({ groups, rows: keyFinishedGroups(groups) }));
  if (history.groups !== groups) {
    setHistory({ groups, rows: keyFinishedGroups(groups, history.rows) });
  }
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="secondary">
          <HistoryIcon aria-hidden="true" />
          Show history
        </Button>
      </SheetTrigger>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>History</SheetTitle>
          <SheetDescription>
            Up to {FINISHED_GROUP_LIMIT} rows from the latest 1,000 finished runs, newest first.
            Times are local.
          </SheetDescription>
        </SheetHeader>
        <ul className="divide-y px-4">
          {history.rows.map(({ key, runs: [latest, ...earlier] }) => (
            <li key={key} className="py-3">
              <FinishedRun run={latest} runs={earlier.length + 1}>
                {earlier.length > 0 &&
                  earlier.map(run => <FinishedRun key={run.task_id} run={run} />)}
              </FinishedRun>
              {retry(latest) && <div className="mt-2 ps-6">{retry(latest)}</div>}
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  );
}

/**
 * Open errors, then the latest finished task with the full history. Errors are shared by every account;
 * only administrators dismiss them.
 */
/** @public Loaded by new-activity.mjs through SSR. */
export function HistorySection({
  errors,
  errorsError,
  runs,
  runsError,
  canDismiss,
  onRetry,
  retryPending = false,
}: {
  errors: TaskRun[];
  errorsError?: string;
  runs?: TaskRuns;
  runsError?: string;
  canDismiss: boolean;
  /** Starts a failed run's task again; administrators only, like dismissing. */
  onRetry?: (taskId: string) => void;
  retryPending?: boolean;
}) {
  const [dismissing, setDismissing] = useState<string>();
  const retry = (run: TaskRun) =>
    canDismiss &&
    onRetry &&
    run.status === 'FAILURE' && (
      <Button
        variant="secondary"
        disabled={retryPending}
        aria-label={`Retry ${run.title}`}
        onClick={() => onRetry(run.task_id)}
      >
        <RotateCcw aria-hidden="true" />
        Retry
      </Button>
    );
  const [error, setError] = useState('');
  // The newest finished run that is not already listed above as an open error.
  const listed = new Set(errors.map(run => run.task_id));
  const latest = runs?.finished.flat().find(run => !listed.has(run.task_id));
  const dismiss = async (taskId: string) => {
    if (dismissing) return;
    setDismissing(taskId);
    setError('');
    try {
      await dismissTaskError(taskId);
    } catch (caught) {
      setError(settingsError(caught));
    } finally {
      setDismissing(undefined);
    }
  };
  return (
    <section aria-labelledby="activity-history" className="space-y-2">
      <h2 id="activity-history" className="text-sm font-medium">
        History
        {errors.length > 0 && (
          <span className="text-destructive"> · {countOf(errors.length, 'error', 'errors')}</span>
        )}
      </h2>
      {(error || errorsError) && (
        <p role="alert" className="text-sm text-destructive">
          {error || errorsError}
        </p>
      )}
      <List>
        {errors.map(run => (
          <Row key={run.task_id}>
            <TaskItem
              title={run.title}
              state="failed"
              result={run.result}
              finishedAt={run.date_done}
              detail="line"
              action={
                canDismiss && (
                  <>
                    {retry(run)}
                    <Button
                      variant="secondary"
                      disabled={dismissing !== undefined}
                      aria-label={`Dismiss ${run.title} error`}
                      onClick={() => void dismiss(run.task_id)}
                    >
                      <X aria-hidden="true" />
                      Dismiss
                    </Button>
                  </>
                )
              }
            />
          </Row>
        ))}
        {runs?.finished.length ? (
          // One row in both layouts, so a poll that turns the latest run into an open error above keeps an open
          // history sheet mounted. Without a run to show, the row holds only the button.
          <Row>
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1">
                {latest && (
                  <TaskItem
                    title={latest.title}
                    state={runState(latest)}
                    result={latest.result}
                    finishedAt={latest.date_done}
                    detail="line"
                    action={retry(latest)}
                  />
                )}
              </div>
              <HistorySheet groups={runs.finished} retry={retry} />
            </div>
          </Row>
        ) : runs ? (
          <Empty>No finished tasks yet.</Empty>
        ) : runsError ? (
          <Empty>History is unavailable.</Empty>
        ) : (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            Loading history…
          </p>
        )}
      </List>
    </section>
  );
}

const OUTCOMES: Record<FinishedVideo['outcome'], string> = {
  downloaded: 'Finished',
  ignored: 'Ignored',
  failed: 'Failed',
  waiting: 'Back in the queue',
  removed: 'Removed',
};

/**
 * Every video of one download run in one list: what it worked on, then the current one and those to come,
 * which keep their video actions. task is a run ID or "scheduled".
 */
/** @public Loaded by new-activity.mjs through SSR. */
export function RunVideos({
  task,
  revision,
  videos,
}: {
  task: string;
  revision: number;
  /** The run's counts on its row; the list reloads when they change. */
  videos?: { total: number; done: number };
}) {
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    data?: ReturnType<typeof validateRunVideos>;
    error?: string;
  }>();
  const tasks = useTaskStore(state => state.tasks);
  const taskAdvanced = useTaskStore(state => state.advanced);
  // The notification of this run, not of another task that names a video, such as an audiobook download.
  const activeTask = runDownloadTask(tasks, task);
  const key = runVideosKey(task, revision, refresh, taskAdvanced, videos);
  const refreshList = useCallback(() => setRefresh(value => value + 1), []);
  useEffect(() => {
    let active = true;
    void requestJson<unknown>(`/api/task/runs/${encodeURIComponent(task)}/videos/`)
      .then(raw => {
        if (active) setResult({ key, data: validateRunVideos(raw) });
      })
      .catch(caught => {
        if (active) setResult({ key, error: settingsError(caught) });
      });
    return () => {
      active = false;
    };
  }, [task, key]);
  // A refresh keeps the list on screen until the new one arrives.
  const data = result?.data;
  if (!data && result?.error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {result.error}{' '}
        <Button variant="default" onClick={refreshList}>
          <RotateCcw aria-hidden="true" />
          Retry loading videos
        </Button>
      </p>
    );
  if (!data)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading videos…
      </p>
    );
  return (
    <div className="space-y-2">
      {result?.key === key && result.error && (
        <p role="alert" className="text-sm text-destructive">
          {result.error}
        </p>
      )}
      <RunVideoList {...data} task={activeTask} refresh={refreshList} />
    </div>
  );
}

/** Downloads a failed video again: it moves to the front of the queue and downloads now. */
function RetryVideo({ id, title, refresh }: { id: string; title: string; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
      <Button
        size="sm"
        variant="default"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError('');
          void retryRunVideo(id)
            .then(refresh)
            .catch((caught: unknown) => setError(settingsError(caught)))
            .finally(() => setBusy(false));
        }}
      >
        <RotateCcw aria-hidden="true" />
        Retry
        <span className="sr-only">: {title || id}</span>
      </Button>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** The one list of a download run's videos, without pages. */
/** @public Loaded by new-activity.mjs through SSR. */
export function RunVideoList({
  done,
  pending,
  task,
  refresh,
}: ReturnType<typeof validateRunVideos> & { task?: Task; refresh: () => void }) {
  return (
    <>
      {done.length + pending.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">No videos.</p>
      ) : (
        <Collection grid={false}>
          {done.map(video => (
            <li
              key={video.youtube_id}
              // Ignored videos look like the matches in Filter & ignored.
              className={`flex min-w-0 flex-wrap items-center gap-3 p-2 text-sm sm:flex-nowrap ${video.outcome === 'ignored' ? 'bg-destructive/10' : ''}`}
            >
              <div className="min-w-0 flex-1 space-y-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate font-semibold">
                    {video.outcome === 'downloaded' ? (
                      <Link to={NewRoutes.Video(video.youtube_id)}>
                        {video.title || video.youtube_id}
                      </Link>
                    ) : (
                      video.title || video.youtube_id
                    )}
                  </span>
                  <Badge variant={video.outcome === 'failed' ? 'destructive' : 'secondary'}>
                    {OUTCOMES[video.outcome]}
                  </Badge>
                </span>
                {video.outcome === 'failed' && video.message && (
                  <p className="text-xs text-destructive">{video.message}</p>
                )}
              </div>
              {video.outcome === 'failed' && (
                <RetryVideo id={video.youtube_id} title={video.title} refresh={refresh} />
              )}
            </li>
          ))}
          {/* The video being downloaded leads; the rest keep the queue's order. */}
          {[
            ...pending.filter(item => item.youtube_id === task?.youtube_id),
            ...pending.filter(item => item.youtube_id !== task?.youtube_id),
          ].map(item => (
            <DownloadItem
              key={item.youtube_id}
              download={item}
              task={task?.youtube_id === item.youtube_id ? task : undefined}
              runState={task?.youtube_id === item.youtube_id ? 'Running' : 'Waiting'}
              refresh={refresh}
            />
          ))}
        </Collection>
      )}
    </>
  );
}

/** Shows or hides a run's videos or the channels of the next channel pass; one list is open at a time. */
function ListToggle({
  id,
  title,
  open,
  onToggle,
  noun = 'videos',
}: {
  id: string;
  title: string;
  open: boolean;
  onToggle?: (id: string) => void;
  noun?: 'videos' | 'channels';
}) {
  if (!onToggle) return null;
  return (
    <Button
      variant="secondary"
      aria-expanded={open}
      aria-controls={`run-${noun}-${id}`}
      aria-label={`${open ? 'Hide' : 'Show'} ${noun} of ${title}`}
      onClick={() => onToggle(id)}
    >
      {open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      {open ? `Hide ${noun}` : `Show ${noun}`}
    </Button>
  );
}

/** The channels of the next channel pass, loaded when its row opens, by name with their last check. */
/** @public Loaded by new-activity.mjs through SSR. */
export function DueChannelList({ reload }: { reload: string }) {
  const [result, setResult] = useState<{
    key: string;
    data?: DueChannel[];
    error?: string;
  }>();
  useEffect(() => {
    let active = true;
    void requestJson<unknown>('/api/task/scheduled/channels/')
      .then(raw => {
        if (active) setResult({ key: reload, data: validateDueChannels(raw).channels });
      })
      .catch(caught => {
        if (active) setResult({ key: reload, error: settingsError(caught) });
      });
    return () => {
      active = false;
    };
  }, [reload]);
  const current = result?.key === reload ? result : undefined;
  if (current?.error)
    return (
      <p role="alert" className="py-2 text-sm text-destructive">
        {current.error}
      </p>
    );
  if (!current?.data)
    return (
      <p role="status" className="py-2 text-sm text-muted-foreground">
        Loading channels…
      </p>
    );
  if (current.data.length === 0)
    return <p className="py-4 text-center text-sm text-muted-foreground">No channels are due.</p>;
  return (
    <ul className="divide-y rounded-md border">
      {current.data.map(channel => (
        <li
          key={channel.channel_id}
          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 p-2 text-sm"
        >
          <Link
            className="min-w-0 truncate font-semibold hover:underline"
            to={NewRoutes.Owner(channel.channel_id, channel.kind)}
          >
            {channel.channel_name || channel.channel_id}
          </Link>
          <span className="text-xs text-muted-foreground">{lastCheckedLabel(channel)}</span>
        </li>
      ))}
    </ul>
  );
}

type RunListProps = {
  runs?: TaskRuns;
  runsError?: string;
  /** The download run whose videos show; "scheduled" for the next scheduled one. */
  open?: string;
  onToggle?: (id: string) => void;
  revision?: number;
};

/** What runs right now, in full, with Stop on tasks that can stop; a download run shows its videos. */
/** @public Loaded by new-activity.mjs through SSR. */
export function NowSection({ runs, runsError, open, onToggle, revision = 0 }: RunListProps) {
  const { error, stopping, stop } = useTaskStop();
  const running = runs?.running ?? [];
  return (
    <section aria-labelledby="activity-now" className="space-y-2">
      <h2 id="activity-now" className="text-sm font-medium">
        Now{running.length > 0 && ` · ${number.format(running.length)} running`}
      </h2>
      {(error || runsError) && (
        <p role="alert" className="text-sm text-destructive">
          {error || runsError}
        </p>
      )}
      <List>
        {running.map(run => {
          const expanded = open === run.task_id;
          const videos = isDownloadRun(run) ? run.videos : undefined;
          return (
            <div key={run.task_id} className="space-y-2 px-4 py-3">
              <TaskItem
                title={run.title}
                state={runState(run)}
                // A download run shows how far the whole run is; its current video shows its own step in the list.
                progress={videos ? (videos.total ? videos.done / videos.total : 0) : run.progress}
                messages={videos ? [runVideosLabel(videos, true)] : run.messages}
                onStop={runStoppable(run) ? () => void stop(run.task_id) : undefined}
                stopPending={stopping === run.task_id}
                stopDisabled={stopping !== undefined}
                action={
                  videos?.total ? (
                    <ListToggle
                      id={run.task_id}
                      title={run.title}
                      open={expanded}
                      onToggle={onToggle}
                    />
                  ) : undefined
                }
              />
              {!!videos?.total && expanded && (
                <div id={`run-videos-${run.task_id}`} className="ps-6">
                  <RunVideos task={run.task_id} revision={revision} videos={videos} />
                </div>
              )}
            </div>
          );
        })}
        {runs && running.length === 0 && <Empty>Nothing runs right now.</Empty>}
        {!runs && !runsError && (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            Loading tasks…
          </p>
        )}
      </List>
    </section>
  );
}

/** What waits to run, in the order the task system runs it. A download run shows its videos with their actions. */
/** @public Loaded by new-activity.mjs through SSR. */
export function QueueSection({ runs, runsError, open, onToggle, revision = 0 }: RunListProps) {
  const waiting = runs?.waiting ?? [];
  return (
    <section aria-labelledby="activity-queue" className="space-y-2">
      <h2 id="activity-queue" className="text-sm font-medium">
        Queue{waiting.length > 0 && ` · ${number.format(waiting.length)} waiting`}
      </h2>
      <List>
        {waiting.map(run => {
          const videos = isDownloadRun(run) ? run.videos : undefined;
          return (
            <Row key={run.task_id}>
              <TaskItem
                title={run.title}
                state={runState(run)}
                messages={videos ? [...run.messages, runVideosLabel(videos)] : run.messages}
                detail="line"
                action={
                  !!videos?.total && (
                    <ListToggle
                      id={run.task_id}
                      title={run.title}
                      open={open === run.task_id}
                      onToggle={onToggle}
                    />
                  )
                }
              />
              {!!videos?.total && <RunPanel id={run.task_id} open={open} revision={revision} />}
            </Row>
          );
        })}
        {runs && waiting.length === 0 && <Empty>Nothing waits.</Empty>}
        {!runs && !runsError && (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            Loading queue…
          </p>
        )}
      </List>
    </section>
  );
}

function RunPanel({ id, open, revision }: { id: string; open?: string; revision: number }) {
  return (
    open === id && (
      <div id={`run-videos-${id}`} className="mt-2">
        <RunVideos task={id} revision={revision} />
      </div>
    )
  );
}

/** Opens the settings row that edits a task's schedule; the same action and icon wherever a schedule is named. */
function EditSchedule({ name, title }: { name: string; title: string }) {
  const path = scheduleSettingsPath(name);
  if (!path) return null;
  return (
    <Button variant="secondary" asChild>
      <Link to={path}>
        <CalendarCog aria-hidden="true" />
        Edit schedule<span className="sr-only">: {title}</span>
      </Link>
    </Button>
  );
}

/**
 * The next run of every scheduled task, soonest first: the download run with the videos it takes, the channel
 * pass with how many channels are due, and each task whose schedule is on, with a link to where it is set.
 */
/** @public Loaded by new-activity.mjs through SSR. */
export function ScheduledSection({ runs, runsError, open, onToggle, revision = 0 }: RunListProps) {
  const scheduled = runs?.scheduled ?? [];
  return (
    <section aria-labelledby="activity-scheduled" className="space-y-2">
      <h2 id="activity-scheduled" className="text-sm font-medium">
        Scheduled{scheduled.length > 0 && ` · ${number.format(scheduled.length)}`}
      </h2>
      <List>
        {scheduled.map(run => (
          <Row key={run.task_id}>
            <TaskItem
              title={run.title}
              state="scheduled"
              messages={[scheduledMessage(run)]}
              detail="line"
              action={
                <>
                  {!!run.videos?.total && (
                    <ListToggle
                      id={run.task_id}
                      title={`the next ${run.title}`}
                      open={open === run.task_id}
                      onToggle={onToggle}
                    />
                  )}
                  {!!run.channels && (
                    <ListToggle
                      id={run.task_id}
                      title={run.title}
                      noun="channels"
                      open={open === run.task_id}
                      onToggle={onToggle}
                    />
                  )}
                  <EditSchedule name={run.name} title={run.title} />
                </>
              }
            />
            {!!run.videos?.total && <RunPanel id={run.task_id} open={open} revision={revision} />}
            {!!run.channels && open === run.task_id && (
              <div id={`run-channels-${run.task_id}`} className="mt-2">
                <DueChannelList reload={`${revision}:${run.scheduled_at}:${run.channels}`} />
              </div>
            )}
          </Row>
        ))}
        {runs && scheduled.length === 0 && <Empty>No task is scheduled.</Empty>}
        {!runs && !runsError && (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            Loading schedules…
          </p>
        )}
      </List>
    </section>
  );
}

/** The first download run with videos, for a link that filters the queue: it opens with that run shown. */
function firstDownloadRun(runs?: TaskRuns): string | undefined {
  if (!runs) return undefined;
  // Only a run with videos opens a list.
  const run = [...runs.running, ...runs.waiting].find(
    item => isDownloadRun(item) && item.videos?.total,
  );
  return run?.task_id ?? runs.scheduled?.find(item => item.videos?.total)?.task_id;
}

/** The Add to queue form inside its dialog. */
/** @public Loaded by new-activity.mjs through SSR. */
export function AddToQueueForm({
  pending,
  onSubmit,
}: {
  pending: boolean;
  onSubmit: (request: ReturnType<typeof queueRequest>) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [force, setForce] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [asLibrary, setAsLibrary] = useState(false);
  const [title, setTitle] = useState('');
  const [number, setNumber] = useState('');
  const kind = libraryKind(text);
  const series = kind === 'series';
  return (
    <form
      className="space-y-4"
      onSubmit={event => {
        event.preventDefault();
        if (!text.trim()) return;
        const library: LibraryAdd | undefined =
          asLibrary && kind
            ? {
                kind,
                ...(title.trim() ? { title: title.trim() } : {}),
                ...(number ? (series ? { season: Number(number) } : { year: Number(number) }) : {}),
              }
            : undefined;
        void onSubmit(queueRequest(text, force, autostart, library)).then(success => {
          if (success) {
            setText('');
            setAsLibrary(false);
          }
        });
      }}
    >
      <Textarea
        aria-label="Video, channel, or playlist URLs"
        placeholder={linkExamples.video.join('\n')}
        value={text}
        onChange={event => {
          setText(event.target.value);
          setTitle('');
          setNumber('');
          setAsLibrary(false);
        }}
      />
      {kind && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={asLibrary} onCheckedChange={value => setAsLibrary(value === true)} />
          {series ? 'Add as series' : 'Add as film'}
        </label>
      )}
      {kind && asLibrary && (
        <div className="grid gap-3 text-sm">
          <label>
            {series ? 'Series title' : 'Film title'}
            <Input
              name="title"
              value={title}
              onChange={event => setTitle(event.target.value)}
              maxLength={300}
              placeholder={series ? 'Playlist title' : 'Video title'}
            />
          </label>
          <label>
            {series ? 'Season number' : 'Year'}
            <Input
              name="number"
              value={number}
              onChange={event => setNumber(event.target.value)}
              type="number"
              min={series ? 0 : 1000}
              max={9999}
              placeholder={series ? 'First episode’s publication year' : 'Publication year'}
            />
          </label>
        </div>
      )}
      <div className="flex flex-wrap gap-4 text-sm">
        {(
          [
            ['Re-download', force, setForce],
            ['Download right away', autostart, setAutostart],
          ] as const
        ).map(([label, value, setter]) => (
          <label key={label} className="flex items-center gap-2">
            <Checkbox checked={value} onCheckedChange={checked => setter(checked === true)} />
            {label}
          </label>
        ))}
      </div>
      <DialogFooter>
        <Button type="submit" variant="default" disabled={pending || !text.trim()}>
          <ListPlus aria-hidden="true" />
          Add to queue
        </Button>
      </DialogFooter>
    </form>
  );
}

function AddToQueue({
  pending,
  error,
  onSubmit,
}: {
  pending: boolean;
  error: string;
  onSubmit: (
    request: ReturnType<typeof queueRequest>,
    report: (message: string) => void,
  ) => Promise<boolean>;
}) {
  const [report, setReport] = useState('');
  const [open, setOpen] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        setReport('');
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary">
          <ListPlus aria-hidden="true" />
          Add to queue
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add to queue</DialogTitle>
          <DialogDescription>{linkHelp.queue}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {report ? (
          <p role="status">{report}</p>
        ) : (
          <AddToQueueForm
            pending={pending}
            onSubmit={async request => {
              let reported = false;
              const success = await onSubmit(request, message => {
                reported = true;
                setReport(message);
              });
              if (success && !reported) setOpen(false);
              return success;
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ActivityPage() {
  const canDismiss = Boolean(useIsAdmin());
  const errors = useTaskStore(state => state.errors);
  const errorsError = useTaskStore(state => state.errorsError);
  const [runs, setRuns] = useState<TaskRuns>();
  const [runsError, setRunsError] = useState('');
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [params] = useSearchParams();
  // A link that filters the queue opens the first download run with its videos; '' is none.
  const [open, setOpen] = useState<string | undefined>(() =>
    QUEUE_LINK_PARAMS.some(key => params.has(key)) ? undefined : '',
  );
  const shown = open ?? firstDownloadRun(runs);
  const toggle = (id: string) => setOpen(shown === id ? '' : id);
  useEffect(
    () =>
      pollWhileActive(
        async () => validateTaskRuns(await requestJson<unknown>('/api/task/runs/?grouped=1')),
        value => {
          setRuns(value);
          setRunsError('');
          return value.waiting.length + value.running.length > 0;
        },
        busy => (busy ? 1000 : 5000),
        caught => setRunsError(settingsError(caught)),
      ),
    [revision],
  );
  const action = async (
    run: () => Promise<unknown>,
    message: string,
    report?: (message: string) => void,
  ): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const result = (await run()) as {
        data?: { library_message?: string };
        status?: number;
        error?: { error: string };
      };
      if (
        result?.error ||
        (result?.status !== undefined && (result.status < 200 || result.status >= 300))
      )
        throw new Error(result.error?.error ?? `Request failed (${result.status})`);
      if (report && result?.data?.library_message) report(result.data.library_message);
      else setNotice(message);
      setRevision(value => value + 1);
      return true;
    } catch (caught) {
      setError(settingsError(caught));
      return false;
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <title>Mediatheka | Activity</title>
        <h1 className="text-lg font-semibold">Activity</h1>
        <div className="flex flex-wrap gap-2">
          <AddToQueue
            pending={pending}
            error={error}
            onSubmit={(request, report) =>
              action(() => updateDownloadQueue(request), 'Queue updated', report)
            }
          />
          <Button
            variant="default"
            disabled={pending}
            onClick={() =>
              void action(() => updateTaskByName('update_subscribed'), 'Subscription check started')
            }
          >
            <BellRing aria-hidden="true" />
            Check subscriptions now
          </Button>
          <Button
            variant="default"
            disabled={pending}
            onClick={() =>
              void action(() => updateTaskByName('download_pending'), 'Download started')
            }
          >
            <DownloadIcon aria-hidden="true" />
            Start download
          </Button>
        </div>
      </header>
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      <HistorySection
        errors={errors}
        errorsError={errorsError}
        runs={runs}
        runsError={runsError}
        canDismiss={canDismiss}
        retryPending={pending}
        onRetry={taskId => void action(() => retryTaskRun(taskId), 'Retry queued')}
      />
      <NowSection
        runs={runs}
        runsError={runsError}
        open={shown}
        onToggle={toggle}
        revision={revision}
      />
      <QueueSection
        runs={runs}
        runsError={runsError}
        open={shown}
        onToggle={toggle}
        revision={revision}
      />
      <ScheduledSection
        runs={runs}
        runsError={runsError}
        open={shown}
        onToggle={toggle}
        revision={revision}
      />
    </section>
  );
}

/** Activity: history and open errors, what runs now, what waits and what is scheduled. */
export default function Activity() {
  const admin = useCanManageApp();
  if (!admin)
    return (
      <Card className="p-4">
        <title>Mediatheka | Activity</title>
        <h1 className="text-lg font-semibold">Activity</h1>
        <p role="alert">Administrator access required.</p>
      </Card>
    );
  return <ActivityPage />;
}
