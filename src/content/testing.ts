/**
 * Test-Only Content Engine Barrel & In-Memory Warm-Cache Transport.
 *
 * Keeps `src/content/index.ts` and `src/content/fast-cache.ts` free of
 * test-only re-exports and non-extension in-memory LRU fallback code so
 * production `content.js` ships strictly runtime code.
 */

import { normalizeHostname } from '../shared/storage-light';
import {
  WARM_CACHE_MAX_ENTRIES,
  WARM_CACHE_PREFIX,
} from '../shared/warm-cache-utils';
import type { AdaptiveHarmonizerHandle } from './adaptive-bridge';
import {
  computeUrlBucket,
  validateWarmCacheEntry,
  type FastThemeCacheEntry,
  type ReadFastCacheOptions,
  type WarmCacheTransport,
} from './fast-cache';
import type { FileIconsRuntimeBridge } from './file-icons-bridge';
import {
  ContentThemeController,
  type ContentControllerOptions,
} from './index';
import type { StyleInjector } from './injector';

export {
  ADAPTIVE_READY_CALLBACK_KEY,
  ADAPTIVE_RUNTIME_KEY,
  createAdaptiveRuntime,
  mountAdaptiveRuntime,
  type AdaptiveHarmonizerCreateOptions,
  type AdaptiveHarmonizerHandle,
  type AdaptiveRuntimeBridge,
} from './adaptive-entry';
export {
  buildInstantBackdropCss,
  composeThemeCss,
  composeUpstreamThemeCss,
} from './base-css';
export {
  buildCuratedRenderKey,
  composeCuratedThemeCss,
  type StyleCssRequestParams,
} from './curated-loader';
export {
  isTopFrame,
  resolveActiveEngine,
  shouldBootstrapFrame,
  type EngineResolution,
} from './diagnostics';
export {
  isDisabledByTopFrameHost,
  resolveThemePlan,
  shouldWriteDisabledWarmMarker,
  type ResolvedThemePlan,
  type ThemePlanInput,
} from './engine-resolution';
export type { FastThemeCacheEntry, WarmCacheTransport } from './fast-cache';
export type { FileIconsRuntimeBridge } from './file-icons-bridge';
export {
  ContentThemeController,
  type ContentControllerOptions,
} from './index';

/**
 * Test-only subclass of `ContentThemeController` exposing synchronous flush and
 * internal component inspection helpers kept completely out of production `content.js`.
 */
export class TestableContentThemeController extends ContentThemeController {
  public flushAdaptiveSync(maxElements?: number): number {
    return this.adaptiveSlot.getHarmonizer()?.flushSync(maxElements) ?? 0;
  }

  public rescanFileIconsSync(): number {
    return this.fileIcons.getBridge()?.rescanSync() ?? 0;
  }

  public flushFallback(): Promise<void> {
    return this.injector.flushFallback();
  }

  public getInjector(): StyleInjector {
    return this.injector;
  }

  public getAdaptiveHarmonizer(): AdaptiveHarmonizerHandle | null {
    return this.adaptiveSlot.getHarmonizer();
  }

  public getFileIconsBridge(): FileIconsRuntimeBridge | null {
    return this.fileIcons.getBridge();
  }

  public isInTopFrame(): boolean {
    return this.topFrame;
  }
}

export function createContentController(
  options?: ContentControllerOptions,
): TestableContentThemeController {
  return new TestableContentThemeController(options);
}
export {
  detectPageNonce,
  MAX_REPOSITIONS_PER_WINDOW,
  PENDING_FAILSAFE_MS,
  REPOSITION_WINDOW_MS,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_DISABLED,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
  ROOT_ATTR_PENDING,
  STYLE_ELEMENT_ID,
  STYLE_MANAGED_ATTR,
  StyleInjector,
  type FallbackTransport,
} from './injector';
export {
  createRuntimeLivenessGuard,
  safeIsExtensionContext,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

// ---------------------------------------------------------------------------
// Test-Only In-Memory Warm-Cache Backend (Not Bundled into Production content.js)
// ---------------------------------------------------------------------------

const memoryWarmCache = new Map<string, FastThemeCacheEntry>();

export function buildWarmCacheKey(url: string, urlBucket?: string): string {
  const bucket = urlBucket ?? computeUrlBucket(url);
  let origin = '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      origin = parsed.origin.toLowerCase();
    }
  } catch {
    // Fallback below
  }
  if (!origin) {
    const host = normalizeHostname(url);
    origin = host ? `https://${host}` : 'unknown';
  }
  return `${WARM_CACHE_PREFIX}${origin}:${bucket}`;
}

