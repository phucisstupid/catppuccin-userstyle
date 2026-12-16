/**
 * Pure CSS Color 4 parsing & WCAG-aware Catppuccin color classification primitives
 * for the Universal Adaptive Engine (zero DOM dependencies, 100% unit-testable).
 *
 * Supports:
 * - `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, named colors
 * - `rgb()` / `rgba()`, `hsl()` / `hsla()` (comma and space/slash syntax)
 * - CSS Color 4 `oklch()`, `oklab()`, `color(srgb | srgb-linear | display-p3 ...)`
 * - Monotonic Catppuccin surface tiers, light-pastel blowout rescue (`tintHue`),
 *   and WCAG AA foreground contrast enforcement.
 */

import { contrastRatio, relativeLuminance } from '../shared/palette';
import type { AccentId, FlavorPalette, RgbTuple } from '../shared/types';

export const LIGHT_PASTEL_LUM_THRESHOLD = 0.72;
export const DARK_TINT_ALPHA = 0.14;

export type BgTier =
  | 'crust'
  | 'mantle'
  | 'base'
  | 'surface0'
  | 'surface1'
  | 'surface2';

export type TintHue =
  | 'red'
  | 'peach'
  | 'yellow'
  | 'green'
  | 'teal'
  | 'blue'
  | 'mauve';

export type SurfaceRole = 'chrome' | 'elevated' | 'default';

export type FgTier =
  | 'text'
  | 'subtext'
  | 'muted'
  | 'accent'
  | 'accent-fg'
  | 'crust'
  | 'base'
  | TintHue;

export type BorderTier = 'subtle' | 'strong' | 'accent';

export interface ParsedRgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface ElementColorInput {
  readonly bg: ParsedRgba | null;
  readonly fg: ParsedRgba | null;
  readonly border: ParsedRgba | null;
  readonly hasVisibleBorder: boolean;
  readonly effectiveParentBgRgb: RgbTuple;
  readonly palette: FlavorPalette;
  readonly contrastBoost: boolean;
  readonly surfaceRole?: SurfaceRole;
  readonly isSyntaxToken?: boolean;
  readonly hasBgImageUrl?: boolean;
  readonly hasBgGradient?: boolean;
  readonly isLargeText?: boolean;
}

export interface ColorClassification {
  readonly bgTier: BgTier | null;
  readonly tintHue: TintHue | null;
  readonly fgTier: FgTier | null;
  readonly borderTier: BorderTier | null;
  readonly resolvedSurfaceRgb: RgbTuple;
}

export const TINT_HUES: readonly TintHue[] = [
  'red',
  'peach',
  'yellow',
  'green',
  'teal',
  'blue',
  'mauve',
] as const;

export const TINT_HUE_SET: ReadonlySet<string> = new Set(TINT_HUES);

export const BG_TIER_SET: ReadonlySet<string> = new Set<BgTier>([
  'crust',
  'mantle',
  'base',
  'surface0',
  'surface1',
  'surface2',
]);

const NAMED_COLORS: Readonly<Record<string, ParsedRgba>> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
  silver: { r: 192, g: 192, b: 192, a: 1 },
  whitesmoke: { r: 245, g: 245, b: 245, a: 1 },
  gainsboro: { r: 220, g: 220, b: 220, a: 1 },
  lightgray: { r: 211, g: 211, b: 211, a: 1 },
  lightgrey: { r: 211, g: 211, b: 211, a: 1 },
  darkgray: { r: 169, g: 169, b: 169, a: 1 },
  darkgrey: { r: 169, g: 169, b: 169, a: 1 },
  dimgray: { r: 105, g: 105, b: 105, a: 1 },
  dimgrey: { r: 105, g: 105, b: 105, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  yellow: { r: 255, g: 255, b: 0, a: 1 },
  orange: { r: 255, g: 165, b: 0, a: 1 },
  purple: { r: 128, g: 0, b: 128, a: 1 },
  navy: { r: 0, g: 0, b: 128, a: 1 },
  teal: { r: 0, g: 128, b: 128, a: 1 },
  maroon: { r: 128, g: 0, b: 0, a: 1 },
};

function clampByte(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampAlpha(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, n));
}

function parseChannelValue(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === 'none') return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? clampByte((pct / 100) * 255) : null;
  }
  const n = parseFloat(trimmed);
  return Number.isFinite(n) ? clampByte(n) : null;
}

