export { duration } from '../videoMetadata';

export function videoTypeLabel(type: string): string | undefined {
  switch (type) {
    case 'shorts':
      return 'Short';
    case 'streams':
      return 'Live stream';
    case 'videos':
      return 'Video';
  }
}
