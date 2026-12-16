/**
 * Content Script Bootstrap & Catppuccin Theme Engine Orchestrator (`run_at: "document_start"`).
 *
 * Zero-Flash Navigation Architecture:
 * 1. T = 0.0ms (Pre-JS): Browser-native MV3 `prepaint/*.css` registered by `background.js`
 *    paints `:root` in Catppuccin `base` before JS even starts.
 * 2. T = 0.1ms (Sync `document_start`): `primeFromFastCache()` reads `__ctp_fast_cache_v1`
 *    synchronously from `sessionStorage`/`localStorage` BEFORE any `await`:
 *    - Warm enabled hit: synchronously mounts the FULL compiled CSS into `#ctp-ext-style`
 *      and skips `GET_STYLE_CSS` completely (0 Service Worker wake, 0 DOM rewrite, 0 flash)
 *      when resolved settings match the cache signature.
 *    - Cached disabled hit: synchronously stamps `data-ctp-disabled="1"` to suppress
 *      `prepaint/*.css` immediately with zero dark flash on excluded sites.
 *    - Cold cache miss: stamps `data-ctp-pending="1"` (strict 150ms failsafe timer) +
 *      expanded `buildInstantBackdropCss` while `GET_STYLE_CSS` fetches, clearing pending
 *      the instant full CSS injects and populating the cache for subsequent clicks.
 * 3. Instant 0ms cascade & SPA recovery: `StyleInjector` re-asserts `<head>` ordering in
 *    0ms microtasks; `PageEnvironmentObserver` hooks `turbo:before-render`/`turbo:render`/
 *    `turbo:load`/`yt-navigate-start`/`yt-navigate-finish`/`popstate` for pre-paint recovery.
 * 4. Top-frame & iframe safety: Adaptive Engine & File Explorer Icons run ONLY in the top
 *    frame (`window === window.top`); curated styles run in iframes when section rules match.
 */

import {
  findMatchingStyleIdsForUrl,
  hasCuratedMatchForUrl,
  type MatchedStyleIdsResult,
} from '../adapters/matcher';
import { getExtensionVersion, isExtensionContext } from '../shared/browser-api';
import { createDefaultSettings } from '../shared/defaults';
import {
  onRuntimeMessage,
  requestStyleCss,
  type TypedMessageHandler,
} from '../shared/messaging';
import { getFlavorPalette } from '../shared/palette';
import {
  loadSettings,
  migrateSettings,
  normalizeHostname,
  resolveEffectiveConfig,
  subscribeSettings,
} from '../shared/storage';
import type {
  AccentId,
  ActiveEngine,
  AdapterRenderContext,
  EffectiveSiteConfig,
  ExtensionSettings,
  ExtMessage,
  ExtResponse,
  ExtResponseFor,
  FlavorId,
  PageDiagnostics,
  SiteAdapter,
  SiteAdapterMetadata,
} from '../shared/types';
import { AdaptiveHarmonizer, buildAdaptiveCss } from './adaptive';
import {
  buildInstantBackdropCss,
  composeThemeCss,
  composeUpstreamThemeCss,
} from './base-css';
import {
  buildFastCacheSignature,
  computeAdaptiveCacheFlags,
  computeUrlBucket,
  hashCustomCss,
  readFastThemeCache,
  writeFastThemeCache,
  type FastThemeCacheEntry,
} from './fast-cache';
import type { FileIconsRuntimeBridge } from './file-icons-entry';
import {
  StyleInjector,
  type FallbackTransport,
  type RootThemeMetadata,
} from './injector';
import { getSystemPrefersDark, PageEnvironmentObserver } from './observer';

export {
  AdaptiveHarmonizer,
  ATTR_BG,
  ATTR_BORDER,
  ATTR_FG,
  ATTR_TINT,
  buildAdaptiveCss,
  classifyElementColors,
  isLightPastelRgb,
  isNeutralRgb,
  mapRgbToTintHue,
  parseCssColor,
} from './adaptive';
export {
  buildBaseCss,
  buildInstantBackdropCss,
  buildPaletteTokensCss,
  buildScrollbarsCss,
  buildSelectionCss,
  buildUserCustomCss,
  compactCss,
  composeThemeCss,
  composeUpstreamThemeCss,
  getCssByteSize,
} from './base-css';
export {
  buildFastCacheSignature,
  clearFastThemeCache,
  computeAdaptiveCacheFlags,
  computeUrlBucket,
  FAST_CACHE_KEY,
  FAST_CACHE_MAX_BYTES,
  FAST_CACHE_TTL_MS,
  FAST_CACHE_VERSION,
  hashCustomCss,
  readFastThemeCache,
  writeFastThemeCache,
  type FastCacheSignatureFields,
  type FastThemeCacheEntry,
} from './fast-cache';
export type { FileIconsRuntimeBridge } from './file-icons-entry';
export {
  detectPageNonce,
  isStyleBlockedByCsp,
  PENDING_FAILSAFE_MS,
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
  type InjectResult,
  type RootThemeMetadata,
  type StyleInjectorOptions,
} from './injector';
export {
  getSystemPrefersDark,
  PageEnvironmentObserver,
  type PageObserverCallbacks,
  type PageObserverOptions,
} from './observer';

export interface StyleCssRequestParams {
  readonly styleIds: readonly string[];
  readonly url: string;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust?: boolean;
}

/**
 * Safely detect whether the current window is the top-level browsing context.
 * Adaptive theming and File Explorer Icons run ONLY in the top frame (`window === window.top`),
 * never inside arbitrary third-party iframes.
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
 * - Top frames ALWAYS bootstrap (supporting curated, adaptive, and file-explorer icons).
 * - Subframes (`!topFrame`) ONLY bootstrap when the iframe URL matches at least one
 *   curated style — bailing out in ~0.001 ms with 0 IPC, 0 storage reads, and 0 observers
 *   on non-matching third-party iframes (ads, analytics, widgets, captchas).
 */
export function shouldBootstrapFrame(
  url: string,
  topFrame: boolean,
  hasCuratedMatchFn: (url: string) => boolean = hasCuratedMatchForUrl,
): boolean {
  if (topFrame) {
    return true;
  }
  if (!url) {
    return false;
  }
  return hasCuratedMatchFn(url);
}

/**
 * Structural legacy match shape accepted by `resolveActiveEngine()` and optional
 * `ContentControllerOptions.findMatchingStylesFn` without importing `src/adapters/index.ts`.
 */
export interface LegacyMatchedStylesResult {
  readonly primary: SiteAdapterMetadata | null;
  readonly overlays: readonly SiteAdapterMetadata[];
  readonly all: readonly SiteAdapterMetadata[];
  readonly upstreamIds: readonly string[];
  readonly customAdapter: SiteAdapter | null;
}

export interface EngineResolution {
  readonly activeEngine: ActiveEngine;
  readonly adapter: SiteAdapterMetadata | null;
  readonly adapterId?: string | null;
}

function isLegacyMatchedStylesResult(
  value:
    | SiteAdapterMetadata
    | SiteAdapter
    | MatchedStyleIdsResult
    | LegacyMatchedStylesResult
    | null,
): value is LegacyMatchedStylesResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    'primary' in value &&
    'all' in value &&
    Array.isArray((value as LegacyMatchedStylesResult).all)
  );
}

