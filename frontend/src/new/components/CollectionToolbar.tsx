import { type usePageSort } from '../lib/pageSort';
import { useState } from 'react';
import type { useCollection } from '../lib/useCollection';
import {
  direction,
  progressLabels,
  progressKeys,
  progressValues,
  progressFilter,
  sourceSelection,
} from '../lib/collectionQuery';
import { ControlBar } from './ControlBar';
import { SearchFilterBar } from './SearchFilterBar';
import { searchFilters } from '../lib/searchFilters';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  LayoutGrid,
  List,
  RotateCcw,
  Table2,
} from 'lucide-react';
import { create } from 'zustand';
import updateUserConfig, { type UserConfigType } from '../../api/actions/updateUserConfig';
import type { SortByType, VideoTypes } from '../../api/loader/loadVideoListByPage';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';
import { useUserConfigStore } from '../../stores/UserConfigStore';
import { assertResponse } from '../videoMetadata';
import { Alert, AlertTitle } from '../ui/alert';
import { NativeSelect } from '../ui/native-select';
import { Switch } from '../ui/switch';
import { Button } from '../ui/button';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

import { FilterSwitches, SubscriptionSwitches } from './FilterSwitches';
import { SOURCE_NAMES, sourceFilterLabels } from '../lib/sources';
export function VideoTypeControl({
  value,
  onChange,
  types = ['videos', 'shorts', 'streams'],
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  types?: VideoTypes[];
  disabled?: boolean;
}) {
  return (
    <FilterSwitches
      label="Type"
      options={types}
      labels={{ videos: 'Videos', shorts: 'Shorts', streams: 'Streams' }}
      selected={value === 'all' ? types : value.split(',')}
      disabled={disabled}
      onChange={next => onChange(next.length === types.length ? 'all' : next.join(',') || 'none')}
    />
  );
}
const viewOptions = {
  grid: { label: 'Grid', help: 'Grid view with large thumbnails', Icon: LayoutGrid },
  list: { label: 'List', help: 'Compact list view with small thumbnails', Icon: List },
  table: { label: 'Table', help: 'Table view with details in columns', Icon: Table2 },
};

type ConfigKey = keyof UserConfigType;
const usePendingSettings = create<ReadonlySet<ConfigKey>>(() => new Set());
const settingNames: Partial<Record<ConfigKey, string>> = {
  hide_watched: 'Watched',
  hide_watched_channel: 'Watched',
  hide_watched_playlist: 'Watched',
  show_followed_only: 'Following',
  show_subed_only: 'Subscribed',
  show_subed_only_playlists: 'Subscribed',
  vid_type_filter: 'Video Type',
  sort_by: 'Sort By',
  sort_order: 'Sort Direction',
};

