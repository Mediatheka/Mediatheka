import { videoSorts, type usePageSort } from '../lib/pageSort';
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  LayoutGrid,
  List,
  RotateCcw,
  SlidersHorizontal,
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
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Switch } from '../ui/switch';
import { CollectionSearch } from './CollectionSearch';
import type { SearchScope } from '../lib/collectionSearch';
import { Button } from '../ui/button';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';

type WatchedKey = 'hide_watched' | 'hide_watched_channel' | 'hide_watched_playlist';
type SubscribedKey = 'show_subed_only' | 'show_subed_only_playlists';
type ViewKey =
  | 'view_style_home'
  | 'view_style_channel'
  | 'view_style_playlist'
  | 'view_style_downloads';

const typeOptions = {
  all: { label: 'All', help: 'Show all video types' },
  videos: { label: 'Videos', help: 'Show standard YouTube uploads' },
  streams: { label: 'Live streams', help: 'Show archived YouTube live streams' },
  shorts: { label: 'Shorts', help: 'Show uploads YouTube classifies as Shorts' },
};
const viewOptions = {
  grid: { label: 'Grid', help: 'Grid view with large thumbnails', Icon: LayoutGrid },
  list: { label: 'List', help: 'Compact list view with small thumbnails', Icon: List },
  table: { label: 'Table', help: 'Table view with details in columns', Icon: Table2 },
};

type ConfigKey = keyof UserConfigType;
const usePendingSettings = create<ReadonlySet<ConfigKey>>(() => new Set());
const settingNames: Partial<Record<ConfigKey, string>> = {
  hide_watched: 'Show watched',
  hide_watched_channel: 'Show watched',
  hide_watched_playlist: 'Show watched',
  show_followed_only: 'Following only',
  show_subed_only: 'Subscribed only',
  show_subed_only_playlists: 'Subscribed only',
  vid_type_filter: 'Video type',
  sort_by: 'Sort by',
  sort_order: 'Sort direction',
};

