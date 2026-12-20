import { BellPlus, UserPlus } from 'lucide-react';
import type { SubscribeAllSummary } from '../../api/actions/updateAllChannels';
import { countOf, plural } from './plural';

const channels = (count: number) => countOf(count, 'channel', 'channels');

export function followAllConfirmation(count: number, series = false) {
  return {
    title: `Follow ${series ? countOf(count, 'Series', 'Series') : countOf(count, 'Channel', 'Channels')}?`,
    description: 'Their videos appear in your library. Nothing is downloaded.',
    actionLabel: 'Follow all',
    variant: 'secondary' as const,
    icon: UserPlus,
  };
}

// States every consequence: a window deletes, Keep everything queues whole channels.
export function subscribeAllConfirmation(summary: SubscribeAllSummary) {
  const parts = ['You follow them, and new uploads are queued with the regular channel checks.'];
  if (summary.default_preset === 'archive_all')
    parts.push(
      'Your default preset is Keep everything: every regular video of every channel without its own settings is queued.',
    );
  if (summary.with_window === 0) parts.push('Videos already in the library stay.');
  else
    parts.push(
      `Of these, ${channels(summary.with_window)} still ${plural(summary.with_window, 'has', 'have')} Keep latest set, so checks delete older regular videos there.`,
    );
  return {
    title: `Subscribe to ${countOf(summary.count, 'Channel', 'Channels')}?`,
    description: parts.join(' '),
    actionLabel: 'Subscribe all',
    // Admin actions are secondary; the dialog turns destructive only when checks will delete videos.
    variant: summary.with_window > 0 ? ('destructive' as const) : ('secondary' as const),
    icon: BellPlus,
  };
}
