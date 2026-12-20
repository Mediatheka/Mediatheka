import { useMatch } from 'react-router-dom';
import Routes from '../routes';
import { CalendarClock } from 'lucide-react';
import { Badge } from '../ui/badge';
import { episodeLabel, sourceOf, variantBadge } from '../lib/sources';
import { expiryOf } from '../lib/expiry';

type Item = {
  source?: string;
  variant?: string | null;
  season?: number | null;
  episode?: number | null;
};

/** The source, season and episode and a non-standard variant of an item; nothing for a YouTube item. */
export function SourceBadges({ item }: { item: Item }) {
  if (!item.source) return null;
  const source = sourceOf(item);
  const variant = variantBadge(item);
  const episode = episodeLabel(item);
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge variant="outline" title={source.label}>
        <span className="sr-only">Source: </span>
        {source.filterLabel}
      </Badge>
      {variant && <Badge variant="secondary">{variant}</Badge>}
      {episode && <span>{episode}</span>}
    </span>
  );
}

/** Until when the source offers an item that is not archived yet; marked when that is within a week. */
function ExpiryNotice({
  item,
  now,
  details,
}: {
  item: Item & { available_until?: number | null };
  now?: number;
  details: boolean;
}) {
  const videos = useMatch(Routes.Videos);
  const expiry = expiryOf(item, now);
  if (!expiry || (videos && !expiry.soon)) return null;
  const text =
    details && !expiry.soon
      ? `Available on ${sourceOf(item).label} until ${expiry.date}`
      : expiry.text;
  return (
    // A notice can run long (date, time and hours left): it wraps within the width it gets instead of keeping one
    // line, so that it never clips in a narrow card nor pushes a title aside.
    <Badge
      variant={expiry.soon ? 'destructive' : 'outline'}
      data-expiry={expiry.soon ? 'soon' : 'later'}
      className="max-w-full shrink justify-start rounded-md text-left whitespace-normal"
    >
      <CalendarClock aria-hidden="true" />
      <time dateTime={expiry.dateTime}>{text}</time>
    </Badge>
  );
}

/**
 * Whether an item is still offered, the one presentation every layout uses: gone once its source dropped it, else
 * until when it is offered. Lists say this for non-YouTube items only, so YouTube lists look as they did; video
 * details say it for every source.
 */
export function Availability({
  item,
  now,
  everySource = false,
}: {
  item: Item & { active?: boolean; available_until?: number | null };
  now?: number;
  everySource?: boolean;
}) {
  if (!item.source && !everySource) return null;
  if (item.active === false) return <span data-availability="gone">{sourceOf(item).gone}</span>;
  return <ExpiryNotice item={item} now={now} details={everySource} />;
}

/**
 * The source badges and availability of a table row, as a line of their own below the title: the title row does not
 * wrap, so anything beside the title would squeeze it. Nothing for a YouTube item.
 */
export function SourceLine({
  item,
}: {
  item: Item & { active?: boolean; available_until?: number | null };
}) {
  if (!item.source) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      <SourceBadges item={item} />
      <Availability item={item} />
    </div>
  );
}
