/**
 * Pure Engine-Resolution, Warm-Cache Policy & Subframe Context Helpers for
 * `ContentThemeController`.
 */

import {
  hasCuratedMatchForUrl,
  type MatchedStyleIdsResult,
} from '../adapters/matcher';
import {
  getExtensionVersion,
  isExtensionContext,
} from '../shared/browser-api';
import { createDefaultSettings } from '../shared/defaults';
import { requestSettings } from '../shared/messaging-content';
import {
  normalizeHostname,
  resolveEffectiveConfig,
} from '../shared/storage-light';
import type {
  ActiveEngine,
  EffectiveSiteConfig,
  ExtensionSettings,
  ExtResponseFor,
} from '../shared/types';
import { buildCuratedRenderKey } from './curated-loader';
import { resolveActiveEngine } from './diagnostics';
import {
  buildFastCacheSignature,
  computeAdaptiveCacheFlags,
  computeUrlBucket,
  hashCustomCss,
  type FastThemeCacheEntry,
} from './fast-cache';
import type { RootThemeMetadata, StyleInjector } from './injector';

export const EMPTY_STYLE_MATCH: MatchedStyleIdsResult = Object.freeze({
  primaryId: null,
  overlayIds: Object.freeze([]),
  styleIds: Object.freeze([]),
});

export interface ThemePlanInput {
  readonly settings: ExtensionSettings;
  readonly url: string;
  readonly hostname: string;
  readonly prefersDark: boolean;
  readonly topFrame: boolean;
  readonly topFrameHostname: string | null;
  readonly hasCustomMatcher: boolean;
  readonly findMatchingStyleIdsFn: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => MatchedStyleIdsResult;
}

export interface ResolvedThemePlan {
  readonly disabledByTopFrame: boolean;
  readonly effectiveConfig: EffectiveSiteConfig;
  readonly activeEngine: ActiveEngine;
  readonly adapterId: string | null;
  readonly styleIds: readonly string[];
  readonly styleIdsKey: string;
  readonly hasCuratedHostMatch: boolean;
  readonly urlBucket: string;
  readonly cacheBucket: string;
  readonly customCssHash: string;
  readonly expectedSignature: string;
  readonly curatedRenderKey: string | null;
}

/**
 * Determine whether a curated subframe should stand down because its top-level
 * tab hostname is disabled or set to `mode: 'off'`.
 */
export function isDisabledByTopFrameHost(
  settings: ExtensionSettings,
  topFrame: boolean,
  topFrameHostname: string | null,
  prefersDark: boolean,
): boolean {
  if (topFrame || !topFrameHostname) {
    return false;
  }
  const topConfig = resolveEffectiveConfig(
    settings,
    topFrameHostname,
    prefersDark,
  );
  return !topConfig.enabled || topConfig.mode === 'off';
}

/**
 * Resolve initial top-frame hostname synchronously when provided explicitly or
 * accessible on a same-origin parent frame (cross-origin frames resolve via `GET_SETTINGS`).
 */
export function resolveInitialTopFrameHostname(
  win: Window,
  topFrame: boolean,
  explicitTopFrameHostname?: string,
): string | null {
  if (explicitTopFrameHostname) {
    return normalizeHostname(explicitTopFrameHostname) || null;
  }
  if (topFrame) {
    return null;
  }
  try {
    if (win.top && win.top !== win) {
      const sameOriginTop = win.top.location?.hostname;
      if (typeof sameOriginTop === 'string' && sameOriginTop.length > 0) {
        return normalizeHostname(sameOriginTop) || null;
      }
    }
  } catch {
    // Cross-origin frame — resolves via background GET_SETTINGS.
  }
  return null;
}

/**
 * Load settings for the current frame, fetching `GET_SETTINGS` in subframes so
 * background can supply `topFrameHostname` from `sender.tab.url` in one IPC.
 */
