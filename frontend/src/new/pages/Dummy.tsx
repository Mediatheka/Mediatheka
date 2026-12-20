import { useState, type ReactNode } from 'react';
import { Link, useLoaderData } from 'react-router-dom';
import {
  PanelTop,
  BookHeadphones,
  Clapperboard,
  ListVideo,
  SlidersHorizontal,
  Tv,
} from 'lucide-react';
import loadChannelList from '../../api/loader/loadChannelList';
import loadPlaylistList from '../../api/loader/loadPlaylistList';
import { ChannelsList } from '../components/ChannelsList';
import { PlaylistList } from '../components/PlaylistList';
import { SpotlightItems } from '../components/SearchSpotlight';
import { ActivityDraft } from '../components/TableDraft';
import { VideoCollection } from '../components/VideoCollection';
import { loadVideos } from '../lib/videoList';
import { Command, CommandList } from '../ui/command';
import { NativeSelect } from '../ui/native-select';
import { assertResponse } from '../videoMetadata';
import { ArrivalCard, HomeChannel } from './Start';

async function samples() {
  const [videos, playlists, channels] = await Promise.all([
    loadVideos({ page: 1 }).then(r => r.items),
    loadPlaylistList({ page: 1 }).then(r => {
      assertResponse(r);
      return r.data?.data ?? [];
    }),
    loadChannelList(1, null).then(r => {
      assertResponse(r);
      return r.data?.data ?? [];
    }),
  ]);
  return { videos, playlists, channels };
}

// Router loaders are not React components.
// eslint-disable-next-line react-refresh/only-export-components
export const loader = samples;
const noop = () => {};

function sampleRows<T>(items: T[], selected: number) {
  return [...items.slice(selected, selected + 3), ...items.slice(0, selected)].slice(0, 3);
}

function Example({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-2">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      <div className="overflow-x-auto">
        <div inert>{children}</div>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-4 border-t pt-5">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function Component() {
  const { videos, playlists, channels } = useLoaderData<typeof samples>();
  const [chosen, setChosen] = useState({ video: 0, playlist: 0, channel: 0 });
  const video = videos[chosen.video],
    playlist = playlists[chosen.playlist],
    channel = channels[chosen.channel];
  function picker(key: keyof typeof chosen, label: string, Icon: typeof Tv, names: string[]) {
    return (
      <label className="min-w-0 space-y-2 text-sm font-medium [&_[data-slot=native-select-wrapper]]:w-full">
        <span className="flex items-center gap-2">
          <Icon aria-hidden="true" className="size-4 text-primary" />
          {label}
        </span>
        <NativeSelect
          disabled={!names.length}
          value={chosen[key]}
          onChange={event => setChosen({ ...chosen, [key]: Number(event.target.value) })}
        >
          {!names.length && <option value="0">No Examples</option>}
          {names.map((name, i) => (
            <option key={i} value={i}>
              {name}
            </option>
          ))}
        </NativeSelect>
      </label>
    );
  }
  return (
    <div className="space-y-7 pb-10">
      <title>Library Components | Mediatheka</title>
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold">Library Components</h1>
        <p className="text-sm text-muted-foreground">
          Choose one of each to compare the same items across the app. Only the tables and Activity
          have interactive controls.
        </p>
        <div className="flex flex-wrap gap-4">
          <Link
            className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
            to="/dummy/control-bar/"
          >
            <SlidersHorizontal className="size-4" aria-hidden="true" /> Control Bars
          </Link>
          <Link
            className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
            to="/dummy/headers/"
          >
            <PanelTop className="size-4" aria-hidden="true" /> Page Headers
          </Link>
          <Link
            className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
            to="/dummy/audiobooks/"
          >
            <BookHeadphones className="size-4" aria-hidden="true" /> Audiobook Components
          </Link>
          <Link
            className="inline-flex items-center gap-2 text-sm text-primary hover:underline"
            to="/dummy/audiobooks/prototype/"
          >
            <BookHeadphones className="size-4" aria-hidden="true" /> Audiobook Prototype
          </Link>
        </div>
      </header>
      <div className="grid gap-4 md:grid-cols-3">
        {picker(
          'video',
          'Video',
          Clapperboard,
          videos.map(v => v.title),
        )}
        {picker(
          'playlist',
          'Playlist',
          ListVideo,
          playlists.map(p => p.playlist_name),
        )}
        {picker(
          'channel',
          'Channel',
          Tv,
          channels.map(c => c.channel_name),
        )}
      </div>
      {(['grid', 'list'] as const).map(view => (
        <Section key={view} title={{ grid: 'Grid', list: 'List' }[view]}>
          <div className={view === 'grid' ? 'grid items-start gap-4 md:grid-cols-3' : 'space-y-5'}>
            {video && (
              <Example label="Video">
                <VideoCollection videos={[video]} refresh={noop} view={view} />
              </Example>
            )}
            {playlist && (
              <Example label="Playlist">
                <PlaylistList playlists={[playlist]} refresh={noop} view={view} />
              </Example>
            )}
            {channel && (
              <Example label="Channel">
                <ChannelsList channels={[channel]} refresh={noop} view={view} />
              </Example>
            )}
          </div>
        </Section>
      ))}
      <Section title="Table">
        <div
          id="table"
          className="space-y-4"
          ref={node => {
            node?.querySelectorAll('tbody').forEach(body => {
              body.inert = true;
            });
          }}
        >
          <VideoCollection videos={sampleRows(videos, chosen.video)} view="table" refresh={noop} />
          <PlaylistList
            playlists={sampleRows(playlists, chosen.playlist)}
            view="table"
            refresh={noop}
          />
          <ChannelsList
            channels={sampleRows(channels, chosen.channel)}
            view="table"
            refresh={noop}
          />
        </div>
      </Section>
      <Section title="Home">
        <div className="grid items-start gap-6 md:grid-cols-[2fr_1fr]">
          {video && (
            <Example label="New Arrival">
              <ArrivalCard video={video} />
            </Example>
          )}
          {channel && (
            <Example label="Your Channels">
              <HomeChannel channel={channel} />
            </Example>
          )}
        </div>
      </Section>
      <Section title="Quick Search">
        <div inert className="max-w-xl rounded-xl border p-1">
          <Command shouldFilter={false}>
            <CommandList>
              <SpotlightItems
                videos={video ? [video] : []}
                playlists={playlist ? [playlist] : []}
                channels={channel ? [channel] : []}
                go={noop}
              />
            </CommandList>
          </Command>
        </div>
      </Section>
      {video && (
        <Section title="Activity">
          <ActivityDraft key={video.youtube_id} videos={sampleRows(videos, chosen.video)} />
        </Section>
      )}
    </div>
  );
}
