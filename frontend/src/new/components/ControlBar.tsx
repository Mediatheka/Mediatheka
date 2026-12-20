import { Input } from '../ui/input';
import { useMobile } from '../lib/buttonSize';
import { RotateCcw, SlidersHorizontal, Search } from 'lucide-react';
import { useRef, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { TooltipProvider } from '../ui/tooltip';

function QueryField({
  value,
  commit,
  label,
  edit,
}: {
  value: string;
  commit: (q: string) => void;
  label: string;
  edit: (q: string) => void;
}) {
  return (
    <Input
      aria-label={label}
      type="search"
      className="ps-9"
      autoComplete="off"
      placeholder={label.toLowerCase().replace(/^search /, 'Search ')}
      value={value}
      onChange={event => edit(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit(value);
        }
      }}
    />
  );
}

export function ControlBar({
  search,
  summary,
  label,
  filters,
  sort,
  actions,
  changed,
  reset,
}: {
  summary?: string;
  search: { value: string; label: string; commit: (q: string) => void; edit: (q: string) => void };
  label: string;
  filters: ReactNode;
  sort?: ReactNode;
  actions?: ReactNode;
  changed: number;
  reset: () => void;
}) {
  const compact = useMobile();
  const heading = useRef<HTMLDivElement>(null);
  const resetButton = changed > 0 && (
    <Button
      size="icon"
      variant="ghost"
      aria-label="Reset Filters and Sort"
      title="Reset Filters and Sort"
      onClick={reset}
    >
      <RotateCcw aria-hidden="true" />
    </Button>
  );
  return (
    <TooltipProvider>
      <div className="@container min-w-0">
        {summary && (
          <p className="mb-2 text-sm text-muted-foreground @min-[58rem]:hidden">{summary}</p>
        )}
        <div className="grid min-w-0 items-center gap-2 @min-[46rem]:grid-cols-[minmax(0,1fr)_32rem]">
          <div className="relative min-w-0">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <QueryField {...search} />
          </div>
          <div role="group" aria-label={label} className="@container">
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant={changed ? 'default' : 'secondary'}
                      className="w-full max-w-48 gap-1.5"
                      aria-label={
                        changed ? `Filter and Sort, ${changed} Changed` : 'Filter and Sort'
                      }
                    >
                      <SlidersHorizontal aria-hidden="true" />
                      <span className="@max-[20rem]:sr-only">Filters</span>
                      {changed > 0 && (
                        <span className="rounded-full bg-background px-1.5 text-xs text-foreground @max-[21rem]:absolute @max-[21rem]:-top-1 @max-[21rem]:right-0">
                          {changed}
                        </span>
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="start"
                    onOpenAutoFocus={event => {
                      // Focusing the first segment would immediately cover the heading with a tooltip.
                      event.preventDefault();
                      heading.current?.focus();
                    }}
                    aria-label="Filter and Sort"
                    className="w-96 max-w-[calc(100vw-1.5rem)] max-h-(--radix-popover-content-available-height) space-y-3 overflow-auto"
                  >
                    <div
                      ref={heading}
                      tabIndex={-1}
                      className="flex items-center justify-between font-semibold outline-none"
                    >
                      {sort && compact ? 'Filter and Sort' : 'Filters'}
                      {resetButton}
                    </div>
                    <div className="flex flex-col gap-3">{filters}</div>
                    {sort && compact && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-sm">
                        Sort By{sort}
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
              </div>
              {!compact && sort}
              {actions}
            </div>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