function isMatchedStyleIdsResult(
  value:
    | SiteAdapterMetadata
    | SiteAdapter
    | MatchedStyleIdsResult
    | LegacyMatchedStylesResult
    | null,
): value is MatchedStyleIdsResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    'primaryId' in value &&
    'styleIds' in value &&
    Array.isArray((value as MatchedStyleIdsResult).styleIds)
  );
}

/**
 * Pure resolution from effective site config + optional curated match to active engine.
 * Accepts a lightweight `MatchedStyleIdsResult`, a legacy `MatchedStylesResult`,
 * or a single `SiteAdapterMetadata`/`SiteAdapter`.
 */
export function resolveActiveEngine(
  config: EffectiveSiteConfig,
  matched:
    | SiteAdapterMetadata
    | SiteAdapter
    | MatchedStyleIdsResult
    | LegacyMatchedStylesResult
    | null,
  allowAdaptive = true,
): EngineResolution {
  let resolvedPrimary: SiteAdapterMetadata | null = null;
  let resolvedPrimaryId: string | null = null;
  let hasCuratedMatch = false;

  if (isMatchedStyleIdsResult(matched)) {
    hasCuratedMatch = matched.styleIds.length > 0;
    resolvedPrimaryId = matched.primaryId ?? matched.styleIds[0] ?? null;
  } else if (isLegacyMatchedStylesResult(matched)) {
    resolvedPrimary = matched.primary ?? matched.all[0] ?? null;
    resolvedPrimaryId = resolvedPrimary?.id ?? null;
    hasCuratedMatch = matched.all.length > 0;
  } else if (matched !== null) {
    resolvedPrimary = matched;
    resolvedPrimaryId = matched.id;
    hasCuratedMatch = true;
  }

  if (!config.enabled) {
    return { activeEngine: 'off', adapter: null, adapterId: null };
  }

  switch (config.mode) {
    case 'off':
      return { activeEngine: 'off', adapter: null, adapterId: null };

    case 'curated':
      return hasCuratedMatch
        ? {
            activeEngine: 'curated',
            adapter: resolvedPrimary,
            adapterId: resolvedPrimaryId,
          }
        : { activeEngine: 'off', adapter: null, adapterId: null };

    case 'adaptive':
      return allowAdaptive
        ? { activeEngine: 'adaptive', adapter: null, adapterId: null }
        : { activeEngine: 'off', adapter: null, adapterId: null };

    case 'auto':
    default:
      if (hasCuratedMatch) {
        return {
          activeEngine: 'curated',
          adapter: resolvedPrimary,
          adapterId: resolvedPrimaryId,
        };
      }
      if (config.adaptiveFallback && allowAdaptive) {
        return { activeEngine: 'adaptive', adapter: null, adapterId: null };
      }
      return { activeEngine: 'off', adapter: null, adapterId: null };
  }
}

export interface ContentControllerOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly url?: string;
  readonly hostname?: string;
  readonly isTopFrame?: boolean;
  readonly loadSettingsFn?: (forceRefresh?: boolean) => Promise<ExtensionSettings>;
  readonly subscribeSettingsFn?: (
    listener: (settings: ExtensionSettings) => void,
  ) => () => void;
  readonly onMessageFn?: (handler: TypedMessageHandler) => () => void;
  /**
   * Lightweight ID-only style matcher (defaults to `findMatchingStyleIdsForUrl`
   * from `src/adapters/matcher.ts`).
   */
  readonly findMatchingStyleIdsFn?: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => MatchedStyleIdsResult;
  /**
   * Optional legacy full-metadata matcher (for unit tests injecting custom mocks).
   */
  readonly findMatchingStylesFn?: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => LegacyMatchedStylesResult;
  /**
   * Optional legacy single-adapter matcher (for unit tests injecting custom mocks).
   * Ignored when `findMatchingStylesFn` or `findMatchingStyleIdsFn` is provided.
   */
  readonly findAdapterFn?: (
    hostname: string,
    disabledAdapters?: readonly string[],
  ) => SiteAdapter | SiteAdapterMetadata | null;
  readonly fetchStyleCssFn?: (
    params: StyleCssRequestParams,
  ) => Promise<ExtResponseFor<'GET_STYLE_CSS'>>;
  /**
   * Optional injected File Explorer Icons runtime bridge (for unit/integration tests).
   * In production, `content.js` reads `window.__ctpFileIconsRuntime` lazily once
   * the dynamic `file-icons.js` script mounts on matched git hosts.
   */
  readonly fileIconsBridge?: FileIconsRuntimeBridge | null;
  readonly renderAdapterCssFn?: (
    adapter: SiteAdapter,
    ctx: AdapterRenderContext,
  ) => string;
  readonly getAdaptersMetadataFn?: () => readonly SiteAdapterMetadata[];
  readonly fallbackTransport?: FallbackTransport;
  readonly disableFastCache?: boolean;
  readonly disableObservers?: boolean;
  readonly disableOrderGuard?: boolean;
  readonly sliceBudgetMs?: number;
}

interface NormalizedCuratedMatch {
  readonly primaryId: string | null;
  readonly primaryName: string | null;
  readonly styleIds: readonly string[];
  readonly lazyStyleIds: readonly string[];
  readonly customAdapter: SiteAdapter | null;
}

const EMPTY_NORMALIZED_MATCH: NormalizedCuratedMatch = Object.freeze({
  primaryId: null,
  primaryName: null,
  styleIds: Object.freeze([]),
  lazyStyleIds: Object.freeze([]),
  customAdapter: null,
});

const EMPTY_ADAPTER_METADATA: readonly SiteAdapterMetadata[] = Object.freeze([]);
const FILE_ICONS_RUNTIME_KEY = '__ctpFileIconsRuntime';
const FILE_ICONS_CSP_FALLBACK_KEY = '__ctpFileIconsCspFallback';

function defaultRenderInlineAdapterCss(
  adapter: SiteAdapter,
  ctx: AdapterRenderContext,
): string {
  return typeof adapter.css === 'string' ? adapter.css : adapter.css(ctx);
}

function isInlineSiteAdapter(
  value: SiteAdapter | SiteAdapterMetadata | null,
): value is SiteAdapter {
  return value !== null && 'css' in value && value.css !== undefined;
}

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function roundMs(delta: number): number {
  if (!Number.isFinite(delta) || delta < 0) {
    return 0;
  }
  return Math.round(delta * 100) / 100;
}

