/**
 * Curated Catppuccin site-adapter registry, fast URL/host matcher across all
 * 130 entries (128 compiled upstream bundles + 2 custom inline adapters), and
 * memoized CSS renderer for custom adapters.
 */

import { matchesSectionRules } from '../shared/style-template';
import type {
  AdapterRenderContext,
  SiteAdapter,
  SiteAdapterMetadata,
} from '../shared/types';
import { minifyCss } from './common';
import {
  ADAPTER_METADATA,
  getAdapterMetadataById,
  PRIMARY_SITE_COUNT,
} from './metadata';
import { discordAdapter } from './sites/discord';
import { gitlabAdapter } from './sites/gitlab';

export {
  ADAPTER_METADATA,
  getAdapterMetadataById,
  minifyCss,
  PRIMARY_SITE_COUNT,
};
export type { SiteAdapterMetadata };

/**
 * Custom inline site adapters for non-upstream sites (`discord`, `gitlab`).
 * Upstream styles (127 sites + 1 companion overlay) are lazy-loaded via
 * background `GET_STYLE_CSS` from compiled `styles/<id>.json` bundles.
 */
export const CUSTOM_ADAPTERS: readonly SiteAdapter[] = Object.freeze([
  discordAdapter,
  gitlabAdapter,
]);

/**
 * Backwards-compatible alias for inline custom adapters.
 */
export const ADAPTERS: readonly SiteAdapter[] = CUSTOM_ADAPTERS;

const CUSTOM_ADAPTER_BY_ID: ReadonlyMap<string, SiteAdapter> = new Map(
  CUSTOM_ADAPTERS.map((adapter) => [adapter.id, adapter]),
);

/**
 * Look up an inline custom site adapter (`discord`, `gitlab`) by id.
 */
export function getCustomAdapterById(id: string): SiteAdapter | undefined {
  return CUSTOM_ADAPTER_BY_ID.get(id);
}

/**
 * Look up an inline custom `SiteAdapter` by id.
 * For full 130-entry metadata lookup (upstream + custom), use `getAdapterMetadataById(id)`.
 */
export function getAdapterById(id: string): SiteAdapter | undefined {
  return CUSTOM_ADAPTER_BY_ID.get(id);
}

// ---------------------------------------------------------------------------
// Fast Pre-Indexed URL & Host Matcher (< 0.2 ms across all 130 entries)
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

interface IndexedEntry {
  readonly order: number;
  readonly meta: SiteAdapterMetadata;
}

const DOMAIN_INDEX = new Map<string, IndexedEntry[]>();
const URL_HOST_INDEX = new Map<string, IndexedEntry[]>();
const REGEXP_ENTRIES: IndexedEntry[] = [];

function pushToMapList(
  map: Map<string, IndexedEntry[]>,
  key: string,
  entry: IndexedEntry,
): void {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, [entry]);
    return;
  }
  if (!existing.includes(entry)) {
    existing.push(entry);
  }
}

function buildMatcherIndex(catalog: readonly SiteAdapterMetadata[]): void {
  DOMAIN_INDEX.clear();
  URL_HOST_INDEX.clear();
  REGEXP_ENTRIES.length = 0;

  for (let i = 0; i < catalog.length; i++) {
    const meta = catalog[i]!;
    const entry: IndexedEntry = { order: i, meta };
    const rules = meta.matchRules;

    if (!rules || rules.length === 0) {
      // Fallback to host list if an entry has no explicit matchRules
      for (const rawHost of meta.hosts) {
        const clean = rawHost.trim().toLowerCase().replace(/\.+$/, '');
        if (clean) {
          pushToMapList(DOMAIN_INDEX, clean, entry);
        }
      }
      continue;
    }

    let addedToRegexp = false;
    for (const rule of rules) {
      if (rule.type === 'domain') {
        const clean = rule.value.trim().toLowerCase().replace(/\.+$/, '');
        if (clean) {
          pushToMapList(DOMAIN_INDEX, clean, entry);
        }
      } else if (rule.type === 'url-prefix' || rule.type === 'url') {
        try {
          const host = new URL(rule.value).hostname
            .toLowerCase()
            .replace(/\.+$/, '');
          if (host) {
            pushToMapList(URL_HOST_INDEX, host, entry);
          } else if (!addedToRegexp) {
            REGEXP_ENTRIES.push(entry);
            addedToRegexp = true;
          }
        } catch {
          if (!addedToRegexp) {
            REGEXP_ENTRIES.push(entry);
            addedToRegexp = true;
          }
        }
      } else if (rule.type === 'regexp') {
        if (!addedToRegexp) {
          REGEXP_ENTRIES.push(entry);
          addedToRegexp = true;
        }
      }
    }
  }
}

buildMatcherIndex(ADAPTER_METADATA);

function parseHttpUrl(
  rawUrl: string,
): { readonly url: string; readonly hostname: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!hostname) {
      return null;
    }
    return { url: trimmed, hostname };
  } catch {
    return null;
  }
}

