import { useLayoutEffect, useRef } from 'react';

function reveal(link: HTMLAnchorElement | null) {
  const row = link?.parentElement;
  if (!link || !row) return;

  const tab = link.getBoundingClientRect();
  const bounds = row.getBoundingClientRect();
  const delta =
    tab.left < bounds.left
      ? Math.floor(tab.left - bounds.left)
      : Math.ceil(Math.max(0, tab.right - bounds.right));
  if (delta) row.scrollBy({ left: delta, behavior: 'instant' });
}

export function useRevealCurrentTab(current: string | undefined) {
  const ref = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    reveal(ref.current);
  }, [current]);

  useLayoutEffect(() => {
    let mounted = true;
    void document.fonts?.ready.then(() => {
      if (mounted) reveal(ref.current);
    });
    return () => {
      mounted = false;
    };
  }, []);
  return ref;
}
