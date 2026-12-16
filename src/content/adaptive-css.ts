/**
 * Layer A & Shadow DOM Adaptive Stylesheet Generators (zero `filter: invert()`).
 *
 * - Themes root canvas (`html, body`), typography, links, code blocks, blockquotes,
 *   tables, form controls, dialogs/menus, and CSP-safe attribute tiers.
 * - Preserves transparent border sides (e.g. CSS triangle carets) via
 *   `data-ctp-border-edges` per-side selectors so 3-side-transparent carets stay sharp.
 * - Provides lightweight `buildAdaptiveShadowCss()` for open Shadow DOM roots
 *   (inherits `--ctp-*` custom properties natively across shadow boundaries).
 */

import type { EffectiveSiteConfig } from '../shared/types';
import { DARK_TINT_ALPHA, TINT_HUES } from './adaptive-color';

export const ATTR_BG = 'data-ctp-bg';
export const ATTR_FG = 'data-ctp-fg';
export const ATTR_BORDER = 'data-ctp-border';
export const ATTR_BORDER_EDGES = 'data-ctp-border-edges';
export const ATTR_TINT = 'data-ctp-tint';

export const MEDIA_SKIP_TAG_NAMES = [
  'img',
  'picture',
  'video',
  'canvas',
  'iframe',
  'embed',
  'object',
  'svg',
  'audio',
  'map',
  'portal',
] as const;

export const MEDIA_GUARD_SELECTOR = MEDIA_SKIP_TAG_NAMES.map(
  (tag) => `:not(${tag})`,
).join('');

const BORDER_TIER_VARS: ReadonlyArray<readonly [string, string]> = [
  ['subtle', 'var(--ctp-border)'],
  ['strong', 'var(--ctp-border-strong)'],
  ['accent', 'var(--ctp-accent)'],
];

const BORDER_EDGE_PROPS: ReadonlyArray<readonly [string, string]> = [
  ['t', 'border-top-color'],
  ['r', 'border-right-color'],
  ['b', 'border-bottom-color'],
  ['l', 'border-left-color'],
];