function CollectionToolbar({
  collection,
  previewGrid = false,
  searchLabel,
}: {
  collection: ReturnType<typeof useCollection>;
  previewGrid?: boolean;
  searchLabel?: string;
}) {
  const {
    options,
    sorts,
    query,
    view,
    setView,
    controls: state,
    edit,
    change,
    write,
    reset,
  } = collection;
  const { kind, watched, viewKey, types, videoSort, sources } = options;
  const { by, order, status, terms, videoType, category, subscribed, followed, source } = state;
  const archive = kind === 'archive';

  const setUserConfig = useUserConfigStore(s => s.setUserConfig);
  const pending = usePendingSettings();
  const [failures, setFailures] = useState<{ key: ConfigKey; retry: () => void }[]>([]);
  const save = async (config: Partial<UserConfigType>) => {
    // The endpoint merges partial updates but returns a full snapshot. Other settings
    // may be saving in parallel, so apply and reconcile only the key this control owns.
    const key = Object.keys(config)[0] as ConfigKey;
    const inFlight = usePendingSettings.getState();
    if (inFlight.has(key)) return;

    const current = useUserConfigStore.getState().userConfig;
    const previous = current[key];
    if (Object.is(previous, config[key])) return;
    usePendingSettings.setState(new Set([...inFlight, key]), true);
    setFailures(failures => failures.filter(failure => failure.key !== key));
    setUserConfig({ ...current, ...config });
    try {
      const response = await updateUserConfig(config);
      assertResponse(response);
      if (!response.data || !(key in response.data))
        throw new Error('Configuration response missing');
      setUserConfig({ ...useUserConfigStore.getState().userConfig, [key]: response.data[key] });
    } catch {
      const latest = useUserConfigStore.getState().userConfig;
      if (Object.is(latest[key], config[key])) setUserConfig({ ...latest, [key]: previous });
      setFailures(failures => [...failures, { key, retry: () => void save(config) }]);
      return;
    } finally {
      const next = new Set(usePendingSettings.getState());
      next.delete(key);
      usePendingSettings.setState(next, true);
    }
  };

  const filtered =
    Number(!!status) +
    Number(!!videoType || !!category) +
    Number(subscribed !== null) +
    Number(followed) +
    Number(!!source) +
    Number(archive && searchFilters(terms).clear() !== terms.trim()) +
    Number(by !== sorts[0][0] || order !== direction(sorts[0]));
  const subscribedKey = kind === 'channels' ? 'show_subed_only' : 'show_subed_only_playlists';
  const archiveFilters = archive ? searchFilters(terms) : undefined;
  const labels =
    kind === 'videos' || archiveFilters?.scope === 'video'
      ? { ...progressLabels, finished: 'Watched' }
      : progressLabels;
  const sortLabel = sorts.find(item => item[0] === by)?.[1];
  const summary = archive
    ? undefined
    : [
        kind === 'videos' &&
          (!types || types.length > 1) &&
          (videoType ? videoType.split(',').join(', ') : 'All video types'),
        kind === 'playlists' &&
          (category === 'regular'
            ? 'YouTube'
            : category === 'custom'
              ? 'Custom'
              : category === 'none'
                ? 'No types'
                : 'All playlists'),
        followed && 'Following',
        source &&
          (sourceSelection(source)
            .map(name => sourceFilterLabels[name])
            .join(', ') ||
            'No sources selected'),
        subscribed !== null &&
          (subscribed === 'none'
            ? 'No subscriptions selected'
            : subscribed
              ? 'Subscribed'
              : 'Unsubscribed'),
        status &&
          (progressKeys
            .filter(key => progressValues(status).includes(key))
            .map(key => labels[key])
            .join(', ') ||
            'No progress selected'),
        sortLabel + ' ' + (order === 'asc' ? '↑' : '↓'),
      ]
        .filter(Boolean)
        .join(' · ');
  const progress = kind !== 'channels' && archiveFilters?.supportsProgress !== false && (
    <FilterSwitches
      label="Progress"
      options={progressKeys}
      labels={labels}
      selected={progressValues(status)}
      disabled={watched && pending.has(watched)}
      onChange={values => {
        const next = progressFilter(values);
        change({ status: next });
        if (watched && (!next || next === 'finished' || next === 'unfinished'))
          void save({ [watched]: next ? next === 'finished' : null });
      }}
    />
  );
  const filters = (
    <>
      {archive && (
        <SearchFilterBar
          progress={progress}
          query={terms}
          changeQuery={next => {
            const { supportsProgress } = searchFilters(next);
            change({
              terms: next,
              status: supportsProgress ? status : undefined,
            });
          }}
        />
      )}
      {kind === 'videos' && (!types || types.length > 1) && (
        <VideoTypeControl
          types={types}
          value={videoType ?? 'all'}
          disabled={!types && pending.has('vid_type_filter')}
          onChange={value => {
            const next = value === 'all' ? undefined : value;
            change({ videoType: next });
            if (
              !types &&
              (next === undefined || next === 'videos' || next === 'shorts' || next === 'streams')
            )
              void save({ vid_type_filter: next ?? null });
          }}
        />
      )}
      {kind === 'playlists' && (
        <FilterSwitches
          label="Type"
          options={['regular', 'custom'] as const}
          labels={{ regular: 'YouTube', custom: 'Custom' }}
          selected={category ? [category] : ['regular', 'custom']}
          onChange={next =>
            change({ category: next.length === 2 ? undefined : (next[0] ?? 'none') })
          }
        />
      )}
      {!archive && progress}
      {sources && (
        <FilterSwitches
          label="Source"
          options={SOURCE_NAMES}
          labels={sourceFilterLabels}
          selected={sourceSelection(source)}
          onChange={next =>
            change({
              source: next.length === SOURCE_NAMES.length ? undefined : next.join(',') || 'none',
            })
          }
        />
      )}
      {(kind === 'channels' || kind === 'playlists') && (
        <SubscriptionSwitches
          value={
            subscribed === 'none'
              ? 'none'
              : subscribed === null
                ? undefined
                : subscribed
                  ? 'yes'
                  : 'no'
          }
          disabled={pending.has(subscribedKey)}
          onChange={next => {
            const value = next === 'none' ? 'none' : next === undefined ? null : next === 'yes';
            change({ subscribed: value });
            if (value !== 'none') void save({ [subscribedKey]: value });
          }}
        />
      )}
      {kind === 'channels' && (
        <label className="flex items-center justify-between gap-2 text-sm [&>button]:order-last">
          <Switch
            checked={followed}
            disabled={pending.has('show_followed_only')}
            onCheckedChange={checked => {
              change({ followed: checked });
              void save({ show_followed_only: checked });
            }}
          />
          Following
        </label>
      )}
    </>
  );
  const resetAll = () => {
    reset();
    if (videoSort) {
      void save({ sort_by: 'published' });
      void save({ sort_order: 'desc' });
    }
    if (watched) void save({ [watched]: null });
    if (kind === 'videos' && !types) void save({ vid_type_filter: null });
    if (kind === 'channels') void save({ show_followed_only: false });
    if (kind === 'channels' || kind === 'playlists') void save({ [subscribedKey]: null });
  };
  const sort = (
    <SortControl
      options={sorts}
      by={by}
      order={order}
      pendingBy={pending.has('sort_by')}
      pendingOrder={pending.has('sort_order')}
      setBy={value => {
        const option = sorts.find(item => item[0] === value);
        if (!option) return;
        const next = direction(option);
        change({ by: value, order: next });
        if (videoSort) {
          void save({ sort_by: value as SortByType });
          void save({ sort_order: next });
        }
      }}
      toggle={() => {
        const next = order === 'asc' ? 'desc' : 'asc';
        change({ order: next });
        if (videoSort) void save({ sort_order: next });
      }}
    />
  );
  const label =
    'Search ' +
    {
      videos: 'Videos',
      books: 'Audiobooks',
      channels: 'Channels',
      playlists: 'Playlists',
      archive: 'the Archive',
    }[kind];
  return (
    <div className="space-y-2">
      <ControlBar
        summary={summary}
        search={{
          label: searchLabel ?? label,
          value: query,
          edit,
          commit: value => write(value, true),
        }}
        label="Filter, Sort and View"
        changed={filtered}
        reset={resetAll}
        filters={filters}
        sort={sort}
        actions={
          <>
            <ViewSwitcher
              value={previewGrid ? 'grid' : view}
              disabled={viewKey && pending.has(viewKey)}
              onChange={next => {
                setView(next);
                if (viewKey) void save({ [viewKey]: next });
              }}
            />
          </>
        }
      />
      {failures.map(({ key, retry }) => {
        const label = settingNames[key] ?? 'View';
        return (
          <div key={key} className="flex items-center gap-2">
            <Alert variant="destructive">
              <AlertTitle className="line-clamp-none">
                Could not save your change to {label}.
              </AlertTitle>
            </Alert>
            <Button
              variant="default"
              aria-label={`Retry Saving ${label}`}
              disabled={pending.has(key)}
              onClick={retry}
            >
              <RotateCcw aria-hidden="true" />
              Retry
            </Button>
          </div>
        );
      })}
    </div>
  );
}
export default CollectionToolbar;

