// ARD content as the server answers it (server/src/shared/sources/ard/answers.test.ts records the same shapes):
// every ARD item names its source, a YouTube item has none of the source keys. A show has its page, a broadcaster
// of one-off films has none (channel_url null). Season, episode, variant and end date are null where ARD named
// none, and a queue row carries failure_reason only after a refused download.

const DAY = 86400;
const overwrites = {
  auto_ignore_filter: null,
  rolling_window_size: null,
  download_format: null,
  index_playlists: null,
  integrate_sponsorblock: null,
  subscriptions_channel_size: null,
  subscriptions_live_channel_size: null,
  subscriptions_shorts_channel_size: null,
  subscriptions_variants: null,
};

export const ardIds = {
  show: 'ard.Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3',
  broadcaster: 'ard.b3JnYW5pemF0aW9uX05EUg',
  episode: 'ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTE',
  film: 'ard.Y3JpZDovL25kci5kZS9maWxtLTE',
  queued: 'ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTI',
};

function channel(id, name, kind, url, extra = {}) {
  return {
    channel_id: id,
    channel_active: true,
    channel_banner_url: null,
    channel_thumb_url: `/media/thumb/channel/${id}/thumb.jpg`,
    channel_tvart_url: null,
    channel_description: '',
    channel_last_refresh: '2026-12-19T12:00:00+00:00',
    channel_name: name,
    channel_overwrites: { ...overwrites },
    channel_subscribed: false,
    channel_followed: false,
    channel_tags: [],
    channel_tabs: kind === 'show' ? ['videos'] : [],
    source: 'ard',
    channel_kind: kind,
    kind: kind === 'show' ? 'series' : 'films',
    channel_url: url,
    ...extra,
  };
}

export function ardShow(extra) {
  return channel(
    ardIds.show,
    'Reschke Fernsehen',
    'show',
    'https://www.ardmediathek.de/sendung/Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3',
    extra,
  );
}

export function ardBroadcaster(extra) {
  return channel(ardIds.broadcaster, 'NDR', 'broadcaster', null, extra);
}

function video(id, title, owner, fields) {
  return {
    active: true,
    category: [],
    channel: owner,
    kind: owner.kind === 'series' ? 'episode' : 'film',
    date_downloaded: 1766145600,
    description: '',
    media_size: 123456,
    media_url: `/media/stream/${owner.channel_id}/${id}.mp4`,
    player: { watched: false, duration: 1800, duration_str: '30m' },
    playlist: [],
    published: '2026-12-17T21:45:00+00:00',
    streams: [],
    subtitles: [],
    tags: [],
    title,
    vid_last_refresh: '2026-12-19T12:00:00+00:00',
    vid_thumb_url: `/media/thumb/video/${id}.jpg`,
    vid_type: 'videos',
    youtube_id: id,
    source: 'ard',
    video_url: `https://www.ardmediathek.de/video/${id.slice(4)}`,
    ...fields,
  };
}

/** An episode with everything ARD names, its end date `days` from now. */
export function ardEpisode(now = Date.now(), days = 30, extra = {}) {
  return video(ardIds.episode, 'Reschke Fernsehen (S02/E05) (Audiodeskription)', ardShow(), {
    variant: 'audio_description',
    season: 2,
    episode: 5,
    available_until: Math.trunc(now / 1000) + days * DAY,
    ...extra,
  });
}

/** A one-off film under its broadcaster, without season, episode or end date. */
export function ardFilm(extra = {}) {
  return video(ardIds.film, 'Ein Film', ardBroadcaster(), {
    variant: 'standard',
    season: null,
    episode: null,
    available_until: null,
    ...extra,
  });
}

/** A queued episode as GET /api/download/ answers it. */
export function ardQueued(now = Date.now(), days = 3, extra = {}) {
  return {
    channel_id: ardIds.show,
    kind: 'episode',
    channel_indexed: true,
    channel_name: 'Reschke Fernsehen',
    duration: '30:00',
    published: '2026-12-17',
    status: 'pending',
    timestamp: 1766007900,
    title: 'Reschke Fernsehen (S01/E03) (OV)',
    vid_thumb_url: '/media/thumb/video/ard.Y3JpZDovL25kci5kZS9lcGlzb2RlLTI.jpg',
    vid_type: 'videos',
    youtube_id: ardIds.queued,
    source: 'ard',
    variant: 'original_version',
    season: 1,
    episode: 3,
    available_until: Math.trunc(now / 1000) + days * DAY,
    video_url: 'https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTI',
    ...extra,
  };
}

/** A queue row stored before ARD's details were kept: the source keys are there, their values null. */
export function ardQueuedBare() {
  return ardQueued(Date.now(), 0, {
    youtube_id: `${ardIds.queued}x`,
    title: 'Reschke Fernsehen',
    variant: null,
    season: null,
    episode: null,
    available_until: null,
    video_url: 'https://www.ardmediathek.de/video/Y3JpZDovL25kci5kZS9lcGlzb2RlLTIx',
  });
}

/** A YouTube queue row: none of the source keys. */
export const youtubeQueued = {
  channel_id: 'UC_LOCAL_FIXTURE',
  channel_indexed: true,
  channel_name: 'Local fixture channel',
  duration: '0:12',
  published: '2026-01-12',
  status: 'pending',
  timestamp: 1768212000,
  title: 'Local pending video',
  vid_thumb_url: '/__preview__/image.svg',
  vid_type: 'videos',
  youtube_id: 'local-pendin',
};
