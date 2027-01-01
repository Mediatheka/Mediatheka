export { duration } from '../videoMetadata';

export function videoTypeLabel(type: string): string | undefined {
  switch (type) {
    case 'shorts':
      return 'Short';
    case 'streams':
      return 'Live Stream';
    case 'videos':
      return 'Video';
  }
}

/** The index stores date-only uploads as midnight UTC without a precision flag. */
export function publishedAt(value: string | number | null | undefined): string {
  if (value == null || value === '') return 'Unknown Date';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const stamp = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  const instant = typeof stamp === 'number' ? new Date(stamp * 1000) : new Date(stamp);
  if (!Number.isFinite(instant.getTime())) return 'Unknown Date';
  const utc = instant.toISOString();
  if (utc.endsWith('T00:00:00.000Z')) return utc.slice(0, 10);
  const local = new Date(instant.getTime() - instant.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16).replace('T', ' ');
}

/** The name a downloaded video is saved under: its title, without what file systems refuse. */
export function videoFileName(title: string): string {
  const name = [...title.normalize('NFC')]
    .map(char => (char < ' ' || char === '\u007f' ? ' ' : /[/\\|]/.test(char) ? '-' : char))
    .filter(char => !/[:*?"<>]/.test(char))
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '');
  const short = [...name]
    .slice(0, 120)
    .join('')
    .replace(/[.\s]+$/, '');
  return `${short || 'Video'}.mp4`;
}