export function ViewSwitcher({
  views = ['grid', 'list', 'table'],
  value,
  disabled,
  onChange,
}: {
  views?: ViewStylesType[];
  value: ViewStylesType;
  disabled?: boolean;
  onChange: (value: ViewStylesType) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      aria-label="View"
      value={value}
      disabled={disabled}
      onValueChange={value => {
        if (value) onChange(value as ViewStylesType);
      }}
    >
      {views.map(option => {
        const { label, help, Icon } = viewOptions[option];
        return (
          <Tooltip key={option}>
            <TooltipTrigger asChild>
              <ToggleGroupItem value={option} aria-label={label}>
                <Icon />
              </ToggleGroupItem>
            </TooltipTrigger>
            <TooltipContent>{help}</TooltipContent>
          </Tooltip>
        );
      })}
    </ToggleGroup>
  );
}

export function SortControl({
  options,
  by,
  order,
  setBy,
  toggle,
  pendingBy,
  pendingOrder,
}: Pick<ReturnType<typeof usePageSort>, 'options' | 'by' | 'order' | 'setBy' | 'toggle'> & {
  pendingBy?: boolean;
  pendingOrder?: boolean;
}) {
  const ascending = order === 'asc';
  return (
    <div className="flex items-center gap-2">
      <NativeSelect
        aria-label="Sort By"
        value={by}
        disabled={pendingBy}
        onChange={e => setBy(e.target.value)}
      >
        {options.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </NativeSelect>
      {toggle && (
        <Button
          variant="outline"
          size="icon"
          aria-label={
            ascending ? 'Ascending, Switch to Descending' : 'Descending, Switch to Ascending'
          }
          title={ascending ? 'Ascending' : 'Descending'}
          disabled={pendingOrder}
          onClick={toggle}
        >
          {ascending ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}
        </Button>
      )}
    </div>
  );
}
