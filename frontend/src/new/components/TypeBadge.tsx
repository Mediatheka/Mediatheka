import { videoTypeLabel } from '../lib/videoMetadata';
import { cn } from '../lib/utils';
import { Badge } from '../ui/badge';

// Each kind of item keeps one palette colour across the app; the label always names it, so colour is never the only
// cue. chart-4 (red) stays out: it reads as an error next to Failed.
const TYPE_COLOURS: Record<string, string> = {
  videos: 'bg-chart-5/15 text-chart-5',
  shorts: 'bg-chart-2/15 text-chart-2',
  streams: 'bg-chart-1/15 text-chart-1',
  audiobook: 'bg-chart-3/15 text-chart-3',
};

/** The kind of an item (Video, Short, Live stream, Audiobook) as a pill in its palette colour. */
export function TypeBadge({ type }: { type: string }) {
  const label = type === 'audiobook' ? 'Audiobook' : (videoTypeLabel(type) ?? type);
  return (
    <Badge variant="outline" className={cn('border-transparent', TYPE_COLOURS[type])}>
      {label}
    </Badge>
  );
}

export function CoverTypeBadge({ type }: { type: string }) {
  return (
    <span className="pointer-events-none absolute top-2 left-2 flex rounded-full bg-background shadow-sm">
      <TypeBadge type={type} />
    </span>
  );
}
