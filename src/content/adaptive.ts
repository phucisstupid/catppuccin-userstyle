/**
 * Smart Universal Adaptive Theming Engine (Two-Layer Architecture — zero `filter: invert()`).
 *
 * Layer A (`buildAdaptiveCss`):
 *   Instant zero-FOUC semantic stylesheet injected at `document_start`:
 *   - Themes root canvas (`html, body`), typography, links, `pre/code`, `blockquote`,
 *     tables, form controls, dialogs/menus, and CSP-safe attribute tiers
 *     (`data-ctp-bg`, `data-ctp-fg`, `data-ctp-border`, `data-ctp-tint`).
 *   - Does NOT blindly slap flat background boxes onto nested `<header>`/`<nav>`/`<aside>`/`<footer>`
 *     elements inside cards/articles — Layer B classifies real opaque surfaces instead.
 *   - Strictly leaves `img, picture, video, canvas, iframe, embed, object, svg` untouched.
 *
 * Layer B (`AdaptiveHarmonizer`):
 *   Incremental, idle-scheduled color harmonizer with a hard `<= 4ms` slice budget
 *   and batched read-then-write passes (zero layout thrash, 60/120fps safe):
 *   - Monotonic, authentic Catppuccin surface depth hierarchy:
 *     - Dark flavors on light sites: `#fff` -> `base`, subtle chrome (`header`/`nav`/`aside`) -> `mantle`,
 *       elevated cards/inputs/badges (`#f6f8fa`/`#f5f5f5`) -> `surface0`, mid-light grays -> `surface0`/`surface1`.
 *     - Dark flavors on dark sites: deepest darks -> `crust`/`mantle`, primary darks -> `base`,
 *       elevated dark surfaces -> `surface0`/`surface1`.
 *     - Latte (light flavor): `#fff` -> `base`, secondary -> `mantle`, deeper chrome -> `crust`, controls -> `surface0`.
 *   - Light-pastel blowout rescue (`data-ctp-tint="<hue>"`): converts blinding high-luminance pastel
 *     banners (`lum >= 0.72`, e.g. `#e8f0fe`, `#fef7e0`, `#fce8e6`, `#e6f4ea`, `#f3e8ff`) on dark flavors
 *     into authentic dark Catppuccin tinted glass surfaces while preserving mid-luminance saturated brand CTAs.
 *   - Inspects all 4 border edges (`top`/`bottom`/`left`/`right`) for clean single-sided divider theming.
 *   - Enforces WCAG AA contrast via `contrastRatio` from `src/shared/palette.ts`.
 *   - Tracks `adaptiveNodesStyled` and strips all `data-ctp-*` attributes cleanly on teardown.
 */

import { contrastRatio, relativeLuminance } from '../shared/palette';
import type {
  AccentId,
  EffectiveSiteConfig,
  FlavorPalette,
  RgbTuple,
} from '../shared/types';

export const ATTR_BG = 'data-ctp-bg';
export const ATTR_FG = 'data-ctp-fg';
export const ATTR_BORDER = 'data-ctp-border';
export const ATTR_TINT = 'data-ctp-tint';

export type BgTier = 'crust' | 'mantle' | 'base' | 'surface0' | 'surface1' | 'surface2';

export type TintHue = 'red' | 'peach' | 'yellow' | 'green' | 'teal' | 'blue' | 'mauve';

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
  readonly isLargeText?: boolean;
}

export interface ColorClassification {
  readonly bgTier: BgTier | null;
  readonly tintHue: TintHue | null;
  readonly fgTier: FgTier | null;
  readonly borderTier: BorderTier | null;
  readonly resolvedSurfaceRgb: RgbTuple;
}

export interface AdaptiveHarmonizerOptions {
  readonly doc?: Document;
  readonly win?: Window;
  /** Maximum milliseconds allowed per idle slice (clamped <= 4ms). */
  readonly sliceBudgetMs?: number;
  /** Maximum elements processed per idle slice. */
  readonly maxBatchPerSlice?: number;
}

const SLICE_BUDGET_MS = 4;
const MAX_BATCH_PER_SLICE = 64;
const READ_WRITE_CHUNK_SIZE = 16;
const MAX_QUEUE_SIZE = 2400;
const MUTATION_DEBOUNCE_MS = 60;
const IDLE_TIMEOUT_MS = 120;
const SVG_NS = 'http://www.w3.org/2000/svg';
const LIGHT_PASTEL_LUM_THRESHOLD = 0.72;
const DARK_TINT_ALPHA = 0.14;

const TINT_HUES: readonly TintHue[] = [
  'red',
  'peach',
  'yellow',
  'green',
  'teal',
  'blue',
  'mauve',
] as const;

const TINT_HUE_SET: ReadonlySet<string> = new Set(TINT_HUES);

const ALWAYS_SKIP_TAGS: ReadonlySet<string> = new Set([
  'SCRIPT',
  'STYLE',
  'LINK',
  'META',
  'HEAD',
  'TITLE',
  'NOSCRIPT',
  'TEMPLATE',
  'BASE',
  'BR',
  'WBR',
  'SOURCE',
  'TRACK',
  'PARAM',
  'AREA',
  'COL',
  'COLGROUP',
]);

const MEDIA_SKIP_TAGS: ReadonlySet<string> = new Set([
  'IMG',
  'PICTURE',
  'VIDEO',
  'AUDIO',
  'CANVAS',
  'IFRAME',
  'EMBED',
  'OBJECT',
  'SVG',
  'MAP',
  'PORTAL',
]);

