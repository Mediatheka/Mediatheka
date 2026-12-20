import { parseCollection, archiveRequest } from '../lib/collectionQuery';
import { searchSorts } from '../lib/pageSort';
import { useEffect, useState } from 'react';
import { Command as CommandPrimitive } from 'cmdk';
import {
  ArrowUpRight,
  BookHeadphones,
  FileText,
  ListVideo,
  Search as SearchIcon,
  Tv,
  Video,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import loadSearch, { type SearchResultsType } from '../../api/loader/loadSearch';
import {
  scopeLabel,
  bookMatch,
  useCollectionSearch,
  localMatches,
  archiveQuery,
} from '../lib/collectionSearch';
import NewRoutes from '../routes';
import { assertResponse, errorMessage } from '../videoMetadata';
import { duration } from '../lib/videoMetadata';
import { Button } from '../ui/button';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '../ui/command';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';

const LIMIT = 5;
const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const searchShortcut = mac ? '⌘K' : 'Ctrl K';

function typing(target: EventTarget | null) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
  );
}

// Spotlight-style search over the whole archive; the Search page stays for full result lists.
export function SearchSpotlight() {
  const navigate = useNavigate();
  const [globalOpen, setGlobalOpen] = useState(false);
  const { scope, trigger } = useCollectionSearch();
  const open = globalOpen || !!scope;
  const label = scope ? scopeLabel(scope, true) : 'Search Archive';
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{
    query: string;
    data?: SearchResultsType;
    error?: string;
  }>();

  const [selected, setSelected] = useState({ for: '', value: '' });
  const reset = () => {
    setGlobalOpen(false);
    setQuery('');
    setResult(undefined);
    setSelected({ for: '', value: '' });
    useCollectionSearch.setState({ scope: undefined });
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey) {
        event.preventDefault();
        if (open) reset();
        else setGlobalOpen(true);
      } else if (event.key === '/' && !typing(event.target) && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        if (!open) setGlobalOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const trimmed = query.trim();
  const local = typeof scope === 'object' ? scope : undefined;
  const searchQuery = archiveQuery(scope, trimmed);
  useEffect(() => {
    if (!searchQuery) return;
    let active = true;
    const timeout = setTimeout(() => {
      void loadSearch(
        encodeURIComponent(archiveRequest(parseCollection(searchQuery, 'archive', searchSorts))),
      )
        .then(response => {
          assertResponse(response);
          if (!response.data?.results) throw new Error('Invalid search response');
          if (active) setResult({ query: searchQuery, data: response.data });
        })
        .catch(caught => {
          if (active)
            setResult({ query: searchQuery, error: errorMessage(caught, 'Search failed') });
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [searchQuery]);

  const current = searchQuery && result?.query === searchQuery ? result : undefined;
  const results = current?.data?.results;
  const books = results?.audiobook_results;
  const matches = local
    ? localMatches(local, trimmed)
    : (books?.slice(0, LIMIT).map(bookMatch) ?? []);
  const LocalIcon =
    books || local?.kind === 'books'
      ? BookHeadphones
      : local?.kind === 'channelPlaylists'
        ? ListVideo
        : Video;
  const videos = results?.video_results.slice(0, LIMIT) ?? [];
  const channels = results?.channel_results.slice(0, LIMIT) ?? [];
  const playlists = results?.playlist_results.slice(0, LIMIT) ?? [];
  const subtitles = results?.fulltext_results.slice(0, LIMIT) ?? [];
  const found =
    matches.length + videos.length + channels.length + playlists.length + subtitles.length;
  const first =
    matches[0]?.href ??
    (videos[0]
      ? `video-${videos[0].youtube_id}`
      : channels[0]
        ? `channel-${channels[0].channel_id}`
        : playlists[0]
          ? `playlist-${playlists[0].playlist_id}`
          : subtitles[0]
            ? `subtitle-${subtitles[0].subtitle_fragment_id}`
            : 'all-results');
  // Highlight the top hit whenever new results arrive, so Enter opens it.
  const highlighted = selected.for === first ? selected.value : first;
  const searchPage = searchQuery
    ? NewRoutes.Search + '?query=' + encodeURIComponent(searchQuery)
    : NewRoutes.Search;
  const go = (href: string) => {
    reset();
    navigate(href);
  };

  return (
    <>
      <Button
        variant="ghost"
        aria-label="Search"
        aria-keyshortcuts={mac ? 'Meta+K /' : 'Control+K /'}
        onClick={event => {
          useCollectionSearch.setState({ trigger: event.currentTarget });
          setGlobalOpen(true);
        }}
        className="text-muted-foreground"
      >
        <SearchIcon aria-hidden="true" />
        <span className="hidden sm:max-md:inline min-[55rem]:inline">Search</span>
        <kbd className="hidden rounded border bg-muted px-1 font-sans text-[10px] sm:max-md:inline min-[55rem]:inline">
          {searchShortcut}
        </kbd>
      </Button>
      <Dialog
        open={open}
        onOpenChange={next => {
          if (!next) reset();
        }}
      >
        <DialogContent
          onCloseAutoFocus={event => {
            useCollectionSearch.setState({ trigger: undefined });
            if (trigger?.isConnected) {
              event.preventDefault();
              trigger.focus();
            }
          }}
          showCloseButton={false}
          className="top-[12%] translate-y-0 overflow-hidden p-0 sm:max-w-2xl"
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{label}</DialogTitle>
            <DialogDescription>
              {scope
                ? scopeLabel(scope)
                : 'Search titles, channels, playlists and subtitles in your archive.'}
            </DialogDescription>
          </DialogHeader>
          <Command
            shouldFilter={false}
            value={highlighted}
            onValueChange={value => setSelected({ for: first, value })}
          >
            <CommandInput
              aria-label={label}
              placeholder={scope ? scopeLabel(scope) : 'Search…'}
              className={local ? undefined : 'pr-11'}
              value={query}
              onValueChange={setQuery}
            />
            <CommandList className="max-h-[min(60vh,32rem)]">
              {searchQuery && !current && (
                <CommandPrimitive.Loading>
                  <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
                    Searching…
                  </p>
                </CommandPrimitive.Loading>
              )}
              {current?.error && (
                <p role="alert" className="px-4 py-6 text-sm text-destructive">
                  {current.error}
                </p>
              )}
              {trimmed && (local || current?.data) && !found && (
                <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
                  Nothing found for “{trimmed}”.
                </p>
              )}
              {matches.length > 0 && (
                <CommandGroup heading={books ? 'Audiobooks' : undefined}>
                  {matches.map(item => (
                    <CommandItem key={item.href} value={item.href} onSelect={() => go(item.href)}>
                      <LocalIcon aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{item.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {item.detail}
                        </span>
                      </span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              <SpotlightItems videos={videos} channels={channels} playlists={playlists} go={go} />
              {subtitles.length > 0 && (
                <CommandGroup heading="Subtitles">
                  {subtitles.map(subtitle => (
                    <CommandItem
                      key={subtitle.subtitle_fragment_id}
                      value={`subtitle-${subtitle.subtitle_fragment_id}`}
                      onSelect={() =>
                        go(NewRoutes.VideoAtTimestamp(subtitle.youtube_id, subtitle.subtitle_start))
                      }
                    >
                      <FileText aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{subtitle.title}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {subtitle.subtitle_line.replace(/<[^>]+>/g, '')}
                        </span>
                      </span>
                      <CommandShortcut>{subtitle.subtitle_start.split('.')[0]}</CommandShortcut>
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {searchQuery && (
                <>
                  <CommandSeparator />
                  <CommandGroup>
                    <CommandItem value="all-results" onSelect={() => go(searchPage)}>
                      <Video aria-hidden="true" />
                      Show All Results for “{trimmed}”
                    </CommandItem>
                  </CommandGroup>
                </>
              )}
            </CommandList>
          </Command>
          {!local && (
            <Button
              type="button"
              variant="secondary"
              size="icon"
              className="absolute right-1.5 top-1.5"
              aria-label="Open Search Page"
              title="Open Search Page"
              onClick={() => go(searchPage)}
            >
              <ArrowUpRight aria-hidden="true" />
            </Button>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

type Results = SearchResultsType['results'];
export function SpotlightItems({
  videos,
  channels,
  playlists,
  go,
}: {
  videos: Results['video_results'];
  channels: Results['channel_results'];
  playlists: Results['playlist_results'];
  go: (path: string) => void;
}) {
  return (
    <>
      {videos.length > 0 && (
        <CommandGroup heading="Videos">
          {videos.map(video => (
            <CommandItem
              key={video.youtube_id}
              value={`video-${video.youtube_id}`}
              onSelect={() => go(NewRoutes.Video(video.youtube_id))}
            >
              <img
                src={video.vid_thumb_url}
                alt=""
                className="h-9 w-16 shrink-0 rounded object-cover"
                loading="lazy"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{video.title}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {video.channel.channel_name}
                </span>
              </span>
              <CommandShortcut>{duration(video.player.duration)}</CommandShortcut>
            </CommandItem>
          ))}
        </CommandGroup>
      )}
      {channels.length > 0 && (
        <CommandGroup heading="Channels and Series">
          {channels.map(channel => (
            <CommandItem
              key={channel.channel_id}
              value={`channel-${channel.channel_id}`}
              onSelect={() => go(NewRoutes.Owner(channel.channel_id, channel.kind))}
            >
              <Tv aria-hidden="true" />
              <span className="truncate">{channel.channel_name}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      )}
      {playlists.length > 0 && (
        <CommandGroup heading="Playlists">
          {playlists.map(playlist => (
            <CommandItem
              key={playlist.playlist_id}
              value={`playlist-${playlist.playlist_id}`}
              onSelect={() => go(NewRoutes.Playlist(playlist.playlist_id))}
            >
              <ListVideo aria-hidden="true" />
              <span className="truncate">{playlist.playlist_name}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      )}
    </>
  );
}
