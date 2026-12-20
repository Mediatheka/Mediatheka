import { BookOpen, Search } from 'lucide-react';
import { Switch } from '../ui/switch';
import { useState, type ReactNode } from 'react';
import { searchExamples } from '../lib/searchExamples';
import { FilterSwitches, SubscriptionSwitches } from './FilterSwitches';
import { mediaTypes, searchFilters } from '../lib/searchFilters';
import { Button } from '../ui/button';
import { NativeSelect } from '../ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { SearchHelp } from './SearchHelp';

export function SearchFilterBar({
  query,
  progress,
  changeQuery,
}: {
  query: string;
  progress?: ReactNode;
  changeQuery: (value: string) => void;
}) {
  const filters = searchFilters(query);
  const { scope, values } = filters;
  const all = scope === 'all' && !filters.explicit;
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
          value && value !== 'all'
            ? 'border-primary/50 bg-primary/10 text-foreground'
            : 'text-muted-foreground'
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
      aria-label="Search Filters"
      className="grid w-full min-w-0 grid-cols-2 items-center gap-2 sm:flex sm:w-auto sm:flex-wrap [&>[data-slot=native-select-wrapper]]:max-w-full max-sm:[&>[data-slot=native-select-wrapper]]:w-full"
    >
      <div className="col-span-2 w-full">
        <FilterSwitches
          label="Type"
          options={scope === 'full' ? mediaTypes.slice(0, 3) : mediaTypes}
          labels={{
            video: 'Videos',
            short: 'Shorts',
            stream: 'Streams',
            audiobook: 'Audiobooks',
            channel: 'Channels',
            playlist: 'Playlists',
          }}
          selected={filters.selected}
          onChange={next => changeQuery(filters.selectTypes(next))}
        />
      </div>
      {progress && <div className="col-span-2 w-full">{progress}</div>}
      {filters.subscriptions && (
        <div className="col-span-2 w-full">
          <SubscriptionSwitches
            value={filters.subscription}
            onChange={next => changeQuery(filters.set('subscribed', next ?? ''))}
          />
        </div>
      )}
      {(all || (scope !== 'all' && scope !== 'audiobook')) && (
        <fieldset className="col-span-2 w-full border-t pt-1">
          <legend className="pr-2 text-xs font-medium text-muted-foreground">Properties</legend>
          {(all || scope === 'channel' || scope === 'playlist' || scope === 'video') && (
            <label className="flex min-h-9 items-center justify-between text-sm">
              Active
              <Switch
                checked={values.active === 'yes'}
                onCheckedChange={on => changeQuery(filters.set('active', on ? 'yes' : ''))}
              />
            </label>
          )}
          {(scope === 'video' || scope === 'channel' || scope === 'playlist') && (
            <label className="flex min-h-9 items-center justify-between text-sm">
              Inactive
              <Switch
                checked={values.active === 'no'}
                onCheckedChange={on => changeQuery(filters.set('active', on ? 'no' : ''))}
              />
            </label>
          )}
          {(all || scope === 'full' || scope === 'video') && (
            <label className="flex min-h-9 items-center justify-between text-sm">
              Subtitles
              <Switch
                checked={scope === 'full'}
                onCheckedChange={on => changeQuery(filters.select(on ? 'full' : 'all'))}
              />
            </label>
          )}
        </fieldset>
      )}
      {scope === 'full' && (
        <>
          {menu(
            'Subtitle Language',
            values.lang ?? '',
            {
              '': 'Subtitle Language',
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
            'Subtitle Source',
            values.source ?? '',
            { '': 'Subtitle Source', auto: 'Automatic', user: 'Uploaded' },
            v => changeQuery(filters.set('source', v)),
          )}
        </>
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
              size="lg"
              className="max-w-full text-left text-xs leading-4 whitespace-normal"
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
