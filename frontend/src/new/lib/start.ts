import { validateStats, type StatRecord } from './settingsStats';

/** A local calendar date as YYYY-MM-DD (the account's own day, not UTC's). */
export function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The greeting for the hour of the day, 0 to 23. */
export function greeting(hour: number): string {
  if (hour < 5) return 'Up late';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

export type Arrival = { date: string; count: number };

/**
 * The chart's days, oldest first, today last. The server lists every day of the range, newest first, in its own
 * time zone, so today is its first entry: the browser's date could be another day near midnight.
 */
export function arrivalDays(history: Arrival[], days = ARRIVAL_DAYS): Arrival[] {
  return [...history].sort((a, b) => a.date.localeCompare(b.date)).slice(-days);
}

export const ARRIVAL_DAYS = 14;

/** The day the unwatched backlog runs out when watching an hour a day, from today. */
export function backlogEnd(unwatchedSeconds: number, today: Date): string {
  const days = Math.ceil(Math.max(0, unwatchedSeconds) / 3600);
  return localDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() + days));
}

/** Whole years between a publishing date and today, 0 within the first year. */
export function yearsSince(published: string, today: Date): number {
  const date = new Date(published);
  if (Number.isNaN(date.getTime())) return 0;
  let years = today.getFullYear() - date.getFullYear();
  if (
    today.getMonth() < date.getMonth() ||
    (today.getMonth() === date.getMonth() && today.getDate() < date.getDate())
  )
    years -= 1;
  return Math.max(0, years);
}

/** Another index than `current` among `length`, from a random number in [0, 1); the same one when it is the only one. */
export function anotherIndex(length: number, current: number, random: number): number {
  if (length < 2) return 0;
  return (current + 1 + Math.floor(random * (length - 1))) % length;
}

export type StartStats = {
  videos: number;
  playtime: number;
  size: number;
  channels: number;
  watched: { items: number; share: number };
  unwatched: number;
  history: Arrival[];
};

const numberOf = (item: StatRecord | undefined, key: string, what: string) => {
  const value = item?.[key];
  if (typeof value !== 'number') throw new Error(`Statistics response is missing ${what}.`);
  return value;
};
const part = (raw: StatRecord, key: string) => {
  const value = raw[key];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Statistics response is missing required fields.');
  return value;
};

/** Checks the statistics the start page reads and keeps what it shows. */
export function validateStart(raw: {
  video: unknown;
  channel: unknown;
  watch: unknown;
  history: unknown;
}): StartStats {
  const video = validateStats(raw.video, ['doc_count', 'duration', 'media_size']) as StatRecord;
  const channel = validateStats(raw.channel, ['doc_count']) as StatRecord;
  const watch = validateStats(raw.watch, ['watched', 'unwatched']) as StatRecord;
  const history = validateStats(raw.history);
  if (!Array.isArray(history)) throw new Error('Invalid additions statistics.');
  const watched = part(watch, 'watched');
  return {
    videos: numberOf(video, 'doc_count', 'the video count'),
    playtime: numberOf(video, 'duration', 'the playtime'),
    size: numberOf(video, 'media_size', 'the media size'),
    channels: numberOf(channel, 'doc_count', 'the channel count'),
    watched: {
      items: numberOf(watched, 'items', 'the watched count'),
      share: numberOf(watched, 'progress', 'the watched share'),
    },
    unwatched: numberOf(part(watch, 'unwatched'), 'duration', 'the unwatched playtime'),
    history: history.map(item => {
      const row = item as StatRecord;
      if (typeof row?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date))
        throw new Error('Invalid additions date.');
      return { date: row.date, count: numberOf(row, 'count', 'a day count') };
    }),
  };
}

/** A length of time in whole hours, or minutes below one hour: "120 h", "45 min". */
export function hoursText(seconds: number): string {
  const format = new Intl.NumberFormat();
  return seconds >= 3600
    ? `${format.format(Math.round(seconds / 3600))} h`
    : `${format.format(Math.round(Math.max(0, seconds) / 60))} min`;
}

const plural = (count: number, one: string, other: string) =>
  `${new Intl.NumberFormat().format(count)} ${count === 1 ? one : other}`;

/** The one line under the greeting: what arrived today, what waits, what is being listened to. */
export function startSummary(stats: StartStats, listening: number): string {
  const arrived = arrivalDays(stats.history).at(-1)?.count ?? 0;
  return [
    arrived
      ? `${plural(arrived, 'new video', 'new videos')} arrived today`
      : 'Nothing new arrived today',
    `${hoursText(stats.unwatched)} of video waiting`,
    ...(listening ? [`${plural(listening, 'audiobook', 'audiobooks')} in progress`] : []),
  ].join(' · ');
}
