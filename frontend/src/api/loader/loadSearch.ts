import type { BookSummary } from '../../new/lib/audiobooks';
import APIClient from '../../functions/APIClient';
import { ChannelType } from '../../pages/Channels';
import { VideoType } from '../../pages/Home';
import { PlaylistType } from './loadPlaylistById';

export type SubtitleResult = {
  kind?: 'series' | 'films';
  subtitle_fragment_id: string;
  youtube_id: string;
  title: string;
  subtitle_start: string;
  subtitle_end: string;
  vid_thumb_url: string;
  subtitle_lang: string;
  subtitle_source: string;
  subtitle_line: string;
  subtitle_channel: string;
  subtitle_channel_id: string;
  _score: number;
};

type SearchResultType = {
  audiobook_results?: BookSummary[];
  video_results: VideoType[];
  channel_results: ChannelType[];
  playlist_results: PlaylistType[];
  fulltext_results: SubtitleResult[];
};

export type SearchResultsType = {
  results: SearchResultType;
  queryType: string;
};

const loadSearch = async (query: string) => {
  return APIClient<SearchResultsType>(`/api/search/?syntax=web&query=${query}`);
};

export default loadSearch;