function buildDisabledSet(
  disabledAdapters?: readonly string[],
): ReadonlySet<string> | null {
  if (!disabledAdapters || disabledAdapters.length === 0) {
    return null;
  }
  const set = new Set<string>();
  for (const id of disabledAdapters) {
    const clean = id.trim().toLowerCase();
    if (clean) {
      set.add(clean);
    }
  }
  return set.size > 0 ? set : null;
}

/**
 * Match a full page URL against all 130 curated styles (128 upstream + 2 custom)
 * using accurate `@-moz-document` rule semantics (`domain`, `url-prefix`, `url`,
 * `regexp`) with O(1)/suffix pre-filtering so `document_start` stays `< 0.2 ms`.
 *
 * Overlay entries (`overlayOnly: true`, e.g. `seventv-twitch`) always land in
 * `overlays` and never hijack `primary`.
 */
export function findMatchingStylesForUrl(
  url: string,
  disabledAdapters?: readonly string[],
): MatchedStylesResult {
  const parsed = parseHttpUrl(url);
  if (!parsed) {
    return EMPTY_MATCH_RESULT;
  }

  const { url: targetUrl, hostname } = parsed;
  const disabled = buildDisabledSet(disabledAdapters);

  // Collect deduplicated candidate entries from O(1) indexes + small regexp bucket
  const candidates = new Set<IndexedEntry>();

  // 1. Exact & dot-boundary parent domain walk
  const exactDomain = DOMAIN_INDEX.get(hostname);
  if (exactDomain) {
    for (let i = 0; i < exactDomain.length; i++) {
      candidates.add(exactDomain[i]!);
    }
  }
  let dotIdx = hostname.indexOf('.');
  while (dotIdx !== -1) {
    const parent = hostname.slice(dotIdx + 1);
    const parentEntries = DOMAIN_INDEX.get(parent);
    if (parentEntries) {
      for (let i = 0; i < parentEntries.length; i++) {
        candidates.add(parentEntries[i]!);
      }
    }
    dotIdx = hostname.indexOf('.', dotIdx + 1);
  }

  // 2. Exact host lookup for `url-prefix` and `url` rules
  const urlHostEntries = URL_HOST_INDEX.get(hostname);
  if (urlHostEntries) {
    for (let i = 0; i < urlHostEntries.length; i++) {
      candidates.add(urlHostEntries[i]!);
    }
  }

  // 3. Regexp bucket (only ~11 entries out of 130)
  for (let i = 0; i < REGEXP_ENTRIES.length; i++) {
    candidates.add(REGEXP_ENTRIES[i]!);
  }

  if (candidates.size === 0) {
    return EMPTY_MATCH_RESULT;
  }

  const matched: IndexedEntry[] = [];
  for (const entry of candidates) {
    const meta = entry.meta;
    if (disabled?.has(meta.id.toLowerCase())) {
      continue;
    }
    const rules = meta.matchRules;
    if (rules && rules.length > 0) {
      if (matchesSectionRules(rules, targetUrl, hostname)) {
        matched.push(entry);
      }
    } else {
      matched.push(entry);
    }
  }

  if (matched.length === 0) {
    return EMPTY_MATCH_RESULT;
  }

  // Preserve deterministic catalog order
  if (matched.length > 1) {
    matched.sort((a, b) => a.order - b.order);
  }

  const primaries: SiteAdapterMetadata[] = [];
  const overlays: SiteAdapterMetadata[] = [];
  for (let i = 0; i < matched.length; i++) {
    const meta = matched[i]!.meta;
    if (meta.overlayOnly) {
      overlays.push(meta);
    } else {
      primaries.push(meta);
    }
  }

  const primary = primaries[0] ?? null;
  const all: SiteAdapterMetadata[] = [...primaries, ...overlays];
  const upstreamIds: string[] = [];
  for (let i = 0; i < all.length; i++) {
    const meta = all[i]!;
    if (meta.source === 'upstream') {
      upstreamIds.push(meta.id);
    }
  }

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
    return findMatchingStylesForUrl(trimmed, disabledAdapters).primary;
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

  const direct = findMatchingStylesForUrl(
    `${scheme}://${hostPart}/`,
    disabledAdapters,
  ).primary;
  if (direct) {
    return direct;
  }

  // Fallback to `www.<host>` for regex rules that require a subdomain (e.g. pinterest.com)
  if (!hostPart.startsWith('www.') && !port) {
    return findMatchingStylesForUrl(
      `${scheme}://www.${hostPart}/`,
      disabledAdapters,
    ).primary;
  }

  return null;
}

// ---------------------------------------------------------------------------
// Memoized Minified CSS Renderer (for Custom Inline Adapters)
// ---------------------------------------------------------------------------

const staticCssCache = new WeakMap<SiteAdapter, string>();
const dynamicCssCache = new WeakMap<SiteAdapter, Map<string, string>>();
const MAX_DYNAMIC_CACHE_ENTRIES = 32;

/**
 * Render and minify the CSS stylesheet for a custom inline `SiteAdapter`.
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