function parseAlphaValue(raw: string | undefined): number {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (trimmed === 'none') return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? clampAlpha(pct / 100) : 1;
  }
  const n = parseFloat(trimmed);
  return Number.isFinite(n) ? clampAlpha(n) : 1;
}

function parseCssNumberOrPct(raw: string, pctBasis: number): number | null {
  const trimmed = raw.trim();
  if (trimmed === 'none') return 0;
  if (trimmed.endsWith('%')) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * pctBasis : null;
  }
  const n = parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

function parseCssAngleDeg(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === 'none') return 0;
  let deg: number;
  if (trimmed.endsWith('turn')) {
    deg = parseFloat(trimmed.slice(0, -4)) * 360;
  } else if (trimmed.endsWith('grad')) {
    deg = parseFloat(trimmed.slice(0, -4)) * 0.9;
  } else if (trimmed.endsWith('rad')) {
    deg = parseFloat(trimmed.slice(0, -3)) * (180 / Math.PI);
  } else if (trimmed.endsWith('deg')) {
    deg = parseFloat(trimmed.slice(0, -3));
  } else {
    deg = parseFloat(trimmed);
  }
  return Number.isFinite(deg) ? deg : null;
}

function linearToSrgbByte(c: number): number {
  if (!Number.isFinite(c) || c <= 0) return 0;
  if (c >= 1) return 255;
  const srgb =
    c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return clampByte(srgb * 255);
}

function srgbTransferToLinear(c: number): number {
  const sign = c < 0 ? -1 : 1;
  const abs = Math.abs(c);
  return abs <= 0.04045
    ? c / 12.92
    : sign * Math.pow((abs + 0.055) / 1.055, 2.4);
}

function oklabToSrgb(
  L: number,
  a: number,
  b: number,
  alpha: number,
): ParsedRgba {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return {
    r: linearToSrgbByte(lr),
    g: linearToSrgbByte(lg),
    b: linearToSrgbByte(lb),
    a: alpha,
  };
}

function hslToSrgb(
  hDeg: number,
  satPct: number,
  lightPct: number,
  alpha: number,
): ParsedRgba {
  const h = ((hDeg % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, satPct / 100));
  const l = Math.max(0, Math.min(1, lightPct / 100));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) {
    r1 = c;
    g1 = x;
  } else if (hp < 2) {
    r1 = x;
    g1 = c;
  } else if (hp < 3) {
    g1 = c;
    b1 = x;
  } else if (hp < 4) {
    g1 = x;
    b1 = c;
  } else if (hp < 5) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  const m = l - c / 2;
  return {
    r: clampByte((r1 + m) * 255),
    g: clampByte((g1 + m) * 255),
    b: clampByte((b1 + m) * 255),
    a: alpha,
  };
}

const ownHas = Object.prototype.hasOwnProperty;

/**
 * Parse a CSS color string (`rgb()`, `rgba()`, `hsl()`, `hsla()`, CSS Color 4
 * `oklch()`, `oklab()`, `color(srgb|srgb-linear|display-p3 ...)`, `#hex`, or
 * common named colors) into `{ r, g, b, a }`.
 */
