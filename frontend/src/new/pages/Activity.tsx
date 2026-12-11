import {
  RotateCcw,
  BellRing,
  DownloadIcon,
  ChevronUp,
  ChevronDown,
  ListPlus,
  Eraser,
  Trash2,
  X,
  EyeOff,
  History as HistoryIcon,
} from 'lucide-react';
import { type Confirmation, useConfirm } from '../components/useConfirm';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import loadDownloadQueue from '../../api/loader/loadDownloadQueue';
import loadDownloadAggs from '../../api/loader/loadDownloadAggs';
import updateDownloadQueue from '../../api/actions/updateDownloadQueue';
import updateDownloadQueueByFilter, {
  type DownloadQueueStatus,
} from '../../api/actions/updateDownloadQueueByFilter';
import updateTaskByName from '../../api/actions/updateTaskByName';
import loadChannelById from '../../api/loader/loadChannelById';
import updateChannelOverwrites from '../../api/actions/updateChannelOverwrite';
import deleteDownloadQueueByFilter from '../../api/actions/deleteDownloadQueueByFilter';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import useCanManageApp from '../../functions/useCanManageApp';
import useIsAdmin from '../../functions/useIsAdmin';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import { NativeSelect } from '../ui/native-select';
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
import { ViewStylesEnum } from '../../configuration/constants/ViewStyle';
import {
  assertDownloadResponse,
  downloadPage,
  downloadQueryKey,
  downloadPreviousPage,
  downloadBulkScope,
  pollWhileActive,
  queueCounts,
  queueRequest,
} from '../lib/download';
import { requestJson, settingsError } from '../lib/settings';
import {
  keyFinishedGroups,
  runState,
  runStoppable,
  validateTaskRuns,
  FINISHED_GROUP_LIMIT,
  type TaskRun,
  type TaskRuns,
} from '../lib/taskRuns';
import { nextPage } from '../pagination';
import { DownloadItem } from '../components/DownloadItem';
import { Collection } from '../components/Collection';
import { useTaskStop } from '../lib/useTaskStop';
import { TaskItem } from '../components/TaskItem';
import { dismissTaskError, useTaskStore } from '../lib/tasks';

import type { DownloadResponseType } from '../lib/download';

const number = new Intl.NumberFormat();
const FILTER_PARAMS = ['channel', 'vid-type', 'error'];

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
function HistorySheet({ groups }: { groups: TaskRuns['finished'] }) {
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
}: {
  errors: TaskRun[];
  errorsError?: string;
  runs?: TaskRuns;
  runsError?: string;
  canDismiss: boolean;
}) {
  const [dismissing, setDismissing] = useState<string>();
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
          <span className="text-destructive">
            {' '}
            · {number.format(errors.length)} {errors.length === 1 ? 'error' : 'errors'}
          </span>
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
                  <Button
                    variant="secondary"
                    disabled={dismissing !== undefined}
                    aria-label={`Dismiss ${run.title} error`}
                    onClick={() => void dismiss(run.task_id)}
                  >
                    <X aria-hidden="true" />
                    Dismiss
                  </Button>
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
                  />
                )}
              </div>
              <HistorySheet groups={runs.finished} />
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

