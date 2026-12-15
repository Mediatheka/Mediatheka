import { Children, isValidElement, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Card } from '../ui/card';
import { cn } from '../lib/utils';
import { useMobile } from '../lib/buttonSize';
import {
  CollectionCardFocus,
  collectionBody,
  collectionCard,
  collectionGrid,
  collectionRow,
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

export function Collection({
  grid,
  horizontalOnMobile = false,
  singleRow = false,
  children,
}: {
  grid: boolean;
  horizontalOnMobile?: boolean;
  singleRow?: boolean;
  children: ReactNode;
}) {
  const [activeKey, setActiveKey] = useState<string>();
  const horizontal = useMobile() && horizontalOnMobile;
  if (!grid) return <ul className="divide-y rounded-xl border">{children}</ul>;

  const items = Children.toArray(children);
  const currentKey = items.some(item => isValidElement(item) && item.key === activeKey)
    ? activeKey
    : items.find(isValidElement)?.key;
  return (
    <div
      className={cn(
        singleRow ? collectionRow : collectionGrid,
        horizontal && 'group/cards grid-cols-1 gap-2',
      )}
      data-horizontal={horizontal || undefined}
      onKeyDown={moveCardFocus}
    >
      {items.map(item =>
        isValidElement(item) ? (
          <CollectionCardFocus.Provider
            key={item.key}
            value={{
              horizontal,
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
  title,
  titleBadge,
  metadata,
  actions,
  actionsBelow = false,
  children,
  onVideoFocus,
}: {
  compact?: boolean;
  /** Left out where a row is about progress, not the picture. */
  media?: ReactNode;
  title: ReactNode;
  titleBadge?: ReactNode;
  metadata?: ReactNode;
  actions?: ReactNode;
  actionsBelow?: boolean;
  children?: ReactNode;
  onVideoFocus?: () => void;
}) {
  const identity = (
    <>
      {media && (
        <div className="shrink-0 group-data-horizontal/cards:w-2/5 group-data-horizontal/cards:py-2">
          {media}
        </div>
      )}
      <div className={compact ? 'min-w-0 flex-1 space-y-1' : collectionBody}>
        <div className="flex min-w-0 items-center gap-2 rounded-sm text-sm font-semibold has-[a:focus-visible]:inset-ring-[3px] has-[a:focus-visible]:inset-ring-ring/50 [&_a]:focus-visible:outline-none [&_a]:hover:underline">
          <div className="min-w-0 truncate max-sm:group-data-horizontal/cards:line-clamp-2 max-sm:group-data-horizontal/cards:whitespace-normal max-sm:group-data-horizontal/cards:[overflow-wrap:anywhere]">
            {title}
          </div>
          {titleBadge}
        </div>
        {metadata && (
          <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground max-sm:group-data-horizontal/cards:[&>a]:truncate">
            {metadata}
          </div>
        )}
        {children}
        {!compact && !actionsBelow && actions && <div className="mt-auto pt-1">{actions}</div>}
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
    <li className="flex min-w-0 flex-wrap items-center gap-3 p-2 sm:flex-nowrap">{row}</li>
  ) : (
    <Card
      className={cn(
        collectionCard,
        actionsBelow && 'flex-wrap',
        'group-data-horizontal/cards:flex-row group-data-horizontal/cards:items-center group-data-horizontal/cards:pl-2',
      )}
      data-video-grid-card={onVideoFocus ? '' : undefined}
      onFocus={event => {
        if (event.currentTarget.contains(event.target)) onVideoFocus?.();
      }}
    >
      {identity}
      {actionsBelow && <div className="w-full pr-2 pb-2">{actions}</div>}
    </Card>
  );
}
