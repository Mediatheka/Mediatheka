const segment = (id: string) => encodeURIComponent(id);

export function sectionRedirect(
  id: string,
  kind: string | undefined,
  series: boolean,
  suffix: string,
) {
  if (kind === 'films') return NewRoutes.Films;
  if (series === (kind === 'series')) return null;
  return NewRoutes.Owner(id, kind) + suffix;
}

const NewRoutes = {
  Home: '/',
  Videos: '/videos/',
  Channels: '/channel/',
  Channel: (id: string) => `/channel/${segment(id)}`,
  Series: '/series/',
  Films: '/films/',
  Show: (id: string) => `/series/${segment(id)}`,
  Owner: (id: string, kind?: string) => {
    if (kind === 'series' || kind === 'episode') return NewRoutes.Show(id);
    if (kind === 'films' || kind === 'film') return NewRoutes.Films;
    return NewRoutes.Channel(id);
  },
  ChannelStream: (id: string) => `/channel/${segment(id)}/streams/`,
  ChannelShorts: (id: string) => `/channel/${segment(id)}/shorts/`,
  ChannelPodcasts: (id: string) => `/channel/${segment(id)}/podcasts/`,
  ChannelPlaylist: (id: string) => `/channel/${segment(id)}/playlist/`,
  ChannelAbout: (id: string) => `/channel/${segment(id)}/about/`,
  ChannelConfiguration: (id: string) => `/channel/${segment(id)}/configuration/`,
  ChannelFilter: (id: string) => `/channel/${segment(id)}/filter/`,
  ChannelIgnored: (id: string) => `/channel/${segment(id)}/ignored/`,
  Playlists: '/playlist/',
  Playlist: (id: string) => `/playlist/${segment(id)}`,
  Audio: '/audiobooks/library/',
  Podcasts: '/audiobooks/podcasts/',
  Audiobooks: '/audiobooks/',
  Activity: '/activity/',
  ActivityByChannelId: (id: string) => `/activity/?channel=${segment(id)}`,
  Search: '/search/',
  Dashboard: '/dashboard/',
  Settings: '/settings/',
  SettingsTopic: (slug: string) => `/settings/${segment(slug)}/`,
  Login: '/login/',
  Setup: '/setup/',
  Video: (id: string) => `/video/${segment(id)}`,
  VideoAtTimestamp: (id: string, timestamp: string) =>
    `/video/${segment(id)}/?t=${segment(timestamp)}`,
};

export const videoTabs = [
  { label: 'Library', href: NewRoutes.Videos },
  { label: 'Channels', href: NewRoutes.Channels },
  { label: 'Series', href: NewRoutes.Series },
  { label: 'Films', href: NewRoutes.Films },
];

export default NewRoutes;
