import { useState, useEffect, useEffectEvent } from 'react';
import { useSearchParams, useLocation } from 'react-router-dom';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import type { VideoTypes } from '../../api/loader/loadVideoListByPage';
import {
  direction,
  formatCollection,
  parseCollection,
  type CollectionKind,
  type Selection,
  type SortOption,
} from './collectionQuery';

type Options = {
  kind: CollectionKind;
  watched?: 'hide_watched' | 'hide_watched_channel' | 'hide_watched_playlist';
  viewKey?: 'view_style_home' | 'view_style_channel' | 'view_style_playlist';
  types?: VideoTypes[];
  initialType?: VideoTypes;
  videoSort?: boolean;
  /** Whether the list spans sources and so offers the source filter. */
  sources?: boolean;
};
export function useCollection<Key extends string>(
  sorts: readonly SortOption<Key>[],
  options: Options,
) {
  const [params, setParams] = useSearchParams();
  const config = useUserConfigStore(s => s.userConfig);
  const { kind, watched, viewKey, types, initialType, videoSort, sources } = options;
  const saved = watched ? config[watched] : null;
  const legacy = params.get('type');
  const sort =
    sorts.find(
      s =>
        s[0] ===
        (params.get('sort') ??
          (videoSort ? (config.sort_by === 'width' ? 'height' : config.sort_by) : undefined)),
    ) ?? sorts[0];
  const requested =
    params.get('order') ?? (videoSort && !params.has('sort') ? config.sort_order : undefined);
  const initial: Selection = {
    by: sort[0],
    order: requested === 'asc' || requested === 'desc' ? requested : direction(sort),
    terms: '',
    status: saved == null ? undefined : saved ? 'finished' : 'unfinished',
    videoType:
      kind === 'videos' ? (types ? initialType : (config.vid_type_filter ?? undefined)) : undefined,
    category:
      kind === 'playlists' && (legacy === 'regular' || legacy === 'custom') ? legacy : undefined,
    followed: kind === 'channels' && config.show_followed_only,
    subscribed:
      kind === 'channels'
        ? config.show_subed_only
        : kind === 'playlists'
          ? config.show_subed_only_playlists
          : null,
  };
  const explicit = params.get('query');
  const committed =
    explicit === null
      ? formatCollection(initial, sorts)
      : params.has('sort')
        ? ['sort:' + initial.by + ':' + initial.order, explicit].filter(Boolean).join(' ')
        : explicit;
  // Controls read edits immediately. Only the URL and the result list wait for typing to stop.
  const { key } = useLocation();
  const [draft, setDraft] = useState<{ key: string; value: string }>();
  if (draft && draft.key !== key) setDraft(undefined);
  const query = draft?.value ?? committed;
  const state = parseCollection(committed, kind, sorts, types, sources);
  const controls =
    query === committed ? state : parseCollection(query, kind, sorts, types, sources);
  const commit = useEffectEvent(() => write(query, true));
  useEffect(() => {
    if (query === committed) return;
    const timer = setTimeout(() => commit(), 250);
    return () => clearTimeout(timer);
  }, [query, committed, key]);
  const layout = params.get('view');
  const view =
    layout === 'grid' || layout === 'list' || layout === 'table'
      ? layout
      : viewKey
        ? config[viewKey]
        : 'grid';
  function write(value: string, replace = false) {
    setDraft(undefined);
    const next = new URLSearchParams(params);
    next.delete('page');
    next.delete('sort');
    next.delete('order');
    next.delete('type');
    // An explicit empty query overrides saved filters, including when revisiting a bookmark.
    next.set('query', value);
    setParams(next, { replace });
  }
  function change(patch: Partial<Selection>) {
    write(formatCollection({ ...controls, ...patch }, sorts));
  }
  function setView(value: string) {
    const next = new URLSearchParams(params);
    next.delete('sort');
    next.delete('order');
    next.set('view', value);
    next.set('query', query);
    setParams(next);
  }
  const reset = () =>
    change({
      status: undefined,
      terms: '',
      videoType: undefined,
      category: undefined,
      followed: false,
      subscribed: null,
      source: undefined,
      by: sorts[0][0],
      order: direction(sorts[0]),
    });
  return {
    state,
    controls,
    edit: (value: string) => setDraft({ key, value }),
    options,
    sorts,
    query,
    view,
    setView,
    change,
    write,
    reset,
    key: JSON.stringify(state),
  };
}