// Video preferences are shared. Other collections keep their sort in the page URL.
function CollectionToolbar({
  watched,
  type = false,
  sort = false,
  pageSort,
  subscribed,
  followed = false,
  view,
  scope,
  previewGrid = false,
  views = ['grid', 'list', 'table'],
  children,
}: {
  watched?: WatchedKey;
  type?: boolean;
  sort?: boolean;
  pageSort?: ReturnType<typeof usePageSort>;
  subscribed?: SubscribedKey;
  followed?: boolean;
  view: ViewKey;
  scope?: SearchScope;
  previewGrid?: boolean;
  views?: ViewStylesType[];
  children?: ReactNode;
}) {
  const { userConfig, setUserConfig } = useUserConfigStore();
  const [params, setParams] = useSearchParams();
  const summaryId = useId();
  const pending = usePendingSettings();
  const [failures, setFailures] = useState<{ key: ConfigKey; retry: () => void }[]>([]);
  const resetPage = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    resetPage.current = () => {
      if (!params.has('page')) return;
      const next = new URLSearchParams(params);
      next.delete('page');
      setParams(next);
    };
    return () => {
      resetPage.current = undefined;
    };
  }, [params, setParams]);

  const save = async (config: Partial<UserConfigType>, firstPage = true) => {
    // The endpoint merges partial updates but returns a full snapshot. Other settings
    // may be saving in parallel, so apply and reconcile only the key this control owns.
    const key = Object.keys(config)[0] as ConfigKey;
    const inFlight = usePendingSettings.getState();
    if (inFlight.has(key)) return;
    usePendingSettings.setState(new Set([...inFlight, key]), true);
    const current = useUserConfigStore.getState().userConfig;
    const previous = current[key];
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
      setFailures(failures => [...failures, { key, retry: () => void save(config, firstPage) }]);
      return;
    } finally {
      const next = new Set(usePendingSettings.getState());
      next.delete(key);
      usePendingSettings.setState(next, true);
    }
    if (firstPage) resetPage.current?.();
  };
  const currentView = previewGrid ? 'grid' : userConfig[view];
  // Width sorting was retired in favour of resolution; show its closest replacement.
  const sortBy = userConfig.sort_by === 'width' ? 'height' : userConfig.sort_by;
  const ascending = userConfig.sort_order === 'asc';

  const videoType = userConfig.vid_type_filter ?? 'all';
  const summary = [
    type && (videoType === 'all' ? 'All types' : typeOptions[videoType].label),
    watched && (userConfig[watched] === false ? 'Unwatched only' : 'Watched included'),
    followed && userConfig.show_followed_only && 'Following only',
    subscribed && userConfig[subscribed] === true && 'Subscribed only',
    sort && videoSorts.find(([value]) => value === sortBy)?.[1],
    pageSort?.label,
    pageSort?.toggle && (pageSort.order === 'asc' ? 'Ascending' : 'Descending'),
    sort && (ascending ? 'Ascending' : 'Descending'),
  ]
    .filter(Boolean)
    .join(' · ');
  const hasFilters = watched || followed || subscribed || type || sort || pageSort;
  const switchLabel = 'flex w-fit items-center gap-2 pointer-coarse:min-h-11';

  const filters = (
    <>
      {type && (
        <ToggleGroup
          type="single"
          aria-label="Video type"
          disabled={pending.has('vid_type_filter')}
          value={videoType}
          onValueChange={value => {
            if (value)
              void save({ vid_type_filter: value === 'all' ? null : (value as VideoTypes) });
          }}
        >
          {Object.entries(typeOptions).map(([value, { label, help }]) => (
            <Tooltip key={value}>
              <TooltipTrigger asChild>
                <ToggleGroupItem value={value}>{label}</ToggleGroupItem>
              </TooltipTrigger>
              <TooltipContent>{help}</TooltipContent>
            </Tooltip>
          ))}
        </ToggleGroup>
      )}
      {watched && (
        <label className={switchLabel}>
          <Switch
            checked={userConfig[watched] !== false}
            disabled={pending.has(watched)}
            onCheckedChange={checked => void save({ [watched]: checked ? null : false })}
          />
          Show watched
        </label>
      )}
      {followed && (
        <label className={switchLabel}>
          <Switch
            checked={userConfig.show_followed_only}
            disabled={pending.has('show_followed_only')}
            onCheckedChange={checked => void save({ show_followed_only: checked })}
          />
          Following only
        </label>
      )}
      {subscribed && (
        <label className={switchLabel}>
          <Switch
            checked={userConfig[subscribed] === true}
            disabled={pending.has(subscribed)}
            onCheckedChange={checked => void save({ [subscribed]: checked ? true : null })}
          />
          Subscribed only
        </label>
      )}
    </>
  );

  const sorting = pageSort ? (
    <SortControl {...pageSort} />
  ) : (
    sort && (
      <SortControl
        options={videoSorts}
        by={sortBy}
        order={ascending ? 'asc' : 'desc'}
        pendingBy={pending.has('sort_by')}
        pendingOrder={pending.has('sort_order')}
        setBy={value => void save({ sort_by: value as SortByType })}
        toggle={() => void save({ sort_order: ascending ? 'desc' : 'asc' })}
      />
    )
  );

  return (
    <TooltipProvider delayDuration={350}>
      <div className="space-y-2">
        <fieldset
          aria-label="Filter, sort and view"
          className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm"
        >
          {children}
          {hasFilters && (
            <div className="hidden flex-wrap items-center gap-x-4 gap-y-2 md:flex">{filters}</div>
          )}
          {hasFilters && (
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  variant="outline"
                  aria-label="Filter and sort"
                  aria-describedby={summaryId}
                  className="h-auto min-h-8 min-w-32 flex-1 flex-col items-start gap-0 py-1 text-left whitespace-normal pointer-coarse:min-h-11 md:hidden"
                >
                  <span className="flex items-center gap-2">
                    <SlidersHorizontal aria-hidden="true" />
                    Filter and sort
                  </span>
                  <span id={summaryId} className="text-xs font-normal text-muted-foreground">
                    {summary || 'All items'}
                  </span>
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                aria-label="Filter and sort"
                className="flex max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-2rem)] flex-col items-start gap-3 overflow-auto text-sm md:hidden"
              >
                {filters}
                {sorting}
              </PopoverContent>
            </Popover>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {sorting && <div className="hidden md:block">{sorting}</div>}
            {views.length > 1 && (
              <ViewSwitcher
                views={views}
                value={currentView}
                disabled={pending.has(view)}
                onChange={value => void save({ [view]: value }, false)}
              />
            )}
            <CollectionSearch
              scope={
                scope ??
                (view === 'view_style_channel'
                  ? 'channel'
                  : view === 'view_style_playlist'
                    ? 'playlist'
                    : 'video')
              }
            />
          </div>
        </fieldset>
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
                className="pointer-coarse:min-h-11"
                aria-label={`Retry saving ${label}`}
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
    </TooltipProvider>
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
        aria-label="Sort by"
        className="pointer-coarse:min-h-11"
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
          className="pointer-coarse:size-11"
          aria-label={
            ascending ? 'Ascending, switch to descending' : 'Descending, switch to ascending'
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