export class ContentThemeController {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly explicitUrl: string | undefined;
  private readonly explicitHostname: string | undefined;
  private readonly topFrame: boolean;
  private readonly loadSettingsFn: (
    forceRefresh?: boolean,
  ) => Promise<ExtensionSettings>;
  private readonly subscribeSettingsFn: (
    listener: (settings: ExtensionSettings) => void,
  ) => () => void;
  private readonly onMessageFn: (handler: TypedMessageHandler) => () => void;
  private readonly findMatchingStyleIdsFn: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => MatchedStyleIdsResult;
  private readonly hasCustomFindMatchingStyleIdsFn: boolean;
  private readonly legacyFindMatchingStylesFn?: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => LegacyMatchedStylesResult;
  private readonly legacyFindAdapterFn?: (
    hostname: string,
    disabledAdapters?: readonly string[],
  ) => SiteAdapter | SiteAdapterMetadata | null;
  private readonly fetchStyleCssFn: (
    params: StyleCssRequestParams,
  ) => Promise<ExtResponseFor<'GET_STYLE_CSS'>>;
  private readonly renderAdapterCssFn: (
    adapter: SiteAdapter,
    ctx: AdapterRenderContext,
  ) => string;
  private readonly getAdaptersMetadataFn: () => readonly SiteAdapterMetadata[];
  private readonly disableFastCache: boolean;
  private readonly disableObservers: boolean;

  private readonly injector: StyleInjector;
  private readonly adaptive: AdaptiveHarmonizer;
  private readonly explicitFileIconsBridge:
    | FileIconsRuntimeBridge
    | null
    | undefined;
  private readonly observer: PageEnvironmentObserver;
  private cspFallbackHandler: ((css: string) => void) | null = null;

  private started = false;
  private destroyed = false;
  private prefersDark = true;
  private prefersDarkResolved = false;
  private currentSettings: ExtensionSettings | null = null;
  private currentConfig: EffectiveSiteConfig | null = null;
  private activeEngine: ActiveEngine = 'off';
  private activeAdapterId: string | null = null;
  private activeAdapterName: string | null = null;
  private matchedStyleIds: string[] = [];
  private lastInjectionMs = 0;
  private lastUrl = '';

  private applyGeneration = 0;
  private upstreamMountedKey: string | null = null;
  private pendingApplyPromise: Promise<PageDiagnostics> | null = null;

  private primedEntry: FastThemeCacheEntry | null = null;
  private primedSignature: string | null = null;
  private lastWrittenCacheKey = '';
  private pendingFastCacheWrite: {
    readonly entry: FastThemeCacheEntry;
    readonly cacheKey: string;
  } | null = null;
  private fastCacheWriteHandle: { kind: 'idle' | 'timeout'; id: number } | null =
    null;
  private unloadFlushHandler: (() => void) | null = null;
  private visibilityFlushHandler: (() => void) | null = null;

  private unsubSettings: (() => void) | null = null;
  private unsubMessages: (() => void) | null = null;

  constructor(options: ContentControllerOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.explicitUrl = options.url;
    this.explicitHostname = options.hostname
      ? normalizeHostname(options.hostname)
      : undefined;
    this.topFrame = options.isTopFrame ?? isTopFrame(this.win);

    this.loadSettingsFn = options.loadSettingsFn ?? loadSettings;
    this.subscribeSettingsFn = options.subscribeSettingsFn ?? subscribeSettings;
    this.onMessageFn = options.onMessageFn ?? onRuntimeMessage;
    this.findMatchingStyleIdsFn =
      options.findMatchingStyleIdsFn ?? findMatchingStyleIdsForUrl;
    this.hasCustomFindMatchingStyleIdsFn = Boolean(
      options.findMatchingStyleIdsFn,
    );
    this.legacyFindMatchingStylesFn = options.findMatchingStyleIdsFn
      ? undefined
      : options.findMatchingStylesFn;
    this.legacyFindAdapterFn =
      options.findMatchingStyleIdsFn || options.findMatchingStylesFn
        ? undefined
        : options.findAdapterFn;
    this.fetchStyleCssFn = options.fetchStyleCssFn ?? requestStyleCss;
    this.renderAdapterCssFn =
      options.renderAdapterCssFn ?? defaultRenderInlineAdapterCss;
    this.getAdaptersMetadataFn =
      options.getAdaptersMetadataFn ?? (() => EMPTY_ADAPTER_METADATA);
    this.disableFastCache = Boolean(options.disableFastCache);
    this.disableObservers = Boolean(options.disableObservers);

    this.injector = new StyleInjector({
      doc: this.doc,
      fallbackTransport: options.fallbackTransport,
      disableOrderGuard: options.disableOrderGuard,
    });

    this.adaptive = new AdaptiveHarmonizer({
      doc: this.doc,
      win: this.win,
      sliceBudgetMs: options.sliceBudgetMs,
    });

    this.explicitFileIconsBridge = options.fileIconsBridge;

    this.observer = new PageEnvironmentObserver(
      {
        onSystemThemeChange: (prefersDark) => {
          this.handleSystemThemeChange(prefersDark);
        },
        onHydrationCheck: () => {
          this.handleHydrationCheck();
        },
        onImmediateIntegrityCheck: () => {
          this.handleImmediateIntegrityCheck();
        },
        onBfcacheRestore: () => {
          this.handleBfcacheRestore();
        },
      },
      { doc: this.doc, win: this.win },
    );

    this.lastUrl = this.getCurrentUrl();
  }

  private resolvePrefersDark(): boolean {
    if (!this.prefersDarkResolved) {
      this.prefersDark = getSystemPrefersDark(this.win);
      this.prefersDarkResolved = true;
    }
    return this.prefersDark;
  }

  /**
   * Synchronously mount the cached full stylesheet (or `data-ctp-disabled="1"`)
   * from `sessionStorage`/`localStorage` at T = 0.1ms BEFORE any `await` or body parse.
   */
  public primeFromFastCache(): FastThemeCacheEntry | null {
    if (this.disableFastCache || this.destroyed) {
      return null;
    }

    const startMs = nowMs();
    const url = this.getCurrentUrl();
    const hostname = this.getCurrentHostname(url);
    const cached = readFastThemeCache(
      this.win,
      url,
      hostname,
      Date.now(),
      getExtensionVersion(),
    );
    if (!cached) {
      return null;
    }

    if (!cached.enabled) {
      this.injector.setDisabled(true);
      this.activeEngine = 'off';
      this.activeAdapterId = null;
      this.activeAdapterName = null;
      this.matchedStyleIds = [];
      this.primedEntry = cached;
      this.primedSignature = buildFastCacheSignature(cached);
      return cached;
    }

    if (!cached.css.trim() || cached.engine === 'off') {
      return null;
    }

    if (cached.engine === 'adaptive' && !this.topFrame) {
      return null;
    }

    this.injector.setDisabled(false);
    this.injector.setPending(false);
    this.injector.applyCss(cached.css, {
      flavor: cached.flavor,
      accent: cached.accent,
      engine: cached.engine,
      isDark: cached.isDark,
    });

    this.activeEngine = cached.engine;
    this.activeAdapterId =
      cached.engine === 'curated' ? (cached.styleIds[0] ?? null) : null;
    this.activeAdapterName = null;
    this.matchedStyleIds = [...cached.styleIds];
    this.upstreamMountedKey =
      cached.engine === 'curated' && cached.styleIds.length > 0
        ? cached.styleIds.join(',')
        : null;
    this.primedEntry = cached;
    this.primedSignature = buildFastCacheSignature(cached);
    this.lastInjectionMs = roundMs(nowMs() - startMs);
    return cached;
  }

