/**
 * Full curated Catppuccin site-adapter registry, backwards-compatible URL/host
 * matcher across all 130 entries (128 upstream + 2 custom), and memoized CSS
 * renderer for custom adapter sources (`discord`, `gitlab`).
 *
 * NOTE: Runtime content scripts should import from `./matcher` directly so they
 * do not bundle full catalog descriptions or inline custom CSS.
 */

import type {
  AdapterRenderContext,
  SiteAdapter,
  SiteAdapterMetadata,
} from '../shared/types';
import { minifyCss } from './common';
import {
  findMatchingStyleIdsForUrl,
  hasCuratedMatchForUrl,
  type MatchedStyleIdsResult,
} from './matcher';
import {
  ADAPTER_METADATA,
  getAdapterMetadataById,
  PRIMARY_SITE_COUNT,
} from './metadata';
import { discordAdapter } from './sites/discord';
import { gitlabAdapter } from './sites/gitlab';

export {
  ADAPTER_METADATA,
  findMatchingStyleIdsForUrl,
  getAdapterMetadataById,
  hasCuratedMatchForUrl,
  minifyCss,
  PRIMARY_SITE_COUNT,
};
export type { MatchedStyleIdsResult, SiteAdapterMetadata };

/**
 * Custom site-adapter source definitions for non-upstream sites (`discord`,
 * `gitlab`), compiled offline into lazy `generated/styles/{discord,gitlab}.json`
 * bundles and retained here for compiler/test verification.
 */
export const CUSTOM_ADAPTERS: readonly SiteAdapter[] = Object.freeze([
  discordAdapter,
  gitlabAdapter,
]);

/**
 * Backwards-compatible alias for custom adapters.
 */
export const ADAPTERS: readonly SiteAdapter[] = CUSTOM_ADAPTERS;

const CUSTOM_ADAPTER_BY_ID: ReadonlyMap<string, SiteAdapter> = new Map(
  CUSTOM_ADAPTERS.map((adapter) => [adapter.id, adapter]),
);

/**
 * Look up a custom site adapter (`discord`, `gitlab`) by id.
 */
export function getCustomAdapterById(id: string): SiteAdapter | undefined {
  return CUSTOM_ADAPTER_BY_ID.get(id);
}

/**
 * Look up a custom `SiteAdapter` by id.
 * For full 130-entry metadata lookup (upstream + custom), use `getAdapterMetadataById(id)`.
 */
export function getAdapterById(id: string): SiteAdapter | undefined {
  return CUSTOM_ADAPTER_BY_ID.get(id);
}

// ---------------------------------------------------------------------------
// Backwards-Compatible Hydrated URL & Host Matcher (Lazy-Indexed via ./matcher)
// ---------------------------------------------------------------------------

export interface MatchedStylesResult {
  readonly primary: SiteAdapterMetadata | null;
  readonly overlays: readonly SiteAdapterMetadata[];
  readonly all: readonly SiteAdapterMetadata[];
  readonly upstreamIds: readonly string[];
  readonly customAdapter: SiteAdapter | null;
}

const EMPTY_MATCH_RESULT: MatchedStylesResult = Object.freeze({
  primary: null,
  overlays: Object.freeze([]),
  all: Object.freeze([]),
  upstreamIds: Object.freeze([]),
  customAdapter: null,
});

/**
 * Match a full page URL against all 130 curated styles (128 upstream + 2 custom)
 * using lazily-built O(1)/suffix indexes via `findMatchingStyleIdsForUrl()`.
 *
 * Overlay entries (`overlayOnly: true`, e.g. `seventv-twitch`) always land in
 * `overlays` and never hijack `primary`.
 */