export function parseCssColor(raw: string | null | undefined): ParsedRgba | null {
  if (!raw) {
    return null;
  }
  const s = raw.trim().toLowerCase();
  if (!s || s === 'none' || s === 'initial' || s === 'inherit' || s === 'unset') {
    return null;
  }

  if (ownHas.call(NAMED_COLORS, s)) {
    return NAMED_COLORS[s]!;
  }

  // Hex (#rgb, #rgba, #rrggbb, #rrggbbaa)
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) {
      return null;
    }
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      if (
        Number.isNaN(r) ||
        Number.isNaN(g) ||
        Number.isNaN(b) ||
        Number.isNaN(a)
      ) {
        return null;
      }
      return { r, g, b, a: clampAlpha(a) };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (
        Number.isNaN(r) ||
        Number.isNaN(g) ||
        Number.isNaN(b) ||
        Number.isNaN(a)
      ) {
        return null;
      }
      return { r, g, b, a: clampAlpha(a) };
    }
    return null;
  }

  const open = s.indexOf('(');
  const close = s.lastIndexOf(')');
  if (open === -1 || close <= open) {
    return null;
  }
  const fn = s.slice(0, open).trim();
  const inner = s.slice(open + 1, close).trim();

  // rgb(...) / rgba(...) — comma or CSS Color 4 space/slash syntax
  if (fn === 'rgb' || fn === 'rgba') {
    let c0: string;
    let c1: string;
    let c2: string;
    let alphaPart: string | undefined;
    if (inner.includes(',')) {
      const parts = inner.split(',');
      if (parts.length < 3 || parts.length > 4) return null;
      c0 = parts[0]!;
      c1 = parts[1]!;
      c2 = parts[2]!;
      alphaPart = parts[3];
    } else {
      const [rgbPart, aPart] = inner.split('/');
      const channels = (rgbPart ?? '').trim().split(/\s+/);
      if (channels.length !== 3) return null;
      c0 = channels[0]!;
      c1 = channels[1]!;
      c2 = channels[2]!;
      alphaPart = aPart;
    }
    const r = parseChannelValue(c0);
    const g = parseChannelValue(c1);
    const b = parseChannelValue(c2);
    if (r === null || g === null || b === null) return null;
    return { r, g, b, a: parseAlphaValue(alphaPart) };
  }

  // hsl(...) / hsla(...) — comma or CSS Color 4 space/slash syntax
  if (fn === 'hsl' || fn === 'hsla') {
    let c0: string;
    let c1: string;
    let c2: string;
    let alphaPart: string | undefined;
    if (inner.includes(',')) {
      const parts = inner.split(',');
      if (parts.length < 3 || parts.length > 4) return null;
      c0 = parts[0]!;
      c1 = parts[1]!;
      c2 = parts[2]!;
      alphaPart = parts[3];
    } else {
      const [hslPart, aPart] = inner.split('/');
      const channels = (hslPart ?? '').trim().split(/\s+/);
      if (channels.length !== 3) return null;
      c0 = channels[0]!;
      c1 = channels[1]!;
      c2 = channels[2]!;
      alphaPart = aPart;
    }
    const h = parseCssAngleDeg(c0);
    const sat = parseCssNumberOrPct(c1, 100);
    const light = parseCssNumberOrPct(c2, 100);
    if (h === null || sat === null || light === null) return null;
    return hslToSrgb(h, sat, light, parseAlphaValue(alphaPart));
  }

  // oklch(L C H [/ alpha]) — Tailwind v4 default color serialization
  if (fn === 'oklch') {
    const [chPart, alphaPart] = inner.split('/');
    const channels = (chPart ?? '').trim().split(/\s+/);
    if (channels.length !== 3) return null;
    const L = parseCssNumberOrPct(channels[0]!, 1);
    const C = parseCssNumberOrPct(channels[1]!, 0.4);
    const H = parseCssAngleDeg(channels[2]!);
    if (L === null || C === null || H === null) return null;
    const rad = (H * Math.PI) / 180;
    const a = C * Math.cos(rad);
    const b = C * Math.sin(rad);
    return oklabToSrgb(L, a, b, parseAlphaValue(alphaPart));
  }

  // oklab(L a b [/ alpha])
  if (fn === 'oklab') {
    const [chPart, alphaPart] = inner.split('/');
    const channels = (chPart ?? '').trim().split(/\s+/);
    if (channels.length !== 3) return null;
    const L = parseCssNumberOrPct(channels[0]!, 1);
    const a = parseCssNumberOrPct(channels[1]!, 0.4);
    const b = parseCssNumberOrPct(channels[2]!, 0.4);
    if (L === null || a === null || b === null) return null;
    return oklabToSrgb(L, a, b, parseAlphaValue(alphaPart));
  }

  // color(srgb | srgb-linear | display-p3 r g b [/ alpha])
  if (fn === 'color') {
    const [chPart, alphaPart] = inner.split('/');
    const tokens = (chPart ?? '').trim().split(/\s+/);
    if (tokens.length !== 4) return null;
    const space = tokens[0]!;
    const c0 = parseCssNumberOrPct(tokens[1]!, 1);
    const c1 = parseCssNumberOrPct(tokens[2]!, 1);
    const c2 = parseCssNumberOrPct(tokens[3]!, 1);
    if (c0 === null || c1 === null || c2 === null) return null;
    const alpha = parseAlphaValue(alphaPart);

    if (space === 'srgb') {
      return {
        r: clampByte(c0 * 255),
        g: clampByte(c1 * 255),
        b: clampByte(c2 * 255),
        a: alpha,
      };
    }
    if (space === 'srgb-linear') {
      return {
        r: linearToSrgbByte(c0),
        g: linearToSrgbByte(c1),
        b: linearToSrgbByte(c2),
        a: alpha,
      };
    }
    if (space === 'display-p3') {
      const pr = srgbTransferToLinear(c0);
      const pg = srgbTransferToLinear(c1);
      const pb = srgbTransferToLinear(c2);
      const lr = 1.2249401763 * pr - 0.2249401763 * pg;
      const lg = -0.0420569547 * pr + 1.0420569547 * pg;
      const lb = -0.0196375546 * pr - 0.0786360456 * pg + 1.0982736002 * pb;
      return {
        r: linearToSrgbByte(lr),
        g: linearToSrgbByte(lg),
        b: linearToSrgbByte(lb),
        a: alpha,
      };
    }
  }

  return null;
}

