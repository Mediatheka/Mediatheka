import { useEffect, useState } from 'react';
import { Command as CommandPrimitive } from 'cmdk';
import { FileText, ListVideo, Search as SearchIcon, Tv, Video } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import loadSearch, { type SearchResultsType } from '../../api/loader/loadSearch';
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

type Subtitle = {
  subtitle_fragment_id: string;
  youtube_id: string;
  title: string;
  subtitle_start: string;
  subtitle_line: string;
  subtitle_channel: string;
};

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
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{
    query: string;
    data?: SearchResultsType;
    error?: string;
  }>();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey) && !event.altKey) {
        event.preventDefault();
        setOpen(value => !value);
      } else if (event.key === '/' && !typing(event.target) && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const trimmed = query.trim();
  useEffect(() => {
    if (!trimmed) return;
    let active = true;
    const timeout = setTimeout(() => {
      void loadSearch(encodeURIComponent(trimmed))
        .then(response => {
          assertResponse(response);
          if (!response.data?.results) throw new Error('Invalid search response');
          if (active) setResult({ query: trimmed, data: response.data });
        })
        .catch(caught => {
          if (active) setResult({ query: trimmed, error: errorMessage(caught, 'Search failed') });
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [trimmed]);

  const current = trimmed && result?.query === trimmed ? result : undefined;
  const results = current?.data?.results;
  const videos = results?.video_results.slice(0, LIMIT) ?? [];
  const channels = results?.channel_results.slice(0, LIMIT) ?? [];
  const playlists = results?.playlist_results.slice(0, LIMIT) ?? [];
  const subtitles = ((results?.fulltext_results ?? []) as Subtitle[]).slice(0, LIMIT);
  const found = videos.length + channels.length + playlists.length + subtitles.length;
  const first = videos[0]
    ? `video-${videos[0].youtube_id}`
    : channels[0]
      ? `channel-${channels[0].channel_id}`
      : playlists[0]
        ? `playlist-${playlists[0].playlist_id}`
        : subtitles[0]
          ? `subtitle-${subtitles[0].subtitle_fragment_id}`
          : 'all-results';
  // Highlight the top hit whenever new results arrive, so Enter opens it.
  const [selected, setSelected] = useState({ for: '', value: '' });
  const highlighted = selected.for === first ? selected.value : first;
  const go = (href: string) => {
    setOpen(false);
    navigate(href);
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label="Search"
        aria-keyshortcuts={mac ? 'Meta+K /' : 'Control+K /'}
        onClick={() => setOpen(true)}
        className="text-muted-foreground"
      >
        <SearchIcon aria-hidden="true" />
        <span className="hidden sm:inline">Search</span>
        <kbd className="hidden rounded border bg-muted px-1 font-sans text-[10px] sm:inline">
          {searchShortcut}
        </kbd>
      </Button>
      <Dialog
        open={open}
        onOpenChange={next => {
          setOpen(next);
          if (!next) setQuery('');
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="top-[12%] translate-y-0 overflow-hidden p-0 sm:max-w-2xl"
        >
          <DialogHeader className="sr-only">
            <DialogTitle>Search</DialogTitle>
            <DialogDescription>
              Search titles, channels, playlists and subtitles in your archive.
            </DialogDescription>
          </DialogHeader>
          <Command
            shouldFilter={false}
            value={highlighted}
            onValueChange={value => setSelected({ for: first, value })}
            className="**:data-[slot=command-input-wrapper]:h-12 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-2"
          >
            <CommandInput
              aria-label="Search archive"
              placeholder="Search titles, channels, playlists or subtitles"
              value={query}
              onValueChange={setQuery}
            />
            <CommandList className="max-h-[min(60vh,32rem)]">
              {!trimmed && (
                <p className="px-4 py-6 text-sm text-muted-foreground">
                  Narrow with video:, channel:, playlist: or full:, and filters such as
                  subscribed:yes or lang:en.
                </p>
              )}
              {trimmed && !current && (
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
              {current?.data && !found && (
                <p role="status" className="px-4 py-6 text-sm text-muted-foreground">
                  Nothing found for “{trimmed}”.
                </p>
              )}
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
                <CommandGroup heading="Channels">
                  {channels.map(channel => (
                    <CommandItem
                      key={channel.channel_id}
                      value={`channel-${channel.channel_id}`}
                      onSelect={() => go(NewRoutes.Channel(channel.channel_id))}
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
              {trimmed && (
                <>
                  <CommandSeparator />
                  <CommandGroup>
                    <CommandItem
                      value="all-results"
                      onSelect={() =>
                        go(`${NewRoutes.Search}?query=${encodeURIComponent(trimmed)}`)
                      }
                    >
                      <Video aria-hidden="true" />
                      Show all results for “{trimmed}”
                    </CommandItem>
                  </CommandGroup>
                </>
              )}
            </CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </>
  );
}