export function findMatchingStylesForUrl(
  url: string,
  disabledAdapters?: readonly string[],
): MatchedStylesResult {
  const ids = findMatchingStyleIdsForUrl(url, disabledAdapters);
  if (ids.styleIds.length === 0) {
    return EMPTY_MATCH_RESULT;
  }

  const all: SiteAdapterMetadata[] = [];
  const overlays: SiteAdapterMetadata[] = [];
  const upstreamIds: string[] = [];

  for (let i = 0; i < ids.styleIds.length; i++) {
    const meta = getAdapterMetadataById(ids.styleIds[i]!);
    if (!meta) {
      continue;
    }
    all.push(meta);
    if (meta.overlayOnly) {
      overlays.push(meta);
    }
    if (meta.source === 'upstream') {
      upstreamIds.push(meta.id);
    }
  }

  const primary = ids.primaryId
    ? (getAdapterMetadataById(ids.primaryId) ?? null)
    : null;

  const customAdapter =
    primary?.source === 'custom'
      ? (CUSTOM_ADAPTER_BY_ID.get(primary.id) ?? null)
      : null;

  return {
    primary,
    overlays,
    all,
    upstreamIds,
    customAdapter,
  };
}

/**
 * Resolve the primary matching curated style metadata for a hostname or URL.
 * Rejects non-HTTP(S) schemes and invalid ports.
 */
export function findAdapterForHost(
  hostname: string,
  disabledAdapters?: readonly string[],
): SiteAdapterMetadata | null {
  const trimmed = hostname.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.includes('://')) {
    const id = findMatchingStyleIdsForUrl(trimmed, disabledAdapters).primaryId;
    return id ? (getAdapterMetadataById(id) ?? null) : null;
  }

  // Strip accidental path/query/fragment and reject opaque non-web schemes (e.g. about:blank, mailto:...)
  const hostPart = (trimmed.toLowerCase().split(/[/?#]/, 1)[0] ?? '').replace(
    /\.+$/,
    '',
  );
  if (!hostPart) {
    return null;
  }

  const colonIdx = hostPart.indexOf(':');
  let port = '';
  if (colonIdx !== -1 && !hostPart.startsWith('[')) {
    port = hostPart.slice(colonIdx + 1);
    if (!/^\d+$/.test(port)) {
      return null;
    }
  }

  const scheme =
    port === '8384' || port === '9090' || hostPart.startsWith('localhost')
      ? 'http'
      : 'https';

  const directId = findMatchingStyleIdsForUrl(
    `${scheme}://${hostPart}/`,
    disabledAdapters,
  ).primaryId;
  if (directId) {
    return getAdapterMetadataById(directId) ?? null;
  }

  // Fallback to `www.<host>` for regex rules that require a subdomain (e.g. pinterest.com)
  if (!hostPart.startsWith('www.') && !port) {
    const wwwId = findMatchingStyleIdsForUrl(
      `${scheme}://www.${hostPart}/`,
      disabledAdapters,
    ).primaryId;
    if (wwwId) {
      return getAdapterMetadataById(wwwId) ?? null;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Memoized Minified CSS Renderer (for Custom Adapter Definitions)
// ---------------------------------------------------------------------------

const staticCssCache = new WeakMap<SiteAdapter, string>();
const dynamicCssCache = new WeakMap<SiteAdapter, Map<string, string>>();
const MAX_DYNAMIC_CACHE_ENTRIES = 32;

/**
 * Render and minify the CSS stylesheet for a custom `SiteAdapter`.
 */
export function renderAdapterCss(
  adapter: SiteAdapter,
  ctx: AdapterRenderContext,
): string {
  if (typeof adapter.css === 'string') {
    const cached = staticCssCache.get(adapter);
    if (cached !== undefined) {
      return cached;
    }
    const minified = minifyCss(adapter.css);
    staticCssCache.set(adapter, minified);
    return minified;
  }

  let cache = dynamicCssCache.get(adapter);
  if (!cache) {
    cache = new Map<string, string>();
    dynamicCssCache.set(adapter, cache);
  }

  const key = `${ctx.flavor}|${ctx.accent}|${ctx.isDark ? 1 : 0}|${ctx.oledCrust ? 1 : 0}|${ctx.hostname}`;
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const minified = minifyCss(adapter.css(ctx));
  if (cache.size >= MAX_DYNAMIC_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, minified);
  return minified;
}