/**
 * Alpha-composite a foreground RGBA color over an opaque RGB backdrop.
 */
export function compositeRgba(fg: ParsedRgba, bg: RgbTuple): RgbTuple {
  if (fg.a >= 0.999) {
    return [fg.r, fg.g, fg.b];
  }
  const a = clampAlpha(fg.a);
  const inv = 1 - a;
  return [
    clampByte(fg.r * a + bg[0] * inv),
    clampByte(fg.g * a + bg[1] * inv),
    clampByte(fg.b * a + bg[2] * inv),
  ];
}

function rgbToHsl(rgb: RgbTuple): {
  h: number;
  s: number;
  l: number;
  chroma: number;
} {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const l = (max + min) / 2;

  if (chroma === 0) {
    return { h: 0, s: 0, l, chroma: 0 };
  }

  const s = chroma / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === r) {
    h = ((g - b) / chroma + (g < b ? 6 : 0)) * 60;
  } else if (max === g) {
    h = ((b - r) / chroma + 2) * 60;
  } else {
    h = ((r - g) / chroma + 4) * 60;
  }
  return { h, s, l, chroma };
}

/**
 * Determine whether an RGB color is a neutral/near-neutral gray, slate, charcoal,
 * or tinted paper surface rather than a deliberate saturated brand/semantic hue.
 */
export function isNeutralRgb(rgb: RgbTuple): boolean {
  const { s, l, chroma } = rgbToHsl(rgb);
  if (chroma < 0.05) {
    return true;
  }
  if (s < 0.18) {
    return true;
  }
  // Cool/warm neutral grays & slates (e.g. Tailwind gray-700/800, slate-50..800)
  if (chroma < 0.14 && s < 0.36) {
    return true;
  }
  // Very dark near-black slates (e.g. Tailwind gray-900 #111827, slate-900 #0f172a)
  if (l < 0.14 && chroma < 0.14) {
    return true;
  }
  return false;
}

/**
 * Detect high-luminance pastel-tinted alert/callout surfaces (e.g. `#e8f0fe`,
 * `#fef7e0`, `#fce8e6`, `#e6f4ea`, `#f3e8ff`) that would blind users on dark
 * flavors if skipped as "saturated", while excluding neutral grays/slates and
 * mid-luminance saturated brand CTA buttons (`lum < 0.72`).
 */
export function isLightPastelRgb(rgb: RgbTuple): boolean {
  if (relativeLuminance(rgb) < LIGHT_PASTEL_LUM_THRESHOLD) {
    return false;
  }
  const { s, chroma } = rgbToHsl(rgb);
  return chroma >= 0.05 && s >= 0.35;
}

const HUE_TO_CATPPUCCIN_ACCENT: ReadonlyArray<{
  readonly maxHue: number;
  readonly token: Extract<
    AccentId,
    'red' | 'peach' | 'yellow' | 'green' | 'teal' | 'blue' | 'mauve'
  >;
}> = [
  { maxHue: 18, token: 'red' },
  { maxHue: 42, token: 'peach' },
  { maxHue: 70, token: 'yellow' },
  { maxHue: 155, token: 'green' },
  { maxHue: 195, token: 'teal' },
  { maxHue: 255, token: 'blue' },
  { maxHue: 330, token: 'mauve' },
  { maxHue: 361, token: 'red' },
];

/**
 * Classify an RGB color's hue angle into the nearest Catppuccin semantic accent family.
 */
