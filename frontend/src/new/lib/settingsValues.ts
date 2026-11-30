const MAX = 2_147_483_647;

/** Blank means unset. */
export function optionalText(draft: string): string | null {
  return draft.trim() || null;
}

export function optionalWhole(draft: string): number | null {
  return draft.trim() ? whole(draft, 0) : null;
}

export function whole(draft: string, min: number): number {
  const value = draft.trim();
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > MAX)
    throw new Error(`Enter a whole number of at least ${min}.`);
  return Number(value);
}

/** Rates are stored in kB/s; MB/s input keeps kB precision. */
export function optionalMegabytes(draft: string): number | null {
  const value = draft.trim().replace(',', '.');
  if (!value) return null;
  const kilobytes = Math.round(Number(value) * 1000);
  if (!/^\d+(\.\d{1,3})?$/.test(value) || kilobytes > MAX)
    throw new Error('Enter a number with up to three decimals.');
  return kilobytes;
}

export function megabytesText(kilobytes: number | null): string {
  return kilobytes === null ? '' : String(kilobytes / 1000);
}
