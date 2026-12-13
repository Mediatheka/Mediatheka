import type { ReactNode } from 'react';
import { Badge } from '../ui/badge';

export function ContentHeading({
  title,
  count,
  summary,
  children,
}: {
  title: string;
  count?: number;
  summary?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h1>
        {count !== undefined && (
          <Badge variant="secondary" className="tabular-nums">
            {count.toLocaleString()}
          </Badge>
        )}
        {summary && <span className="text-sm text-muted-foreground tabular-nums">{summary}</span>}
      </div>
      {children && <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}
