import { BellPlus, UserPlus } from 'lucide-react';
import type { SubscribeAllSummary } from '../../api/actions/updateAllChannels';
import { countOf, plural } from './plural';

const channels = (count: number) => countOf(count, 'channel', 'channels');

export function followAllConfirmation(count: number, series = false) {
  return {
    title: `Follow ${series ? countOf(count, 'Series', 'Series') : countOf(count, 'Channel', 'Channels')}?`,
    description: 'Their videos appear in your library. Nothing is downloaded.',
    actionLabel: 'Follow All',
    variant: 'secondary' as const,
    icon: UserPlus,
  };
}

// States every consequence: a window deletes, Keep Everything queues whole channels.
export function subscribeAllConfirmation(summary: SubscribeAllSummary) {
  const parts = ['You follow them, and new uploads are queued with the regular channel checks.'];
  if (summary.default_preset === 'archive_all')
    parts.push(
      'Your default preset is Keep Everything: every regular video of every channel without its own settings is queued.',
    );
  if (summary.with_window === 0) parts.push('Videos already in the library stay.');
  else
    parts.push(
      `Of these, ${channels(summary.with_window)} still ${plural(summary.with_window, 'has', 'have')} Keep Latest set, so checks can delete older regular videos or Shorts there, depending on which windows are active.`,
    );
  return {
    title: `Subscribe to ${countOf(summary.count, 'Channel', 'Channels')}?`,
    description: parts.join(' '),
    actionLabel: 'Subscribe All',
    // Admin actions are secondary; the dialog turns destructive only when checks will delete videos.
    variant: summary.with_window > 0 ? ('destructive' as const) : ('secondary' as const),
    icon: BellPlus,
  };
}
