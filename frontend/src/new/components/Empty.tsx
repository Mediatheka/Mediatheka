import type { ReactNode } from 'react';

export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-2 text-sm text-muted-foreground">{children}</p>;
}
