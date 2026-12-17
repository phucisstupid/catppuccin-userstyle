/**
 * Pure DOM inspection, zero-allocation border detection, surface-role
 * classification, and harmonizer attribute utilities for `AdaptiveHarmonizer`.
 */

import {
  parseCssColor,
  type ParsedRgba,
  type SurfaceRole,
} from './adaptive-color';
import {
  ATTR_BG,
  ATTR_BORDER,
  ATTR_BORDER_EDGES,
  ATTR_FG,
  ATTR_TINT,
  MEDIA_SKIP_TAG_NAMES,
} from './adaptive-css';

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const VISIBILITY_ATTRIBUTES = [
  'class',
  'style',
  'hidden',
  'open',
  'aria-hidden',
];
export const HARMONIZER_ATTR_SELECTOR = `[${ATTR_BG}],[${ATTR_FG}],[${ATTR_BORDER}],[${ATTR_BORDER_EDGES}],[${ATTR_TINT}]`;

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

const MEDIA_SKIP_TAGS: ReadonlySet<string> = new Set(
  MEDIA_SKIP_TAG_NAMES.map((tag) => tag.toUpperCase()),
);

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

export interface DetectedBorders {
  readonly color: ParsedRgba;
  /**
   * Space-separated opaque edge tokens (`"t"`, `"r"`, `"b"`, `"l"`) when the
   * element mixes opaque border sides with visible-width transparent sides
   * (e.g. CSS triangle carets). `null` when all visible-width sides are opaque.
   */
  readonly opaqueEdgesOnly: string | null;
}

export interface OriginalColorSample {
  readonly bg: ParsedRgba | null;
  readonly fg: ParsedRgba | null;
  readonly detectedBorder: DetectedBorders | null;
  readonly surfaceRole: SurfaceRole;
  readonly hasBgImageUrl: boolean;
  readonly hasBgGradient: boolean;
  readonly isLargeText: boolean;
}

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
 * Inspect all four border sides individually without per-node temporary object
 * allocations:
 * - Single-sided dividers (`border-bottom: 1px solid #ddd`, other widths `0`) harmonize normally.
 * - CSS triangles/carets mixing opaque sides with non-zero transparent sides ONLY
 *   recolor the opaque edge(s) via `data-ctp-border-edges` without painting transparent edges.
 */
export function detectVisibleBorders(
  style: CSSStyleDeclaration,
): DetectedBorders | null {
  let firstOpaqueColor: ParsedRgba | null = null;
  let hasTransparentWidthEdge = false;
  let opaqueEdges = '';

  const inspectSide = (
    token: string,
    width: string | undefined,
    bStyle: string | undefined,
    colorRaw: string | undefined,
  ): void => {
    if (!isVisibleBorderEdge(width, bStyle)) {
      return;
    }
    const parsed = parseCssColor(colorRaw);
    if (parsed && parsed.a >= 0.08) {
      if (!firstOpaqueColor) {
        firstOpaqueColor = parsed;
      }
      opaqueEdges = opaqueEdges ? `${opaqueEdges} ${token}` : token;
    } else {
      hasTransparentWidthEdge = true;
    }
  };

  inspectSide('t', style.borderTopWidth, style.borderTopStyle, style.borderTopColor);
  inspectSide('r', style.borderRightWidth, style.borderRightStyle, style.borderRightColor);
  inspectSide('b', style.borderBottomWidth, style.borderBottomStyle, style.borderBottomColor);
  inspectSide('l', style.borderLeftWidth, style.borderLeftStyle, style.borderLeftColor);

  if (!firstOpaqueColor) {
    return null;
  }

  return {
    color: firstOpaqueColor,
    opaqueEdgesOnly: hasTransparentWidthEdge ? opaqueEdges : null,
  };
}

export function hasPreservedBackgroundImage(bgImage: string): {
  readonly hasUrl: boolean;
  readonly hasGradient: boolean;
} {
  if (!bgImage || bgImage === 'none') {
    return { hasUrl: false, hasGradient: false };
  }
  const lower = bgImage.toLowerCase();
  return {
    hasUrl: lower.includes('url(') || lower.includes('image-set('),
    hasGradient: lower.includes('gradient('),
  };
}

export function resolveSurfaceRole(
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

export function sampleElementColors(
  el: Element,
  style: CSSStyleDeclaration,
): OriginalColorSample {
  const bg = parseCssColor(style.backgroundColor);
  const fg = parseCssColor(style.color);
  const detectedBorder = detectVisibleBorders(style);
  const surfaceRole = resolveSurfaceRole(el, style, detectedBorder !== null);
  const bgMedia = hasPreservedBackgroundImage(style.backgroundImage || '');
  const fontSize = parseFloat(style.fontSize || '16');
  const fontWeight = parseInt(style.fontWeight || '400', 10);
  const isLargeText =
    fontSize >= 24 ||
    (fontSize >= 18.66 && Number.isFinite(fontWeight) && fontWeight >= 700);

  return {
    bg,
    fg,
    detectedBorder,
    surfaceRole,
    hasBgImageUrl: bgMedia.hasUrl,
    hasBgGradient: bgMedia.hasGradient,
    isLargeText,
  };
}

export function hasAnyHarmonizerAttr(el: Element): boolean {
  return (
    el.hasAttribute(ATTR_BG) ||
    el.hasAttribute(ATTR_TINT) ||
    el.hasAttribute(ATTR_FG) ||
    el.hasAttribute(ATTR_BORDER) ||
    el.hasAttribute(ATTR_BORDER_EDGES)
  );
}

export function clearHarmonizerAttrs(el: Element): void {
  el.removeAttribute(ATTR_BG);
  el.removeAttribute(ATTR_TINT);
  el.removeAttribute(ATTR_FG);
  el.removeAttribute(ATTR_BORDER);
  el.removeAttribute(ATTR_BORDER_EDGES);
}

export function syncHarmonizerAttr(
  el: Element,
  attr: string,
  value: string | null,
): void {
  if (value) {
    if (el.getAttribute(attr) !== value) {
      el.setAttribute(attr, value);
    }
  } else if (el.hasAttribute(attr)) {
    el.removeAttribute(attr);
  }
}

export function stripHarmonizerAttributes(root: Document | ShadowRoot): void {
  const tagged = root.querySelectorAll(HARMONIZER_ATTR_SELECTOR);
  for (let i = 0; i < tagged.length; i++) {
    const el = tagged[i];
    if (el) {
      clearHarmonizerAttrs(el);
    }
  }
}

export function shouldSkipElementStatic(
  el: Element,
  preserveMedia: boolean,
): boolean {
  if (el.namespaceURI === SVG_NS) {
    return true;
  }
  const tag = el.tagName.toUpperCase();
  if (ALWAYS_SKIP_TAGS.has(tag)) {
    return true;
  }
  if (preserveMedia && MEDIA_SKIP_TAGS.has(tag)) {
    return true;
  }
  return false;
}

export function getParentOrShadowHost(el: Element): Element | null {
  if (el.parentElement) {
    return el.parentElement;
  }
  const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
  if (root && 'host' in root) {
    const host = (root as ShadowRoot).host;
    return host && host !== el ? host : null;
  }
  return null;
}

export function pushChildElementsReversed(
  children: HTMLCollection,
  inCode: boolean,
  walkEls: Element[],
  walkInCode: boolean[],
): void {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child) {
      walkEls.push(child);
      walkInCode.push(inCode);
    }
  }
}
