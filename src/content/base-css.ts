/**
 * Foundational Catppuccin CSS helpers for active themed pages.
 *
 * - Upstream curated styles (`catppuccin/userstyles` `std/v1.less` `#lib.defaults()`)
 *   emit `::selection`, `::placeholder`, and `color-scheme` rules — NOT scrollbars.
 *   Use `buildInstantBackdropCss` (zero-FOUC root paint) + `composeCuratedThemeCss`
 *   (or `composeUpstreamThemeCss` for pure upstream + optional user `customCss`).
 * - Adaptive Universal Engine uses `composeThemeCss` (palette tokens + optional
 *   theme-only scrollbars/selection + engine CSS + user `customCss`).
 */

import { generatePaletteCss, getFlavorPalette } from '../shared/palette';
import type { EffectiveSiteConfig } from '../shared/types';

export interface BaseCssOptions {
  /**
   * Include the site's `customCss` inside `buildBaseCss`.
   * Defaults to `true` for standalone usage; `composeThemeCss` sets this to `false`
   * so user `customCss` always comes AFTER curated/adaptive engine rules.
   */
  readonly includeCustomCss?: boolean;
}

/**
 * Strictly theme-only scrollbar colors (zero layout geometry changes!):
 * - `:where(:root){scrollbar-color:...}` themes the root viewport scrollbar
 *   in both Chrome 121+ and Firefox 121+ without altering layout width.
 * - Under `@supports selector(::-webkit-scrollbar)` (Chromium/Safari),
 *   `:where(body){scrollbar-color:auto;}` resets inherited `scrollbar-color`
 *   on descendants so nested carousels/rails hiding scrollbars via
 *   `::-webkit-scrollbar{display:none|width:0}` stay 100% hidden.
 * - Color-only `::-webkit-scrollbar-*` rules re-theme custom scrollbars
 *   with zero `width`/`height`/`border` geometry overrides.
 */
const CUSTOM_SCROLLBARS_CSS =
  ':where(:root){scrollbar-color:var(--ctp-surface-1) var(--ctp-bg-mantle);}' +
  '@supports selector(::-webkit-scrollbar){:where(body){scrollbar-color:auto;}}' +
  '::-webkit-scrollbar-track{background-color:var(--ctp-bg-mantle);}' +
  '::-webkit-scrollbar-thumb{background-color:var(--ctp-surface-1);}' +
  '::-webkit-scrollbar-thumb:hover{background-color:var(--ctp-surface-2);}' +
  '::-webkit-scrollbar-thumb:active{background-color:var(--ctp-overlay0);}' +
  '::-webkit-scrollbar-corner{background-color:var(--ctp-bg-mantle);}';

const CUSTOM_SELECTION_CSS =
  '::selection{background-color:var(--ctp-selection-bg);color:var(--ctp-selection-fg);}' +
  '::-moz-selection{background-color:var(--ctp-selection-bg);color:var(--ctp-selection-fg);}';

let cachedEncoder: TextEncoder | null = null;

/**
 * Compute exact UTF-8 byte length of a CSS payload.
 */
export function getCssByteSize(css: string): number {
  if (!css) {
    return 0;
  }
  if (typeof TextEncoder !== 'undefined') {
    if (!cachedEncoder) {
      cachedEncoder = new TextEncoder();
    }
    return cachedEncoder.encode(css).byteLength;
  }
  return css.length;
}

/**
 * Lightweight whitespace/comment compaction for static stylesheet strings.
 */
export function compactCss(css: string): string {
  if (!css) {
    return '';
  }
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*\n\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
}

/**
 * Minimal zero-FOUC root backdrop stamped synchronously at `document_start`
 * on cold cache while a compiled upstream style bundle is fetched from `background.js`.
 * Smoothly shields `body` via `data-ctp-pending="1"` (capped by a strict 150ms failsafe).
 */
