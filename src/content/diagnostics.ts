/**
 * Frame detection, engine resolution, and page diagnostics helpers for
 * `ContentThemeController` (`src/content/index.ts`).
 */

import {
  hasCuratedMatchForUrl,
  type MatchedStyleIdsResult,
} from '../adapters/matcher';
import { createDefaultSettings } from '../shared/defaults';
import {
  normalizeHostname,
  resolveEffectiveConfig,
} from '../shared/storage-light';
import type {
  ActiveEngine,
  EffectiveSiteConfig,
  ExtensionSettings,
  PageDiagnostics,
} from '../shared/types';
import type { FileIconsRuntimeBridge } from './file-icons-bridge';
import { ROOT_ATTR_DISABLED } from './injector';

export interface EngineResolution {
  readonly activeEngine: ActiveEngine;
  readonly adapterId: string | null;
}

/**
 * Safely detect whether the current window is the top-level browsing context.
 */
export function isTopFrame(win?: Window): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) {
    return true;
  }
  try {
    return target === target.top;
  } catch {
    return false;
  }
}

/**
 * Fast pre-bootstrap guard for `all_frames: true` content scripts.
 * Top frames always bootstrap; subframes bail out in ~0.001ms with 0 IPC/storage/observers
 * unless their URL matches at least one curated style.
 */
export function shouldBootstrapFrame(
  url: string,
  topFrame: boolean,
  hasCuratedMatchFn: (url: string) => boolean = hasCuratedMatchForUrl,
): boolean {
  if (topFrame) {
    return true;
  }
  return url ? hasCuratedMatchFn(url) : false;
}

/**
 * Pure resolution from effective site config + optional curated match to active engine.
 */
export function resolveActiveEngine(
  config: EffectiveSiteConfig,
  matched: MatchedStyleIdsResult | { readonly id: string } | null,
  allowAdaptive = true,
): EngineResolution {
  let resolvedPrimaryId: string | null = null;
  let hasCuratedMatch = false;

  if (matched !== null) {
    if ('styleIds' in matched) {
      hasCuratedMatch = matched.primaryId !== null && matched.styleIds.length > 0;
      resolvedPrimaryId = hasCuratedMatch ? matched.primaryId : null;
    } else {
      hasCuratedMatch = true;
      resolvedPrimaryId = matched.id;
    }
  }

  if (!config.enabled) {
    return { activeEngine: 'off', adapterId: null };
  }

  switch (config.mode) {
    case 'off':
      return { activeEngine: 'off', adapterId: null };
    case 'curated':
      return hasCuratedMatch
        ? { activeEngine: 'curated', adapterId: resolvedPrimaryId }
        : { activeEngine: 'off', adapterId: null };
    case 'adaptive':
      return allowAdaptive
        ? { activeEngine: 'adaptive', adapterId: null }
        : { activeEngine: 'off', adapterId: null };
    case 'auto':
    default:
      if (hasCuratedMatch) {
        return { activeEngine: 'curated', adapterId: resolvedPrimaryId };
      }
      if (config.adaptiveFallback && allowAdaptive) {
        return { activeEngine: 'adaptive', adapterId: null };
      }
      return { activeEngine: 'off', adapterId: null };
  }
}

export function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function roundMs(delta: number): number {
  if (!Number.isFinite(delta) || delta < 0) {
    return 0;
  }
  return Math.round(delta * 100) / 100;
}

export function buildEmptyOffDiagnostics(hostname: string): PageDiagnostics {
  return {
    hostname,
    enabled: false,
    activeEngine: 'off',
    adapterId: null,
    adapterName: null,
    matchedStyleIds: [],
    flavor: 'mocha',
    accent: 'mauve',
    injectionMs: 0,
    styleBytes: 0,
    adaptiveNodesStyled: 0,
    fileIconsCount: 0,
    fileIconsProvider: null,
  };
}

export function createNonThemeableDocumentDiagnostics(
  hostname: string,
): PageDiagnostics {
  return {
    ...buildEmptyOffDiagnostics(normalizeHostname(hostname)),
    nonThemeableDocument: true,
  };
}

export function buildPageDiagnostics(params: {
  readonly hostname: string;
  readonly currentConfig: EffectiveSiteConfig | null;
  readonly currentSettings: ExtensionSettings | null;
  readonly prefersDark: boolean;
  readonly activeEngine: ActiveEngine;
  readonly activeAdapterId: string | null;
  readonly matchedStyleIds: readonly string[];
  readonly lastInjectionMs: number;
  readonly styleBytes: number;
  readonly adaptiveNodesStyled: number;
  readonly fileIconsBridge: FileIconsRuntimeBridge | null;
}): PageDiagnostics {
  const config =
    params.currentConfig ??
    resolveEffectiveConfig(
      params.currentSettings ?? createDefaultSettings(),
      params.hostname,
      params.prefersDark,
    );

  return {
    hostname: params.hostname,
    enabled: params.activeEngine !== 'off',
    activeEngine: params.activeEngine,
    adapterId: params.activeAdapterId,
    adapterName: null,
    matchedStyleIds: [...params.matchedStyleIds],
    flavor: config.flavor,
    accent: config.accent,
    injectionMs: params.lastInjectionMs,
    styleBytes: params.activeEngine === 'off' ? 0 : params.styleBytes,
    adaptiveNodesStyled:
      params.activeEngine === 'adaptive' ? params.adaptiveNodesStyled : 0,
    fileIconsCount: params.fileIconsBridge
      ? params.fileIconsBridge.getStyledCount()
      : 0,
    fileIconsProvider: params.fileIconsBridge
      ? params.fileIconsBridge.getActiveProvider()
      : null,
  };
}

