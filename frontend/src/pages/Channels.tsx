type ChannelOverwritesType = {
  auto_ignore_filter?: string | null;
  rolling_window_size?: number | null;
  rolling_window_shorts_size?: number | null;
  download_format: string | null;
  index_playlists: boolean | null;
  integrate_sponsorblock: boolean | null;
  subscriptions_channel_size: number | null;
  subscriptions_live_channel_size: number | null;
  subscriptions_shorts_channel_size: number | null;
  /** Only on channels of a source with variants; null takes the source's standard variant. */
  subscriptions_variants?: string[] | null;
  /** Only on channels of a source with an audio description switch; null for off. */
  download_audio_description?: boolean | null;
};

export type ChannelType = {
  kind?: 'channel' | 'series' | 'films';
  channel_active: boolean;
  channel_banner_url: string;
  channel_description: string;
  channel_followed?: boolean;
  channel_id: string;
  channel_last_refresh: string;
  channel_name: string;
  channel_overwrites?: ChannelOverwritesType;
  channel_subscribed: boolean;
  channel_tags?: string[];
  channel_thumb_url: string;
  channel_tvart_url: string;
  // Only channels of a source other than YouTube carry these (lib/sources.ts).
  source?: string;
  channel_kind?: string | null;
  channel_url?: string | null;
};
