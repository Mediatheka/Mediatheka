// Everything the web UI shows differently per source lives here: the source's name, its outbound links, which
// channel sections and settings apply to it and its words. Items without an explicit source belong to a YouTube channel.
// The texts are English and kept together so that they can be localised in one place.

// The sources of the source filter, which can hold any of them.
export const SOURCE_NAMES = ['youtube', 'ard', 'zdf'] as const;
export type SourceName = (typeof SOURCE_NAMES)[number];
/** Every source this UI describes. */
type DescribedName = SourceName;

const VARIANTS = [
  'standard',
  'audio_description',
  'original_version',
  'original_with_subtitles',
  'sign_language',
] as const;
type Variant = (typeof VARIANTS)[number];

/** Why a source refused a download (download.failure_reason). */
type FailureReason = 'expired' | 'geo_blocked' | 'age_restricted';

type ChannelSection = 'streams' | 'shorts' | 'podcasts' | 'playlists';
type UploadType = 'videos' | 'shorts' | 'streams';

/** What the server tells of an item's source; plain YouTube channel items omit these keys. */
type Sourced = { source?: string; kind?: string; channel_kind?: string | null };
type LinkedChannel = Sourced & { channel_id: string; channel_url?: string | null };
type LinkedVideo = Sourced & { youtube_id: string; video_url?: string | null };

export type SourceDescriptor = Readonly<{
  name: DescribedName;
  /** The source's own name, as in "Open … on ARD Mediathek". */
  label: string;
  /** The one word of the source filter. */
  filterLabel: string;
  /** The channel sections beyond videos and the settings tabs that this source's channels can have. */
  sections: readonly ChannelSection[];
  /** The upload types a subscription of this source checks, each with its own size. */
  uploadTypes: readonly UploadType[];
  /** Channel settings that only this source knows. */
  sponsorBlock: boolean;
  playlistIndexing: boolean;
  /** Whether a show's downloads can take an episode's described sound instead of its normal sound. */
  audioDescription: boolean;
  /** The variants a subscription can take, the first preselected; none for a source without variants. */
  variants: readonly Variant[];
  /** Whether a show's episodes are grouped by season. */
  seasons: boolean;
  /** How an archived video that its source no longer offers is described. */
  gone: string;
  /** What refreshing a channel fetches again. */
  refreshHelp: string;
  /** How the rolling window names what it keeps, where that is not a channel's regular videos. */
  keep?: Readonly<{ title: string; help: string; unit: string }>;
  channelUrl(channel: LinkedChannel): string | null;
  videoUrl(video: LinkedVideo): string | null;
  playlistUrl?(playlistId: string): string | null;
}>;

const youtube: SourceDescriptor = {
  name: 'youtube',
  label: 'YouTube',
  filterLabel: 'YouTube',
  sections: ['streams', 'shorts', 'podcasts', 'playlists'],
  uploadTypes: ['videos', 'shorts', 'streams'],
  sponsorBlock: true,
  playlistIndexing: true,
  audioDescription: false,
  variants: [],
  seasons: false,
  gone: 'No Longer Available',
  refreshHelp:
    'Fetches the name, description, pictures and tags from YouTube again, corrects which archived videos count as videos, Shorts or live streams, and on a subscribed channel looks for playlists that hold archived videos. Settings and videos stay. This also happens by itself on the schedule “Refresh Channels and Playlists”.',
  channelUrl: channel =>
    channel.source === 'youtube' && channel.channel_url !== undefined
      ? (channel.channel_url ?? null)
      : `https://www.youtube.com/channel/${encodeURIComponent(channel.channel_id)}`,
  videoUrl: video =>
    video.source === 'youtube' && video.video_url !== undefined
      ? (video.video_url ?? null)
      : `https://www.youtube.com/watch?v=${encodeURIComponent(video.youtube_id)}`,
  playlistUrl: id => `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`,
};

// ARD's links come from the server, which knows its ID scheme; a broadcaster has no page of its own there.
const ard: SourceDescriptor = {
  name: 'ard',
  label: 'ARD Mediathek',
  filterLabel: 'ARD',
  sections: [],
  uploadTypes: ['videos'],
  sponsorBlock: false,
  playlistIndexing: false,
  audioDescription: false,
  variants: VARIANTS,
  seasons: true,
  gone: 'No Longer in the Mediathek',
  refreshHelp:
    'Fetches the name, description and pictures from the ARD Mediathek again. Settings and episodes stay. This also happens by itself on the schedule “Refresh Channels and Playlists”.',
  keep: {
    title: 'Keep Episodes',
    help: 'Which episodes of this show stay in the archive, counting only the variants its subscription takes.',
    unit: 'episodes',
  },
  channelUrl: channel => channel.channel_url ?? null,
  videoUrl: video => video.video_url ?? null,
};

