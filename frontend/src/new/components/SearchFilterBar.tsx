import { BookOpen, RotateCcw, Search } from 'lucide-react';
import { useState } from 'react';
import { searchExamples } from '../lib/searchExamples';
import { searchFilters } from '../lib/searchFilters';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { SearchHelp } from './SearchHelp';

export function SearchFilterBar({
  query,
  changeQuery,
}: {
  query: string;
  changeQuery: (value: string) => void;
}) {
  const filters = searchFilters(query);
  const { scope, values } = filters;
  const all = scope === 'all';
  function menu(
    label: string,
    value: string,
    options: Record<string, string>,
    onChange: (value: string) => void,
  ) {
    return (
      <NativeSelect
        aria-label={label}
        value={value}
        onChange={event => onChange(event.target.value)}
        className={
          'h-8 py-1 text-xs pointer-coarse:min-h-11 ' +
          (value && value !== 'all'
            ? 'border-primary/50 bg-primary/10 text-foreground'
            : 'text-muted-foreground')
        }
      >
        {Object.entries(options).map(([key, title]) => (
          <option key={key} value={key}>
            {title}
          </option>
        ))}
        {value && !Object.hasOwn(options, value) && <option value={value}>{value}</option>}
      </NativeSelect>
    );
  }
  return (
    <div
      role="group"
      aria-label="Search filters"
      className="grid w-full min-w-0 grid-cols-2 items-center gap-2 sm:flex sm:w-auto sm:flex-wrap [&>[data-slot=native-select-wrapper]]:max-w-full max-sm:[&>[data-slot=native-select-wrapper]]:w-full"
    >
      {menu(
        'Result type',
        filters.result,
        {
          all: 'All results',
          allVideos: 'All video types',
          video: 'Videos',
          short: 'Shorts',
          audiobook: 'Audiobooks',
          channel: 'Channels',
          playlist: 'Playlists',
          full: 'Subtitles',
        },
        v => changeQuery(filters.select(v)),
      )}
      {scope === 'full' &&
        menu(
          'Video type',
          values.type ?? '',
          { '': 'All video types', video: 'Videos', short: 'Shorts' },
          v => changeQuery(filters.set('type', v)),
        )}
      {(all || scope === 'channel' || scope === 'playlist' || scope === 'video') &&
        menu(
          'Availability',
          values.active ?? '',
          {
            '': 'Availability',
            yes: all ? 'Active videos' : 'Active',
            no: all ? 'Inactive videos' : 'Inactive',
          },
          v => changeQuery(filters.set('active', v)),
        )}
      {(all || scope === 'channel' || scope === 'playlist') &&
        menu(
          'Subscription',
          values.subscribed ?? '',
          {
            '': 'Subscription',
            yes: all ? 'Subscribed channels' : 'Subscribed',
            no: all ? 'Unsubscribed channels' : 'Not subscribed',
          },
          v => changeQuery(filters.set('subscribed', v)),
        )}
      {(all || scope === 'full') && (
        <>
          {menu(
            'Subtitle language',
            values.lang ?? '',
            {
              '': 'Subtitle language',
              en: 'English',
              de: 'German',
              fr: 'French',
              es: 'Spanish',
              it: 'Italian',
              nl: 'Dutch',
              pt: 'Portuguese',
            },
            v => changeQuery(filters.set('lang', v)),
          )}
          {menu(
            'Subtitle source',
            values.source ?? '',
            { '': 'Subtitle source', auto: 'Automatic', user: 'Uploaded' },
            v => changeQuery(filters.set('source', v)),
          )}
        </>
      )}
      {!all && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => changeQuery(filters.clear())}
        >
          <RotateCcw aria-hidden="true" />
          Reset filters
        </Button>
      )}
    </div>
  );
}

export function SearchExamples({ onExample }: { onExample: (value: string) => void }) {
  const [examplesOpen, setExamplesOpen] = useState(false);
  return (
    <Popover open={examplesOpen} onOpenChange={setExamplesOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="secondary">
          <BookOpen aria-hidden="true" />
          Examples
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-[min(70vh,var(--radix-popover-content-available-height))] w-[min(36rem,calc(100vw-2rem))] space-y-3 overflow-y-auto"
        onCloseAutoFocus={event => {
          if (document.activeElement?.tagName === 'INPUT') event.preventDefault();
        }}
      >
        <SearchHelp />
        <div className="flex flex-wrap gap-2">
          {searchExamples.map(example => (
            <Button
              key={example}
              type="button"
              variant="secondary"
              size="sm"
              className="h-auto min-h-9 max-w-full text-left whitespace-normal"
              onClick={() => {
                setExamplesOpen(false);
                onExample(example);
              }}
            >
              <Search aria-hidden="true" />
              {example}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