export function mapRgbToTintHue(rgb: RgbTuple): TintHue {
  const { h } = rgbToHsl(rgb);
  for (const entry of HUE_TO_CATPPUCCIN_ACCENT) {
    if (h < entry.maxHue) {
      return entry.token;
    }
  }
  return 'blue';
}

function pickBestNeutralContrastFg(
  surfaceRgb: RgbTuple,
  palette: FlavorPalette,
): FgTier {
  const candidates: ReadonlyArray<{ tier: FgTier; rgb: RgbTuple }> = [
    { tier: 'text', rgb: palette.colors.text.rgb },
    { tier: 'crust', rgb: palette.colors.crust.rgb },
    { tier: 'base', rgb: palette.colors.base.rgb },
  ];
  let best = candidates[0]!;
  let bestRatio = contrastRatio(best.rgb, surfaceRgb);
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]!;
    const ratio = contrastRatio(c.rgb, surfaceRgb);
    if (ratio > bestRatio) {
      bestRatio = ratio;
      best = c;
    }
  }
  return best.tier;
}

/**
 * Map an unreadable saturated color to a WCAG-compliant Catppuccin semantic hue
 * matching its original hue angle (falling back to `text`/`crust`/`base` if needed).
 */
export function pickReadableHueToken(
  rgb: RgbTuple,
  surfaceRgb: RgbTuple,
  palette: FlavorPalette,
  minContrast: number,
): FgTier {
  const bucket = mapRgbToTintHue(rgb);

  if (contrastRatio(palette.colors[bucket].rgb, surfaceRgb) >= minContrast) {
    return bucket;
  }

  return pickBestNeutralContrastFg(surfaceRgb, palette);
}

function mapNeutralBackgroundToTier(
  rgb: RgbTuple,
  palette: FlavorPalette,
  surfaceRole: SurfaceRole = 'default',
): BgTier {
  const lum = relativeLuminance(rgb);

  if (palette.dark) {
    if (lum >= 0.955) {
      return surfaceRole === 'chrome' ? 'mantle' : 'base';
    }
    if (lum >= 0.84) {
      return surfaceRole === 'chrome' ? 'mantle' : 'surface0';
    }
    if (lum >= 0.72) {
      return 'surface0';
    }
    if (lum >= 0.38) {
      return 'surface1';
    }

    // Already-dark page surfaces harmonized into Catppuccin dark tiers
    if (lum < 0.007) return 'crust';
    if (lum < 0.03) return 'mantle';
    if (lum < 0.09) return 'base';
    if (lum < 0.2) return 'surface0';
    return 'surface1';
  }

  // Light flavor (Latte)
  if (lum >= 0.955) {
    return surfaceRole === 'chrome' ? 'mantle' : 'base';
  }
  if (lum >= 0.84) {
    return 'mantle';
  }
  if (lum >= 0.72) {
    return surfaceRole === 'chrome' ? 'crust' : 'surface0';
  }
  if (lum >= 0.6) {
    return 'surface0';
  }
  if (lum >= 0.3) {
    return 'surface1';
  }

  if (lum < 0.05) {
    return surfaceRole === 'chrome' ? 'mantle' : 'base';
  }
  if (lum < 0.14) {
    return 'mantle';
  }
  return 'surface0';
}

export function getTintedDarkSurfaceRgb(
  hue: TintHue,
  palette: FlavorPalette,
  backdropRgb: RgbTuple,
): RgbTuple {
  const accentRgb = palette.colors[hue].rgb;
  return compositeRgba(
    { r: accentRgb[0], g: accentRgb[1], b: accentRgb[2], a: DARK_TINT_ALPHA },
    backdropRgb,
  );
}

/**
 * Pure color classification engine for Layer B.
 * Determines whether an element's background, text, and border should be mapped
 * to Catppuccin tiers/tints or preserved intact (saturated brand/semantic elements
 * and background images/gradients).
 */
