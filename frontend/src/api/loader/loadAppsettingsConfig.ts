import APIClient from '../../functions/APIClient';
import type { CustomTheme } from '../../new/lib/customTheme';

export type AppSettingsConfigType = {
  subscriptions: {
    channel_size: number | null;
    live_channel_size: number | null;
    shorts_channel_size: number | null;
    auto_start: boolean;
    podcast_detection?: boolean;
    default_preset: 'archive_all' | 'keep_latest' | 'custom';
    default_keep_latest: number;
  };
  downloads: {
    limit_speed: number | null;
    sleep_interval: number | null;
    format: string | null;
    format_sort: string | null;
    subtitle: string | null;
    subtitle_source: string | null;
    subtitle_index: boolean;
    cookie_import: boolean;
    pot_provider_url: string | null;
    throttledratelimit: number | null;
    integrate_sponsorblock: boolean;
    /** Administrators only; absent until one was saved. */
    title_filter?: string | null;
  };
  application: {
    custom_theme?: CustomTheme;
  };
};

const loadAppsettingsConfig = async () => {
  return APIClient<AppSettingsConfigType>('/api/appsettings/config/');
};

export default loadAppsettingsConfig;
