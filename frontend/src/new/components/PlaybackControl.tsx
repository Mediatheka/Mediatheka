import { Pause, Play, RotateCcw } from 'lucide-react';
import type { ComponentProps } from 'react';
import { Button } from '../ui/button';

type State = { playing?: boolean; replay?: boolean };
type Size = 'cover' | 'compact' | 'toolbar';

const surface =
  'relative inline-flex shrink-0 items-center justify-center rounded-full bg-secondary/85 text-foreground shadow-lg transition-transform hover:bg-background/90 active:scale-95';
const sizes = { compact: 'icon-xs', cover: 'icon-lg', toolbar: 'icon' } as const;

export function PlaybackIcon({ playing, replay, size }: State & { size?: Size }) {
  const Icon = playing ? Pause : replay ? RotateCcw : Play;
  const dimension = size === 'compact' ? 'size-3' : size === 'cover' ? 'size-6' : 'size-4';
  return (
    <Icon
      aria-hidden="true"
      fill={Icon === RotateCcw ? 'none' : 'currentColor'}
      strokeWidth={Icon === RotateCcw ? 2 : 1}
      className={dimension + (Icon === Play ? ' translate-x-px' : '')}
    />
  );
}

// The video thumbnail already links to playback. Keep it a single focus target.
export function PlayOverlay({ compact }: { compact?: boolean }) {
  const size = compact ? 'compact' : 'cover';
  return (
    <span aria-hidden="true" className={surface + (compact ? ' size-6' : ' size-10')}>
      <PlaybackIcon size={size} />
    </span>
  );
}

export function PlaybackControl({
  playing,
  replay,
  size = 'toolbar',
  ...props
}: State & { size?: Size } & ComponentProps<'button'>) {
  return (
    <Button
      type="button"
      size={sizes[size]}
      className={
        surface + (size === 'compact' ? ' after:absolute after:-inset-2.5 after:rounded-full' : '')
      }
      {...props}
    >
      <PlaybackIcon playing={playing} replay={replay} size={size} />
    </Button>
  );
}