  /**
   * Start the controller: synchronously prime from fast-cache at T = 0.1ms,
   * attach runtime listeners & observers, and reconcile against authoritative settings.
   */
  public async start(
    initialSettingsPromise?: Promise<ExtensionSettings>,
  ): Promise<PageDiagnostics> {
    if (this.destroyed) {
      return this.getDiagnostics();
    }

    // Zero-cost early exit for non-matching iframes:
    // Adaptive theming and File Explorer Icons never run inside subframes, so
    // an iframe whose URL matches 0 curated styles does 0 storage IPC, 0 fast-cache
    // reads/writes, 0 runtime listeners, and 0 MutationObservers.
    if (!this.topFrame && !this.hasPotentialSubframeMatch()) {
      const url = this.getCurrentUrl();
      return {
        hostname: this.getCurrentHostname(url),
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

    if (!this.started) {
      this.started = true;
      this.attachFileIconsCspBridge();

      // Synchronous 0.1ms full-CSS mount BEFORE awaiting storage.local!
      this.primeFromFastCache();

      this.unsubMessages = this.onMessageFn((message) =>
        this.handleMessage(message),
      );

      this.unsubSettings = this.subscribeSettingsFn((nextSettings) => {
        if (!this.destroyed) {
          this.applySettings(nextSettings);
        }
      });

      if (!this.disableObservers) {
        this.observer.start();
        this.prefersDark = this.observer.getPrefersDark();
        this.prefersDarkResolved = true;
      } else {
        this.resolvePrefersDark();
      }
    }

    let settings: ExtensionSettings;
    try {
      settings = await (initialSettingsPromise ?? this.loadSettingsFn());
    } catch {
      settings = createDefaultSettings();
    }

    if (this.destroyed) {
      return this.getDiagnostics();
    }

    this.applySettings(settings);
    return this.awaitPendingApply();
  }

  /**
   * Resolve config, check warm fast-cache signature (skipping `GET_STYLE_CSS` IPC when
   * unchanged), match curated styles (128 upstream + 2 custom) or adaptive engine,
   * sync File Explorer Icons, and persist updated CSS to fast-cache for instant next-link paint.
   */
  public applySettings(rawSettings: ExtensionSettings): PageDiagnostics {
    const startMs = nowMs();
    const generation = ++this.applyGeneration;
    this.pendingApplyPromise = null;

    const settings = migrateSettings(rawSettings);
    this.currentSettings = settings;

    const url = this.getCurrentUrl();
    const hostname = this.getCurrentHostname(url);
    this.lastUrl = url;

    const effectiveConfig = resolveEffectiveConfig(
      settings,
      hostname,
      this.resolvePrefersDark(),
    );
    this.currentConfig = effectiveConfig;

    // Ensure supplementary CSP fallback bridge is wired for dynamic `file-icons.js`
    // and forward settings sync if `file-icons.js` is mounted on this top-frame host.
    this.attachFileIconsCspBridge();
    this.getFileIconsBridge()?.syncFromSettings(settings, this.resolvePrefersDark());

    const matched =
      effectiveConfig.enabled && effectiveConfig.mode !== 'adaptive'
        ? this.matchCuratedStyles(url, hostname, effectiveConfig.disabledAdapters)
        : EMPTY_NORMALIZED_MATCH;

    const { activeEngine } = resolveActiveEngine(
      effectiveConfig,
      matched.styleIds.length > 0
        ? {
            primaryId: matched.primaryId,
            overlayIds: [],
            styleIds: matched.styleIds,
          }
        : null,
      this.topFrame,
    );

    const styleIds = activeEngine === 'curated' ? [...matched.styleIds] : [];
    const urlBucket = computeUrlBucket(url);
    const customCssHash = hashCustomCss(effectiveConfig.customCss);
    const extVersion = getExtensionVersion();
    const adaptiveFlags = computeAdaptiveCacheFlags(
      effectiveConfig,
      activeEngine,
    );
    const expectedSignature = buildFastCacheSignature({
      enabled: activeEngine !== 'off',
      flavor: effectiveConfig.flavor,
      accent: effectiveConfig.accent,
      oledCrust: effectiveConfig.oledCrust,
      engine: activeEngine,
      styleIds,
      urlBucket,
      customCssHash,
      extVersion,
      adaptiveFlags,
    });

    // Consume synchronously primed fast-cache state once on reconciliation
    const primedSig = this.primedSignature;
    const primedEntry = this.primedEntry;
    this.primedSignature = null;
    this.primedEntry = null;

    this.activeEngine = activeEngine;
    this.activeAdapterId = activeEngine === 'curated' ? matched.primaryId : null;
    this.activeAdapterName =
      activeEngine === 'curated' ? matched.primaryName : null;
    this.matchedStyleIds = styleIds;

    // --- WARM FAST-CACHE HIT (0 GET_STYLE_CSS IPC, 0 Service Worker wake, 0 DOM rewrite!) ---
    if (
      !this.disableFastCache &&
      primedSig !== null &&
      primedEntry !== null &&
      primedSig === expectedSignature
    ) {
      if (activeEngine === 'off') {
        this.upstreamMountedKey = null;
        if (this.adaptive.isActive()) {
          this.adaptive.teardown();
        }
        this.injector.setDisabled(true);
        return this.getDiagnostics();
      }

      this.injector.setDisabled(false);
      this.injector.setPending(false);
      this.injector.ensureIntact();

      if (activeEngine === 'adaptive') {
        const palette = getFlavorPalette(
          effectiveConfig.flavor,
          effectiveConfig.oledCrust,
        );
        if (this.adaptive.isActive()) {
          this.adaptive.update(effectiveConfig, palette);
        } else {
          this.adaptive.start(effectiveConfig, palette);
        }
      } else {
        if (this.adaptive.isActive()) {
          this.adaptive.teardown();
        }
        this.upstreamMountedKey =
          matched.lazyStyleIds.length > 0 ? matched.lazyStyleIds.join(',') : null;
      }

      return this.getDiagnostics();
    }

    // --- OFF / DISABLED ---
    if (activeEngine === 'off') {
      this.matchedStyleIds = [];
      this.upstreamMountedKey = null;
      if (this.adaptive.isActive()) {
        this.adaptive.teardown();
      }
      this.injector.teardown();
      this.injector.setDisabled(true);
      this.persistFastCache({
        hostname,
        enabled: false,
        config: effectiveConfig,
        engine: 'off',
        styleIds: [],
        urlBucket,
        customCssHash,
        css: '',
      });
      this.lastInjectionMs = roundMs(nowMs() - startMs);
      return this.getDiagnostics();
    }

    this.injector.setDisabled(false);

    // --- ADAPTIVE ENGINE ---
    if (activeEngine === 'adaptive') {
      this.matchedStyleIds = [];
      this.upstreamMountedKey = null;
      this.injector.setPending(false);
      return this.activateAdaptive(effectiveConfig, startMs, urlBucket, customCssHash);
    }

    // --- CURATED ENGINE ---
    if (this.adaptive.isActive()) {
      this.adaptive.teardown();
    }

    const rootMeta: RootThemeMetadata = {
      flavor: effectiveConfig.flavor,
      accent: effectiveConfig.accent,
      engine: 'curated',
      isDark: effectiveConfig.isDark,
    };

    // Path A: All 130 compiled style bundles (128 upstream + discord + gitlab) lazy-loaded via `GET_STYLE_CSS`
    if (matched.lazyStyleIds.length > 0) {
      const upstreamKey = matched.lazyStyleIds.join(',');
      const alreadyHasStyledCss =
        this.upstreamMountedKey === upstreamKey ||
        Boolean(primedEntry?.enabled && primedEntry.css.trim().length > 0);

      // Cold cache: shield body with `data-ctp-pending="1"` (strict 150ms failsafe) +
      // expanded backdrop CSS until full CSS arrives.
      // Warm hot-swap (same site or stale fast cache): preserve currently mounted CSS
      // during the ~2ms IPC so there is zero unstyled flash.
      if (!alreadyHasStyledCss) {
        this.injector.setPending(true);
        const backdropCss = buildInstantBackdropCss(effectiveConfig);
        this.injector.applyCss(backdropCss, rootMeta);
      } else {
        this.injector.setPending(false);
        this.injector.stampRootAttributes(rootMeta);
      }

      const fetchPromise = this.applyUpstreamStylesAsync({
        generation,
        startMs,
        url,
        hostname,
        urlBucket,
        customCssHash,
        upstreamKey,
        upstreamIds: matched.lazyStyleIds,
        allStyleIds: styleIds,
        customAdapter: matched.customAdapter,
        effectiveConfig,
        settings,
        rootMeta,
      });

      this.pendingApplyPromise = fetchPromise;
      return this.getDiagnostics();
    }

    // Path B: Injected inline mock adapter (unit tests using `findAdapterFn`)
    this.upstreamMountedKey = null;
    this.injector.setPending(false);
    if (matched.customAdapter) {
      const palette = getFlavorPalette(
        effectiveConfig.flavor,
        effectiveConfig.oledCrust,
      );
      const ctx: AdapterRenderContext = {
        hostname,
        flavor: effectiveConfig.flavor,
        accent: effectiveConfig.accent,
        isDark: effectiveConfig.isDark,
        oledCrust: effectiveConfig.oledCrust,
        palette,
        settings,
        effectiveConfig,
      };
      const engineCss = this.renderAdapterCssFn(matched.customAdapter, ctx);
      const fullCss = composeThemeCss(effectiveConfig, engineCss);
      this.injector.applyCss(fullCss, rootMeta);
      this.persistFastCache({
        hostname,
        enabled: true,
        config: effectiveConfig,
        engine: 'curated',
        styleIds,
        urlBucket,
        customCssHash,
        css: fullCss,
      });
      this.lastInjectionMs = roundMs(nowMs() - startMs);
      return this.getDiagnostics();
    }

    // Defensive fallback if a curated match had neither lazy bundle IDs nor custom CSS
    this.activeEngine = 'off';
    this.activeAdapterId = null;
    this.activeAdapterName = null;
    this.matchedStyleIds = [];
    this.injector.teardown();
    this.injector.setDisabled(true);
    this.lastInjectionMs = roundMs(nowMs() - startMs);
    return this.getDiagnostics();
  }

  /**
   * Re-read latest settings (or apply provided settings) and return fresh diagnostics
   * once any async upstream style or icon pack fetch has completed.
   */
  public async reapply(
    explicitSettings?: ExtensionSettings,
  ): Promise<PageDiagnostics> {
    if (this.destroyed) {
      return this.getDiagnostics();
    }
    const targetSettings = explicitSettings ?? (await this.loadSettingsFn(true));
    if (this.destroyed) {
      return this.getDiagnostics();
    }
    this.applySettings(targetSettings);
    return this.awaitPendingApply();
  }

  /**
   * Await any in-flight async upstream `GET_STYLE_CSS` or `GET_FILE_ICONS_PACK` fetches,
   * and flush any deferred idle fast-cache write synchronously.
   */
  public async flushPendingApply(): Promise<PageDiagnostics> {
    const diag = await this.awaitPendingApply();
    this.flushFastCacheWrite();
    return diag;
  }

  /**
   * Synchronously flush any deferred `fast-cache` write queued for idle persistence.
   * Called automatically on `requestIdleCallback`, `pagehide`/`beforeunload`, and `flushPendingApply()`.
   */
  public flushFastCacheWrite(): boolean {
    this.cancelFastCacheWriteTimer();
    const pending = this.pendingFastCacheWrite;
    if (!pending) {
      return false;
    }
    this.pendingFastCacheWrite = null;
    if (this.disableFastCache || this.destroyed) {
      return false;
    }
    writeFastThemeCache(this.win, pending.entry);
    this.lastWrittenCacheKey = pending.cacheKey;
    return true;
  }

  private async awaitPendingApply(): Promise<PageDiagnostics> {
    const tasks: Promise<unknown>[] = [];
    if (this.pendingApplyPromise) {
      tasks.push(this.pendingApplyPromise);
    }
    const fileIconsBridge = this.getFileIconsBridge();
    if (fileIconsBridge?.hasPending()) {
      tasks.push(fileIconsBridge.flushPending());
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
    return this.getDiagnostics();
  }

  /**
   * Build current tab diagnostics payload for popup/background telemetry.
   */
  public getDiagnostics(): PageDiagnostics {
    const url = this.getCurrentUrl();
    const hostname = this.getCurrentHostname(url);
    const config =
      this.currentConfig ??
      resolveEffectiveConfig(
        this.currentSettings ?? createDefaultSettings(),
        hostname,
        this.resolvePrefersDark(),
      );
    const fileIconsBridge = this.getFileIconsBridge();

    return {
      hostname,
      enabled: this.activeEngine !== 'off',
      activeEngine: this.activeEngine,
      adapterId: this.activeAdapterId,
      adapterName: this.activeAdapterName,
      matchedStyleIds: [...this.matchedStyleIds],
      flavor: config.flavor,
      accent: config.accent,
      injectionMs: this.lastInjectionMs,
      styleBytes:
        this.activeEngine === 'off' ? 0 : this.injector.getStyleBytes(),
      adaptiveNodesStyled:
        this.activeEngine === 'adaptive' ? this.adaptive.getStyledCount() : 0,
      fileIconsCount: fileIconsBridge ? fileIconsBridge.getStyledCount() : 0,
      fileIconsProvider: fileIconsBridge
        ? fileIconsBridge.getActiveProvider()
        : null,
    };
  }

  /**
   * Handle incoming runtime messages targeted at the content script.
   * Subframes (`!this.topFrame`) silently reapply themes on `REAPPLY_THEME` without
   * replying, ensuring the top frame always answers tab-level diagnostics queries.
   */
  public handleMessage(
    message: ExtMessage,
  ): Promise<ExtResponse | undefined> | ExtResponse | undefined {
    switch (message.type) {
      case 'GET_TAB_DIAGNOSTICS':
        if (!this.topFrame) {
          return undefined;
        }
        if (
          this.pendingApplyPromise ||
          this.getFileIconsBridge()?.hasPending()
        ) {
          return this.awaitPendingApply().then((diagnostics) => ({
            ok: true as const,
            diagnostics,
          }));
        }
        return {
          ok: true,
          diagnostics: this.getDiagnostics(),
        };

      case 'REAPPLY_THEME':
        if (!this.topFrame) {
          void this.reapply(message.settings);
          return undefined;
        }
        return this.reapply(message.settings).then((diagnostics) => ({
          ok: true as const,
          diagnostics,
        }));

      case 'GET_ADAPTERS':
        if (!this.topFrame) {
          return undefined;
        }
        return {
          ok: true,
          adapters: [...this.getAdaptersMetadataFn()],
        };

      default:
        return undefined;
    }
  }

  /**
   * Remove all injected styles, file explorer icons, and adaptive attributes
   * while keeping listeners attached.
   */
  public teardown(): void {
    this.applyGeneration++;
    this.pendingApplyPromise = null;
    this.upstreamMountedKey = null;
    this.primedEntry = null;
    this.primedSignature = null;
    this.cancelPendingFastCacheWrite();
    this.activeEngine = 'off';
    this.activeAdapterId = null;
    this.activeAdapterName = null;
    this.matchedStyleIds = [];
    this.getFileIconsBridge()?.teardown();
    this.adaptive.teardown();
    this.injector.teardown();
  }

  /**
   * Completely tear down styles, file explorer icons, observers, and runtime subscriptions.
   */
  public destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.started = false;
    this.detachUnloadFlushListeners();
    this.teardown();
    this.detachFileIconsCspBridge();
    this.observer.stop();

    if (this.unsubSettings) {
      this.unsubSettings();
      this.unsubSettings = null;
    }
    if (this.unsubMessages) {
      this.unsubMessages();
      this.unsubMessages = null;
    }
  }

  public flushAdaptiveSync(maxElements?: number): number {
    return this.adaptive.flushSync(maxElements);
  }

  public rescanFileIconsSync(): number {
    return this.getFileIconsBridge()?.rescanSync() ?? 0;
  }

  public flushFallback(): Promise<void> {
    return this.injector.flushFallback();
  }

  public getInjector(): StyleInjector {
    return this.injector;
  }

  public getAdaptiveHarmonizer(): AdaptiveHarmonizer {
    return this.adaptive;
  }

  public getFileIconsBridge(): FileIconsRuntimeBridge | null {
    if (!this.topFrame) {
      return null;
    }
    if (this.explicitFileIconsBridge !== undefined) {
      return this.explicitFileIconsBridge;
    }
    const bag = this.win as unknown as Record<string, unknown>;
    const bridge = bag[FILE_ICONS_RUNTIME_KEY];
    return bridge && typeof bridge === 'object'
      ? (bridge as FileIconsRuntimeBridge)
      : null;
  }

  public isInTopFrame(): boolean {
    return this.topFrame;
  }

  // -------------------------------------------------------------------------
  // Internal Orchestration Helpers
  // -------------------------------------------------------------------------

  private attachFileIconsCspBridge(): void {
    if (!this.topFrame || this.destroyed || this.cspFallbackHandler !== null) {
      return;
    }
    const handler = (css: string) => {
      this.injector.setSupplementaryFallbackCss(css);
    };
    this.cspFallbackHandler = handler;
    (this.win as unknown as Record<string, unknown>)[
      FILE_ICONS_CSP_FALLBACK_KEY
    ] = handler;
  }

  private detachFileIconsCspBridge(): void {
    if (this.cspFallbackHandler === null) {
      return;
    }
    const bag = this.win as unknown as Record<string, unknown>;
    if (bag[FILE_ICONS_CSP_FALLBACK_KEY] === this.cspFallbackHandler) {
      delete bag[FILE_ICONS_CSP_FALLBACK_KEY];
    }
    this.cspFallbackHandler = null;
  }

  private getCurrentUrl(): string {
    if (this.explicitUrl) {
      return this.explicitUrl;
    }
    const href = this.win.location?.href;
    if (
      typeof href === 'string' &&
      (href.startsWith('http://') || href.startsWith('https://'))
    ) {
      return href;
    }
    if (this.explicitHostname) {
      return `https://${this.explicitHostname}/`;
    }
    return '';
  }

  private getCurrentHostname(url: string): string {
    if (this.explicitHostname) {
      return this.explicitHostname;
    }
    const fromUrl = url ? normalizeHostname(url) : '';
    if (fromUrl) {
      return fromUrl;
    }
    const rawHost =
      typeof this.win.location?.hostname === 'string'
        ? this.win.location.hostname
        : '';
    return normalizeHostname(rawHost);
  }

  private hasPotentialSubframeMatch(): boolean {
    const url = this.getCurrentUrl();
    const hostname = this.getCurrentHostname(url);
    if (this.legacyFindAdapterFn) {
      return this.legacyFindAdapterFn(hostname) !== null;
    }
    if (!url) {
      return false;
    }
    if (this.legacyFindMatchingStylesFn) {
      return this.legacyFindMatchingStylesFn(url).all.length > 0;
    }
    if (this.hasCustomFindMatchingStyleIdsFn) {
      return this.findMatchingStyleIdsFn(url).styleIds.length > 0;
    }
    return hasCuratedMatchForUrl(url);
  }

  private persistFastCache(params: {
    readonly hostname: string;
    readonly enabled: boolean;
    readonly config: EffectiveSiteConfig;
    readonly engine: ActiveEngine;
    readonly styleIds: readonly string[];
    readonly urlBucket: string;
    readonly customCssHash: string;
    readonly css: string;
  }): void {
    if (this.disableFastCache || !params.hostname) {
      return;
    }

    const extVersion = getExtensionVersion();
    const adaptiveFlags = computeAdaptiveCacheFlags(
      params.config,
      params.engine,
    );
    const sig = buildFastCacheSignature({
      enabled: params.enabled,
      flavor: params.config.flavor,
      accent: params.config.accent,
      oledCrust: params.config.oledCrust,
      engine: params.engine,
      styleIds: params.styleIds,
      urlBucket: params.urlBucket,
      customCssHash: params.customCssHash,
      extVersion,
      adaptiveFlags,
    });
    const cacheKey = `${params.hostname}|${sig}|${params.css.length}`;
    if (
      (cacheKey === this.lastWrittenCacheKey &&
        this.pendingFastCacheWrite === null) ||
      this.pendingFastCacheWrite?.cacheKey === cacheKey
    ) {
      return;
    }

    const palette = getFlavorPalette(
      params.config.flavor,
      params.config.oledCrust,
    );
    const entry: FastThemeCacheEntry = {
      v: 1,
      extVersion,
      hostname: params.hostname,
      enabled: params.enabled,
      flavor: params.config.flavor,
      accent: params.config.accent,
      oledCrust: params.config.oledCrust,
      isDark: params.config.isDark,
      baseBg: palette.colors.base.hex,
      engine: params.engine,
      styleIds: [...params.styleIds],
      urlBucket: params.urlBucket,
      customCssHash: params.customCssHash,
      adaptiveFlags,
      css: params.css,
      savedAt: Date.now(),
    };

    // Tiny disabled markers (~160 B) write synchronously immediately so disabling a site
    // clears any stale enabled cache right away without blocking main-thread paint.
    if (!params.enabled || params.css.length === 0) {
      this.cancelPendingFastCacheWrite();
      writeFastThemeCache(this.win, entry);
      this.lastWrittenCacheKey = cacheKey;
      return;
    }

    // Non-empty CSS payloads defer serialization + dual storage writes out of the
    // critical paint / hot-swap path, coalescing rapid theme changes and flushing
    // synchronously on `pagehide` / `visibilitychange` (bfcache-safe, no `beforeunload`).
    this.pendingFastCacheWrite = { entry, cacheKey };
    this.ensureUnloadFlushListeners();
    this.scheduleFastCacheWrite();
  }

  private scheduleFastCacheWrite(): void {
    if (this.fastCacheWriteHandle !== null || this.destroyed) {
      return;
    }

    const run = () => {
      this.fastCacheWriteHandle = null;
      this.flushFastCacheWrite();
    };

    const ric = (
      this.win as unknown as {
        requestIdleCallback?: (
          cb: () => void,
          opts?: { timeout: number },
        ) => number;
      }
    ).requestIdleCallback;

    if (typeof ric === 'function') {
      const id = ric.call(this.win, run, { timeout: 250 });
      this.fastCacheWriteHandle = { kind: 'idle', id };
    } else {
      const id = Number(setTimeout(run, 0));
      this.fastCacheWriteHandle = { kind: 'timeout', id };
    }
  }

  private cancelFastCacheWriteTimer(): void {
    if (!this.fastCacheWriteHandle) {
      return;
    }
    const { kind, id } = this.fastCacheWriteHandle;
    this.fastCacheWriteHandle = null;
    if (kind === 'idle') {
      const cic = (
        this.win as unknown as { cancelIdleCallback?: (handle: number) => void }
      ).cancelIdleCallback;
      if (typeof cic === 'function') {
        cic.call(this.win, id);
      }
    } else {
      clearTimeout(id);
    }
  }

  private cancelPendingFastCacheWrite(): void {
    this.cancelFastCacheWriteTimer();
    this.pendingFastCacheWrite = null;
  }

  private ensureUnloadFlushListeners(): void {
    if (
      this.unloadFlushHandler === null &&
      typeof this.win.addEventListener === 'function'
    ) {
      this.unloadFlushHandler = () => {
        this.flushFastCacheWrite();
      };
      this.win.addEventListener('pagehide', this.unloadFlushHandler);
    }

    if (
      this.visibilityFlushHandler === null &&
      typeof this.doc.addEventListener === 'function'
    ) {
      this.visibilityFlushHandler = () => {
        if (this.doc.visibilityState === 'hidden') {
          this.flushFastCacheWrite();
        }
      };
      this.doc.addEventListener('visibilitychange', this.visibilityFlushHandler);
    }
  }

  private detachUnloadFlushListeners(): void {
    if (
      this.unloadFlushHandler !== null &&
      typeof this.win.removeEventListener === 'function'
    ) {
      this.win.removeEventListener('pagehide', this.unloadFlushHandler);
      this.unloadFlushHandler = null;
    }
    if (
      this.visibilityFlushHandler !== null &&
      typeof this.doc.removeEventListener === 'function'
    ) {
      this.doc.removeEventListener(
        'visibilitychange',
        this.visibilityFlushHandler,
      );
      this.visibilityFlushHandler = null;
    }
  }

  private matchCuratedStyles(
    url: string,
    hostname: string,
    disabledAdapters: readonly string[],
  ): NormalizedCuratedMatch {
    if (this.legacyFindAdapterFn) {
      const legacyMatch = this.legacyFindAdapterFn(hostname, disabledAdapters);
      if (!legacyMatch) {
        return EMPTY_NORMALIZED_MATCH;
      }
      if (isInlineSiteAdapter(legacyMatch)) {
        return {
          primaryId: legacyMatch.id,
          primaryName: legacyMatch.name,
          styleIds: [legacyMatch.id],
          lazyStyleIds: [],
          customAdapter: legacyMatch,
        };
      }
      return {
        primaryId: legacyMatch.id,
        primaryName: legacyMatch.name,
        styleIds: [legacyMatch.id],
        lazyStyleIds: [legacyMatch.id],
        customAdapter: null,
      };
    }

    if (!url) {
      return EMPTY_NORMALIZED_MATCH;
    }

    if (this.legacyFindMatchingStylesFn) {
      const legacy = this.legacyFindMatchingStylesFn(url, disabledAdapters);
      if (legacy.all.length === 0) {
        return EMPTY_NORMALIZED_MATCH;
      }
      const primary = legacy.primary ?? legacy.all[0] ?? null;
      return {
        primaryId: primary?.id ?? null,
        primaryName: primary?.name ?? null,
        styleIds: legacy.all.map((m) => m.id),
        lazyStyleIds: legacy.upstreamIds,
        customAdapter: legacy.customAdapter,
      };
    }

    const res = this.findMatchingStyleIdsFn(url, disabledAdapters);
    if (res.styleIds.length === 0) {
      return EMPTY_NORMALIZED_MATCH;
    }
    return {
      primaryId: res.primaryId ?? res.styleIds[0] ?? null,
      primaryName: null,
      styleIds: res.styleIds,
      lazyStyleIds: res.styleIds,
      customAdapter: null,
    };
  }

  private activateAdaptive(
    effectiveConfig: EffectiveSiteConfig,
    startMs: number,
    urlBucket: string,
    customCssHash: string,
  ): PageDiagnostics {
    this.activeEngine = 'adaptive';
    this.activeAdapterId = null;
    this.activeAdapterName = null;
    this.matchedStyleIds = [];
    this.upstreamMountedKey = null;

    const palette = getFlavorPalette(
      effectiveConfig.flavor,
      effectiveConfig.oledCrust,
    );
    const engineCss = buildAdaptiveCss(effectiveConfig);
    const fullCss = composeThemeCss(effectiveConfig, engineCss);

    this.injector.applyCss(fullCss, {
      flavor: effectiveConfig.flavor,
      accent: effectiveConfig.accent,
      engine: 'adaptive',
      isDark: effectiveConfig.isDark,
    });

    this.persistFastCache({
      hostname: effectiveConfig.hostname,
      enabled: true,
      config: effectiveConfig,
      engine: 'adaptive',
      styleIds: [],
      urlBucket,
      customCssHash,
      css: fullCss,
    });

    this.lastInjectionMs = roundMs(nowMs() - startMs);

    if (this.adaptive.isActive()) {
      this.adaptive.update(effectiveConfig, palette);
    } else {
      this.adaptive.start(effectiveConfig, palette);
    }

    return this.getDiagnostics();
  }

  private async applyUpstreamStylesAsync(params: {
    readonly generation: number;
    readonly startMs: number;
    readonly url: string;
    readonly hostname: string;
    readonly urlBucket: string;
    readonly customCssHash: string;
    readonly upstreamKey: string;
    readonly upstreamIds: readonly string[];
    readonly allStyleIds: readonly string[];
    readonly customAdapter: SiteAdapter | null;
    readonly effectiveConfig: EffectiveSiteConfig;
    readonly settings: ExtensionSettings;
    readonly rootMeta: RootThemeMetadata;
  }): Promise<PageDiagnostics> {
    const {
      generation,
      startMs,
      url,
      hostname,
      urlBucket,
      customCssHash,
      upstreamKey,
      upstreamIds,
      allStyleIds,
      customAdapter,
      effectiveConfig,
      settings,
      rootMeta,
    } = params;

    let res: ExtResponseFor<'GET_STYLE_CSS'>;
    try {
      res = await this.fetchStyleCssFn({
        styleIds: upstreamIds,
        url,
        flavor: effectiveConfig.flavor,
        accent: effectiveConfig.accent,
        oledCrust: effectiveConfig.oledCrust,
      });
    } catch (err) {
      res = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Discard stale responses if another apply/teardown/destroy ran while IPC was in flight.
    if (this.destroyed || generation !== this.applyGeneration) {
      return this.getDiagnostics();
    }

    try {
      if (res.ok && res.css.trim().length > 0) {
        let finalCss = composeUpstreamThemeCss(
          res.css,
          effectiveConfig.customCss,
        );

        // Defensive support if a custom inline adapter ever co-matched an upstream bundle
        if (customAdapter) {
          const palette = getFlavorPalette(
            effectiveConfig.flavor,
            effectiveConfig.oledCrust,
          );
          const customCss = this.renderAdapterCssFn(customAdapter, {
            hostname: effectiveConfig.hostname,
            flavor: effectiveConfig.flavor,
            accent: effectiveConfig.accent,
            isDark: effectiveConfig.isDark,
            oledCrust: effectiveConfig.oledCrust,
            palette,
            settings,
            effectiveConfig,
          });
          if (customCss.trim()) {
            finalCss = composeUpstreamThemeCss(
              `${res.css}\n${customCss}`,
              effectiveConfig.customCss,
            );
          }
        }

        this.injector.applyCss(finalCss, rootMeta);
        this.injector.setPending(false);
        this.upstreamMountedKey = upstreamKey;
        this.persistFastCache({
          hostname,
          enabled: true,
          config: effectiveConfig,
          engine: 'curated',
          styleIds: allStyleIds,
          urlBucket,
          customCssHash,
          css: finalCss,
        });
        this.lastInjectionMs = roundMs(nowMs() - startMs);
        return this.getDiagnostics();
      }

      // No matching section CSS or fetch failure: ALWAYS release pending veil cleanly!
      this.injector.setPending(false);
      this.upstreamMountedKey = null;
      if (
        this.topFrame &&
        effectiveConfig.mode === 'auto' &&
        effectiveConfig.adaptiveFallback
      ) {
        return this.activateAdaptive(
          effectiveConfig,
          startMs,
          urlBucket,
          customCssHash,
        );
      }

      this.activeEngine = 'off';
      this.activeAdapterId = null;
      this.activeAdapterName = null;
      this.matchedStyleIds = [];
      this.injector.teardown();
      this.injector.setDisabled(true);
      this.lastInjectionMs = roundMs(nowMs() - startMs);
      return this.getDiagnostics();
    } finally {
      if (generation === this.applyGeneration) {
        this.pendingApplyPromise = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Observer Callbacks
  // -------------------------------------------------------------------------

  private handleSystemThemeChange(prefersDark: boolean): void {
    if (
      this.destroyed ||
      (this.prefersDarkResolved && this.prefersDark === prefersDark)
    ) {
      return;
    }
    this.prefersDark = prefersDark;
    this.prefersDarkResolved = true;
    if (this.currentSettings?.autoSystemTheme) {
      this.applySettings(this.currentSettings);
    }
  }

  /**
   * Immediate (0ms, pre-paint) integrity check triggered on SPA navigation events
   * (`turbo:before-render`, `turbo:render`, `turbo:load`, `yt-navigate-start`,
   * `yt-navigate-finish`, `popstate`) or root `data-ctp-*` attribute mutations.
   */
  private handleImmediateIntegrityCheck(): void {
    if (this.destroyed) {
      return;
    }

    const latestUrl = this.getCurrentUrl();
    if (latestUrl && latestUrl !== this.lastUrl && this.currentSettings) {
      this.applySettings(this.currentSettings);
      return;
    }

    if (this.activeEngine !== 'off') {
      this.injector.ensureIntact();
      if (this.activeEngine === 'adaptive') {
        this.adaptive.ensureIntact();
      }
    }

    const fileIconsBridge = this.getFileIconsBridge();
    if (fileIconsBridge && fileIconsBridge.getActiveProvider() !== null) {
      fileIconsBridge.ensureIntact?.();
      fileIconsBridge.rescanSync();
    }
  }

  private handleBfcacheRestore(): void {
    if (this.destroyed) {
      return;
    }
    this.handleImmediateIntegrityCheck();
    void this.loadSettingsFn(true)
      .then((freshSettings) => {
        if (!this.destroyed) {
          this.applySettings(freshSettings);
        }
      })
      .catch(() => {
        // Never surface unhandled promise rejections inside host page contexts.
      });
  }

  private handleHydrationCheck(): void {
    if (this.destroyed) {
      return;
    }

    // Re-evaluate section/URL matches if SPA routing changed `location.href`
    const latestUrl = this.getCurrentUrl();
    if (latestUrl && latestUrl !== this.lastUrl && this.currentSettings) {
      this.applySettings(this.currentSettings);
      return;
    }

    const fileIconsBridge = this.getFileIconsBridge();
    if (fileIconsBridge && fileIconsBridge.getActiveProvider() !== null) {
      fileIconsBridge.ensureIntact?.();
    }

    if (this.activeEngine === 'off') {
      return;
    }

    this.injector.ensureIntact();

    if (this.activeEngine === 'adaptive' && this.currentConfig) {
      if (!this.adaptive.isActive()) {
        const palette = getFlavorPalette(
          this.currentConfig.flavor,
          this.currentConfig.oledCrust,
        );
        this.adaptive.start(this.currentConfig, palette);
      } else {
        this.adaptive.ensureIntact();
      }
    }
  }
}

export function createContentController(
  options?: ContentControllerOptions,
): ContentThemeController {
  return new ContentThemeController(options);
}

// ---------------------------------------------------------------------------
// Zero-FOUC Top-Level Bootstrap (Guarded for Non-Browser / Unit Test Imports)
// ---------------------------------------------------------------------------

function isThemeableBrowserDocument(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof location === 'undefined'
  ) {
    return false;
  }
  return location.protocol === 'http:' || location.protocol === 'https:';
}

if (isThemeableBrowserDocument() && isExtensionContext()) {
  const topFrame = isTopFrame(window);
  if (shouldBootstrapFrame(location.href, topFrame)) {
    // 1. Kick off storage.local.get at T = 0.0ms
    const initialSettingsPromise = loadSettings();
    const controller = createContentController({ isTopFrame: topFrame });
    // 2. controller.start() synchronously primes full cached CSS (or data-ctp-disabled="1")
    //    at T = 0.1ms BEFORE awaiting initialSettingsPromise!
    void controller.start(initialSettingsPromise);
  }
}
