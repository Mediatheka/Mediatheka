import { readSelection, readSubscription, searchFilters, selectionToken } from './searchFilters.ts';
import type { VideoTypes } from '../../api/loader/loadVideoListByPage';
import { SOURCE_NAMES, type SourceName } from './sources.ts';

export type CollectionKind = 'videos' | 'channels' | 'playlists' | 'books' | 'archive';
type Direction = 'asc' | 'desc';
export type SortOption<Key extends string = string> = readonly [Key, string, Direction | null];
export const videoTypeLabels: Record<string, string> = {
  videos: 'Videos',
  shorts: 'Shorts',
  streams: 'Streams',
};

export function videoTypeSummary(value = 'all') {
  if (value === 'all') return 'All Video Types';
  if (value === 'none') return 'No Video Types';
  return value
    .split(',')
    .map(type => videoTypeLabels[type])
    .join(', ');
}

export const progressLabels = {
  new: 'Unstarted',
  progress: 'Ongoing',
  finished: 'Finished',
};
export const progressKeys = ['new', 'progress', 'finished'] as const;
export type Status =
  | keyof typeof progressLabels
  | 'unfinished'
  | 'new,finished'
  | 'progress,finished'
  | 'none';
export function progressValues(value?: Status) {
  return !value
    ? [...progressKeys]
    : value === 'unfinished'
      ? ['new', 'progress']
      : value === 'none'
        ? []
        : value.split(',');
}
export function progressFilter(values: string[]): Status | undefined {
  const chosen = progressKeys.filter(key => values.includes(key));
  return chosen.length === 3
    ? undefined
    : chosen.join(',') === 'new,progress'
      ? 'unfinished'
      : ((chosen.join(',') || 'none') as Status);
}
export type Selection = {
  terms: string;
  status?: Status;
  videoType?: string;
  category?: 'regular' | 'custom' | 'none';
  followed: boolean;
  subscribed: boolean | null | 'none';
  /** The sources of channels or videos, comma-separated as the server takes them; every source without it. */
  source?: string;
  by: string;
  order: Direction;
};
const types: Record<string, VideoTypes> = {
  video: 'videos',
  videos: 'videos',
  short: 'shorts',
  shorts: 'shorts',
  stream: 'streams',
  streams: 'streams',
  live: 'streams',
};
const aliases: Record<string, string> = {
  new: 'new',
  'not-started': 'new',
  unstarted: 'new',
  ongoing: 'progress',
  'not-finished': 'new,progress',
  progress: 'progress',
  'in-progress': 'progress',
  finished: 'finished',
  watched: 'finished',
  unfinished: 'new,progress',
  unwatched: 'new,progress',
};
export const direction = (option: SortOption) =>
  option[2] ?? (option[0] === 'relevance' ? 'desc' : 'asc');
export function parseCollection<Key extends string>(
  query: string,
  kind: CollectionKind,
  sorts: readonly SortOption<Key>[],
  available?: VideoTypes[],
  /** Whether the collection's request can name a source; elsewhere source: stays a search word. */
  sources = false,
) {
  const terms: string[] = [];
  let sort = sorts[0],
    order = direction(sort);
  const state: Selection = { terms: '', by: sort[0], order, followed: false, subscribed: null };
  let tokens: string[] = query.match(/(?:[^\s"]+|"[^"]*"?)+/gu) ?? [];
  if (kind !== 'channels') {
    const progress = readSelection(tokens, 'status', progressKeys, aliases);
    if (progress.explicit) state.status = progressFilter(progress.selected);
    tokens = progress.rest;
  }
  if (kind === 'videos' && available?.length !== 0) {
    const choices = available ?? ['videos', 'shorts', 'streams'];
    const result = readSelection(tokens, 'type', choices, types);
    if (result.explicit && (result.selected.length !== choices.length || choices.length === 1))
      state.videoType = result.selected.join(',') || 'none';
    tokens = result.rest;
  }
  if (kind === 'playlists') {
    const result = readSelection(tokens, 'type', ['regular', 'custom'] as const, {
      youtube: 'regular',
    });
    if (result.selected.length < 2) state.category = result.selected[0] ?? 'none';
    tokens = result.rest;
  }
  if (sources && (kind === 'channels' || kind === 'videos')) {
    const result = readSelection(tokens, 'source', SOURCE_NAMES);
    if (result.selected.length < SOURCE_NAMES.length)
      state.source = result.selected.join(',') || 'none';
    tokens = result.rest;
  }
  if (kind === 'playlists' || kind === 'channels') {
    const { rest, value } = readSubscription(tokens);
    state.subscribed = value === 'none' ? 'none' : value === undefined ? null : value === 'yes';
    tokens = rest;
  }
  for (const token of tokens) {
    const [key, value, dir, extra] = token.toLowerCase().split(':');
    if (key === 'sort' && value && !extra) {
      const option = sorts.find(item => item[0] === value);
      if (option && (dir === undefined || dir === 'asc' || dir === 'desc')) {
        sort = option;
        order = dir ?? direction(option);
        continue;
      }
      if (!dir && (value === 'desc' || value === 'asc')) {
        order = value;
        continue;
      }
    }
    if (value && dir === undefined) {
      if (key === 'followed' && kind === 'channels' && ['yes', 'no'].includes(value)) {
        state.followed = value === 'yes';
        continue;
      }
    }
    terms.push(token);
  }
  state.terms = terms.join(' ');
  if (kind === 'archive' && state.status && !searchFilters(state.terms).supportsProgress)
    state.status = undefined;
  return { ...state, by: sort[0], order };
}
/** The sources a selection's source filter keeps, in the filter's order; every source without one. */
export function sourceSelection(source?: string): SourceName[] {
  if (source === undefined) return [...SOURCE_NAMES];
  const chosen = source.split(',');
  return SOURCE_NAMES.filter(name => chosen.includes(name));
}
export function archiveRequest(state: Selection) {
  return [state.terms, state.status && 'status:' + state.status].filter(Boolean).join(' ');
}
export function formatCollection(state: Selection, sorts: readonly SortOption[]) {
  return [
    state.videoType &&
      selectionToken(
        'type',
        state.videoType === 'none' ? [] : state.videoType.split(',').map(t => t.replace(/s$/, '')),
        ['video', 'short', 'stream'],
      ),
    state.category && 'type:' + state.category,
    state.source && selectionToken('source', sourceSelection(state.source), SOURCE_NAMES),
    state.status && selectionToken('status', progressValues(state.status), progressKeys),
    state.followed && 'followed:yes',
    state.subscribed !== null &&
      'subscribed:' + (state.subscribed === 'none' ? 'none' : state.subscribed ? 'yes' : 'no'),
    (state.by !== sorts[0][0] || state.order !== direction(sorts[0])) &&
      'sort:' + state.by + ':' + state.order,
    state.terms,
  ]
    .filter(Boolean)
    .join(' ');
}
