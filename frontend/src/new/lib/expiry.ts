import { countOf } from './plural';
import { isoDateTime } from './settingsApplication';

const DAY = 86400;
/** Within this many days an end date counts as soon. */
const EXPIRY_SOON_DAYS = 7;

export type Expiry = Readonly<{
  /** The viewer's calendar date. */
  date: string;
  /** For a time element: the date, with the local time once less than a day is left. */
  dateTime: string;
  soon: boolean;
  text: string;
}>;

const HOUR = 3600;

/** Local midnight of an instant, so that days count as the viewer's calendar does. */
function startOfDay(time: number): number {
  const day = new Date(time);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}

/**
 * When an item leaves its source (available_until, epoch seconds), in the viewer's local date and 24-hour time,
 * and whether that is within a week of now; null when the source named no date or it has passed. Less than a day
 * ahead it reads in hours with the time, so that minutes left never read as a day.
 */
export function expiryOf(
  item: { available_until?: number | null },
  now: number = Date.now(),
): Expiry | null {
  const until = item.available_until;
  if (until == null || !Number.isFinite(until) || until * 1000 <= now) return null;
  const [date = '', time = ''] = isoDateTime(until).split(' ');
  const left = until - now / 1000;
  // The same calendar day is today even when it holds 24 hours or more, as on the night the clocks go back.
  const today = startOfDay(until * 1000) === startOfDay(now);
  if (left < DAY || today) {
    const hours = Math.floor(left / HOUR);
    const within = hours < 1 ? 'in less than an hour' : `in ${countOf(hours, 'hour', 'hours')}`;
    return {
      date,
      dateTime: `${date}T${time}`,
      soon: true,
      text: today
        ? `Leaves the Mediathek today at ${time}, ${within}`
        : `Leaves the Mediathek on ${date} at ${time}, ${within}`,
    };
  }
  const soon = left <= EXPIRY_SOON_DAYS * DAY;
  const days = Math.round((startOfDay(until * 1000) - startOfDay(now)) / (DAY * 1000));
  return {
    date,
    dateTime: date,
    soon,
    text: soon
      ? `Leaves the Mediathek on ${date}, in ${countOf(days, 'day', 'days')}`
      : `Available until ${date}`,
  };
}
