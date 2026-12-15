/**
 * Content Script Bootstrap & Catppuccin Theme Engine Orchestrator (`run_at: "document_start"`).
 *
 * Responsibilities:
 * - Kicks off `loadSettings()` immediately at top-level evaluation for zero-FOUC paint.
 * - Matches `location.href` against all 130 curated entries (127 upstream `catppuccin/userstyles`
 *   including YouTube PR #2341 + `seventv-twitch` overlay + 2 custom adapters `discord`/`gitlab`).
 * - For upstream curated styles: stamps an instant zero-FOUC root backdrop synchronously,
 *   fetches exact compiled CSS via `GET_STYLE_CSS` from `background.js` (with `applyGeneration`
 *   race protection), and injects pure upstream CSS (+ optional per-site `customCss`) with
 *   automatic CSP fallback.
 * - For custom inline adapters (`discord`, `gitlab`): renders synchronously at `document_start`.
 * - Runs Adaptive Universal Engine ONLY in the top frame (`window === window.top`), never
 *   inside arbitrary third-party iframes; curated styles run in iframes when section rules match.
 * - Handles `GET_TAB_DIAGNOSTICS`, `REAPPLY_THEME`, and `GET_ADAPTERS` runtime messages
 *   (subframes reapply silently without hijacking top-frame tab diagnostics).
 * - Exports a fully injectable, testable `ContentThemeController` API.
 */

