import type { ReactNode } from 'react';
import {
  CalendarClock,
  CircleAlert,
  CircleCheck,
  CircleSlash,
  CircleStop,
  Clock,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '../lib/utils';
import { runFinishedAt, type TaskItemState } from '../lib/taskRuns';
import { taskPercent } from '../lib/download';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Progress } from '../ui/progress';
import { countOf } from '../lib/plural';

const STATES: Record<
  TaskItemState,
  {
    label: string;
    icon: LucideIcon;
    badge: 'secondary' | 'outline' | 'destructive';
    spin?: boolean;
  }
> = {
  scheduled: { label: 'Scheduled', icon: CalendarClock, badge: 'outline' },
  waiting: { label: 'Waiting', icon: Clock, badge: 'outline' },
  running: { label: 'Running', icon: LoaderCircle, badge: 'secondary', spin: true },
  stopping: { label: 'Stopping', icon: CircleStop, badge: 'secondary' },
  succeeded: { label: 'Succeeded', icon: CircleCheck, badge: 'secondary' },
  failed: { label: 'Failed', icon: CircleAlert, badge: 'destructive' },
  stopped: { label: 'Stopped', icon: CircleSlash, badge: 'secondary' },
};

// States of a task still to come or under way: they show progress and messages, not a finish time.
const ACTIVE: TaskItemState[] = ['scheduled', 'waiting', 'running', 'stopping'];

/**
 * The one component that shows a task. line is a history row on the Activity page: one line ending in action.
 * compact is the activity popover: the last message only, clamped. full is Now and the history sheet: every message,
 * the error details and folded earlier runs. The state shows by icon and text, never by colour alone.
 */
export function TaskItem({
  title,
  state,
  progress,
  messages = [],
  result,
  traceback,
  finishedAt,
  runs,
  onStop,
  stopPending = false,
  stopDisabled = false,
  detail = 'full',
  note,
  action,
  children,
}: {
  title: string;
  state: TaskItemState;
  progress?: number | null;
  messages?: string[];
  result?: string | null;
  traceback?: string | null;
  finishedAt?: string | null;
  /** How many runs a folded row stands for; earlier runs go in children. */
  runs?: number;
  onStop?: () => void;
  /** This row's stop request is on its way: its Stop reads Stopping…. */
  stopPending?: boolean;
  /** Some stop request is on its way: Stop waits on every row, one request at a time. */
  stopDisabled?: boolean;
  detail?: 'line' | 'compact' | 'full';
  /** A short fact shown after the state, e.g. how many of a run's videos are done. */
  note?: string;
  /** Shown at the end of the row, beside Stop, e.g. the button that opens the history or a run's videos. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { label, icon: Icon, badge, spin } = STATES[state];
  if (detail === 'line') {
    const finished = !ACTIVE.includes(state);
    const summary = finished
      ? [
          runFinishedAt({ date_done: finishedAt ?? null }),
          result && (state === 'failed' ? `Error: ${result}` : result),
        ]
      : [
          progress === null || progress === undefined ? undefined : `${taskPercent(progress)}%`,
          messages.at(-1),
        ];
    const text = summary.filter(Boolean).join(' · ');
    // Wraps on narrow screens: the summary takes its own line before the actions leave the row.
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Icon
          aria-hidden="true"
          className={cn(
            'size-4 shrink-0',
            state === 'failed' ? 'text-destructive' : 'text-muted-foreground',
            spin && 'motion-safe:animate-spin',
          )}
        />
        <span className="shrink-0 text-sm font-medium">{title}</span>
        <Badge variant={badge}>{label}</Badge>
        {text && (
          <span
            className={cn(
              'min-w-0 shrink grow basis-full truncate text-sm text-muted-foreground sm:basis-0',
              state === 'failed' && 'text-destructive',
            )}
          >
            {text}
          </span>
        )}
        {action && <div className="ms-auto flex shrink-0 flex-wrap gap-2">{action}</div>}
      </div>
    );
  }
  const compact = detail === 'compact';
  const active = ACTIVE.includes(state);
  const percent = progress === null || progress === undefined ? undefined : taskPercent(progress);
  // A bare percentage message repeats the progress the row already shows.
  const lines = messages.filter(message => !/^\s*\d+(\.\d+)?\s*%\s*$/.test(message));
  const failed = state === 'failed';
  return (
    <div className="space-y-1.5">
      {active && percent !== undefined && (
        <Progress value={percent} aria-label={`${title} progress`} />
      )}
      <div className="flex items-start gap-2">
        <Icon
          aria-hidden="true"
          className={cn(
            'mt-0.5 size-4 shrink-0',
            failed ? 'text-destructive' : 'text-muted-foreground',
            spin && 'motion-safe:animate-spin',
          )}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={cn('text-sm font-medium', compact && 'line-clamp-1')}>{title}</span>
            <Badge variant={badge}>{label}</Badge>
            {note && <span className="text-sm text-muted-foreground">{note}</span>}
            {runs !== undefined && runs > 1 && (
              <span className="text-xs text-muted-foreground">{countOf(runs, 'run', 'runs')}</span>
            )}
          </div>
        </div>
        {(action || (onStop && state === 'running')) && (
          <div className="ms-auto flex shrink-0 flex-wrap justify-end gap-2">
            {action}
            {onStop && state === 'running' && (
              <Button
                variant="secondary"
                disabled={stopPending || stopDisabled}
                aria-label={`Stop ${title}`}
                onClick={onStop}
              >
                <CircleStop aria-hidden="true" />
                {stopPending ? 'Stopping…' : 'Stop'}
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="space-y-1 ps-6">
        {active && (lines.length > 0 || percent !== undefined) && (
          <p
            className={cn(
              'text-sm text-muted-foreground',
              compact ? 'line-clamp-1 text-xs' : 'whitespace-pre-wrap',
            )}
          >
            {percent !== undefined && <span className="tabular-nums">{percent}%</span>}
            {percent !== undefined && lines.length > 0 && ' · '}
            {(compact ? lines.slice(-1) : lines).join('\n')}
          </p>
        )}
        {!active && (
          <>
            <p className="text-xs text-muted-foreground">
              Finished{' '}
              <time dateTime={finishedAt ?? undefined}>
                {runFinishedAt({ date_done: finishedAt ?? null })}
              </time>
            </p>
            {result && (
              <p
                className={cn(
                  'text-sm',
                  compact ? 'line-clamp-2' : 'whitespace-pre-wrap',
                  failed && 'text-destructive',
                )}
              >
                {failed ? `Error: ${result}` : result}
              </p>
            )}
            {!compact && traceback && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">Error details</summary>
                <pre className="mt-1 overflow-x-auto whitespace-pre-wrap">{traceback}</pre>
              </details>
            )}
          </>
        )}
        {!compact && children && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">Earlier runs</summary>
            <div className="mt-2 space-y-3 border-s ps-3">{children}</div>
          </details>
        )}
      </div>
    </div>
  );
}
