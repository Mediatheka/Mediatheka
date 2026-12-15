import type { ComponentProps } from 'react';
import { cn } from '../lib/utils';
import { useMobile } from '../lib/buttonSize';
import { Button } from '../ui/button';

// Put the label in a span next to the icon, inside the link when using asChild.
export function ResponsiveButton({
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'size'>) {
  const mobile = useMobile();
  return (
    <Button
      size={mobile ? 'icon' : 'default'}
      className={cn(mobile && '[&>span]:sr-only', className)}
      {...props}
    />
  );
}