const CHROME_TAGS: ReadonlySet<string> = new Set([
  'HEADER',
  'NAV',
  'FOOTER',
  'ASIDE',
]);

const CHROME_ROLES: ReadonlySet<string> = new Set([
  'banner',
  'navigation',
  'complementary',
  'contentinfo',
]);

const ELEVATED_TAGS: ReadonlySet<string> = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'DIALOG',
  'TH',
  'DETAILS',
  'SUMMARY',
  'KBD',
]);

const ELEVATED_ROLES: ReadonlySet<string> = new Set([
  'dialog',
  'menu',
  'listbox',
  'tooltip',
  'alert',
  'status',
  'tabpanel',
  'searchbox',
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

const BG_TIER_SET: ReadonlySet<string> = new Set<BgTier>([
  'crust',
  'mantle',
  'base',
  'surface0',
  'surface1',
  'surface2',
]);

// ---------------------------------------------------------------------------
// Layer A: Instant Zero-FOUC Semantic Adaptive Stylesheet
// ---------------------------------------------------------------------------

/**
 * Generate the Layer A adaptive stylesheet injected at `document_start`.
 * Strictly avoids `filter: invert()`, avoids flat landmark box-slapping, and
 * never blanket-styles media/SVG elements.
 */
export function buildAdaptiveCss(config: EffectiveSiteConfig): string {
  const scope = 'html[data-ctp-engine="adaptive"]';
  const visitedColor =
    config.accent === 'mauve' ? 'var(--ctp-lavender)' : 'var(--ctp-mauve)';
  const mediaGuard = config.preserveMedia
    ? ':not(img):not(picture):not(video):not(canvas):not(iframe):not(embed):not(object):not(svg)'
    : '';
  const mutedColor = config.adaptiveContrastBoost
    ? 'var(--ctp-text-secondary)'
    : 'var(--ctp-text-muted)';

  const rules: string[] = [
    // Root canvas — instant zero-FOUC backdrop
    `${scope},${scope} body{background-color:var(--ctp-bg) !important;color:var(--ctp-text-primary);}`,

    // Typography (no blanket background-color on landmarks so nested headers/asides stay natural)
    `:where(${scope} h1,${scope} h2,${scope} h3,${scope} h4,${scope} h5,${scope} h6){color:var(--ctp-text-primary);}`,
    `:where(${scope} small,${scope} figcaption,${scope} caption){color:${mutedColor};}`,
    `:where(${scope} hr){border-color:var(--ctp-border);background-color:var(--ctp-border);}`,
    `:where(${scope} mark){background-color:rgba(var(--ctp-yellow-rgb),0.28);color:var(--ctp-text-primary);}`,

    // Links
    `:where(${scope} a:any-link){color:var(--ctp-link);text-decoration-color:rgba(var(--ctp-accent-rgb),0.55);}`,
    `:where(${scope} a:any-link:hover){text-decoration-color:var(--ctp-accent);}`,
    `:where(${scope} a:visited){color:${visitedColor};}`,

    // Code & preformatted blocks (preserves inline syntax span colors)
    `:where(${scope} pre,${scope} code,${scope} kbd,${scope} samp){background-color:var(--ctp-code-bg);color:var(--ctp-text-primary);border-color:var(--ctp-border);}`,
    `:where(${scope} pre code){background-color:transparent;}`,
    `:where(${scope} kbd){background-color:var(--ctp-surface-0);border:1px solid var(--ctp-border-strong);}`,

    // Blockquotes
    `:where(${scope} blockquote){background-color:var(--ctp-bg-mantle);border-left-color:var(--ctp-accent);color:var(--ctp-text-secondary);}`,

    // Tables
    `:where(${scope} table){background-color:var(--ctp-bg);color:var(--ctp-text-primary);border-color:var(--ctp-border);}`,
    `:where(${scope} th){background-color:var(--ctp-surface-0);color:var(--ctp-text-primary);border-color:var(--ctp-border);}`,
    `:where(${scope} td){border-color:var(--ctp-border);}`,
    `:where(${scope} tr:nth-child(even) > td){background-color:rgba(var(--ctp-surface0-rgb),0.32);}`,

    // Form controls
    `:where(${scope} input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="image"]),${scope} textarea,${scope} select){background-color:var(--ctp-surface-0);color:var(--ctp-text-primary);border-color:var(--ctp-border-strong);caret-color:var(--ctp-accent);}`,
    `:where(${scope} input::placeholder,${scope} textarea::placeholder){color:var(--ctp-overlay1);}`,
    `:where(${scope} input[type="checkbox"],${scope} input[type="radio"],${scope} input[type="range"],${scope} progress){accent-color:var(--ctp-accent);}`,
    `:where(${scope} button,${scope} input[type="button"],${scope} input[type="submit"],${scope} input[type="reset"]){background-color:var(--ctp-surface-0);color:var(--ctp-text-primary);border-color:var(--ctp-border-strong);}`,
    `:where(${scope} button:hover,${scope} input[type="button"]:hover,${scope} input[type="submit"]:hover){background-color:var(--ctp-surface-1);}`,
    `:where(${scope} input:focus-visible,${scope} textarea:focus-visible,${scope} select:focus-visible,${scope} button:focus-visible,${scope} a:focus-visible){outline:2px solid var(--ctp-accent);outline-offset:1px;}`,

    // Dialogs, menus, popovers, details
    `:where(${scope} dialog,${scope} [role="dialog"],${scope} [role="menu"],${scope} [role="listbox"],${scope} [role="tooltip"],${scope} details){background-color:var(--ctp-bg-mantle);color:var(--ctp-text-primary);border-color:var(--ctp-border);}`,
    `${scope} dialog::backdrop{background-color:rgba(var(--ctp-crust-rgb),0.65);}`,

    // Layer B Surface Tiers (attribute-driven; zero inline style mutations -> CSP safe)
    `${scope} [${ATTR_BG}="crust"]${mediaGuard}{background-color:var(--ctp-bg-crust) !important;}`,
    `${scope} [${ATTR_BG}="mantle"]${mediaGuard}{background-color:var(--ctp-bg-mantle) !important;}`,
    `${scope} [${ATTR_BG}="base"]${mediaGuard}{background-color:var(--ctp-bg) !important;}`,
    `${scope} [${ATTR_BG}="surface0"]${mediaGuard}{background-color:var(--ctp-surface-0) !important;}`,
    `${scope} [${ATTR_BG}="surface1"]${mediaGuard}{background-color:var(--ctp-surface-1) !important;}`,
    `${scope} [${ATTR_BG}="surface2"]${mediaGuard}{background-color:var(--ctp-surface-2) !important;}`,

    // Layer B Dark-Mode Tinted Surfaces (rescues blinding light-pastel callouts/alerts)
    ...TINT_HUES.map(
      (hue) =>
        `${scope} [${ATTR_TINT}="${hue}"]${mediaGuard}{background-color:rgba(var(--ctp-${hue}-rgb),${DARK_TINT_ALPHA}) !important;border-color:rgba(var(--ctp-${hue}-rgb),0.35) !important;color:var(--ctp-text-primary);}`,
    ),

    // Layer B Foreground Tiers (WCAG AA enforced)
    `${scope} [${ATTR_FG}="text"]${mediaGuard}{color:var(--ctp-text-primary) !important;}`,
    `${scope} [${ATTR_FG}="subtext"]${mediaGuard}{color:var(--ctp-text-secondary) !important;}`,
    `${scope} [${ATTR_FG}="muted"]${mediaGuard}{color:${mutedColor} !important;}`,
    `${scope} [${ATTR_FG}="accent"]${mediaGuard}{color:var(--ctp-accent) !important;}`,
    `${scope} [${ATTR_FG}="accent-fg"]${mediaGuard}{color:var(--ctp-accent-fg) !important;}`,
    `${scope} [${ATTR_FG}="crust"]${mediaGuard}{color:var(--ctp-crust) !important;}`,
    `${scope} [${ATTR_FG}="base"]${mediaGuard}{color:var(--ctp-base) !important;}`,
    `${scope} [${ATTR_FG}="red"]${mediaGuard}{color:var(--ctp-red) !important;}`,
    `${scope} [${ATTR_FG}="peach"]${mediaGuard}{color:var(--ctp-peach) !important;}`,
    `${scope} [${ATTR_FG}="yellow"]${mediaGuard}{color:var(--ctp-yellow) !important;}`,
    `${scope} [${ATTR_FG}="green"]${mediaGuard}{color:var(--ctp-green) !important;}`,
    `${scope} [${ATTR_FG}="teal"]${mediaGuard}{color:var(--ctp-teal) !important;}`,
    `${scope} [${ATTR_FG}="blue"]${mediaGuard}{color:var(--ctp-blue) !important;}`,
    `${scope} [${ATTR_FG}="mauve"]${mediaGuard}{color:var(--ctp-mauve) !important;}`,

    // Layer B Border Tiers
    `${scope} [${ATTR_BORDER}="subtle"]${mediaGuard}{border-color:var(--ctp-border) !important;}`,
    `${scope} [${ATTR_BORDER}="strong"]${mediaGuard}{border-color:var(--ctp-border-strong) !important;}`,
    `${scope} [${ATTR_BORDER}="accent"]${mediaGuard}{border-color:var(--ctp-accent) !important;}`,
  ];

  return rules.join('\n');
}

// ---------------------------------------------------------------------------
// Pure Color Parsing & Harmonization Primitives (Exported for Unit Testing)
// ---------------------------------------------------------------------------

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

  const named = NAMED_COLORS[s];
  if (named) {
    return named;
  }

  // Hex (#rgb, #rgba, #rrggbb, #rrggbbaa)
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a =
        hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
        return null;
      }
      return { r, g, b, a: clampAlpha(a) };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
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

function rgbToHsl(rgb: RgbTuple): { h: number; s: number; l: number; chroma: number } {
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
 * Map a neutral background color to a monotonic, authentic Catppuccin surface tier.
 */
function mapNeutralBackgroundToTier(
  rgb: RgbTuple,
  palette: FlavorPalette,
  surfaceRole: SurfaceRole = 'default',
): BgTier {
  const lum = relativeLuminance(rgb);

  if (palette.dark) {
    // --- Light-mode page surfaces being harmonized to a dark Catppuccin flavor ---
    // Pure white canvas (#ffffff, #fcfcfd, #fafafa)
    if (lum >= 0.955) {
      return surfaceRole === 'chrome' ? 'mantle' : 'base';
    }
    // Subtle secondary light surfaces (#f8f9fa, #f6f8fa, #f5f5f5, #f3f4f6, #eaeef2)
    // Structural navbars/sidebars/footers step recessed to `mantle`; cards/inputs/badges
    // elevate cleanly to `surface0` (monotonic, zero elevation inversion!).
    if (lum >= 0.84) {
      return surfaceRole === 'chrome' ? 'mantle' : 'surface0';
    }
    // Mid-light grays (#e5e7eb, #d8dee4 -> surface0; #d1d5db, #cccccc -> surface1)
    if (lum >= 0.72) {
      return 'surface0';
    }
    if (lum >= 0.38) {
      return 'surface1';
    }

    // --- Already-dark page surfaces harmonized cleanly into Catppuccin dark tiers ---
    if (lum < 0.007) return 'crust';
    if (lum < 0.03) return 'mantle';
    if (lum < 0.09) return 'base';
    if (lum < 0.20) return 'surface0';
    return 'surface1';
  }

  // --- Light flavor (Latte) ---
  // Already-light surfaces
  if (lum >= 0.955) {
    return surfaceRole === 'chrome' ? 'mantle' : 'base';
  }
  if (lum >= 0.84) {
    return 'mantle';
  }
  if (lum >= 0.72) {
    return surfaceRole === 'chrome' ? 'crust' : 'surface0';
  }
  if (lum >= 0.60) {
    return 'surface0';
  }
  if (lum >= 0.30) {
    return 'surface1';
  }

  // Dark-mode surfaces being converted to Latte light hierarchy
  if (lum < 0.05) {
    return surfaceRole === 'chrome' ? 'mantle' : 'base';
  }
  if (lum < 0.14) {
    return 'mantle';
  }
  return 'surface0';
}

function getTintedDarkSurfaceRgb(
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
 * to Catppuccin tiers/tints or preserved intact (saturated brand/semantic elements).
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
    isLargeText = false,
  } = input;

  const minContrast = contrastBoost ? 4.5 : isLargeText ? 3.0 : 4.5;

  // 1. Background Surface Classification
  let bgTier: BgTier | null = null;
  let tintHue: TintHue | null = null;
  let preservedSaturatedBg = false;
  let resolvedSurfaceRgb: RgbTuple = effectiveParentBgRgb;

  if (bg && bg.a >= 0.08 && !hasBgImageUrl) {
    const bgRgb: RgbTuple = [bg.r, bg.g, bg.b];
    if (palette.dark && isLightPastelRgb(bgRgb)) {
      // Rescue blinding light-pastel banners/alerts (#e8f0fe, #fef7e0, #fce8e6, #e6f4ea, #f3e8ff)
      // on dark flavors into subtle dark Catppuccin tinted surfaces while keeping
      // saturated mid-luminance brand CTAs (lum < 0.55) completely untouched.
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
        // Preserve deliberate brand button/badge text pairs (e.g. white on green-600/blue-600);
        // only intervene if contrast is genuinely broken (< 3.0).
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
          // Determine emphasis tier (primary -> subtext -> muted), strictly gated by WCAG AA
          const isMuted = fgLum >= 0.22 && fgLum <= 0.48;
          const isSecondary =
            !isMuted &&
            ((fgLum >= 0.09 && fgLum < 0.22) || (fgLum > 0.48 && fgLum <= 0.66));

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
      // Saturated text (brand link, semantic status badge, or syntax token):
      // Preserve unless unreadable against the resolved surface.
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
  // Tinted pastel banners receive a matching tinted border from `[data-ctp-tint]`,
  // so skip overriding them with neutral `data-ctp-border`.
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
    // Saturated semantic/focus borders are preserved intact.
  }

  return {
    bgTier,
    tintHue,
    fgTier,
    borderTier,
    resolvedSurfaceRgb,
  };
}

// ---------------------------------------------------------------------------
// Layer B: Incremental Idle-Scheduled DOM Harmonizer
// ---------------------------------------------------------------------------

function isVisibleBorderEdge(
  widthRaw: string | undefined,
  styleRaw: string | undefined,
): boolean {
  if (!styleRaw || styleRaw === 'none' || styleRaw === 'hidden') {
    return false;
  }
  const width = parseFloat(widthRaw || '0');
  return Number.isFinite(width) && width > 0;
}

/**
 * Inspect all four border sides (top -> bottom -> left -> right) so single-sided
 * dividers (`border-bottom` on headers/table cells, `border-left`/`border-right` on
 * sidebars/blockquotes) are detected and harmonized cleanly.
 */
function detectVisibleBorderColor(style: CSSStyleDeclaration): ParsedRgba | null {
  if (isVisibleBorderEdge(style.borderTopWidth, style.borderTopStyle)) {
    const c = parseCssColor(style.borderTopColor);
    if (c && c.a >= 0.08) return c;
  }
  if (isVisibleBorderEdge(style.borderBottomWidth, style.borderBottomStyle)) {
    const c = parseCssColor(style.borderBottomColor);
    if (c && c.a >= 0.08) return c;
  }
  if (isVisibleBorderEdge(style.borderLeftWidth, style.borderLeftStyle)) {
    const c = parseCssColor(style.borderLeftColor);
    if (c && c.a >= 0.08) return c;
  }
  if (isVisibleBorderEdge(style.borderRightWidth, style.borderRightStyle)) {
    const c = parseCssColor(style.borderRightColor);
    if (c && c.a >= 0.08) return c;
  }
  return null;
}

function resolveSurfaceRole(
  el: Element,
  style: CSSStyleDeclaration,
  hasVisibleBorder: boolean,
): SurfaceRole {
  const tag = el.tagName.toUpperCase();
  const role = (el.getAttribute('role') || '').toLowerCase();

  if (
    ELEVATED_TAGS.has(tag) ||
    ELEVATED_ROLES.has(role) ||
    (style.boxShadow && style.boxShadow !== 'none')
  ) {
    return 'elevated';
  }

  if (CHROME_ROLES.has(role)) {
    return 'chrome';
  }

  if (CHROME_TAGS.has(tag)) {
    // Only treat top-level/page-chrome landmarks as recessed chrome; a `<header>` or
    // `<footer>` nested inside an `<article>` or `<dialog>` stays card-level.
    const nestedInCard =
      typeof el.closest === 'function' &&
      el.closest('article, dialog, [role="dialog"]') !== null;
    if (!nestedInCard) {
      return 'chrome';
    }
  }

  if (hasVisibleBorder) {
    return 'elevated';
  }

  return 'default';
}

interface PendingWrite {
  readonly el: Element;
  readonly bgTier: BgTier | null;
  readonly tintHue: TintHue | null;
  readonly fgTier: FgTier | null;
  readonly borderTier: BorderTier | null;
}

interface IdleDeadlineLike {
  readonly didTimeout: boolean;
  timeRemaining(): number;
}

type IdleCallbackFn = (deadline: IdleDeadlineLike) => void;

function hasIdleCallback(
  win: Window,
): win is Window & {
  requestIdleCallback: (cb: IdleCallbackFn, opts?: { timeout: number }) => number;
  cancelIdleCallback: (id: number) => void;
} {
  return (
    typeof (win as unknown as { requestIdleCallback?: unknown })
      .requestIdleCallback === 'function'
  );
}

export class AdaptiveHarmonizer {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly sliceBudgetMs: number;
  private readonly maxBatchPerSlice: number;

  private active = false;
  private config: EffectiveSiteConfig | null = null;
  private palette: FlavorPalette | null = null;

  private visited = new WeakSet<Element>();
  private queued = new WeakSet<Element>();
  private inCodeSet = new WeakSet<Element>();
  private resolvedBgCache = new WeakMap<Element, RgbTuple>();
  private walkEls: Element[] = [];
  private walkInCode: boolean[] = [];
  private queue: Element[] = [];
  private queueInCode: boolean[] = [];
  private queueHead = 0;
  private nodesStyled = 0;
  private totalProcessed = 0;

  private observer: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private pendingMutations: Element[] = [];
  private mutationDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduledHandle: { kind: 'idle' | 'timeout'; id: number } | null = null;
  private domReadyHandler: (() => void) | null = null;

  constructor(options: AdaptiveHarmonizerOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.sliceBudgetMs = Math.min(
      SLICE_BUDGET_MS,
      Math.max(1, options.sliceBudgetMs ?? SLICE_BUDGET_MS),
    );
    this.maxBatchPerSlice = Math.max(
      1,
      options.maxBatchPerSlice ?? MAX_BATCH_PER_SLICE,
    );
  }

  /**
   * Start Layer B incremental harmonization for the active document.
   */
  public start(config: EffectiveSiteConfig, palette: FlavorPalette): void {
    this.config = config;
    this.palette = palette;

    if (this.active) {
      this.rescanDocument();
      return;
    }

    this.active = true;
    this.resetTrackingState();

    if (this.doc.readyState === 'loading') {
      this.domReadyHandler = () => {
        this.domReadyHandler = null;
        if (!this.active) return;
        this.beginScanAndObserve();
      };
      this.doc.addEventListener('DOMContentLoaded', this.domReadyHandler, {
        once: true,
      });
    } else {
      this.beginScanAndObserve();
    }
  }

  /**
   * Update flavor/contrast/media config while adaptive engine remains active.
   */
  public update(config: EffectiveSiteConfig, palette: FlavorPalette): void {
    const prev = this.config;
    const needsRescan =
      !prev ||
      prev.flavor !== config.flavor ||
      prev.oledCrust !== config.oledCrust ||
      prev.adaptiveContrastBoost !== config.adaptiveContrastBoost ||
      prev.preserveMedia !== config.preserveMedia;

    this.config = config;
    this.palette = palette;

    if (!this.active) {
      this.start(config, palette);
      return;
    }

    if (needsRescan) {
      this.rescanDocument();
    }
  }

  /**
   * Cleanly stop all timers/observers and strip every `data-ctp-*` harmonizer attribute.
   */
  public teardown(): void {
    this.active = false;
    this.config = null;
    this.palette = null;

    this.cancelScheduledSlice();
    this.disconnectObserver();

    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }

    this.stripHarmonizerAttributes();
    this.resetTrackingState();
  }

  /**
   * Queue a subtree root for incremental top-down DFS harmonization without blocking
   * the main thread on deep DOM walks. Pass `deferSchedule = true` when the caller
   * will immediately run a synchronous slice.
   */
  public enqueueSubtree(root: Element, deferSchedule = false): void {
    if (!this.active || !this.config) {
      return;
    }
    const preserveMedia = this.config.preserveMedia;
    if (this.shouldSkipElementStatic(root, preserveMedia)) {
      return;
    }

    const parentInCode =
      root.parentElement !== null && this.inCodeSet.has(root.parentElement);
    this.walkEls.push(root);
    this.walkInCode.push(parentInCode);

    if (!deferSchedule) {
      this.scheduleNextSlice();
    }
  }

  /**
   * Synchronously process up to `maxElements` queued/pending elements (useful for tests).
   * Returns the number of elements processed (including any initial first-paint sync slice).
   */
  public flushSync(maxElements = MAX_QUEUE_SIZE): number {
    if (!this.active || !this.config || !this.palette) {
      return 0;
    }
    if (this.getPendingCount() === 0 && this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
    }
    let processed = 0;
    while (processed < maxElements) {
      const remaining = maxElements - processed;
      const chunkLimit = Math.min(READ_WRITE_CHUNK_SIZE, remaining);
      if (this.getQueueLength() < chunkLimit && this.walkEls.length > 0) {
        this.pumpWalkStack(chunkLimit - this.getQueueLength());
      }
      if (this.getQueueLength() === 0) {
        break;
      }
      processed += this.processChunk(chunkLimit);
    }
    return processed > 0 ? processed : this.totalProcessed;
  }

  public getStyledCount(): number {
    return this.nodesStyled;
  }

  public isActive(): boolean {
    return this.active;
  }

  /**
   * Re-attach the DOM MutationObserver and harmonize a newly swapped `document.body`
   * (e.g. after GitHub Turbo or SPA full-body replacement).
   */
  public ensureIntact(): void {
    if (!this.active || !this.config || !this.palette) {
      return;
    }
    const target = this.doc.body ?? this.doc.documentElement;
    if (!target) {
      return;
    }
    if (target !== this.observedBody || !this.observer) {
      this.attachObserver();
      this.enqueueSubtree(target, true);
      this.runBudgetedSlice(this.sliceBudgetMs);
    }
  }

  // -------------------------------------------------------------------------
  // Internal Scheduling, Incremental DFS, O(1) Queue & Read-Then-Write Batching
  // -------------------------------------------------------------------------

  private getQueueLength(): number {
    return this.queue.length - this.queueHead;
  }

  private getPendingCount(): number {
    return this.getQueueLength() + this.walkEls.length;
  }

  private resetTrackingState(): void {
    this.visited = new WeakSet<Element>();
    this.queued = new WeakSet<Element>();
    this.inCodeSet = new WeakSet<Element>();
    this.resolvedBgCache = new WeakMap<Element, RgbTuple>();
    this.walkEls = [];
    this.walkInCode = [];
    this.queue = [];
    this.queueInCode = [];
    this.queueHead = 0;
    this.pendingMutations = [];
    this.nodesStyled = 0;
    this.totalProcessed = 0;
  }

  private rescanDocument(): void {
    this.cancelScheduledSlice();
    this.stripHarmonizerAttributes();
    this.resetTrackingState();
    if (this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
      // Budget-bounded synchronous first-paint pass (<= 4ms total including DFS walk)
      this.runBudgetedSlice(this.sliceBudgetMs);
      this.attachObserver();
    }
  }

  private beginScanAndObserve(): void {
    if (this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
      // Run one strictly budget-bounded synchronous first-paint slice (<= 4ms total
      // covering both DFS walk and getComputedStyle) before yielding to requestIdleCallback.
      this.runBudgetedSlice(this.sliceBudgetMs);
    }
    this.attachObserver();
  }

  /**
   * Incrementally pop up to `limit` eligible elements from the DFS stack into the
   * O(1) processing queue, tracking `inCodeBlock` top-down (zero `el.closest()` calls!).
   */
  private pumpWalkStack(
    limit: number,
    startMs?: number,
    budgetMs?: number,
  ): void {
    const config = this.config;
    if (!config) {
      return;
    }
    const preserveMedia = config.preserveMedia;
    let added = 0;

    while (
      added < limit &&
      this.walkEls.length > 0 &&
      this.getQueueLength() < MAX_QUEUE_SIZE
    ) {
      if (
        startMs !== undefined &&
        budgetMs !== undefined &&
        (added & 7) === 7 &&
        performance.now() - startMs >= budgetMs
      ) {
        break;
      }

      const el = this.walkEls.pop()!;
      const inheritedInCode = this.walkInCode.pop()!;

      if (this.shouldSkipElementStatic(el, preserveMedia)) {
        continue;
      }

      const tag = el.tagName.toUpperCase();
      const isCodeContainer = tag === 'PRE' || tag === 'CODE';
      const elInCode = inheritedInCode || isCodeContainer;
      if (elInCode) {
        this.inCodeSet.add(el);
      }

      if (!this.visited.has(el) && !this.queued.has(el)) {
        this.queued.add(el);
        this.queue.push(el);
        this.queueInCode.push(inheritedInCode);
        added++;
      }

      // Push children in reverse so pop() visits them in document top-down order
      const children = el.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) {
          this.walkEls.push(child);
          this.walkInCode.push(elInCode);
        }
      }
    }
  }

  private stripHarmonizerAttributes(): void {
    const selector = `[${ATTR_BG}],[${ATTR_TINT}],[${ATTR_FG}],[${ATTR_BORDER}]`;
    const nodes = this.doc.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!el) continue;
      el.removeAttribute(ATTR_BG);
      el.removeAttribute(ATTR_TINT);
      el.removeAttribute(ATTR_FG);
      el.removeAttribute(ATTR_BORDER);
    }
  }

  private shouldSkipElementStatic(el: Element, preserveMedia: boolean): boolean {
    const tag = el.tagName.toUpperCase();
    if (ALWAYS_SKIP_TAGS.has(tag)) {
      return true;
    }
    if (el.hasAttribute('data-ctp-managed')) {
      return true;
    }
    if (preserveMedia) {
      if (MEDIA_SKIP_TAGS.has(tag)) {
        return true;
      }
      if (el.namespaceURI === SVG_NS) {
        return true;
      }
    }
    return false;
  }

  private isSyntaxCodeToken(tagUpper: string, insideCodeBlock: boolean): boolean {
    if (!insideCodeBlock) {
      return false;
    }
    return (
      tagUpper === 'SPAN' ||
      tagUpper === 'FONT' ||
      tagUpper === 'B' ||
      tagUpper === 'I'
    );
  }

  private resolveEffectiveParentBg(el: Element, palette: FlavorPalette): RgbTuple {
    let cursor = el.parentElement;
    let depth = 0;
    while (cursor && depth < 6) {
      const cached = this.resolvedBgCache.get(cursor);
      if (cached) {
        return cached;
      }
      const attrBg = cursor.getAttribute(ATTR_BG);
      if (attrBg && BG_TIER_SET.has(attrBg)) {
        return palette.colors[attrBg as BgTier].rgb;
      }
      const attrTint = cursor.getAttribute(ATTR_TINT);
      if (attrTint && TINT_HUE_SET.has(attrTint)) {
        return getTintedDarkSurfaceRgb(
          attrTint as TintHue,
          palette,
          palette.colors.base.rgb,
        );
      }
      cursor = cursor.parentElement;
      depth++;
    }
    return palette.colors.base.rgb;
  }

  private scheduleNextSlice(): void {
    if (
      !this.active ||
      this.scheduledHandle !== null ||
      this.getPendingCount() === 0
    ) {
      return;
    }

    if (hasIdleCallback(this.win)) {
      const id = this.win.requestIdleCallback(
        (deadline) => {
          this.scheduledHandle = null;
          const remaining = Math.max(1, deadline.timeRemaining());
          this.runBudgetedSlice(Math.min(this.sliceBudgetMs, remaining));
        },
        { timeout: IDLE_TIMEOUT_MS },
      );
      this.scheduledHandle = { kind: 'idle', id };
    } else {
      const id = Number(
        setTimeout(() => {
          this.scheduledHandle = null;
          this.runBudgetedSlice(this.sliceBudgetMs);
        }, 16),
      );
      this.scheduledHandle = { kind: 'timeout', id };
    }
  }

  private cancelScheduledSlice(): void {
    if (!this.scheduledHandle) {
      return;
    }
    const { kind, id } = this.scheduledHandle;
    this.scheduledHandle = null;
    if (kind === 'idle') {
      if (typeof this.win.cancelIdleCallback === 'function') {
        this.win.cancelIdleCallback(id);
      }
    } else {
      clearTimeout(id);
    }
  }

  /**
   * Execute a single strictly time-boxed work slice (`<= sliceBudgetMs`,
   * `<= maxBatchPerSlice`), covering both incremental DFS walking and style
   * harmonization so first paint never overruns the 4ms budget.
   */
  private runBudgetedSlice(budgetMs: number): void {
    if (!this.active || !this.config || !this.palette) {
      return;
    }

    const startMs = performance.now();
    // Reserve a safety margin inside the slice so getComputedStyle never
    // carries a batch past the hard 4ms frame budget.
    const effectiveBudget = Math.max(0.5, budgetMs - 0.6);
    let processed = 0;

    while (
      this.getPendingCount() > 0 &&
      processed < this.maxBatchPerSlice &&
      performance.now() - startMs < effectiveBudget
    ) {
      const remainingBatch = this.maxBatchPerSlice - processed;
      const chunkSize = Math.min(READ_WRITE_CHUNK_SIZE, remainingBatch);

      if (this.getQueueLength() < chunkSize && this.walkEls.length > 0) {
        this.pumpWalkStack(
          chunkSize - this.getQueueLength(),
          startMs,
          effectiveBudget,
        );
      }

      if (this.getQueueLength() === 0) {
        break;
      }

      processed += this.processChunk(chunkSize, startMs, effectiveBudget);
    }

    if (this.getPendingCount() > 0 && this.active) {
      this.scheduleNextSlice();
    }
  }

  /**
   * Compact the O(1) cursor queue periodically to release references without O(n^2) shift().
   */
  private maybeCompactQueue(): void {
    if (this.queueHead === 0) {
      return;
    }
    if (this.queueHead >= this.queue.length) {
      this.queue.length = 0;
      this.queueInCode.length = 0;
      this.queueHead = 0;
    } else if (this.queueHead > 256 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueInCode = this.queueInCode.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  /**
   * Batched read-then-write chunk: reads `getComputedStyle` for all elements in the
   * chunk BEFORE mutating any DOM attributes to prevent style/layout thrashing.
   */
  private processChunk(
    chunkLimit: number,
    startMs?: number,
    budgetMs?: number,
  ): number {
    const config = this.config;
    const palette = this.palette;
    if (!config || !palette) {
      return 0;
    }

    const preserveMedia = config.preserveMedia;
    const contrastBoost = config.adaptiveContrastBoost;
    const writes: PendingWrite[] = [];
    let count = 0;

    // --- READ PHASE (no DOM mutations; O(1) cursor dequeue) ---
    while (count < chunkLimit && this.queueHead < this.queue.length) {
      if (
        startMs !== undefined &&
        budgetMs !== undefined &&
        count > 0 &&
        performance.now() - startMs >= budgetMs
      ) {
        break;
      }

      const idx = this.queueHead++;
      const el = this.queue[idx]!;
      const insideCodeBlock = this.queueInCode[idx]!;

      if (this.visited.has(el)) {
        continue;
      }
      this.visited.add(el);
      count++;
      this.totalProcessed++;

      if (!el.isConnected || this.shouldSkipElementStatic(el, preserveMedia)) {
        continue;
      }

      // Root html/body canvas is handled synchronously by Layer A CSS
      const tag = el.tagName.toUpperCase();
      if (tag === 'HTML' || tag === 'BODY') {
        this.resolvedBgCache.set(el, palette.colors.base.rgb);
        continue;
      }

      let style: CSSStyleDeclaration;
      try {
        style = this.win.getComputedStyle(el);
      } catch {
        continue;
      }

      if (style.display === 'none' || style.visibility === 'hidden') {
        continue;
      }

      const bg = parseCssColor(style.backgroundColor);
      const fg = parseCssColor(style.color);
      const border = detectVisibleBorderColor(style);
      const hasVisibleBorder = border !== null;
      const surfaceRole = resolveSurfaceRole(el, style, hasVisibleBorder);

      const bgImage = style.backgroundImage || '';
      const hasBgImageUrl = bgImage.includes('url(');

      const fontSize = parseFloat(style.fontSize || '16');
      const fontWeight = parseInt(style.fontWeight || '400', 10);
      const isLargeText =
        fontSize >= 24 ||
        (fontSize >= 18.66 && Number.isFinite(fontWeight) && fontWeight >= 700);

      const effectiveParentBgRgb = this.resolveEffectiveParentBg(el, palette);
      const result = classifyElementColors({
        bg,
        fg,
        border,
        hasVisibleBorder,
        effectiveParentBgRgb,
        palette,
        contrastBoost,
        surfaceRole,
        isSyntaxToken: this.isSyntaxCodeToken(tag, insideCodeBlock),
        hasBgImageUrl,
        isLargeText,
      });

      this.resolvedBgCache.set(el, result.resolvedSurfaceRgb);

      if (result.bgTier || result.tintHue || result.fgTier || result.borderTier) {
        writes.push({
          el,
          bgTier: result.bgTier,
          tintHue: result.tintHue,
          fgTier: result.fgTier,
          borderTier: result.borderTier,
        });
      }
    }

    this.maybeCompactQueue();

    // --- WRITE PHASE (batched attribute updates) ---
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i]!;
      let mutated = false;
      const alreadyTagged =
        w.el.hasAttribute(ATTR_BG) ||
        w.el.hasAttribute(ATTR_TINT) ||
        w.el.hasAttribute(ATTR_FG) ||
        w.el.hasAttribute(ATTR_BORDER);

      if (w.bgTier && w.el.getAttribute(ATTR_BG) !== w.bgTier) {
        w.el.setAttribute(ATTR_BG, w.bgTier);
        mutated = true;
      }
      if (w.tintHue && w.el.getAttribute(ATTR_TINT) !== w.tintHue) {
        w.el.setAttribute(ATTR_TINT, w.tintHue);
        mutated = true;
      }
      if (w.fgTier && w.el.getAttribute(ATTR_FG) !== w.fgTier) {
        w.el.setAttribute(ATTR_FG, w.fgTier);
        mutated = true;
      }
      if (w.borderTier && w.el.getAttribute(ATTR_BORDER) !== w.borderTier) {
        w.el.setAttribute(ATTR_BORDER, w.borderTier);
        mutated = true;
      }

      if (mutated && !alreadyTagged) {
        this.nodesStyled++;
      }
    }

    return count;
  }

  private attachObserver(): void {
    if (typeof MutationObserver === 'undefined') {
      return;
    }
    const target = this.doc.body ?? this.doc.documentElement;
    if (!target) {
      return;
    }
    if (this.observer) {
      if (this.observedBody === target && target.isConnected) {
        return;
      }
      this.observer.disconnect();
      this.observer = null;
    }
    this.observedBody = target;

    this.observer = new MutationObserver((records) => {
      if (!this.active) return;

      for (const rec of records) {
        const added = rec.addedNodes;
        for (let i = 0; i < added.length; i++) {
          const node = added[i];
          if (node && node.nodeType === 1) {
            this.pendingMutations.push(node as Element);
          }
        }
      }

      if (this.pendingMutations.length === 0) {
        return;
      }

      if (this.mutationDebounceTimer === null) {
        this.mutationDebounceTimer = setTimeout(() => {
          this.mutationDebounceTimer = null;
          if (!this.active) {
            this.pendingMutations = [];
            return;
          }
          const batch = this.pendingMutations;
          this.pendingMutations = [];
          for (let i = 0; i < batch.length; i++) {
            const el = batch[i];
            if (el && el.isConnected) {
              this.enqueueSubtree(el);
            }
          }
        }, MUTATION_DEBOUNCE_MS);
      }
    });

    // Watch childList ONLY (never attributes!) so our own `data-ctp-*` writes never re-trigger.
    this.observer.observe(target, { childList: true, subtree: true });
  }

  private disconnectObserver(): void {
    if (this.mutationDebounceTimer !== null) {
      clearTimeout(this.mutationDebounceTimer);
      this.mutationDebounceTimer = null;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    this.observedBody = null;
    this.pendingMutations = [];
  }
}
