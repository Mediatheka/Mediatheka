import type { ReactNode } from 'react';
import {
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

const STATES: Record<
  TaskItemState,
  {
    label: string;
    icon: LucideIcon;
    badge: 'secondary' | 'outline' | 'destructive';
    spin?: boolean;
  }
> = {
  waiting: { label: 'Waiting', icon: Clock, badge: 'outline' },
  running: { label: 'Running', icon: LoaderCircle, badge: 'secondary', spin: true },
  stopping: { label: 'Stopping', icon: CircleStop, badge: 'secondary' },
  succeeded: { label: 'Succeeded', icon: CircleCheck, badge: 'secondary' },
  failed: { label: 'Failed', icon: CircleAlert, badge: 'destructive' },
  stopped: { label: 'Stopped', icon: CircleSlash, badge: 'secondary' },
};

const number = new Intl.NumberFormat();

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
  /** Shown at the end of a line item, e.g. the button that opens the history. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { label, icon: Icon, badge, spin } = STATES[state];
  if (detail === 'line') {
    const finished = !(state === 'running' || state === 'stopping' || state === 'waiting');
    const summary = finished
      ? [
          runFinishedAt({ date_done: finishedAt ?? null }),
          result && (state === 'failed' ? `Error: ${result}` : result),
        ]
      : [
          progress === null || progress === undefined ? undefined : `${taskPercent(progress)}%`,
          messages.at(-1),
        ];
    return (
      <div className="flex min-w-0 items-center gap-2">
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
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-sm text-muted-foreground',
            state === 'failed' && 'text-destructive',
          )}
        >
          {summary.filter(Boolean).join(' · ')}
        </span>
        {action}
      </div>
    );
  }
  const compact = detail === 'compact';
  const active = state === 'running' || state === 'stopping' || state === 'waiting';
  const percent = progress === null || progress === undefined ? undefined : taskPercent(progress);
  const last = messages.at(-1);
  const failed = state === 'failed';
  return (
    <div className="space-y-1.5">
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
            {runs !== undefined && runs > 1 && (
              <span className="text-xs text-muted-foreground">{number.format(runs)} runs</span>
            )}
          </div>
        </div>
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
      <div className="space-y-1 ps-6">
        {active && percent !== undefined && (
          <Progress value={percent} aria-label={`${title} progress`} />
        )}
        {active &&
          (compact || !messages.length ? (
            (percent !== undefined || last) && (
              <p className="line-clamp-1 text-xs text-muted-foreground">
                {[percent !== undefined ? `${percent}%` : undefined, last]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )
          ) : (
            <>
              {percent !== undefined && <p className="text-xs text-muted-foreground">{percent}%</p>}
              <p className="text-sm whitespace-pre-wrap">{messages.join('\n')}</p>
            </>
          ))}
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
