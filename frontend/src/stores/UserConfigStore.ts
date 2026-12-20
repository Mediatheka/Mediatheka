import { create } from 'zustand';
import { UserConfigType } from '../api/actions/updateUserConfig';
import { ViewStylesEnum, ViewStylesType } from '../configuration/constants/ViewStyle';
import { SortOrderEnum, SortOrderType } from '../api/loader/loadVideoListByPage';

interface UserConfigState {
  userConfig: UserConfigType;
  setUserConfig: (userConfig: UserConfigType) => void;
}

export const useUserConfigStore = create<UserConfigState>(set => ({
  userConfig: {
    stylesheet: 'dark.css',
    paging: false,
    page_size: 100,
    sort_by: 'published',
    sort_order: SortOrderEnum.Desc as SortOrderType,
    view_style_home: ViewStylesEnum.Grid as ViewStylesType,
    view_style_channel: ViewStylesEnum.List as ViewStylesType,
    view_style_downloads: ViewStylesEnum.List as ViewStylesType,
    view_style_playlist: ViewStylesEnum.Grid as ViewStylesType,
    vid_type_filter: null,
    grid_items: 3,
    hide_watched: null,
    autoplay: true,
    theater_mode: false,
    playback_speed: 1,
    hide_watched_channel: null,
    hide_watched_playlist: null,
    show_subed_only: null,
    show_followed_only: false,
    show_subed_only_playlists: null,
  },
  setUserConfig: userConfig => set({ userConfig }),
}));