export function readMemoryFastThemeCache(
  url: string,
  options: Omit<ReadFastCacheOptions, 'transport'> = {},
): FastThemeCacheEntry | null {
  const expectedHost = normalizeHostname(options.hostname || url);
  const expectedBucket = options.urlBucket ?? computeUrlBucket(url);
  const now = options.now ?? Date.now();
  const key = buildWarmCacheKey(url, expectedBucket);
  const direct = validateWarmCacheEntry(
    memoryWarmCache.get(key),
    expectedHost,
    expectedBucket,
    now,
    options.expectedExtVersion,
  );
  if (direct) {
    memoryWarmCache.delete(key);
    memoryWarmCache.set(key, direct);
    return direct;
  }
  if (expectedBucket !== 'default') {
    const fallbackKey = buildWarmCacheKey(url, 'default');
    const fallback = validateWarmCacheEntry(
      memoryWarmCache.get(fallbackKey),
      expectedHost,
      expectedBucket,
      now,
      options.expectedExtVersion,
    );
    if (fallback && !fallback.enabled) {
      return fallback;
    }
  }
  return null;
}

export function writeMemoryFastThemeCache(
  url: string,
  entry: FastThemeCacheEntry,
): void {
  const key = buildWarmCacheKey(url, entry.urlBucket);
  if (memoryWarmCache.has(key)) {
    memoryWarmCache.delete(key);
  }
  memoryWarmCache.set(key, entry);
  while (memoryWarmCache.size > WARM_CACHE_MAX_ENTRIES) {
    const oldestKey = memoryWarmCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryWarmCache.delete(oldestKey);
  }
}

export function clearMemoryFastThemeCache(
  url?: string,
  explicitBucket?: string,
): void {
  if (!url) {
    memoryWarmCache.clear();
    return;
  }
  const bucket = explicitBucket ?? computeUrlBucket(url);
  memoryWarmCache.delete(buildWarmCacheKey(url, bucket));
  memoryWarmCache.delete(buildWarmCacheKey(url, 'default'));
}

/**
 * Create a self-contained in-memory `WarmCacheTransport` backed by a 12-entry LRU
 * Map (for unit tests and benchmarks without bundling memory fallback into `content.js`).
 */
export function createMemoryWarmCacheTransport(
  store: Map<string, FastThemeCacheEntry> = memoryWarmCache,
): WarmCacheTransport {
  return {
    async read({ url, urlBucket, expectedExtVersion }) {
      const expectedHost = normalizeHostname(url);
      const now = Date.now();
      const key = buildWarmCacheKey(url, urlBucket);
      const direct = validateWarmCacheEntry(
        store.get(key),
        expectedHost,
        urlBucket,
        now,
        expectedExtVersion,
      );
      if (direct) {
        store.delete(key);
        store.set(key, direct);
        return direct;
      }
      if (urlBucket !== 'default') {
        const fallbackKey = buildWarmCacheKey(url, 'default');
        const fallback = validateWarmCacheEntry(
          store.get(fallbackKey),
          expectedHost,
          urlBucket,
          now,
          expectedExtVersion,
        );
        if (fallback && !fallback.enabled) {
          return fallback;
        }
      }
      return null;
    },
    async write({ url, urlBucket, entry }) {
      const key = buildWarmCacheKey(url, urlBucket);
      if (store.has(key)) {
        store.delete(key);
      }
      store.set(key, entry);
      while (store.size > WARM_CACHE_MAX_ENTRIES) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
      return true;
    },
    async clear(urlBucket?: string) {
      if (!urlBucket) {
        store.clear();
        return;
      }
      for (const k of Array.from(store.keys())) {
        if (k.endsWith(`:${urlBucket}`) || k.endsWith(':default')) {
          store.delete(k);
        }
      }
    },
  };
}
