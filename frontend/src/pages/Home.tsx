import type { ChannelType } from './Channels';

type PlayerType = {
  watched: boolean;
  duration: number;
  duration_str: string;
  progress: number;
  position: number;
};

type StreamType = {
  type: string;
  index: number;
  codec: string;
  width?: number;
  height?: number;
  bitrate: number;
};

type Subtitles = {
  ext: string;
  url: string;
  name: string;
  lang: string;
  source: string;
  media_url: string;
};

export type VideoType = {
  kind?: 'video' | 'episode' | 'film';
  active: boolean;
  category: string[];
  channel: ChannelType;
  date_downloaded: number;
  description: string;
  media_size: number;
  media_url: string;
  player: PlayerType;
  published: string;
  playlist: string[];
  streams: StreamType[] | undefined;
  subtitle_failures?: string[];
  subtitles: Subtitles[];
  tags: string[];
  title: string;
  vid_last_refresh: string;
  vid_thumb_url: string;
  vid_type: string;
  youtube_id: string;
  // Only videos of a source other than YouTube carry these (lib/sources.ts).
  source?: string;
  variant?: string | null;
  season?: number | null;
  episode?: number | null;
  /** Epoch seconds of the moment the source stops offering the video. */
  available_until?: number | null;
  video_url?: string;
};

type DownloadsType = {
  limit_speed: boolean;
  sleep_interval: number;
  format: boolean;
  format_sort: boolean;
  subtitle: boolean;
  subtitle_source: boolean;
  subtitle_index: boolean;
  cookie_import: boolean;
  throttledratelimit: boolean;
  integrate_sponsorblock: boolean;
};

export type ConfigType = {
  downloads: DownloadsType;
};
