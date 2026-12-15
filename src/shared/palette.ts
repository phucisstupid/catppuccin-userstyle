/**
 * Official Catppuccin Palette (v1.7+) for all 4 flavors x 26 colors.
 * Includes WCAG 2.1 luminance/contrast helpers, OLED dark-mode crust/mantle/base
 * deepening, and a memoized CSS custom property generator.
 *
 * RGB variable convention:
 *   `--ctp-<color>-rgb` emits comma-separated channels `r, g, b` (e.g. `30, 30, 46`)
 *   for universal `rgba(var(--ctp-<color>-rgb), <alpha>)` usage across Chrome & Firefox.
 */

import type {
  AccentId,
  BaseColorId,
  ColorDefinition,
  ColorId,
  FlavorId,
  FlavorPalette,
  RgbTuple,
} from './types';

export const FLAVOR_IDS: readonly FlavorId[] = [
  'latte',
  'frappe',
  'macchiato',
  'mocha',
] as const;

export const ACCENT_IDS: readonly AccentId[] = [
  'rosewater',
  'flamingo',
  'pink',
  'mauve',
  'red',
  'maroon',
  'peach',
  'yellow',
  'green',
  'teal',
  'sky',
  'sapphire',
  'blue',
  'lavender',
] as const;

export const BASE_COLOR_IDS: readonly BaseColorId[] = [
  'text',
  'subtext1',
  'subtext0',
  'overlay2',
  'overlay1',
  'overlay0',
  'surface2',
  'surface1',
  'surface0',
  'base',
  'mantle',
  'crust',
] as const;

export const COLOR_IDS: readonly ColorId[] = [
  ...ACCENT_IDS,
  ...BASE_COLOR_IDS,
] as const;

const ACCENT_SET: ReadonlySet<string> = new Set(ACCENT_IDS);
const FLAVOR_SET: ReadonlySet<string> = new Set(FLAVOR_IDS);

export const COLOR_LABELS: Readonly<Record<ColorId, string>> = {
  rosewater: 'Rosewater',
  flamingo: 'Flamingo',
  pink: 'Pink',
  mauve: 'Mauve',
  red: 'Red',
  maroon: 'Maroon',
  peach: 'Peach',
  yellow: 'Yellow',
  green: 'Green',
  teal: 'Teal',
  sky: 'Sky',
  sapphire: 'Sapphire',
  blue: 'Blue',
  lavender: 'Lavender',
  text: 'Text',
  subtext1: 'Subtext 1',
  subtext0: 'Subtext 0',
  overlay2: 'Overlay 2',
  overlay1: 'Overlay 1',
  overlay0: 'Overlay 0',
  surface2: 'Surface 2',
  surface1: 'Surface 1',
  surface0: 'Surface 0',
  base: 'Base',
  mantle: 'Mantle',
  crust: 'Crust',
};

export function isFlavorId(value: unknown): value is FlavorId {
  return typeof value === 'string' && FLAVOR_SET.has(value);
}

export function isAccentId(value: unknown): value is AccentId {
  return typeof value === 'string' && ACCENT_SET.has(value);
}

/**
 * Parse a 6-digit hex color string (with or without leading `#`) into an RGB tuple.
 */