// ZDF's links come from the server too. Audio description and sign language are renditions of one episode there,
// not episodes of their own; the server downloads the standard one, so there are no variants to choose, only whether
// a show's downloads take the described sound.
const zdf: SourceDescriptor = {
  name: 'zdf',
  label: 'ZDF Mediathek',
  filterLabel: 'ZDF',
  sections: [],
  uploadTypes: ['videos'],
  sponsorBlock: false,
  playlistIndexing: false,
  audioDescription: true,
  variants: [],
  seasons: true,
  gone: 'No Longer in the Mediathek',
  refreshHelp:
    'Fetches the name, description and pictures from the ZDF Mediathek again. Settings and episodes stay. This also happens by itself on the schedule “Refresh Channels and Playlists”.',
  keep: {
    title: 'Keep Episodes',
    help: 'Which episodes of this show stay in the archive.',
    unit: 'episodes',
  },
  channelUrl: channel => channel.channel_url ?? null,
  videoUrl: video => video.video_url ?? null,
};

/** An outbound link as given, or null unless it is an absolute https URL; anything else renders as no link. */
function httpsOnly(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

// Every outbound link of every source passes the same check before a page renders it.
function checked(source: SourceDescriptor): SourceDescriptor {
  const { channelUrl, videoUrl, playlistUrl } = source;
  return {
    ...source,
    channelUrl: channel => httpsOnly(channelUrl(channel)),
    videoUrl: video => httpsOnly(videoUrl(video)),
    ...(playlistUrl && { playlistUrl: (id: string) => httpsOnly(playlistUrl(id)) }),
  };
}

const youtubeSeries: SourceDescriptor = checked({
  ...youtube,
  sections: [],
  uploadTypes: ['videos'],
  playlistIndexing: false,
  seasons: true,
  sponsorBlock: false,
  keep: {
    title: 'Keep Episodes',
    help: 'Keep the most recently published episodes. Higher episode numbers break ties.',
    unit: 'episodes',
  },
  refreshHelp:
    'Refreshes playlist details from YouTube. The series title and episode numbers stay the same.',
});
const descriptors: Record<DescribedName, SourceDescriptor> = {
  youtube: checked(youtube),
  ard: checked(ard),
  zdf: checked(zdf),
};

/** The descriptor of an item's source; YouTube's for an item that names none (or one this UI does not know). */
export function sourceOf(item?: Sourced | null): SourceDescriptor {
  const name = item?.source;
  if (name === 'youtube' && (item?.kind === 'films' || item?.channel_kind === 'broadcaster'))
    return {
      ...youtube,
      sections: [],
      uploadTypes: [],
      playlistIndexing: false,
      sponsorBlock: false,
      channelUrl: () => null,
    };
  if (name === 'youtube' && (item?.kind === 'series' || item?.channel_kind === 'show'))
    return youtubeSeries;
  return name && Object.hasOwn(descriptors, name)
    ? descriptors[name as DescribedName]
    : descriptors.youtube;
}

export function sourceByName(name: SourceName): SourceDescriptor {
  return descriptors[name];
}

/** The words of the source filter. */
export const sourceFilterLabels = Object.fromEntries(
  SOURCE_NAMES.map(name => [name, descriptors[name].filterLabel]),
) as Record<SourceName, string>;

/** The links the add dialogs accept, one example per source and kind. */
export const linkExamples = {
  video: [
    'https://www.youtube.com/watch?v=…',
    'https://www.ardmediathek.de/video/…',
    'https://www.zdf.de/video/…',
  ],
  channel: [
    'https://www.youtube.com/@channel',
    'https://www.ardmediathek.de/sendung/…',
    'https://www.zdf.de/shows/…',
  ],
};
export const linkHelp = {
  queue:
    'Paste links or IDs of videos, channels or playlists, one per line: from YouTube, or episodes and shows from the ARD Mediathek or the ZDF Mediathek.',
  channels:
    'One YouTube channel ID, channel URL or video URL, one ARD Mediathek show or episode link, or one ZDF Mediathek show or episode link, per line.',
};

type ChannelKind = 'channel' | 'show' | 'broadcaster';

export type ChannelProfile = Readonly<{
  source: SourceDescriptor;
  kind: ChannelKind;
  /** "channel", "show" or "broadcaster", for headings and labels. */
  noun: string;
  /** Whether it can be subscribed; a broadcaster only collects the films added to the archive. */
  subscribable: boolean;
  /** Why it can only be followed, for a channel that cannot be subscribed. */
  followOnly?: string;
}>;

/** What a channel is at its source, and so what its page offers. */
export function channelProfile(
  channel: Sourced & { channel_kind?: string | null },
): ChannelProfile {
  const source = sourceOf(channel);
  if (channel.kind === 'films' || channel.channel_kind === 'broadcaster')
    return {
      source,
      kind: 'broadcaster',
      noun: 'broadcaster',
      subscribable: false,
      followOnly: `This broadcaster collects the one-off films you added from the ${source.label}. It has no listing to check, so it can be followed but not subscribed.`,
    };
  if (source.name === 'youtube' && !source.seasons)
    return { source, kind: 'channel', noun: 'channel', subscribable: true };
  return { source, kind: 'show', noun: 'show', subscribable: true };
}

const variantLabels: Record<Variant, string> = {
  standard: 'Standard',
  audio_description: 'Audio Description',
  original_version: 'Original Version',
  original_with_subtitles: 'Original with Subtitles',
  sign_language: 'Sign Language',
};

export function variantLabel(variant: string): string {
  return Object.hasOwn(variantLabels, variant) ? variantLabels[variant as Variant] : variant;
}

/** The variants a subscription takes: the channel's override, or the source's first (standard) one. */
export function subscribedVariants(
  variants: readonly string[],
  chosen?: string[] | null,
): string[] {
  const valid = variants.filter(variant => chosen?.includes(variant));
  return valid.length ? valid : variants.slice(0, 1);
}

/** The variant worth a badge: any but the standard one. */
export function variantBadge(item: { variant?: string | null }): string | null {
  return item.variant && item.variant !== 'standard' ? variantLabel(item.variant) : null;
}

/** "Season 2, Episode 5", or the part that is known; null when neither is. */
export function episodeLabel(item: { season?: number | null; episode?: number | null }) {
  const { season, episode } = item;
  if (season != null && episode != null) return `Season ${season}, Episode ${episode}`;
  if (season != null) return `Season ${season}`;
  if (episode != null) return `Episode ${episode}`;
  return null;
}

const failureTexts: Record<FailureReason, string> = {
  expired: 'No longer in the Mediathek: the episode has expired and cannot be downloaded.',
  geo_blocked: 'Not available in this country: the source only offers it in its own region.',
  age_restricted:
    'Age-restricted: the source offers it only at certain times of day. The daily retry tries again.',
};

export function failureText(reason?: string | null): string | null {
  return reason && Object.hasOwn(failureTexts, reason)
    ? failureTexts[reason as FailureReason]
    : null;
}

/** Groups videos by season in their order; null when the list holds no season at all. */
function seasonGroups<T extends { season?: number | null; published?: string | null }>(
  videos: readonly T[],
): { season: number | null; label: string; videos: T[] }[] | null {
  const seasonOf = (video: T) =>
    video.season ??
    (video.published && /^\d{4}-/.test(video.published)
      ? Number(video.published.slice(0, 4))
      : null);
  if (!videos.some(video => seasonOf(video) != null)) return null;
  const groups: { season: number | null; label: string; videos: T[] }[] = [];
  for (const video of videos) {
    const season = seasonOf(video);
    let group = groups.find(item => item.season === season);
    if (!group) {
      group = {
        season,
        label: season === null ? 'Without Season' : `Season ${season}`,
        videos: [],
      };
      groups.push(group);
    }
    group.videos.push(video);
  }
  return groups;
}

/**
 * A show's episodes by season, only under the page's default sort (its first option, in its own direction): any
 * other chosen sort shows the flat list in the order the server returned. Null when they stay one list.
 */
export function episodeGroups<T extends { season?: number | null; published?: string | null }>(
  source: SourceDescriptor,
  videos: readonly T[],
  selection: { by: string; order: string },
  sorts: readonly (readonly [string, string, string | null])[],
): { season: number | null; label: string; videos: T[] }[] | null {
  const [by, , order] = sorts[0] ?? [];
  if (!source.seasons || selection.by !== by || (by !== 'season' && selection.order !== order))
    return null;
  return seasonGroups(videos);
}

/** What the server found on a channel (GET /api/channel/{id}/nav/). */
type ChannelNav = {
  videos_on?: boolean;
  has_streams?: boolean;
  has_shorts?: boolean;
  has_podcasts?: boolean;
  has_playlists?: boolean;
};

/** The video types a channel page lists: what the server found, as far as the channel's source has it. */
export function channelVideoTypes(source: SourceDescriptor, nav?: ChannelNav): UploadType[] {
  const types: UploadType[] = [];
  if (nav?.videos_on !== false) types.push('videos');
  if (nav?.has_streams && source.sections.includes('streams')) types.push('streams');
  if (nav?.has_shorts && source.sections.includes('shorts')) types.push('shorts');
  return types;
}

/** The tabs of a channel page in their order; administrators also get its filter, ignored list and settings. */
export function channelTabs(
  profile: ChannelProfile,
  nav: ChannelNav | undefined,
  admin: boolean,
): string[] {
  const { sections } = profile.source;
  return [
    ...(channelVideoTypes(profile.source, nav).length ? ['videos'] : []),
    ...(nav?.has_podcasts && sections.includes('podcasts') ? ['podcasts'] : []),
    ...(nav?.has_playlists && sections.includes('playlists') ? ['playlists'] : []),
    // A channel that cannot be subscribed has no checks for a title filter to act on.
    ...(admin ? [...(profile.subscribable ? ['filter'] : []), 'ignored', 'configuration'] : []),
    'about',
  ];
}
