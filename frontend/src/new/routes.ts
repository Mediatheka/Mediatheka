const segment = (id: string) => encodeURIComponent(id);

const NewRoutes = {
  Home: '/',
  Videos: '/videos/',
  Channels: '/channel/',
  Channel: (id: string) => `/channel/${segment(id)}`,
  ChannelVideo: (id: string) => `/channel/${segment(id)}`,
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

export default NewRoutes;
