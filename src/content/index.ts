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
  ADAPTER_METADATA,
  findMatchingStylesForUrl,
  renderAdapterCss,
  type MatchedStylesResult,
} from '../adapters/index';
import { isExtensionContext } from '../shared/browser-api';
import { createDefaultSettings } from '../shared/defaults';
import { matchFileExplorerProvider } from '../shared/file-icons';
import {
  onRuntimeMessage,
  requestStyleCss,
  type TypedMessageHandler,
} from '../shared/messaging';
import { getFlavorPalette } from '../shared/palette';
import {
  findMatchingSiteRule,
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
  computeUrlBucket,
  hashCustomCss,
  readFastThemeCache,
  writeFastThemeCache,
  type FastThemeCacheEntry,
} from './fast-cache';
import {
  FileExplorerIconsEngine,
  type FileIconsPackFetcher,
} from './file-explorer-icons';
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
export {
  buildIconVariableRule,
  buildPlatformIconCss,
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  FILE_ICONS_STYLE_ID,
  FileExplorerIconsEngine,
  getReplacementsForProvider,
  ICON_CSS_VAR,
  OPEN_ICON_CSS_VAR,
  PROVIDER_REPLACEMENTS,
  resetFileIconsPackCache,
  type FileExplorerIconsEngineOptions,
  type FileExplorerIconsSyncParams,
  type FileIconsPackFetcher,
  type ReplacementSelectorSet,
} from './file-explorer-icons';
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

export interface EngineResolution {
  readonly activeEngine: ActiveEngine;
  readonly adapter: SiteAdapterMetadata | null;
}

function isMatchedStylesResult(
  value: SiteAdapterMetadata | SiteAdapter | MatchedStylesResult | null,
): value is MatchedStylesResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    'primary' in value &&
    'all' in value &&
    Array.isArray((value as MatchedStylesResult).all)
  );
}

/**
 * Pure resolution from effective site config + optional curated match to active engine.
 * Accepts either a full `MatchedStylesResult` or a single `SiteAdapterMetadata`/`SiteAdapter`.
 */
