type Variables = Record<string, string>;
type Palette = { light: Variables; dark: Variables };
type PaletteData = { light: Record<string, unknown>; dark: Record<string, unknown> };
export type CustomTheme = Palette & { url: string; name: string };

const CACHE_KEY = 'installation-theme';
const STYLE_ID = 'installation-theme';
const COLOR_FUNCTION = /(?:oklch|oklab|lch|lab|hsl|hsla|rgb|rgba|hwb|color)\([a-z0-9 .,%/+-]*\)/gi;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPalette(value: unknown): value is PaletteData {
  return record(value) && record(value.light) && record(value.dark);
}

export function isCustomTheme(value: unknown): value is CustomTheme {
  return (
    isPalette(value) &&
    'url' in value &&
    typeof value.url === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    [value.light, value.dark].every(variables =>
      Object.values(variables).every(entry => typeof entry === 'string'),
    )
  );
}

/** @public Exercised by new-custom-theme.mjs. */
export function customThemeCss(palette: unknown): string {
  if (!isPalette(palette)) return '';
  const rules = [
    [':root.new-ui:not(.dark)', palette.light],
    [':root.new-ui.dark', palette.dark],
  ] as const;
  return rules
    .map(([selector, variables]) => {
      const declarations = Object.entries(variables)
        .filter(([key, value]) => {
          // Also guard the cached copy. Fixed selectors and declaration tokens are all we render.
          if (
            !/^[a-z]/.test(key) ||
            /[^a-z0-9-]/.test(key) ||
            key.length > 41 ||
            key === 'admin' ||
            key === 'admin-foreground' ||
            typeof value !== 'string' ||
            value.length > 512 ||
            /[\r\n]/.test(value)
          )
            return false;
          return /^[a-z0-9 .,%#+'"-]*$/i.test(value.replace(COLOR_FUNCTION, ''));
        })
        .map(([key, value]) => `--${key}:${value};`)
        .join('');
      return declarations ? `${selector}{${declarations}}` : '';
    })
    .join('');
}

function applyPalette(palette: unknown) {
  const css = customThemeCss(palette);
  const existing = document.getElementById(STYLE_ID);
  if (!css) {
    existing?.remove();
    return;
  }
  const style = existing ?? document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = css;
  if (!existing) document.head.append(style);
}

export function restoreCustomTheme() {
  try {
    applyPalette(JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null'));
  } catch {
    // Storage can be disabled or contain an unreadable value.
  }
}

export function applyCustomTheme(theme: CustomTheme | undefined) {
  const palette = theme && { light: theme.light, dark: theme.dark };
  applyPalette(palette);
  try {
    if (palette) localStorage.setItem(CACHE_KEY, JSON.stringify(palette));
    else localStorage.removeItem(CACHE_KEY);
  } catch {
    // The theme still applies when storage is disabled.
  }
}