export function resolveControllerUrl(
  win: Window,
  explicitUrl?: string,
  explicitHostname?: string,
): string {
  if (explicitUrl) {
    return explicitUrl;
  }
  const href = win.location?.href;
  if (
    typeof href === 'string' &&
    (href.startsWith('http://') || href.startsWith('https://'))
  ) {
    return href;
  }
  return explicitHostname ? `https://${explicitHostname}/` : '';
}

export function resolveControllerHostname(
  win: Window,
  url: string,
  explicitHostname?: string,
): string {
  if (explicitHostname) {
    return explicitHostname;
  }
  const fromUrl = url ? normalizeHostname(url) : '';
  if (fromUrl) {
    return fromUrl;
  }
  const rawHost =
    typeof win.location?.hostname === 'string' ? win.location.hostname : '';
  return normalizeHostname(rawHost);
}

const NON_THEMEABLE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/xml',
  'text/xml',
  'application/rss+xml',
  'application/atom+xml',
]);

const pendingPrepaintDisarmDocs = new WeakSet<Document>();

function isXmlDocumentInstance(doc: Document): boolean {
  if (typeof XMLDocument !== 'undefined' && doc instanceof XMLDocument) {
    return true;
  }
  const viewXmlDoc = (
    doc.defaultView as { XMLDocument?: typeof XMLDocument } | null
  )?.XMLDocument;
  return typeof viewXmlDoc === 'function' && doc instanceof viewXmlDoc;
}

function applyDisabledAttrIfHtmlWrapperRoot(doc: Document): boolean {
  const root = doc.documentElement;
  if (
    !root ||
    root.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
    root.localName !== 'html'
  ) {
    return false;
  }
  if (root.getAttribute(ROOT_ATTR_DISABLED) !== '1') {
    root.setAttribute(ROOT_ATTR_DISABLED, '1');
  }
  return true;
}

/**
 * Guard against non-HTML HTTP(S) documents (XML/RSS/Atom feeds, standalone SVGs,
 * media viewer documents, PDFs) so we never mutate non-HTML roots or falsely
 * trigger CSP fallback CSS injection. Preserves `text/html`, `application/xhtml+xml`,
 * `text/plain`, and HTML-wrapped `application/json`.
 */
export function isHtmlThemeableDocument(doc: Document): boolean {
  const ct =
    typeof doc.contentType === 'string' ? doc.contentType.toLowerCase() : '';
  if (isXmlDocumentInstance(doc) && ct !== 'application/xhtml+xml') {
    return false;
  }
  if (
    ct &&
    (ct.startsWith('image/') ||
      ct.startsWith('video/') ||
      ct.startsWith('audio/') ||
      NON_THEMEABLE_CONTENT_TYPES.has(ct) ||
      (ct.endsWith('+xml') && ct !== 'application/xhtml+xml'))
  ) {
    return false;
  }
  const ns = doc.documentElement?.namespaceURI;
  if (
    typeof ns === 'string' &&
    ns.length > 0 &&
    ns !== 'http://www.w3.org/1999/xhtml'
  ) {
    return false;
  }
  return true;
}

/**
 * Disarm native `prepaint/*.css` on browser-synthesized HTML wrapper documents
 * for standalone media/PDF viewers (`image/*`, `video/*`, `audio/*`,
 * `application/pdf`) while leaving XML/RSS/Atom/SVG roots 100% unmutated.
 *
 * When invoked at early `document_start` before a synthetic media/PDF wrapper
 * constructs `<html>`, registers a one-shot `DOMContentLoaded` retry to disarm
 * once the root mounts.
 */
export function disarmPrepaintIfNonThemeableHtmlWrapper(
  doc: Document,
): boolean {
  if (isHtmlThemeableDocument(doc) || isXmlDocumentInstance(doc)) {
    return false;
  }
  const ct =
    typeof doc.contentType === 'string' ? doc.contentType.toLowerCase() : '';
  if (ct === 'application/xml' || ct === 'text/xml' || ct.endsWith('+xml')) {
    return false;
  }
  if (!doc.documentElement) {
    if (
      !pendingPrepaintDisarmDocs.has(doc) &&
      typeof doc.addEventListener === 'function'
    ) {
      pendingPrepaintDisarmDocs.add(doc);
      doc.addEventListener(
        'DOMContentLoaded',
        () => {
          pendingPrepaintDisarmDocs.delete(doc);
          if (!isHtmlThemeableDocument(doc) && !isXmlDocumentInstance(doc)) {
            applyDisabledAttrIfHtmlWrapperRoot(doc);
          }
        },
        { once: true },
      );
    }
    return false;
  }
  return applyDisabledAttrIfHtmlWrapperRoot(doc);
}

export function isThemeableBrowserDocument(
  doc?: Document,
  loc?: Location,
): boolean {
  const targetDoc =
    doc ?? (typeof document !== 'undefined' ? document : undefined);
  const targetLoc =
    loc ?? (typeof location !== 'undefined' ? location : undefined);
  if (typeof window === 'undefined' || !targetDoc || !targetLoc) {
    return false;
  }
  if (targetLoc.protocol !== 'http:' && targetLoc.protocol !== 'https:') {
    return false;
  }
  return isHtmlThemeableDocument(targetDoc);
}