export async function loadSettingsWithSubframeContext(params: {
  readonly topFrame: boolean;
  readonly hasCustomLoadSettings: boolean;
  readonly loadSettingsFn: (forceRefresh?: boolean) => Promise<ExtensionSettings>;
  readonly explicitFetchSettingsWithContextFn?: () => Promise<
    ExtResponseFor<'GET_SETTINGS'>
  >;
  readonly initialSettingsPromise?: Promise<ExtensionSettings>;
  readonly forceRefresh?: boolean;
  readonly onTopFrameHostname: (hostname: string) => void;
}): Promise<ExtensionSettings> {
  const shouldFetchContext =
    !params.topFrame &&
    (params.explicitFetchSettingsWithContextFn !== undefined ||
      (!params.hasCustomLoadSettings && isExtensionContext()));

  if (shouldFetchContext) {
    const fetchCtx = params.explicitFetchSettingsWithContextFn ?? requestSettings;
    try {
      const res = await fetchCtx();
      if (res.ok) {
        if (
          typeof res.topFrameHostname === 'string' &&
          res.topFrameHostname.length > 0
        ) {
          const normalizedTop = normalizeHostname(res.topFrameHostname);
          if (normalizedTop) {
            params.onTopFrameHostname(normalizedTop);
          }
        }
        if (!params.initialSettingsPromise) {
          return res.settings;
        }
      }
    } catch {
      // Fall back to direct storage load if background IPC fails.
    }
  }

  return (
    params.initialSettingsPromise ??
    params.loadSettingsFn(Boolean(params.forceRefresh))
  ).catch(() => createDefaultSettings());
}

/**
 * Compute whether an `activeEngine === 'off'` decision should persist an
 * `{ enabled: false, css: '' }` warm-cache tombstone.
 *
 * Curated-only warm-cache policy: `ContentThemeController.start()` only queries
 * `GET_WARM_CACHE` on curated candidates (`isCuratedCandidate(url)`), so writing
 * warm-cache entries or disabled tombstones for non-curated hosts would wake the
 * MV3 service worker and evict curated sites from the 12-slot LRU without ever
 * being read. We also suppress writes when:
 * - `globalEnabled === false` (`ctp-prepaint` is unregistered everywhere), or
 * - a curated subframe was disabled by its top-frame host (must never poison the
 *   embed origin's own warm cache!).
 */
export function shouldWriteDisabledWarmMarker(params: {
  readonly settings: ExtensionSettings;
  readonly effectiveConfig?: EffectiveSiteConfig;
  readonly disabledByTopFrame: boolean;
  readonly hasCuratedHostMatch: boolean;
  readonly topFrame?: boolean;
}): boolean {
  if (params.disabledByTopFrame || !params.settings.globalEnabled) {
    return false;
  }
  if (
    params.topFrame === false &&
    params.effectiveConfig?.enabled &&
    params.effectiveConfig.mode !== 'off'
  ) {
    return false;
  }
  return params.hasCuratedHostMatch;
}

/**
 * Determine whether `start()` should wait for an in-flight curated warm-cache
 * lookup before applying settings (only curated sites need `GET_STYLE_CSS`;
 * disabled and adaptive sites apply immediately without waiting on SW wake).
 */
export function shouldAwaitCuratedPrime(params: {
  readonly settings: ExtensionSettings;
  readonly url: string;
  readonly hostname: string;
  readonly prefersDark: boolean;
  readonly topFrame: boolean;
  readonly topFrameHostname: string | null;
  readonly findMatchingStyleIdsFn: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => MatchedStyleIdsResult;
}): boolean {
  if (
    isDisabledByTopFrameHost(
      params.settings,
      params.topFrame,
      params.topFrameHostname,
      params.prefersDark,
    )
  ) {
    return false;
  }
  const cfg = resolveEffectiveConfig(
    params.settings,
    params.hostname,
    params.prefersDark,
  );
  if (!cfg.enabled || cfg.mode === 'adaptive' || !params.url) {
    return false;
  }
  const matched = params.findMatchingStyleIdsFn(params.url, cfg.disabledAdapters);
  const { activeEngine } = resolveActiveEngine(
    cfg,
    matched.primaryId !== null && matched.styleIds.length > 0 ? matched : null,
    params.topFrame,
  );
  return activeEngine === 'curated';
}

/**
 * Build root `data-ctp-*` metadata for an active curated or adaptive engine.
 */
export function buildRootThemeMeta(
  config: Pick<EffectiveSiteConfig, 'flavor' | 'accent' | 'isDark'>,
  engine: Exclude<ActiveEngine, 'off'>,
): RootThemeMetadata {
  return {
    flavor: config.flavor,
    accent: config.accent,
    engine,
    isDark: config.isDark,
  };
}

/**
 * Apply a validated warm-cache entry directly onto `StyleInjector` and return
 * the normalized active state metadata, or `null` when the entry is unusable.
 */
