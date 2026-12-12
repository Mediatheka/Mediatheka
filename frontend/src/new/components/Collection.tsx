import { Children, isValidElement, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Card } from '../ui/card';
import {
  CollectionCardFocus,
  collectionBody,
  collectionCard,
  collectionGrid,
} from './collectionLayout';

function moveCardFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(event.target instanceof HTMLElement) ||
    !event.currentTarget.contains(event.target) ||
    event.target.closest('input, textarea, select, [contenteditable], [role="checkbox"]')
  )
    return;
  const active = event.target.closest('[data-video-grid-card]')?.querySelector('[data-video-link]');
  if (!active) return;

  const thumbnails = Array.from(
    event.currentTarget.querySelectorAll<HTMLAnchorElement>(
      '[data-video-grid-card] [data-video-link]',
    ),
  );
  const origin = active.getBoundingClientRect();
  let next: HTMLAnchorElement | undefined;
  switch (event.key) {
    case 'Home':
      next = thumbnails[0];
      break;
    case 'End':
      next = thumbnails.at(-1);
      break;
    case 'ArrowLeft':
    case 'ArrowRight':
    case 'ArrowUp':
    case 'ArrowDown': {
      const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
      const direction = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
      next = thumbnails
        .map(link => {
          const box = link.getBoundingClientRect();
          const x = box.left - origin.left;
          const y = box.top - origin.top;
          return {
            link,
            distance: direction * (vertical ? y : x),
            offset: Math.abs(vertical ? x : y),
          };
        })
        .filter(({ distance, offset }) => distance > 1 && (vertical || offset < 1))
        .sort((a, b) => a.distance - b.distance || a.offset - b.offset)[0]?.link;
      break;
    }
    default:
      return;
  }
  event.preventDefault();
  next?.focus();
}

export function Collection({ grid, children }: { grid: boolean; children: ReactNode }) {
  const [activeKey, setActiveKey] = useState<string>();
  if (!grid) return <ul className="divide-y rounded-xl border">{children}</ul>;

  const items = Children.toArray(children);
  const currentKey = items.some(item => isValidElement(item) && item.key === activeKey)
    ? activeKey
    : items.find(isValidElement)?.key;
  return (
    <div className={collectionGrid} onKeyDown={moveCardFocus}>
      {items.map(item =>
        isValidElement(item) ? (
          <CollectionCardFocus.Provider
            key={item.key}
            value={{
              tabIndex: item.key === currentKey ? 0 : -1,
              activate: () => setActiveKey(item.key ?? undefined),
            }}
          >
            {item}
          </CollectionCardFocus.Provider>
        ) : (
          item
        ),
      )}
    </div>
  );
}

export function CollectionImage({
  src,
  compact = false,
  avatar = false,
}: {
  src: string | undefined;
  compact?: boolean;
  avatar?: boolean;
}) {
  return (
    <span className={compact ? 'flex h-10 w-16 items-center justify-center' : 'block'}>
      <img
        className={
          compact
            ? avatar
              ? 'size-10 rounded-full object-cover'
              : 'h-10 w-16 rounded object-cover'
            : 'aspect-video w-full object-cover'
        }
        src={src}
        alt=""
        loading="lazy"
      />
    </span>
  );
}

export function CollectionItem({
  compact = false,
  media,
  top,
  title,
  metadata,
  actions,
  children,
  onVideoFocus,
}: {
  compact?: boolean;
  /** Left out where a row is about progress, not the picture. */
  media?: ReactNode;
  /** Spans the whole row above everything else, e.g. a progress bar. */
  top?: ReactNode;
  title: ReactNode;
  metadata?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  onVideoFocus?: () => void;
}) {
  const identity = (
    <>
      {media && <div className="shrink-0">{media}</div>}
      <div className={compact ? 'min-w-0 flex-1 space-y-1' : collectionBody}>
        <div
          className={`${compact ? 'line-clamp-1' : 'line-clamp-2'} rounded-sm break-words text-sm font-semibold has-[a:focus-visible]:inset-ring-[3px] has-[a:focus-visible]:inset-ring-ring/50 [&_a]:focus-visible:outline-none [&_a]:hover:underline`}
        >
          {title}
        </div>
        {metadata && (
          <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {metadata}
          </div>
        )}
        {children}
        {!compact && actions && <div className="mt-auto pt-1">{actions}</div>}
      </div>
    </>
  );
  const row = (
    <>
      <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">{identity}</div>
      {actions && <div className="w-full sm:w-auto sm:max-w-1/2">{actions}</div>}
    </>
  );
  return compact ? (
    top ? (
      <li className="min-w-0 space-y-2 p-2">
        {top}
        <div className="flex min-w-0 flex-wrap items-center gap-3 sm:flex-nowrap">{row}</div>
      </li>
    ) : (
      <li className="flex min-w-0 flex-wrap items-center gap-3 p-2 sm:flex-nowrap">{row}</li>
    )
  ) : (
    <Card
      className={collectionCard}
      data-video-grid-card={onVideoFocus ? '' : undefined}
      onFocus={event => {
        if (event.currentTarget.contains(event.target)) onVideoFocus?.();
      }}
    >
      {identity}
    </Card>
  );
}