export function buildInstantBackdropCss(
  config: Pick<EffectiveSiteConfig, 'flavor' | 'oledCrust' | 'isDark'>,
): string {
  const palette = getFlavorPalette(config.flavor, config.oledCrust);
  const bg = palette.colors.base.hex;
  const scheme = palette.dark ? 'dark' : 'light';
  return (
    `html,body{background-color:${bg}!important;color-scheme:${scheme}!important;}` +
    `html[data-ctp-pending="1"] body{opacity:0!important;}`
  );
}

/**
 * Emit the memoized Catppuccin token block (`:root, :host`) for the active flavor & accent.
 */
export function buildPaletteTokensCss(
  config: Pick<EffectiveSiteConfig, 'flavor' | 'accent' | 'oledCrust'>,
): string {
  return generatePaletteCss({
    flavor: config.flavor,
    accent: config.accent,
    oledCrust: config.oledCrust,
    selector: ':root, :host',
    includeColorScheme: true,
  });
}

/**
 * Optional Catppuccin custom scrollbar rules.
 */
export function buildScrollbarsCss(): string {
  return CUSTOM_SCROLLBARS_CSS;
}

/**
 * Optional Catppuccin text selection rules.
 */
export function buildSelectionCss(): string {
  return CUSTOM_SELECTION_CSS;
}

/**
 * Normalize optional user custom CSS so empty/whitespace rules add zero overhead.
 */
export function buildUserCustomCss(customCss: string | undefined): string {
  if (!customCss) {
    return '';
  }
  const trimmed = customCss.trim();
  return trimmed.length > 0 ? trimmed : '';
}

/**
 * Build the base Catppuccin CSS layer (tokens + optional scrollbars/selection + optional user CSS).
 */
export function buildBaseCss(
  config: EffectiveSiteConfig,
  options: BaseCssOptions = {},
): string {
  const parts: string[] = [buildPaletteTokensCss(config)];

  if (config.customScrollbars) {
    parts.push(CUSTOM_SCROLLBARS_CSS);
  }

  if (config.customSelection) {
    parts.push(CUSTOM_SELECTION_CSS);
  }

  if (options.includeCustomCss ?? true) {
    const userCss = buildUserCustomCss(config.customCss);
    if (userCss) {
      parts.push(userCss);
    }
  }

  return parts.join('\n');
}

/**
 * Compose the ordered stylesheet for custom inline adapters & Adaptive Engine:
 *   1. Palette tokens + optional scrollbars & selection
 *   2. Active engine CSS (custom adapter OR adaptive Layer A)
 *   3. Per-site user `customCss` (highest cascade priority)
 */
export function composeThemeCss(
  config: EffectiveSiteConfig,
  engineCss: string,
): string {
  const parts: string[] = [
    buildBaseCss(config, { includeCustomCss: false }),
  ];

  const trimmedEngine = engineCss.trim();
  if (trimmedEngine) {
    parts.push(trimmedEngine);
  }

  const userCss = buildUserCustomCss(config.customCss);
  if (userCss) {
    parts.push(userCss);
  }

  return parts.join('\n');
}

/**
 * Compose a pure upstream `catppuccin/userstyles` stylesheet without injecting
 * competing base selection/scrollbar/border overrides. Only appends optional
 * per-site user `customCss` at the end of the cascade.
 */
export function composeUpstreamThemeCss(
  upstreamCss: string,
  customCss?: string,
): string {
  const len = upstreamCss.length;
  const trimmedUpstream =
    len === 0
      ? ''
      : upstreamCss.charCodeAt(0) > 32 && upstreamCss.charCodeAt(len - 1) > 32
        ? upstreamCss
        : upstreamCss.trim();
  const userCss = buildUserCustomCss(customCss);

  if (!trimmedUpstream) {
    return userCss;
  }
  if (!userCss) {
    return trimmedUpstream;
  }
  return `${trimmedUpstream}\n${userCss}`;
}
