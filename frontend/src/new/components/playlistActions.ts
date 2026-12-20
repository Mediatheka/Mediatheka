export const playlistActions = {
  top: { label: 'Move Top', failure: 'Could not move the video to the top of the playlist.' },
  up: { label: 'Move Up', failure: 'Could not move the video up in the playlist.' },
  down: { label: 'Move Down', failure: 'Could not move the video down in the playlist.' },
  bottom: {
    label: 'Move Bottom',
    failure: 'Could not move the video to the bottom of the playlist.',
  },
  remove: { label: 'Remove', failure: 'Could not remove the video from the playlist.' },
} as const;
