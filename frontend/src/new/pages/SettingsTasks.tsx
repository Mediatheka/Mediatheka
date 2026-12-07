import { useEffect, useState, type ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';
import { useTaskStop } from '../components/TaskNotifications';
import { SettingsGroup, SettingsLoad } from '../components/SettingsRows';
import { pollWhileActive, taskPercent } from '../lib/download';
import { requestJson, settingsError } from '../lib/settings';
import {
  keyFinishedGroups,
  runFinishedAt,
  runStatusLabel,
  validateTaskRuns,
  FINISHED_GROUP_LIMIT,
  type TaskRun,
  type TaskRuns,
} from '../lib/taskRuns';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Progress } from '../ui/progress';
import { cn } from '../lib/utils';

const number = new Intl.NumberFormat();

function RunHeading({ run }: { run: TaskRun }) {
  return (
    <>
      <span className="text-sm font-medium">{run.title}</span>
      <Badge variant={run.status === 'FAILURE' ? 'destructive' : 'secondary'}>
        {runStatusLabel(run)}
      </Badge>
    </>
  );
}

function RunList({
  runs,
  empty,
  children,
}: {
  runs: TaskRun[];
  empty: string;
  children: (run: TaskRun) => ReactNode;
}) {
  if (!runs.length) return <p className="px-4 py-2 text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="divide-y">
      {runs.map(run => (
        <li key={run.task_id} className="space-y-1 px-4 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <RunHeading run={run} />
          </div>
          {children(run)}
        </li>
      ))}
    </ul>
  );
}

function FinishedSummary({ run }: { run: TaskRun }) {
  const failed = run.status === 'FAILURE';
  return (
    <>
      <span className="block text-xs text-muted-foreground">
        Finished <time dateTime={run.date_done ?? undefined}>{runFinishedAt(run)}</time>
      </span>
      {run.result && (
        <span className={cn('block text-sm whitespace-pre-wrap', failed && 'text-destructive')}>
          {failed ? `Error: ${run.result}` : run.result}
        </span>
      )}
    </>
  );
}

function Finished({ run }: { run: TaskRun }) {
  return (
    <>
      <FinishedSummary run={run} />
      {run.traceback && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Error details</summary>
          <pre className="mt-1 overflow-x-auto whitespace-pre-wrap">{run.traceback}</pre>
        </details>
      )}
    </>
  );
}

function FinishedList({ groups }: { groups: TaskRuns['finished'] }) {
  const [history, setHistory] = useState(() => ({ groups, rows: keyFinishedGroups(groups) }));
  if (history.groups !== groups) {
    setHistory({ groups, rows: keyFinishedGroups(groups, history.rows) });
  }
  if (!history.rows.length)
    return <p className="px-4 py-2 text-sm text-muted-foreground">No finished tasks yet.</p>;
  return (
    <ul className="divide-y">
      {history.rows.map(({ key, runs: group }) => {
        const [latest] = group;
        return (
          <li key={key} className="space-y-1 px-4 py-2">
            {group.length === 1 ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <RunHeading run={latest} />
                </div>
                <Finished run={latest} />
              </>
            ) : (
              <details>
                <summary className="cursor-pointer space-y-1">
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <RunHeading run={latest} />
                    <span className="text-xs text-muted-foreground">
                      {number.format(group.length)} runs
                    </span>
                  </span>
                  <FinishedSummary run={latest} />
                </summary>
                <div className="mt-2 border-s">
                  <RunList runs={group} empty="">
                    {run => <Finished run={run} />}
                  </RunList>
                </div>
              </details>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The task list: what waits, what runs and what finished recently. */
/** @public Loaded by new-settings-tasks.mjs through SSR. */
export function TaskRunsView({ runs }: { runs: TaskRuns }) {
  const { error, controls } = useTaskStop();
  return (
    <>
      {error && (
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <SettingsGroup title={`Waiting (${number.format(runs.waiting.length)})`}>
        <RunList runs={runs.waiting} empty="No tasks waiting.">
          {run =>
            run.messages.length > 0 && (
              <p className="text-xs text-muted-foreground">{run.messages.at(-1)}</p>
            )
          }
        </RunList>
      </SettingsGroup>
      <SettingsGroup title={`Running (${number.format(runs.running.length)})`}>
        <RunList runs={runs.running} empty="No tasks running.">
          {run => (
            <>
              {run.messages.length > 0 && (
                <p className="text-sm whitespace-pre-wrap">{run.messages.join('\n')}</p>
              )}
              {run.progress !== null && (
                <div className="space-y-1">
                  <Progress
                    value={taskPercent(run.progress)}
                    aria-label={`${run.title} progress`}
                  />
                  <p className="text-xs text-muted-foreground">{taskPercent(run.progress)}%</p>
                </div>
              )}
              {controls({
                id: run.task_id,
                title: run.title,
                api_stop: run.api_stop,
                command: run.command,
              })}
            </>
          )}
        </RunList>
      </SettingsGroup>
      <SettingsGroup
        title="Finished"
        help={`Up to ${FINISHED_GROUP_LIMIT} rows from the latest 1,000 finished runs, newest first. Times are local.`}
      >
        <FinishedList groups={runs.finished} />
      </SettingsGroup>
    </>
  );
}

export default function SettingsTasks() {
  const [runs, setRuns] = useState<TaskRuns>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(
    () =>
      pollWhileActive(
        async () => validateTaskRuns(await requestJson<unknown>('/api/task/runs/?grouped=1')),
        value => {
          setRuns(value);
          setError('');
          return value.waiting.length + value.running.length > 0;
        },
        busy => (busy ? 1000 : 5000),
        caught => setError(settingsError(caught)),
      ),
    [revision],
  );
  return (
    <div className="mx-auto max-w-4xl space-y-5">
      {runs ? (
        <>
          {error && (
            <SettingsLoad
              name="tasks"
              error={error}
              retry={() => setRevision(value => value + 1)}
            />
          )}
          <TaskRunsView runs={runs} />
        </>
      ) : (
        <SettingsLoad name="tasks" error={error} retry={() => setRevision(value => value + 1)} />
      )}
    </div>
  );
}
