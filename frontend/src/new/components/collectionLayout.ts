import { createContext } from 'react';

// Cards fill the row automatically at a fixed minimum width: five fit side by side on a
// 79rem-wide container (5 × 15rem + 4 × 1rem gaps); narrower screens get fewer, wider ones more.
export const collectionGrid =
  'grid grid-cols-[repeat(auto-fill,minmax(min(15rem,100%),1fr))] gap-4';

export const collectionCard = 'min-w-0 gap-0 overflow-hidden py-0';
export const collectionBody = 'flex min-w-0 flex-1 flex-col gap-1 p-2';

export const CollectionCardFocus = createContext<{
  tabIndex: number;
  activate: () => void;
} | null>(null);