export function applyPrimedEntryToInjector(
  cached: FastThemeCacheEntry,
  topFrame: boolean,
  injector: StyleInjector,
): {
  readonly activeEngine: ActiveEngine;
  readonly activeAdapterId: string | null;
  readonly matchedStyleIds: string[];
  readonly signature: string;
} | null {
  if (!cached.enabled) {
    injector.setDisabled(true);
    return {
      activeEngine: 'off',
      activeAdapterId: null,
      matchedStyleIds: [],
      signature: buildFastCacheSignature(cached),
    };
  }
  if (!cached.css.trim() || cached.engine === 'off') {
    return null;
  }
  if (cached.engine === 'adaptive' && !topFrame) {
    return null;
  }

  injector.setDisabled(false);
  injector.setPending(false);
  injector.applyCss(cached.css, {
    flavor: cached.flavor,
    accent: cached.accent,
    engine: cached.engine,
    isDark: cached.isDark,
  });
  return {
    activeEngine: cached.engine,
    activeAdapterId:
      cached.engine === 'curated' ? (cached.styleIds[0] ?? null) : null,
    matchedStyleIds: [...cached.styleIds],
    signature: buildFastCacheSignature(cached),
  };
}

/**
 * Resolve the complete engine, style IDs, path bucket, and warm-cache signature
 * plan for the current `(settings, url, frame)` tuple.
 */
export function resolveThemePlan(input: ThemePlanInput): ResolvedThemePlan {
  const disabledByTopFrame = isDisabledByTopFrameHost(
    input.settings,
    input.topFrame,
    input.topFrameHostname,
    input.prefersDark,
  );
  const rawEffectiveConfig = resolveEffectiveConfig(
    input.settings,
    input.hostname,
    input.prefersDark,
  );
  const effectiveConfig: EffectiveSiteConfig = disabledByTopFrame
    ? { ...rawEffectiveConfig, enabled: false }
    : rawEffectiveConfig;

  const matched =
    effectiveConfig.enabled && effectiveConfig.mode !== 'adaptive' && input.url
      ? input.findMatchingStyleIdsFn(
          input.url,
          effectiveConfig.disabledAdapters,
        )
      : EMPTY_STYLE_MATCH;
  const { activeEngine, adapterId } = resolveActiveEngine(
    effectiveConfig,
    matched.primaryId !== null && matched.styleIds.length > 0 ? matched : null,
    input.topFrame,
  );

  const styleIds = activeEngine === 'curated' ? [...matched.styleIds] : [];
  const styleIdsKey = styleIds.join(',');

  const hasCuratedHostMatch =
    activeEngine === 'curated'
      ? true
      : Boolean(input.url)
        ? input.hasCustomMatcher
          ? input.findMatchingStyleIdsFn(input.url).primaryId !== null
          : hasCuratedMatchForUrl(input.url)
        : false;

  const urlBucket =
    activeEngine === 'curated' ||
    (hasCuratedHostMatch &&
      Boolean(input.url) &&
      (activeEngine === 'adaptive' ||
        (effectiveConfig.enabled && activeEngine === 'off')))
      ? computeUrlBucket(input.url)
      : 'default';

  const cacheBucket =
    !effectiveConfig.enabled || effectiveConfig.mode === 'off'
      ? 'default'
      : urlBucket;

  const customCssHash = hashCustomCss(effectiveConfig.customCss);
  const expectedSignature = buildFastCacheSignature({
    enabled: activeEngine !== 'off',
    flavor: effectiveConfig.flavor,
    accent: effectiveConfig.accent,
    oledCrust: effectiveConfig.oledCrust,
    engine: activeEngine,
    styleIds,
    urlBucket: cacheBucket,
    customCssHash,
    extVersion: getExtensionVersion(),
    adaptiveFlags: computeAdaptiveCacheFlags(effectiveConfig, activeEngine),
  });

  const curatedRenderKey =
    activeEngine === 'curated'
      ? buildCuratedRenderKey({
          styleIds,
          urlBucket,
          flavor: effectiveConfig.flavor,
          accent: effectiveConfig.accent,
          oledCrust: effectiveConfig.oledCrust,
          customScrollbars: effectiveConfig.customScrollbars,
          customSelection: effectiveConfig.customSelection,
          customCssHash,
        })
      : null;

  return {
    disabledByTopFrame,
    effectiveConfig,
    activeEngine,
    adapterId: activeEngine === 'curated' ? adapterId : null,
    styleIds,
    styleIdsKey,
    hasCuratedHostMatch,
    urlBucket,
    cacheBucket,
    customCssHash,
    expectedSignature,
    curatedRenderKey,
  };
}