function buildTierRules(
  prefix: string,
  mediaGuard: string,
  mutedColor: string,
): string[] {
  const rules: string[] = [
    // Surface Tiers
    `${prefix}[${ATTR_BG}="crust"]${mediaGuard}{background-color:var(--ctp-bg-crust) !important;}`,
    `${prefix}[${ATTR_BG}="mantle"]${mediaGuard}{background-color:var(--ctp-bg-mantle) !important;}`,
    `${prefix}[${ATTR_BG}="base"]${mediaGuard}{background-color:var(--ctp-bg) !important;}`,
    `${prefix}[${ATTR_BG}="surface0"]${mediaGuard}{background-color:var(--ctp-surface-0) !important;}`,
    `${prefix}[${ATTR_BG}="surface1"]${mediaGuard}{background-color:var(--ctp-surface-1) !important;}`,
    `${prefix}[${ATTR_BG}="surface2"]${mediaGuard}{background-color:var(--ctp-surface-2) !important;}`,

    // Dark-Mode Tinted Surfaces (rescues blinding light-pastel callouts/alerts)
    ...TINT_HUES.map(
      (hue) =>
        `${prefix}[${ATTR_TINT}="${hue}"]${mediaGuard}{background-color:rgba(var(--ctp-${hue}-rgb),${DARK_TINT_ALPHA}) !important;border-color:rgba(var(--ctp-${hue}-rgb),0.35) !important;color:var(--ctp-text-primary);}`,
    ),

    // Foreground Tiers (WCAG AA enforced)
    `${prefix}[${ATTR_FG}="text"]${mediaGuard}{color:var(--ctp-text-primary) !important;}`,
    `${prefix}[${ATTR_FG}="subtext"]${mediaGuard}{color:var(--ctp-text-secondary) !important;}`,
    `${prefix}[${ATTR_FG}="muted"]${mediaGuard}{color:${mutedColor} !important;}`,
    `${prefix}[${ATTR_FG}="accent"]${mediaGuard}{color:var(--ctp-accent) !important;}`,
    `${prefix}[${ATTR_FG}="accent-fg"]${mediaGuard}{color:var(--ctp-accent-fg) !important;}`,
    `${prefix}[${ATTR_FG}="crust"]${mediaGuard}{color:var(--ctp-crust) !important;}`,
    `${prefix}[${ATTR_FG}="base"]${mediaGuard}{color:var(--ctp-base) !important;}`,
    `${prefix}[${ATTR_FG}="red"]${mediaGuard}{color:var(--ctp-red) !important;}`,
    `${prefix}[${ATTR_FG}="peach"]${mediaGuard}{color:var(--ctp-peach) !important;}`,
    `${prefix}[${ATTR_FG}="yellow"]${mediaGuard}{color:var(--ctp-yellow) !important;}`,
    `${prefix}[${ATTR_FG}="green"]${mediaGuard}{color:var(--ctp-green) !important;}`,
    `${prefix}[${ATTR_FG}="teal"]${mediaGuard}{color:var(--ctp-teal) !important;}`,
    `${prefix}[${ATTR_FG}="blue"]${mediaGuard}{color:var(--ctp-blue) !important;}`,
    `${prefix}[${ATTR_FG}="mauve"]${mediaGuard}{color:var(--ctp-mauve) !important;}`,
  ];

  // Border Tiers — preserve transparent border sides (e.g. CSS triangle carets)
  for (const [tier, colorVar] of BORDER_TIER_VARS) {
    rules.push(
      `${prefix}[${ATTR_BORDER}="${tier}"]:not([${ATTR_BORDER_EDGES}])${mediaGuard}{border-color:${colorVar} !important;}`,
    );
    for (const [edge, prop] of BORDER_EDGE_PROPS) {
      rules.push(
        `${prefix}[${ATTR_BORDER}="${tier}"][${ATTR_BORDER_EDGES}~="${edge}"]${mediaGuard}{${prop}:${colorVar} !important;}`,
      );
    }
  }

  return rules;
}

/**
 * Generate the Layer A adaptive stylesheet injected at `document_start`.
 * Strictly avoids `filter: invert()`, avoids flat landmark box-slapping, and
 * never blanket-styles media/SVG elements.
 */
export function buildAdaptiveCss(config: EffectiveSiteConfig): string {
  const scope = 'html[data-ctp-engine="adaptive"]';
  const visitedColor =
    config.accent === 'mauve' ? 'var(--ctp-lavender)' : 'var(--ctp-mauve)';
  const mediaGuard = config.preserveMedia ? MEDIA_GUARD_SELECTOR : '';
  const mutedColor = config.adaptiveContrastBoost
    ? 'var(--ctp-text-secondary)'
    : 'var(--ctp-text-muted)';

  const rules: string[] = [
    // Root canvas — instant zero-FOUC backdrop
    `${scope},${scope} body{background-color:var(--ctp-bg) !important;color:var(--ctp-text-primary);}`,

    // Typography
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

    ...buildTierRules(`${scope} `, mediaGuard, mutedColor),
  ];

  return rules.join('\n');
}

/**
 * Compact stylesheet injected into open Shadow DOM roots when harmonized by Layer B.
 * Inherits `--ctp-*` custom properties naturally from `:root` across the shadow boundary.
 */
export function buildAdaptiveShadowCss(config: EffectiveSiteConfig): string {
  const mediaGuard = config.preserveMedia ? MEDIA_GUARD_SELECTOR : '';
  const mutedColor = config.adaptiveContrastBoost
    ? 'var(--ctp-text-secondary)'
    : 'var(--ctp-text-muted)';

  const rules: string[] = [
    `:where(a:any-link){color:var(--ctp-link);}`,
    `:where(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="image"]),textarea,select,button){background-color:var(--ctp-surface-0);color:var(--ctp-text-primary);border-color:var(--ctp-border-strong);}`,
    ...buildTierRules('', mediaGuard, mutedColor),
  ];

  return rules.join('\n');
}