export function resolveActiveEngine(
  config: EffectiveSiteConfig,
  matched: SiteAdapterMetadata | SiteAdapter | MatchedStylesResult | null,
  allowAdaptive = true,
): EngineResolution {
  const resolvedPrimary = isMatchedStylesResult(matched)
    ? (matched.primary ?? matched.all[0] ?? null)
    : matched;
  const hasCuratedMatch = isMatchedStylesResult(matched)
    ? matched.all.length > 0
    : matched !== null;

  if (!config.enabled) {
    return { activeEngine: 'off', adapter: null };
  }

  switch (config.mode) {
    case 'off':
      return { activeEngine: 'off', adapter: null };

    case 'curated':
      return hasCuratedMatch
        ? { activeEngine: 'curated', adapter: resolvedPrimary }
        : { activeEngine: 'off', adapter: null };

    case 'adaptive':
      return allowAdaptive
        ? { activeEngine: 'adaptive', adapter: null }
        : { activeEngine: 'off', adapter: null };

    case 'auto':
    default:
      if (hasCuratedMatch) {
        return { activeEngine: 'curated', adapter: resolvedPrimary };
      }
      if (config.adaptiveFallback && allowAdaptive) {
        return { activeEngine: 'adaptive', adapter: null };
      }
      return { activeEngine: 'off', adapter: null };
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
  readonly findMatchingStylesFn?: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => MatchedStylesResult;
  /**
   * Optional legacy single-adapter matcher (for unit tests injecting custom mocks).
   * Ignored when `findMatchingStylesFn` is provided.
   */
  readonly findAdapterFn?: (
    hostname: string,
    disabledAdapters?: readonly string[],
  ) => SiteAdapter | SiteAdapterMetadata | null;
  readonly fetchStyleCssFn?: (
    params: StyleCssRequestParams,
  ) => Promise<ExtResponseFor<'GET_STYLE_CSS'>>;
  readonly fetchFileIconsPackFn?: FileIconsPackFetcher;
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

const EMPTY_MATCH: MatchedStylesResult = Object.freeze({
  primary: null,
  overlays: Object.freeze([]),
  all: Object.freeze([]),
  upstreamIds: Object.freeze([]),
  customAdapter: null,
});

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
  private readonly findMatchingStylesFn: (
    url: string,
    disabledAdapters?: readonly string[],
  ) => MatchedStylesResult;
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
  private readonly fileIcons: FileExplorerIconsEngine;
  private readonly observer: PageEnvironmentObserver;

  private started = false;
  private destroyed = false;
  private prefersDark: boolean;
  private currentSettings: ExtensionSettings | null = null;
  private currentConfig: EffectiveSiteConfig | null = null;
  private activeEngine: ActiveEngine = 'off';
  private activeAdapter: SiteAdapterMetadata | null = null;
  private matchedStyleIds: string[] = [];
  private lastInjectionMs = 0;
  private lastUrl = '';

  private applyGeneration = 0;
  private upstreamMountedKey: string | null = null;
  private pendingApplyPromise: Promise<PageDiagnostics> | null = null;

  private primedEntry: FastThemeCacheEntry | null = null;
  private primedSignature: string | null = null;
  private lastWrittenCacheKey = '';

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
    this.findMatchingStylesFn =
      options.findMatchingStylesFn ?? findMatchingStylesForUrl;
    this.legacyFindAdapterFn = options.findMatchingStylesFn
      ? undefined
      : options.findAdapterFn;
    this.fetchStyleCssFn = options.fetchStyleCssFn ?? requestStyleCss;
    this.renderAdapterCssFn = options.renderAdapterCssFn ?? renderAdapterCss;
    this.getAdaptersMetadataFn =
      options.getAdaptersMetadataFn ?? (() => ADAPTER_METADATA);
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

    this.fileIcons = new FileExplorerIconsEngine({
      doc: this.doc,
      win: this.win,
      fetchPackFn: options.fetchFileIconsPackFn,
      disableObserver: this.disableObservers,
      onCspFallbackCss: (css) => {
        this.injector.setSupplementaryFallbackCss(css);
      },
    });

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
      },
      { doc: this.doc, win: this.win },
    );

    this.prefersDark = getSystemPrefersDark(this.win);
    this.lastUrl = this.getCurrentUrl();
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
    const cached = readFastThemeCache(this.win, url, hostname);
    if (!cached) {
      return null;
    }

    if (!cached.enabled) {
      this.injector.setDisabled(true);
      this.activeEngine = 'off';
      this.activeAdapter = null;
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

    if (!this.started) {
      this.started = true;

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
    return this.flushPendingApply();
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
      this.prefersDark,
    );
    this.currentConfig = effectiveConfig;

    // Sync File Explorer Icons (top-frame only, zero IPC unless enabled & matched on host)
    const matchedSiteRule = findMatchingSiteRule(settings.siteRules, hostname);
    const siteToggleEnabled = matchedSiteRule
      ? matchedSiteRule.rule.enabled
      : true;
    const fileIconsProvider =
      this.topFrame && settings.globalEnabled && siteToggleEnabled
        ? matchFileExplorerProvider(hostname, effectiveConfig.fileExplorerIcons)
        : null;

    this.fileIcons.sync({
      provider: fileIconsProvider,
      flavor: effectiveConfig.flavor,
      specificFolders: effectiveConfig.fileExplorerIcons.specificFolders,
      monochrome: effectiveConfig.fileExplorerIcons.monochrome,
    });

    const matched =
      effectiveConfig.enabled && effectiveConfig.mode !== 'adaptive'
        ? this.matchCuratedStyles(url, hostname, effectiveConfig.disabledAdapters)
        : EMPTY_MATCH;

    const { activeEngine, adapter } = resolveActiveEngine(
      effectiveConfig,
      matched,
      this.topFrame,
    );

    const styleIds = activeEngine === 'curated' ? matched.all.map((m) => m.id) : [];
    const urlBucket = computeUrlBucket(url);
    const customCssHash = hashCustomCss(effectiveConfig.customCss);
    const expectedSignature = buildFastCacheSignature({
      enabled: activeEngine !== 'off',
      flavor: effectiveConfig.flavor,
      accent: effectiveConfig.accent,
      oledCrust: effectiveConfig.oledCrust,
      engine: activeEngine,
      styleIds,
      urlBucket,
      customCssHash,
    });

    // Consume synchronously primed fast-cache state once on reconciliation
    const primedSig = this.primedSignature;
    const primedEntry = this.primedEntry;
    this.primedSignature = null;
    this.primedEntry = null;

    this.activeEngine = activeEngine;
    this.activeAdapter = adapter;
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
          matched.upstreamIds.length > 0 ? matched.upstreamIds.join(',') : null;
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

    // Path A: Upstream compiled bundle(s) lazy-loaded via background `GET_STYLE_CSS`
    if (matched.upstreamIds.length > 0) {
      const upstreamKey = matched.upstreamIds.join(',');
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
        upstreamIds: matched.upstreamIds,
        allStyleIds: styleIds,
        customAdapter: matched.customAdapter,
        effectiveConfig,
        settings,
        rootMeta,
      });

      this.pendingApplyPromise = fetchPromise;
      return this.getDiagnostics();
    }

    // Path B: Custom inline adapter (`discord`, `gitlab`, or unit-test mock adapter)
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

    // Defensive fallback if a curated match had neither upstream IDs nor custom CSS
    this.activeEngine = 'off';
    this.activeAdapter = null;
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
    return this.flushPendingApply();
  }

  /**
   * Await any in-flight async upstream `GET_STYLE_CSS` or `GET_FILE_ICONS_PACK` fetches.
   */
  public async flushPendingApply(): Promise<PageDiagnostics> {
    const tasks: Promise<unknown>[] = [];
    if (this.pendingApplyPromise) {
      tasks.push(this.pendingApplyPromise);
    }
    if (this.fileIcons.hasPending()) {
      tasks.push(this.fileIcons.flushPending());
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
        this.prefersDark,
      );

    return {
      hostname,
      enabled: this.activeEngine !== 'off',
      activeEngine: this.activeEngine,
      adapterId: this.activeAdapter?.id ?? null,
      adapterName: this.activeAdapter?.name ?? null,
      matchedStyleIds: [...this.matchedStyleIds],
      flavor: config.flavor,
      accent: config.accent,
      injectionMs: this.lastInjectionMs,
      styleBytes:
        this.activeEngine === 'off' ? 0 : this.injector.getStyleBytes(),
      adaptiveNodesStyled:
        this.activeEngine === 'adaptive' ? this.adaptive.getStyledCount() : 0,
      fileIconsCount: this.fileIcons.getStyledCount(),
      fileIconsProvider: this.fileIcons.getActiveProvider(),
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
        if (this.pendingApplyPromise || this.fileIcons.hasPending()) {
          return this.flushPendingApply().then((diagnostics) => ({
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
    this.activeEngine = 'off';
    this.activeAdapter = null;
    this.matchedStyleIds = [];
    this.fileIcons.teardown();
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
    this.teardown();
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
    return this.fileIcons.rescanSync();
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

  public getFileExplorerIcons(): FileExplorerIconsEngine {
    return this.fileIcons;
  }

  public isInTopFrame(): boolean {
    return this.topFrame;
  }

  // -------------------------------------------------------------------------
  // Internal Orchestration Helpers
  // -------------------------------------------------------------------------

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

    const sig = buildFastCacheSignature({
      enabled: params.enabled,
      flavor: params.config.flavor,
      accent: params.config.accent,
      oledCrust: params.config.oledCrust,
      engine: params.engine,
      styleIds: params.styleIds,
      urlBucket: params.urlBucket,
      customCssHash: params.customCssHash,
    });
    const cacheKey = `${params.hostname}|${sig}|${params.css.length}`;
    if (cacheKey === this.lastWrittenCacheKey) {
      return;
    }

    const palette = getFlavorPalette(
      params.config.flavor,
      params.config.oledCrust,
    );
    const entry: FastThemeCacheEntry = {
      v: 1,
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
      css: params.css,
      savedAt: Date.now(),
    };

    writeFastThemeCache(this.win, entry);
    this.lastWrittenCacheKey = cacheKey;
  }

  private matchCuratedStyles(
    url: string,
    hostname: string,
    disabledAdapters: readonly string[],
  ): MatchedStylesResult {
    if (this.legacyFindAdapterFn) {
      const legacyMatch = this.legacyFindAdapterFn(hostname, disabledAdapters);
      if (!legacyMatch) {
        return EMPTY_MATCH;
      }
      if (isInlineSiteAdapter(legacyMatch)) {
        return {
          primary: legacyMatch,
          overlays: [],
          all: [legacyMatch],
          upstreamIds: [],
          customAdapter: legacyMatch,
        };
      }
      return {
        primary: legacyMatch,
        overlays: [],
        all: [legacyMatch],
        upstreamIds: legacyMatch.source === 'upstream' ? [legacyMatch.id] : [],
        customAdapter: null,
      };
    }

    if (!url) {
      return EMPTY_MATCH;
    }
    return this.findMatchingStylesFn(url, disabledAdapters);
  }

  private activateAdaptive(
    effectiveConfig: EffectiveSiteConfig,
    startMs: number,
    urlBucket: string,
    customCssHash: string,
  ): PageDiagnostics {
    this.activeEngine = 'adaptive';
    this.activeAdapter = null;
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
      this.activeAdapter = null;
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
    if (this.destroyed || this.prefersDark === prefersDark) {
      return;
    }
    this.prefersDark = prefersDark;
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
    }

    if (this.fileIcons.getActiveProvider() !== null) {
      this.fileIcons.ensureIntact();
      this.fileIcons.rescanSync();
    }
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

    if (this.fileIcons.getActiveProvider() !== null) {
      this.fileIcons.ensureIntact();
    }

    if (this.activeEngine === 'off') {
      return;
    }

    this.injector.ensureIntact();

    if (
      this.activeEngine === 'adaptive' &&
      this.currentConfig &&
      !this.adaptive.isActive()
    ) {
      const palette = getFlavorPalette(
        this.currentConfig.flavor,
        this.currentConfig.oledCrust,
      );
      this.adaptive.start(this.currentConfig, palette);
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
  // 1. Kick off storage.local.get at T = 0.0ms
  const initialSettingsPromise = loadSettings();
  const controller = createContentController();
  // 2. controller.start() synchronously primes full cached CSS (or data-ctp-disabled="1")
  //    at T = 0.1ms BEFORE awaiting initialSettingsPromise!
  void controller.start(initialSettingsPromise);
}
