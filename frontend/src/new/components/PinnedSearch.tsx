import { Search } from 'lucide-react';
import { Input } from '../ui/input';

/**
 * The search of a filter or ignored-videos page: it narrows only that page's own list, and stays in view
 * while the list scrolls. The negative margin and the padding keep the page's spacing above it once pinned.
 */
/** The server takes no longer search; the field stops there, so a long paste still searches. */
const SEARCH_MAX = 200;

export function PinnedSearch({
  id,
  value,
  onChange,
  placeholder,
  status,
  error,
  belowNav,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** What the search found, announced once there is one. */
  status?: string;
  /** Why the search could not run. */
  error?: string;
  /** In Settings the topic row is pinned above; the search pins right beneath it, tucked under its border. */
  belowNav: boolean;
}) {
  return (
    <div
      className={`sticky z-10 -mx-1 -mt-4 space-y-1 bg-background px-1 pt-4 pb-3 ${belowNav ? 'top-9' : 'top-0'}`}
    >
      <h2 className="px-1 pb-1 text-sm font-semibold">
        <label htmlFor={id}>Search</label>
      </h2>
      <div className="relative">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          id={id}
          type="search"
          className="pl-9"
          autoComplete="off"
          maxLength={SEARCH_MAX}
          aria-invalid={Boolean(error) || undefined}
          aria-describedby={`${id}-status`}
          value={value}
          placeholder={placeholder}
          onChange={event => onChange(event.target.value)}
        />
      </div>
      <p
        id={`${id}-status`}
        role="status"
        className="px-1 text-sm text-muted-foreground empty:hidden"
      >
        {error ? <span className="text-destructive">{error}</span> : status}
      </p>
    </div>
  );
}
