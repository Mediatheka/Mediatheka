import APIClient from '../../functions/APIClient';

export type AppSettingsConfigType = {
  subscriptions: {
    channel_size: number | null;
    live_channel_size: number | null;
    shorts_channel_size: number | null;
    playlist_size: number | null;
    auto_start: boolean;
    extract_flat: boolean;
    default_preset: 'archive_all' | 'keep_latest' | 'custom';
    default_keep_latest: number;
  };
  downloads: {
    limit_speed: number | null;
    sleep_interval: number | null;
    format: string | null;
    format_sort: string | null;
    add_metadata: boolean | 'simple';
    subtitle: string | null;
    subtitle_source: string | null;
    subtitle_index: boolean;
    cookie_import: boolean;
    pot_provider_url: string | null;
    throttledratelimit: number | null;
    extractor_lang: string | null;
    integrate_ryd: boolean;
    integrate_sponsorblock: boolean;
  };
  application: {
    enable_snapshot: boolean;
    enable_cast: boolean;
  };
};

const loadAppsettingsConfig = async () => {
  return APIClient<AppSettingsConfigType>('/api/appsettings/config/');
};

export default loadAppsettingsConfig;
