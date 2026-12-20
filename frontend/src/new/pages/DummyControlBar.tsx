import { ArrowLeft } from 'lucide-react';
import { useState } from 'react';
import { Link, useLoaderData } from 'react-router-dom';
import type { ViewStylesType } from '../../configuration/constants/ViewStyle';
import type { VideoType } from '../../pages/Home';
import { SortControl, VideoTypeControl, ViewSwitcher } from '../components/CollectionToolbar';
import { videoTypeSummary } from '../lib/collectionQuery';
import { ControlBar } from '../components/ControlBar';
import { useMobile } from '../lib/buttonSize';
import { SearchFilterBar } from '../components/SearchFilterBar';
import {
  bookSorts,
  channelSorts,
  playlistSorts,
  playlistVideoSorts,
  searchSorts,
  videoSorts,
} from '../lib/pageSort';
import { searchFilters } from '../lib/searchFilters';
import { Switch } from '../ui/switch';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';

import { samples } from './controlBarSamples';
import { useControlBarResults, type SampleKind } from './ControlBarResults';

// eslint-disable-next-line react-refresh/only-export-components
export const loader = samples;

function sampleValue(video: VideoType, key: string) {
  switch (key) {
    case 'downloaded':
      return video.date_downloaded;
    case 'duration':
      return video.player.duration;
    case 'mediasize':
      return video.media_size;
    case 'height':
      return video.streams?.find(s => s.height)?.height ?? 0;
    default:
      return Date.parse(video.published);
  }
}

type ExampleProps = {
  title: string;
  sorts?: readonly (readonly [string, string, 'asc' | 'desc' | null])[];
  kind?: SampleKind;
  types?: string[];
  switches?: string[];
  videoTypes?: boolean;
  videos?: VideoType[];
  search?: string;
  archive?: boolean;
};