import {
  ADAPTER_METADATA,
  findMatchingStylesForUrl,
  renderAdapterCss,
  type MatchedStylesResult,
} from '../adapters/index';
import { isExtensionContext } from '../shared/browser-api';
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
  detectPageNonce,
  isStyleBlockedByCsp,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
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
 * Adaptive theming runs ONLY in the top frame (`window === window.top`), never
 * inside arbitrary third-party iframes.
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
  readonly renderAdapterCssFn?: (
    adapter: SiteAdapter,
    ctx: AdapterRenderContext,
  ) => string;
  readonly getAdaptersMetadataFn?: () => readonly SiteAdapterMetadata[];
  readonly fallbackTransport?: FallbackTransport;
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
  private readonly disableObservers: boolean;

  private readonly injector: StyleInjector;
  private readonly adaptive: AdaptiveHarmonizer;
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

    this.observer = new PageEnvironmentObserver(
      {
        onSystemThemeChange: (prefersDark) => {
          this.handleSystemThemeChange(prefersDark);
        },
        onHydrationCheck: () => {
          this.handleHydrationCheck();
        },
      },
      { doc: this.doc, win: this.win },
    );

    this.prefersDark = getSystemPrefersDark(this.win);
    this.lastUrl = this.getCurrentUrl();
  }

  /**
   * Start the controller: attach runtime listeners & observers and apply initial settings.
   * Pass an already-in-flight `loadSettings()` promise from top-level `document_start`
   * to achieve minimum possible first-paint latency.
   */
  public async start(
    initialSettingsPromise?: Promise<ExtensionSettings>,
  ): Promise<PageDiagnostics> {
    if (this.destroyed) {
      return this.getDiagnostics();
    }

    if (!this.started) {
      this.started = true;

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
    if (this.pendingApplyPromise) {
      return this.pendingApplyPromise;
    }
    return this.getDiagnostics();
  }

  /**
   * Resolve config, match curated styles (128 upstream + 2 custom) or adaptive engine,
   * stamp zero-FOUC styles synchronously, and initiate race-safe `GET_STYLE_CSS` fetch
   * when an upstream compiled bundle matches.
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

    const matched =
      effectiveConfig.enabled && effectiveConfig.mode !== 'adaptive'
        ? this.matchCuratedStyles(url, hostname, effectiveConfig.disabledAdapters)
        : EMPTY_MATCH;

    const { activeEngine, adapter } = resolveActiveEngine(
      effectiveConfig,
      matched,
      this.topFrame,
    );

    this.activeEngine = activeEngine;
    this.activeAdapter = adapter;

    if (activeEngine === 'off') {
      this.matchedStyleIds = [];
      this.upstreamMountedKey = null;
      if (this.adaptive.isActive()) {
        this.adaptive.teardown();
      }
      this.injector.teardown();
      this.lastInjectionMs = roundMs(nowMs() - startMs);
      return this.getDiagnostics();
    }

    if (activeEngine === 'adaptive') {
      this.matchedStyleIds = [];
      this.upstreamMountedKey = null;
      return this.activateAdaptive(effectiveConfig, startMs);
    }

    // --- Curated Engine ---
    if (this.adaptive.isActive()) {
      this.adaptive.teardown();
    }

    const rootMeta: RootThemeMetadata = {
      flavor: effectiveConfig.flavor,
      accent: effectiveConfig.accent,
      engine: 'curated',
      isDark: effectiveConfig.isDark,
    };

    const styleIds = matched.all.map((m) => m.id);
    this.matchedStyleIds = styleIds;

    // Path A: Upstream compiled bundle(s) lazy-loaded via background `GET_STYLE_CSS`
    if (matched.upstreamIds.length > 0) {
      const upstreamKey = matched.upstreamIds.join(',');

      // On first paint or site transition, stamp instant zero-FOUC root backdrop
      // synchronously; on live flavor/accent hot-swap for the same site, preserve the
      // currently mounted stylesheet during the ~1-2ms IPC so there is zero unstyled flash.
      if (this.upstreamMountedKey !== upstreamKey) {
        const backdropCss = buildInstantBackdropCss(effectiveConfig);
        this.injector.applyCss(backdropCss, rootMeta);
      } else {
        this.injector.stampRootAttributes(rootMeta);
      }

      const fetchPromise = this.applyUpstreamStylesAsync({
        generation,
        startMs,
        url,
        upstreamKey,
        upstreamIds: matched.upstreamIds,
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
      this.lastInjectionMs = roundMs(nowMs() - startMs);
      return this.getDiagnostics();
    }

    // Defensive fallback if a curated match had neither upstream IDs nor custom CSS
    this.activeEngine = 'off';
    this.activeAdapter = null;
    this.matchedStyleIds = [];
    this.injector.teardown();
    this.lastInjectionMs = roundMs(nowMs() - startMs);
    return this.getDiagnostics();
  }

  /**
   * Re-read latest settings (or apply provided settings) and return fresh diagnostics
   * once any async upstream style fetch has completed.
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
    if (this.pendingApplyPromise) {
      return this.pendingApplyPromise;
    }
    return this.getDiagnostics();
  }

  /**
   * Await any in-flight async upstream `GET_STYLE_CSS` fetch (useful in tests & UI telemetry).
   */
  public async flushPendingApply(): Promise<PageDiagnostics> {
    if (this.pendingApplyPromise) {
      return this.pendingApplyPromise;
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
        if (this.pendingApplyPromise) {
          return this.pendingApplyPromise.then((diagnostics) => ({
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
   * Remove all injected styles and adaptive attributes while keeping listeners attached.
   */
  public teardown(): void {
    this.applyGeneration++;
    this.pendingApplyPromise = null;
    this.upstreamMountedKey = null;
    this.activeEngine = 'off';
    this.activeAdapter = null;
    this.matchedStyleIds = [];
    this.adaptive.teardown();
    this.injector.teardown();
  }

  /**
   * Completely tear down styles, observers, and runtime subscriptions.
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

  public flushFallback(): Promise<void> {
    return this.injector.flushFallback();
  }

  public getInjector(): StyleInjector {
    return this.injector;
  }

  public getAdaptiveHarmonizer(): AdaptiveHarmonizer {
    return this.adaptive;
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
    readonly upstreamKey: string;
    readonly upstreamIds: readonly string[];
    readonly customAdapter: SiteAdapter | null;
    readonly effectiveConfig: EffectiveSiteConfig;
    readonly settings: ExtensionSettings;
    readonly rootMeta: RootThemeMetadata;
  }): Promise<PageDiagnostics> {
    const {
      generation,
      startMs,
      url,
      upstreamKey,
      upstreamIds,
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
        this.upstreamMountedKey = upstreamKey;
        this.lastInjectionMs = roundMs(nowMs() - startMs);
        return this.getDiagnostics();
      }

      // No matching section CSS or fetch failure: never leave a bare backdrop stranded.
      this.upstreamMountedKey = null;
      if (
        this.topFrame &&
        effectiveConfig.mode === 'auto' &&
        effectiveConfig.adaptiveFallback
      ) {
        return this.activateAdaptive(effectiveConfig, startMs);
      }

      this.activeEngine = 'off';
      this.activeAdapter = null;
      this.matchedStyleIds = [];
      this.injector.teardown();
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
  // Kick off storage.local.get synchronously at document_start evaluation time
  // before constructing observers or waiting for DOM parsing.
  const initialSettingsPromise = loadSettings();
  const controller = createContentController();
  void controller.start(initialSettingsPromise);
}