export function classifyElementColors(
  input: ElementColorInput,
): ColorClassification {
  const {
    bg,
    fg,
    border,
    hasVisibleBorder,
    effectiveParentBgRgb,
    palette,
    contrastBoost,
    surfaceRole = 'default',
    isSyntaxToken = false,
    hasBgImageUrl = false,
    hasBgGradient = false,
    isLargeText = false,
  } = input;

  const minContrast = contrastBoost ? 4.5 : isLargeText ? 3.0 : 4.5;
  const preserveBgMedia = hasBgImageUrl || hasBgGradient;

  // 1. Background Surface Classification
  let bgTier: BgTier | null = null;
  let tintHue: TintHue | null = null;
  let preservedSaturatedBg = false;
  let resolvedSurfaceRgb: RgbTuple = effectiveParentBgRgb;

  if (bg && bg.a >= 0.08 && !preserveBgMedia) {
    const bgRgb: RgbTuple = [bg.r, bg.g, bg.b];
    if (palette.dark && isLightPastelRgb(bgRgb)) {
      tintHue = mapRgbToTintHue(bgRgb);
      resolvedSurfaceRgb = getTintedDarkSurfaceRgb(
        tintHue,
        palette,
        effectiveParentBgRgb,
      );
    } else if (isNeutralRgb(bgRgb)) {
      bgTier = mapNeutralBackgroundToTier(bgRgb, palette, surfaceRole);
      resolvedSurfaceRgb = palette.colors[bgTier].rgb;
    } else {
      preservedSaturatedBg = true;
      resolvedSurfaceRgb = compositeRgba(bg, effectiveParentBgRgb);
    }
  } else if (bg && bg.a >= 0.15) {
    resolvedSurfaceRgb = compositeRgba(bg, effectiveParentBgRgb);
  }

  // 2. Foreground Text Classification (WCAG AA aware)
  let fgTier: FgTier | null = null;

  if (fg && fg.a >= 0.1) {
    const fgRgb: RgbTuple = compositeRgba(fg, resolvedSurfaceRgb);
    const currentContrast = contrastRatio(fgRgb, resolvedSurfaceRgb);
    const fgNeutral = isNeutralRgb(fgRgb);

    if (fgNeutral) {
      if (preservedSaturatedBg) {
        if (currentContrast < 3.0) {
          fgTier = pickBestNeutralContrastFg(resolvedSurfaceRgb, palette);
        }
      } else {
        const fgLum = relativeLuminance(fgRgb);
        const wrongPolarity = palette.dark ? fgLum < 0.32 : fgLum > 0.42;

        if (
          bgTier !== null ||
          tintHue !== null ||
          wrongPolarity ||
          currentContrast < minContrast
        ) {
          const isMuted = fgLum >= 0.22 && fgLum <= 0.48;
          const isSecondary =
            !isMuted &&
            ((fgLum >= 0.09 && fgLum < 0.22) ||
              (fgLum > 0.48 && fgLum <= 0.66));

          if (
            isMuted &&
            !contrastBoost &&
            contrastRatio(palette.colors.subtext0.rgb, resolvedSurfaceRgb) >=
              minContrast
          ) {
            fgTier = 'muted';
          } else if (
            (isSecondary || isMuted) &&
            contrastRatio(palette.colors.subtext1.rgb, resolvedSurfaceRgb) >=
              (contrastBoost ? 5.5 : minContrast)
          ) {
            fgTier = 'subtext';
          } else if (
            contrastRatio(palette.colors.text.rgb, resolvedSurfaceRgb) >=
            minContrast
          ) {
            fgTier = 'text';
          } else {
            fgTier = pickBestNeutralContrastFg(resolvedSurfaceRgb, palette);
          }
        }
      }
    } else {
      const saturatedMinContrast = isSyntaxToken
        ? contrastBoost
          ? 4.0
          : 3.2
        : minContrast;

      if (currentContrast < saturatedMinContrast) {
        fgTier = pickReadableHueToken(
          fgRgb,
          resolvedSurfaceRgb,
          palette,
          saturatedMinContrast,
        );
      }
    }
  }

  // 3. Border Classification
  let borderTier: BorderTier | null = null;
  if (tintHue === null && hasVisibleBorder && border && border.a >= 0.08) {
    const borderRgb: RgbTuple = [border.r, border.g, border.b];
    if (isNeutralRgb(borderRgb)) {
      if (bg && bg.a >= 0.5) {
        const origContrast = contrastRatio(borderRgb, [bg.r, bg.g, bg.b]);
        borderTier = origContrast >= 2.2 ? 'strong' : 'subtle';
      } else {
        const borderLum = relativeLuminance(borderRgb);
        borderTier = borderLum >= 0.58 || borderLum <= 0.12 ? 'subtle' : 'strong';
      }
    }
  }

  return {
    bgTier,
    tintHue,
    fgTier,
    borderTier,
    resolvedSurfaceRgb,
  };
}