function Example({
  title,
  sorts,
  kind = 'videos',
  types,
  switches = [],
  videoTypes,
  videos,
  search = 'Search ' +
    { videos: 'Videos', channels: 'Channels', playlists: 'Playlists', books: 'Books' }[kind],
  archive,
}: ExampleProps) {
  const mobile = useMobile();
  const [view, setView] = useState<ViewStylesType>(
    mobile && ['channels', 'playlists', 'books'].includes(kind) ? 'list' : 'grid',
  );
  const [type, setType] = useState<string>('all');
  const [choice, setChoice] = useState(types?.[0]);
  const [changedSwitches, setChangedSwitches] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [by, setBy] = useState(sorts?.[0][0]);
  const [reverse, setReverse] = useState(false);
  const option = sorts?.find(([key]) => key === by);
  const ascending = (option?.[2] === 'asc' || option?.[0] === 'position') !== reverse;
  const changed =
    changedSwitches.length +
    Number(type !== 'all' || choice !== types?.[0]) +
    Number(reverse || by !== sorts?.[0][0]) +
    Number(!!archive && searchFilters(query).clear() !== query.trim());
  function reset() {
    setChangedSwitches([]);
    setChoice(types?.[0]);
    setType('all');
    setBy(sorts?.[0][0]);
    setReverse(false);
    if (archive) setQuery(searchFilters(query).clear());
  }
  const filtersForSearch = searchFilters(query);
  const resultKind =
    archive && filtersForSearch.scope === 'channel'
      ? 'channels'
      : archive && filtersForSearch.scope === 'playlist'
        ? 'playlists'
        : archive && filtersForSearch.scope === 'audiobook'
          ? 'books'
          : kind;
  const term = (archive ? filtersForSearch.clear() : query).toLowerCase().trim();
  const { values, scope } = filtersForSearch;
  const items = videos?.filter(
    video =>
      (video.title + ' ' + video.channel.channel_name).toLowerCase().includes(term) &&
      (!archive ||
        (filtersForSearch.selected.some(type => video.vid_type === type + 's') &&
          (!values.active || video.active === (values.active === 'yes')) &&
          (scope !== 'full' ||
            video.subtitles.some(
              s =>
                (!values.lang || s.lang === values.lang) &&
                (!values.source || s.source === values.source),
            )))) &&
      (type === 'all' || type.split(',').includes(video.vid_type)) &&
      (!changedSwitches.includes('Watched') || !video.player.watched),
  );
  if (items && by) {
    if (by !== 'position' && by !== 'relevance') {
      items.sort(
        (a, b) =>
          (option?.[2] === 'asc' ? 1 : -1) *
          (by === 'title'
            ? a.title.localeCompare(b.title)
            : sampleValue(a, by) - sampleValue(b, by)),
      );
    }
    if (reverse) items.reverse();
  }
  const visible = items?.slice(0, 3);
  const results = useControlBarResults({
    kind: resultKind,
    view,
    query,
    choice,
    changed: changedSwitches,
    by,
    ascending,
    visible,
  });
  const filters = (archive || videoTypes || types || switches.length > 0) && (
    <>
      {archive && <SearchFilterBar query={query} changeQuery={setQuery} />}
      {videoTypes && <VideoTypeControl value={type} onChange={setType} />}
      {types && (
        <ToggleGroup
          type="single"
          aria-label={title}
          value={choice}
          onValueChange={value => value && setChoice(value)}
          className="max-w-full overflow-x-auto"
        >
          {types.map(label => (
            <ToggleGroupItem key={label} value={label} className="grow">
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      {switches.map(label => (
        <label key={label} className="flex items-center gap-2 text-sm">
          <Switch
            checked={
              [
                'Watched',
                'Subscribed',
                'Unsubscribed',
                'Unstarted',
                'Ongoing',
                'Finished',
              ].includes(label) !== changedSwitches.includes(label)
            }
            onCheckedChange={() =>
              setChangedSwitches(
                changedSwitches.includes(label)
                  ? changedSwitches.filter(item => item !== label)
                  : [...changedSwitches, label],
              )
            }
          />
          {label}
        </label>
      ))}
    </>
  );
  return (
    <section
      aria-label={title}
      className="@container min-w-0 space-y-3 border-t pt-6 pb-9 sm:pt-8 sm:pb-12"
    >
      <h3 className="font-semibold">{title}</h3>
      <ControlBar
        summary={
          option && filters && !archive
            ? [
                videoTypes && videoTypeSummary(type),
                choice,
                ...switches
                  .filter(label => changedSwitches.includes(label))
                  .map(label =>
                    [
                      'Watched',
                      'Subscribed',
                      'Unsubscribed',
                      'Unstarted',
                      'Ongoing',
                      'Finished',
                    ].includes(label)
                      ? '−' + label
                      : label,
                  ),
                option[1] + (ascending ? '\u00a0↑' : '\u00a0↓'),
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
        search={{ label: search, value: query, commit: setQuery, edit: setQuery }}
        label={title + ' Controls'}
        changed={changed}
        reset={reset}
        filters={filters}
        sort={
          sorts &&
          option && (
            <SortControl
              options={sorts}
              by={option[0]}
              order={ascending ? 'asc' : 'desc'}
              setBy={value => {
                setBy(value);
                setReverse(false);
              }}
              toggle={() => setReverse(!reverse)}
            />
          )
        }
        actions={
          <>
            <ViewSwitcher value={view} onChange={setView} />
          </>
        }
      />
      <div
        inert
        className="overflow-x-auto [&_[data-horizontal=true]]:gap-3 [&_ul.divide-y>li]:py-3"
        data-sample={resultKind}
      >
        {results}
      </div>
    </section>
  );
}

export function Component() {
  const { videos, playlists } = useLoaderData<typeof samples>();
  const channel = videos.filter(v => v.channel.channel_id === videos[0].channel.channel_id);
  const entries =
    playlists[0]?.playlist_entries.flatMap(entry =>
      videos.filter(v => v.youtube_id === entry.youtube_id),
    ) ?? [];
  const watched = ['Watched'];
  const subscribed = ['Subscribed', 'Unsubscribed'];
  return (
    <div className="space-y-6 pb-10">
      <title>Control Bars | Mediatheka</title>
      <header className="space-y-2">
        <Link
          to="/dummy/"
          className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
        >
          <ArrowLeft aria-hidden="true" className="size-4" />
          Library Components
        </Link>
        <h1 className="text-2xl font-semibold">Control Bars</h1>
        <p className="text-sm text-muted-foreground">
          Each bar controls up to three read-only examples. The preview mixes library items with
          illustrative data. Changes stay on this page.
        </p>
        <nav className="flex flex-wrap gap-x-5 gap-y-2 text-sm font-medium text-primary">
          <a href="#collections">Collections</a>
          <a href="#custom">Page-Specific Controls</a>
          <Link to="/dummy/headers/">Current Headers →</Link>
        </nav>
      </header>
      <section id="collections">
        <h2 className="mb-3 text-xl font-semibold">Collections</h2>
        <Example title="Videos" videoTypes switches={watched} sorts={videoSorts} videos={videos} />
        <Example
          title="Channels"
          switches={['Following', ...subscribed]}
          sorts={channelSorts}
          kind="channels"
        />
        <Example
          title="Playlists"
          types={['All', 'YouTube', 'Custom']}
          switches={subscribed}
          sorts={playlistSorts}
          kind="playlists"
        />
        <Example
          title="Channel · Videos, Live Streams and Shorts"
          videoTypes
          switches={watched}
          sorts={videoSorts}
          videos={channel}
        />
        <Example
          title="Channel · Podcasts or a Single Video Type"
          search="Search This Channel"
          switches={watched}
          sorts={videoSorts}
          videos={channel.filter(v => v.vid_type === 'videos')}
        />
        <Example
          title="Channel · Playlists"
          switches={subscribed}
          sorts={channelSorts}
          kind="playlists"
        />
        <Example
          title="Playlist · Videos"
          videoTypes
          switches={watched}
          sorts={playlistVideoSorts}
          videos={entries.length ? entries : videos}
        />
      </section>
      <section id="custom">
        <h2 className="mb-3 text-xl font-semibold">Page-Specific Controls</h2>

        <Example
          title="Audiobooks"
          search="Search Audiobooks"
          switches={['Unstarted', 'Ongoing', 'Finished']}
          sorts={bookSorts}
          kind="books"
        />
        <Example
          title="Search Results"
          search="Search the Archive"
          archive
          sorts={searchSorts}
          videos={videos}
        />
      </section>
    </div>
  );
}