export function hexToRgb(hex: string): RgbTuple {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: "${hex}"`);
  }
  const int = parseInt(clean, 16);
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255] as const;
}

export function rgbToCsv(rgb: RgbTuple): string {
  return `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`;
}

function makeColor(id: ColorId, hex: string): ColorDefinition {
  const normalized = hex.toLowerCase();
  return Object.freeze({
    id,
    name: COLOR_LABELS[id],
    hex: normalized,
    rgb: Object.freeze(hexToRgb(normalized)) as RgbTuple,
    isAccent: ACCENT_SET.has(id),
  });
}

function buildFlavor(
  id: FlavorId,
  name: string,
  dark: boolean,
  hexMap: Readonly<Record<ColorId, string>>,
): FlavorPalette {
  const colors = {} as Record<ColorId, ColorDefinition>;
  for (const colorId of COLOR_IDS) {
    colors[colorId] = makeColor(colorId, hexMap[colorId]);
  }
  return Object.freeze({
    id,
    name,
    dark,
    colors: Object.freeze(colors),
  });
}

/**
 * Official Catppuccin palette (v1.7+) across all 4 flavors and 26 colors.
 */
export const PALETTES: Readonly<Record<FlavorId, FlavorPalette>> = Object.freeze({
  latte: buildFlavor('latte', 'Latte', false, {
    rosewater: '#dc8a78',
    flamingo: '#dd7878',
    pink: '#ea76cb',
    mauve: '#8839ef',
    red: '#d20f39',
    maroon: '#e64553',
    peach: '#fe640b',
    yellow: '#df8e1d',
    green: '#40a02b',
    teal: '#179299',
    sky: '#04a5e5',
    sapphire: '#209fb5',
    blue: '#1e66f5',
    lavender: '#7287fd',
    text: '#4c4f69',
    subtext1: '#5c5f77',
    subtext0: '#6c6f85',
    overlay2: '#7c7f93',
    overlay1: '#8c8fa1',
    overlay0: '#9ca0b0',
    surface2: '#acb0be',
    surface1: '#bcc0cc',
    surface0: '#ccd0da',
    base: '#eff1f5',
    mantle: '#e6e9ef',
    crust: '#dce0e8',
  }),

  frappe: buildFlavor('frappe', 'Frappé', true, {
    rosewater: '#f2d5cf',
    flamingo: '#eebebe',
    pink: '#f4b8e4',
    mauve: '#ca9ee6',
    red: '#e78284',
    maroon: '#ea999c',
    peach: '#ef9f76',
    yellow: '#e5c890',
    green: '#a6d189',
    teal: '#81c8be',
    sky: '#99d1db',
    sapphire: '#85c1dc',
    blue: '#8caaee',
    lavender: '#babbf1',
    text: '#c6d0f5',
    subtext1: '#b5bfe2',
    subtext0: '#a5adce',
    overlay2: '#949cbb',
    overlay1: '#838ba7',
    overlay0: '#737994',
    surface2: '#626880',
    surface1: '#51576d',
    surface0: '#414559',
    base: '#303446',
    mantle: '#292c3c',
    crust: '#232634',
  }),

  macchiato: buildFlavor('macchiato', 'Macchiato', true, {
    rosewater: '#f4dbd6',
    flamingo: '#f0c6c6',
    pink: '#f5bde6',
    mauve: '#c6a0f6',
    red: '#ed8796',
    maroon: '#ee99a0',
    peach: '#f5a97f',
    yellow: '#eed49f',
    green: '#a6da95',
    teal: '#8bd5ca',
    sky: '#91d7e3',
    sapphire: '#7dc4e4',
    blue: '#8aadf4',
    lavender: '#b7bdf8',
    text: '#cad3f5',
    subtext1: '#b8c0e0',
    subtext0: '#a5adcb',
    overlay2: '#939ab7',
    overlay1: '#8087a2',
    overlay0: '#6e738d',
    surface2: '#5b6078',
    surface1: '#494d64',
    surface0: '#363a4f',
    base: '#24273a',
    mantle: '#1e2030',
    crust: '#181926',
  }),

  mocha: buildFlavor('mocha', 'Mocha', true, {
    rosewater: '#f5e0dc',
    flamingo: '#f2cdcd',
    pink: '#f5c2e7',
    mauve: '#cba6f7',
    red: '#f38ba8',
    maroon: '#eba0ac',
    peach: '#fab387',
    yellow: '#f9e2af',
    green: '#a6e3a1',
    teal: '#94e2d5',
    sky: '#89dceb',
    sapphire: '#74c7ec',
    blue: '#89b4fa',
    lavender: '#b4befe',
    text: '#cdd6f4',
    subtext1: '#bac2de',
    subtext0: '#a6adc8',
    overlay2: '#9399b2',
    overlay1: '#7f849c',
    overlay0: '#6c7086',
    surface2: '#585b70',
    surface1: '#45475a',
    surface0: '#313244',
    base: '#1e1e2e',
    mantle: '#181825',
    crust: '#11111b',
  }),
});

/**
 * OLED dark-mode overrides for base/mantle/crust.
 * Preserves each dark flavor's subtle hue identity while achieving true-black crust
 * and ultra-deep canvas for OLED panels without sacrificing text/surface contrast.
 */
const OLED_OVERRIDES: Readonly<
  Partial<Record<FlavorId, Readonly<{ base: string; mantle: string; crust: string }>>>
> = Object.freeze({
  frappe: Object.freeze({
    base: '#13151f',
    mantle: '#0d0f17',
    crust: '#000000',
  }),
  macchiato: Object.freeze({
    base: '#0d0f18',
    mantle: '#07080e',
    crust: '#000000',
  }),
  mocha: Object.freeze({
    base: '#09090f',
    mantle: '#050508',
    crust: '#000000',
  }),
});

const oledPaletteCache = new Map<FlavorId, FlavorPalette>();

/**
 * Returns the flavor palette, optionally applying OLED deepening for dark flavors.
 * On light flavors (Latte), `oledCrust` is a safe no-op.
 */
export function getFlavorPalette(
  flavor: FlavorId,
  oledCrust = false,
): FlavorPalette {
  const standard = PALETTES[flavor];
  if (!oledCrust || !standard.dark) {
    return standard;
  }

  const cached = oledPaletteCache.get(flavor);
  if (cached) {
    return cached;
  }

  const overrides = OLED_OVERRIDES[flavor];
  if (!overrides) {
    return standard;
  }

  const mergedColors: Record<ColorId, ColorDefinition> = {
    ...standard.colors,
    base: makeColor('base', overrides.base),
    mantle: makeColor('mantle', overrides.mantle),
    crust: makeColor('crust', overrides.crust),
  };

  const oledPalette: FlavorPalette = Object.freeze({
    id: standard.id,
    name: standard.name,
    dark: standard.dark,
    colors: Object.freeze(mergedColors),
  });

  oledPaletteCache.set(flavor, oledPalette);
  return oledPalette;
}

// ---------------------------------------------------------------------------
// WCAG 2.1 Luminance & Contrast Helpers
// ---------------------------------------------------------------------------

function srgbChannelToLinear(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/**
 * Compute WCAG 2.1 relative luminance in `[0, 1]` from a hex string or RGB tuple.
 */
export function relativeLuminance(color: string | RgbTuple): number {
  const rgb = typeof color === 'string' ? hexToRgb(color) : color;
  const r = srgbChannelToLinear(rgb[0]);
  const g = srgbChannelToLinear(rgb[1]);
  const b = srgbChannelToLinear(rgb[2]);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Compute WCAG 2.1 contrast ratio in `[1, 21]` between two colors.
 */
export function contrastRatio(
  colorA: string | RgbTuple,
  colorB: string | RgbTuple,
): number {
  const lumA = relativeLuminance(colorA);
  const lumB = relativeLuminance(colorB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Pick the candidate color with the highest WCAG contrast ratio against `background`.
 */
export function pickHighestContrast(
  background: string | RgbTuple,
  candidates: readonly string[],
): string {
  if (candidates.length === 0) {
    throw new Error('pickHighestContrast requires at least one candidate');
  }
  let best = candidates[0]!;
  let bestRatio = contrastRatio(background, best);
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const ratio = contrastRatio(background, candidate);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = candidate;
    }
  }
  return best;
}

/**
 * Pick the optimal Catppuccin foreground token (`crust`, `base`, or `text`)
 * for text rendered directly over the selected accent color.
 */
export function getAccentForeground(
  palette: FlavorPalette,
  accent: AccentId,
): ColorDefinition {
  const accentColor = palette.colors[accent];
  const candidates: readonly ColorDefinition[] = [
    palette.colors.crust,
    palette.colors.base,
    palette.colors.text,
  ];

  let best = candidates[0]!;
  let bestRatio = contrastRatio(accentColor.rgb, best.rgb);
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    const ratio = contrastRatio(accentColor.rgb, candidate.rgb);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = candidate;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Fast Memoized CSS Custom Property Generator
// ---------------------------------------------------------------------------

export interface PaletteCssOptions {
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust?: boolean;
  /** CSS selector wrapping the custom property declarations. Defaults to `:root, :host`. */
  readonly selector?: string;
  /** Emit `color-scheme: dark|light` inside the block. Defaults to `true`. */
  readonly includeColorScheme?: boolean;
}

const cssBlockCache = new Map<string, string>();

/**
 * Generate a complete, fast CSS custom property block for a Catppuccin flavor & accent.
 * Emits:
 * - `--ctp-<color>` and `--ctp-<color>-rgb` for all 26 colors
 * - `--ctp-accent`, `--ctp-accent-rgb`, `--ctp-accent-fg`
 * - Semantic tokens: `--ctp-bg`, `--ctp-bg-mantle`, `--ctp-bg-crust`,
 *   `--ctp-surface-0/1/2`, `--ctp-text-primary`, `--ctp-text-secondary`,
 *   `--ctp-text-muted`, `--ctp-border`, `--ctp-border-strong`, `--ctp-link`,
 *   `--ctp-selection-bg`, `--ctp-selection-fg`, `--ctp-code-bg`
 */
export function generatePaletteCss(options: PaletteCssOptions): string {
  const oledCrust = Boolean(options.oledCrust);
  const selector = options.selector ?? ':root, :host';
  const includeColorScheme = options.includeColorScheme ?? true;

  const cacheKey = `${options.flavor}|${options.accent}|${oledCrust ? 1 : 0}|${includeColorScheme ? 1 : 0}|${selector}`;
  const cached = cssBlockCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const palette = getFlavorPalette(options.flavor, oledCrust);
  const c = palette.colors;
  const accentColor = c[options.accent];
  const accentFg = getAccentForeground(palette, options.accent);
  const accentRgbCsv = rgbToCsv(accentColor.rgb);

  const lines: string[] = [];

  if (includeColorScheme) {
    lines.push(`color-scheme:${palette.dark ? 'dark' : 'light'};`);
  }

  // All 26 official Catppuccin colors + RGB triplets
  for (const id of COLOR_IDS) {
    const def = c[id];
    lines.push(`--ctp-${id}:${def.hex};--ctp-${id}-rgb:${rgbToCsv(def.rgb)};`);
  }

  // Accent tokens
  lines.push(
    `--ctp-accent:${accentColor.hex};--ctp-accent-rgb:${accentRgbCsv};--ctp-accent-fg:${accentFg.hex};`,
  );

  // Semantic tokens
  lines.push(
    `--ctp-bg:${c.base.hex};` +
      `--ctp-bg-mantle:${c.mantle.hex};` +
      `--ctp-bg-crust:${c.crust.hex};` +
      `--ctp-surface-0:${c.surface0.hex};` +
      `--ctp-surface-1:${c.surface1.hex};` +
      `--ctp-surface-2:${c.surface2.hex};` +
      `--ctp-text-primary:${c.text.hex};` +
      `--ctp-text-secondary:${c.subtext1.hex};` +
      `--ctp-text-muted:${c.subtext0.hex};` +
      `--ctp-border:${c.surface1.hex};` +
      `--ctp-border-strong:${c.surface2.hex};` +
      `--ctp-link:${accentColor.hex};` +
      `--ctp-selection-bg:rgba(${accentRgbCsv},0.28);` +
      `--ctp-selection-fg:${c.text.hex};` +
      `--ctp-code-bg:${c.mantle.hex};`,
  );

  const css = `${selector}{${lines.join('')}}`;
  cssBlockCache.set(cacheKey, css);
  return css;
}

/**
 * Returns a plain key-value record of semantic & palette CSS custom properties
 * (useful for tests, UI previews, or direct `style.setProperty` updates).
 */
export function getPaletteCssVariables(
  flavor: FlavorId,
  accent: AccentId,
  oledCrust = false,
): Record<string, string> {
  const palette = getFlavorPalette(flavor, oledCrust);
  const c = palette.colors;
  const accentColor = c[accent];
  const accentFg = getAccentForeground(palette, accent);
  const accentRgbCsv = rgbToCsv(accentColor.rgb);

  const vars: Record<string, string> = {};
  for (const id of COLOR_IDS) {
    const def = c[id];
    vars[`--ctp-${id}`] = def.hex;
    vars[`--ctp-${id}-rgb`] = rgbToCsv(def.rgb);
  }

  vars['--ctp-accent'] = accentColor.hex;
  vars['--ctp-accent-rgb'] = accentRgbCsv;
  vars['--ctp-accent-fg'] = accentFg.hex;

  vars['--ctp-bg'] = c.base.hex;
  vars['--ctp-bg-mantle'] = c.mantle.hex;
  vars['--ctp-bg-crust'] = c.crust.hex;
  vars['--ctp-surface-0'] = c.surface0.hex;
  vars['--ctp-surface-1'] = c.surface1.hex;
  vars['--ctp-surface-2'] = c.surface2.hex;
  vars['--ctp-text-primary'] = c.text.hex;
  vars['--ctp-text-secondary'] = c.subtext1.hex;
  vars['--ctp-text-muted'] = c.subtext0.hex;
  vars['--ctp-border'] = c.surface1.hex;
  vars['--ctp-border-strong'] = c.surface2.hex;
  vars['--ctp-link'] = accentColor.hex;
  vars['--ctp-selection-bg'] = `rgba(${accentRgbCsv}, 0.28)`;
  vars['--ctp-selection-fg'] = c.text.hex;
  vars['--ctp-code-bg'] = c.mantle.hex;

  return vars;
}