/** What runs and waits right now, in full, with Stop on running tasks that can stop. */
/** @public Loaded by new-activity.mjs through SSR. */
export function NowSection({ runs, runsError }: { runs?: TaskRuns; runsError?: string }) {
  const { error, stopping, stop } = useTaskStop();
  const active = runs ? [...runs.running, ...runs.waiting] : [];
  const counts = runs
    ? [
        runs.running.length > 0 && `${number.format(runs.running.length)} running`,
        runs.waiting.length > 0 && `${number.format(runs.waiting.length)} waiting`,
      ].filter(Boolean)
    : [];
  return (
    <section aria-labelledby="activity-now" className="space-y-2">
      <h2 id="activity-now" className="text-sm font-medium">
        Now{counts.length > 0 && ` · ${counts.join(', ')}`}
      </h2>
      {(error || runsError) && (
        <p role="alert" className="text-sm text-destructive">
          {error || runsError}
        </p>
      )}
      <List>
        {active.map(run => (
          <div key={run.task_id} className="px-4 py-3">
            <TaskItem
              title={run.title}
              state={runState(run)}
              progress={run.progress}
              messages={run.messages}
              onStop={runStoppable(run) ? () => void stop(run.task_id) : undefined}
              stopPending={stopping === run.task_id}
              stopDisabled={stopping !== undefined}
            />
          </div>
        ))}
        {runs && active.length === 0 && <Empty>Nothing runs or waits.</Empty>}
        {!runs && !runsError && (
          <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
            Loading tasks…
          </p>
        )}
      </List>
    </section>
  );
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
  return (
    <form
      className="space-y-4"
      onSubmit={event => {
        event.preventDefault();
        if (!text.trim()) return;
        void onSubmit(queueRequest(text, force, autostart)).then(success => {
          if (success) setText('');
        });
      }}
    >
      <Textarea
        className="min-h-28"
        aria-label="Video, channel, or playlist URLs"
        placeholder="https://www.youtube.com/watch?v=…"
        value={text}
        onChange={event => setText(event.target.value)}
      />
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
  onSubmit: (request: ReturnType<typeof queueRequest>) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary">
          <ListPlus aria-hidden="true" />
          Add to queue
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add to queue</DialogTitle>
          <DialogDescription>
            Paste links or IDs of videos, channels or playlists, one per line.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AddToQueueForm
          pending={pending}
          onSubmit={async request => {
            const success = await onSubmit(request);
            if (success) setOpen(false);
            return success;
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function Queue({ revision }: { revision: number }) {
  const { confirm, dialog } = useConfirm();
  const { userConfig } = useUserConfigStore();
  const [params, setParams] = useSearchParams();
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    data?: DownloadResponseType;
    error?: string;
  }>();
  const [counts, setCounts] = useState<{ key: string; waiting: number; errors: number }>();
  const [channels, setChannels] = useState<{ key: string[]; doc_count: number }[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [search, setSearch] = useState('');
  // A link that filters the queue, such as a channel's pending downloads, opens with the filter shown.
  const [advanced, setAdvanced] = useState(() => FILTER_PARAMS.some(key => params.has(key)));
  const [confirmForget, setConfirmForget] = useState(false);
  const [titleRegex, setTitleRegex] = useState('');
  const [regexError, setRegexError] = useState('');
  const [regexStatus, setRegexStatus] = useState('');
  const [regexDirty, setRegexDirty] = useState(false);
  const [regexLoad, setRegexLoad] = useState<{
    channel: string;
    error?: string;
    loaded: boolean;
  }>();
  const [regexRetry, setRegexRetry] = useState(0);
  const tasks = useTaskStore(state => state.tasks);
  const taskAdvanced = useTaskStore(state => state.advanced);
  const activeTask = tasks.find(task => task.youtube_id);
  const channel = params.get('channel');
  const type = params.get('vid-type');
  const errorFilter = params.get('error');
  const page = downloadPage(params.get('page'));
  const apiPage = page === 1 ? 0 : page;
  const queryKey = downloadQueryKey(apiPage, channel, type, errorFilter, search);
  const countKey = `${downloadQueryKey(0, channel, type, null, search)}:${refresh}:${revision}:${taskAdvanced}`;
  const response = result?.key === queryKey ? result.data : undefined;
  const queueError = result?.key === queryKey ? result.error : undefined;
  const queueReady = !!response;
  const regexReady = !!channel && regexLoad?.channel === channel && regexLoad.loaded;
  const deleteScope = downloadBulkScope(channel, type);
  const patchScope = downloadBulkScope(channel, type, errorFilter);
  const refreshList = useCallback(() => setRefresh(value => value + 1), []);
  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value && value !== 'all') next.set(key, value);
    else next.delete(key);
    if (key === 'page') {
      if (value === '0') next.delete('page');
    } else next.set('page', '1');
    setParams(next);
  };
  useEffect(() => {
    let active = true;
    void loadDownloadQueue({
      page: apiPage,
      channelId: channel || null,
      vid_type: type,
      errorFilterFromUrl: errorFilter,
      search,
    })
      .then(raw => {
        const data = assertDownloadResponse(raw);
        if (active) {
          setResult({ key: queryKey, data });
        }
      })
      .catch(caught => {
        if (active)
          setResult({
            key: queryKey,
            error: caught instanceof Error ? caught.message : 'Could not load downloads',
          });
      });
    return () => {
      active = false;
    };
  }, [apiPage, channel, type, errorFilter, search, refresh, revision, taskAdvanced, queryKey]);
  // Both heading counts cover one scope, the channel, type and title search, whatever the error filter.
  useEffect(() => {
    let active = true;
    void queueCounts(loadDownloadQueue, { channelId: channel || null, vid_type: type, search })
      .then(value => {
        if (active) setCounts({ key: countKey, ...value });
      })
      .catch(() => {
        // The counts only decorate the heading; the queue request reports failures.
      });
    return () => {
      active = false;
    };
  }, [channel, type, search, countKey]);
  useEffect(() => {
    let active = true;
    if (!channel) {
      return () => {
        active = false;
      };
    }
    void loadChannelById(channel)
      .then(raw => {
        if (raw.error || raw.status < 200 || raw.status >= 300 || !raw.data)
          throw new Error(raw.error?.error ?? `Request failed (${raw.status})`);
        if (active) {
          setTitleRegex(raw.data.channel_overwrites?.auto_ignore_filter ?? '');
          setRegexLoad({ channel, loaded: true });
          setRegexError('');
          setRegexStatus('');
        }
      })
      .catch(caught => {
        if (active)
          setRegexLoad({
            channel,
            loaded: false,
            error: caught instanceof Error ? caught.message : 'Could not load channel filter',
          });
      });
    return () => {
      active = false;
    };
  }, [channel, regexRetry]);
  useEffect(() => {
    let active = true;
    void loadDownloadAggs()
      .then(raw => {
        if (raw.error || raw.status < 200 || raw.status >= 300 || !Array.isArray(raw.data?.buckets))
          throw new Error(raw.error?.error ?? `Request failed (${raw.status})`);
        if (active) setChannels(raw.data.buckets);
      })
      .catch(caught => {
        if (active) setError(caught instanceof Error ? caught.message : 'Could not load channels');
      });
    return () => {
      active = false;
    };
  }, [refresh, revision]);
  const action = async (
    run: () => Promise<unknown>,
    message: string,
    consent?: Confirmation,
  ): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError('');
    setNotice('');
    try {
      if (consent && !(await confirm(consent))) return false;
      const result = (await run()) as { status?: number; error?: { error: string } };
      if (
        result?.error ||
        (result?.status !== undefined && (result.status < 200 || result.status >= 300))
      )
        throw new Error(result.error?.error ?? `Request failed (${result.status})`);
      setNotice(message);
      refreshList();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Request failed');
      return false;
    } finally {
      setPending(false);
    }
  };
  const list = response?.data ?? [];
  const pagination = response?.paginate;
  const currentPage = pagination?.current_page ?? apiPage;
  const lastPage = pagination?.last_page || 0;
  const previousPage = downloadPreviousPage(currentPage);
  const followingPage = nextPage(
    pagination
      ? {
          ...pagination,
          last_page: pagination.last_page || undefined,
          next_pages: pagination.next_pages as [] | undefined,
          prev_pages: pagination.prev_pages || undefined,
        }
      : undefined,
  );
  const scope = counts?.key === countKey ? counts : undefined;
  const errors = scope?.errors ?? 0;
  return (
    <section aria-labelledby="activity-queue" className="space-y-2">
      {dialog}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="activity-queue" className="text-sm font-medium">
          Queue
          {scope && ` · ${number.format(scope.waiting)} waiting`}
          {channel && list[0] ? ` for ${list[0].channel_name}` : ''}
          {errors > 0 && (
            <span className="text-destructive">
              , {number.format(errors)} with {errors === 1 ? 'an error' : 'errors'}
            </span>
          )}
        </h2>
        <Button
          variant="secondary"
          aria-expanded={advanced}
          aria-controls="queue-filter"
          onClick={() => setAdvanced(value => !value)}
        >
          {advanced ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          Filter
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}
        </p>
      )}
      {queueError && (
        <p role="alert" className="text-sm text-foreground">
          {queueError}{' '}
          <Button variant="default" onClick={refreshList}>
            <RotateCcw aria-hidden="true" />
            Retry loading queue
          </Button>
        </p>
      )}
      {!queueReady && !queueError && <p role="status">Loading queue…</p>}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {advanced && (
        <div id="queue-filter" className="flex flex-wrap items-center gap-2 text-sm">
          <NativeSelect
            aria-label="Video type"
            value={type ?? 'all'}
            onChange={event => setFilter('vid-type', event.target.value)}
          >
            <option value="all">All types</option>
            <option value="videos">Videos</option>
            <option value="streams">Live streams</option>
            <option value="shorts">Shorts</option>
          </NativeSelect>
          <NativeSelect
            aria-label="Channel"
            value={channel ?? 'all'}
            onChange={event => setFilter('channel', event.target.value)}
          >
            <option value="all">All channels</option>
            {channels.map(item => (
              <option key={item.key[1]} value={item.key[1]}>
                {item.key[0]} ({item.doc_count})
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Error state"
            value={errorFilter ?? 'all'}
            onChange={event => setFilter('error', event.target.value)}
          >
            <option value="all">All errors</option>
            <option value="true">Has error</option>
            <option value="false">No error</option>
          </NativeSelect>
          <Input
            aria-label="Search downloads"
            placeholder="Search titles"
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
          {channel && (
            <Card className="w-full space-y-2 p-3">
              <label htmlFor="download-title-regex" className="font-medium">
                Channel title auto-ignore regex
              </label>
              <p className="text-xs text-muted-foreground">
                PCRE2 regular expression. Matching titles are ignored before download; existing
                downloads are unaffected. Leave it blank to turn the filter off.
              </p>
              <Textarea
                id="download-title-regex"
                className="min-h-20 font-mono"
                value={regexReady ? titleRegex : ''}
                disabled={!regexReady || pending}
                onChange={event => {
                  setTitleRegex(event.target.value);
                  setRegexDirty(true);
                  setRegexError('');
                  setRegexStatus('');
                }}
                // Saves when focus leaves, like every other setting field.
                onBlur={() => {
                  if (!regexReady || !regexDirty || !channel) return;
                  setRegexDirty(false);
                  setPending(true);
                  setRegexError('');
                  setRegexStatus('');
                  void updateChannelOverwrites(channel, 'auto_ignore_filter', titleRegex || null)
                    .then(result => {
                      if (result.error || result.status < 200 || result.status >= 300)
                        throw new Error(result.error?.error ?? `Request failed (${result.status})`);
                      setRegexStatus('Saved');
                    })
                    .catch(caught =>
                      setRegexError(
                        caught instanceof Error ? caught.message : 'Could not save filter',
                      ),
                    )
                    .finally(() => setPending(false));
                }}
              />
              {!regexReady &&
                (regexLoad?.channel === channel && regexLoad.error ? (
                  <p role="alert">
                    {regexLoad.error}{' '}
                    <Button
                      variant="default"
                      onClick={() => {
                        setRegexLoad(undefined);
                        setRegexRetry(value => value + 1);
                      }}
                    >
                      <RotateCcw aria-hidden="true" />
                      Retry channel filter
                    </Button>
                  </p>
                ) : (
                  <p role="status">Loading channel filter…</p>
                ))}
              {regexReady && regexStatus && <span role="status">{regexStatus}</span>}
              {regexReady && regexError && (
                <p role="alert" className="text-foreground">
                  {regexError}
                </p>
              )}
            </Card>
          )}
          {search && (
            <Button variant="secondary" onClick={() => setSearch('')}>
              <Eraser aria-hidden="true" />
              Clear search
            </Button>
          )}
          <p className="w-full text-xs text-muted-foreground">
            Bulk updates affect all matches for {patchScope}. Title search is excluded; not limited
            to visible page.
          </p>
          <div className="flex flex-wrap gap-1">
            {(
              [
                ['ignore', 'Ignore', 'secondary', EyeOff],
                ['priority', 'Download now', 'default', DownloadIcon],
                ['clear_error', 'Clear errors', 'secondary', Eraser],
              ] as const
            ).map(([status, label, variant, Icon]) => (
              <Button
                key={status}
                variant={variant}
                disabled={pending || !queueReady}
                onClick={() =>
                  void action(
                    () =>
                      updateDownloadQueueByFilter(
                        'pending',
                        channel,
                        type,
                        errorFilter,
                        status as DownloadQueueStatus,
                      ),
                    label,
                  )
                }
              >
                <Icon aria-hidden="true" />
                {label}
              </Button>
            ))}
          </div>
          <p className="w-full text-xs text-muted-foreground">
            Forget scope: {deleteScope}. The title search and the error filter are excluded; this
            affects every entry matching the status, channel and type. Clear the title search and
            the error filter before deleting.
          </p>
          {confirmForget ? (
            <>
              <Button
                variant="destructive"
                disabled={pending || !queueReady || !!search || !!errorFilter}
                onClick={() => {
                  const channelId = channel;
                  const videoType = type;
                  const scope = deleteScope;
                  void action(
                    () => deleteDownloadQueueByFilter('pending', channelId, videoType),
                    'Filtered queue forgotten',
                    {
                      title: 'Forget filtered queue?',
                      description: `Forget all queue entries matching ${scope}. Title search and error filters are excluded. This affects every entry matching the status, channel and type, not only the visible page.`,
                      actionLabel: 'Forget',
                      variant: 'destructive',
                      icon: Trash2,
                    },
                  ).then(success => {
                    if (success) setConfirmForget(false);
                  });
                }}
              >
                <Trash2 aria-hidden="true" />
                Confirm forget
              </Button>
              <Button variant="secondary" onClick={() => setConfirmForget(false)}>
                <X aria-hidden="true" />
                Cancel
              </Button>
            </>
          ) : (
            <Button
              variant="destructive"
              disabled={pending || !queueReady || !!search || !!errorFilter}
              onClick={() => setConfirmForget(true)}
            >
              <Trash2 aria-hidden="true" />
              Forget filtered
            </Button>
          )}
        </div>
      )}
      {queueReady && list.length === 0 && !queueError && (
        <p className="py-8 text-center text-sm text-muted-foreground">No downloads found.</p>
      )}
      <Collection grid={userConfig.view_style_downloads === 'grid'}>
        {list.map(item => (
          <DownloadItem
            key={`${item.channel_id}_${item.timestamp}_${item.youtube_id}`}
            download={item}
            task={activeTask?.youtube_id === item.youtube_id ? activeTask : undefined}
            grid={userConfig.view_style_downloads === ViewStylesEnum.Grid}
            refresh={refreshList}
          />
        ))}
      </Collection>
      {pagination && (
        <nav
          aria-label="Download pages"
          className="flex flex-wrap items-center justify-center gap-2"
        >
          {pagination.prev_pages?.map(previousPage => (
            <Button
              key={previousPage}
              variant="outline"
              aria-label={`Go to page ${previousPage}`}
              onClick={() => setFilter('page', String(previousPage))}
            >
              {previousPage}
            </Button>
          ))}
          <Button
            variant="outline"
            disabled={previousPage === undefined}
            onClick={() => previousPage !== undefined && setFilter('page', String(previousPage))}
          >
            Previous
          </Button>
          <span className="text-sm">
            Page {currentPage === 0 ? 1 : currentPage}
            {lastPage > 0 ? ` of ${lastPage}` : ''} · {pagination.total_hits} items
          </span>
          <Button
            variant="outline"
            disabled={followingPage === undefined}
            onClick={() => followingPage !== undefined && setFilter('page', String(followingPage))}
          >
            Next
          </Button>
          {pagination.next_pages?.map(nextPage => (
            <Button
              key={nextPage}
              variant="outline"
              aria-label={`Go to page ${nextPage}`}
              onClick={() => setFilter('page', String(nextPage))}
            >
              {nextPage}
            </Button>
          ))}
          {pagination.last_page !== false && pagination.last_page > 0 && (
            <Button
              variant="outline"
              onClick={() => setFilter('page', String(pagination.last_page))}
            >
              Last ({pagination.last_page})
            </Button>
          )}
        </nav>
      )}
    </section>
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
  const action = async (run: () => Promise<unknown>, message: string): Promise<boolean> => {
    if (pending) return false;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const result = (await run()) as { status?: number; error?: { error: string } };
      if (
        result?.error ||
        (result?.status !== undefined && (result.status < 200 || result.status >= 300))
      )
        throw new Error(result.error?.error ?? `Request failed (${result.status})`);
      setNotice(message);
      setRevision(value => value + 1);
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Request failed');
      return false;
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <title>YouTube Archivar | Activity</title>
        <h1 className="text-lg font-semibold">Activity</h1>
        <div className="flex flex-wrap gap-2">
          <AddToQueue
            pending={pending}
            error={error}
            onSubmit={request => action(() => updateDownloadQueue(request), 'Queue updated')}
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
      />
      <NowSection runs={runs} runsError={runsError} />
      <Queue revision={revision} />
    </section>
  );
}

/** Activity: history and open errors, what runs now, and the download queue. */
export default function Activity() {
  const admin = useCanManageApp();
  if (!admin)
    return (
      <Card className="p-4">
        <title>YouTube Archivar | Activity</title>
        <h1 className="text-lg font-semibold">Activity</h1>
        <p role="alert">Administrator access required.</p>
      </Card>
    );
  return <ActivityPage />;
}
