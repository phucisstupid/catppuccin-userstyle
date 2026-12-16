/**
 * Content Script Bootstrap & Catppuccin Theme Engine Orchestrator (`run_at: "document_start"`).
 *
 * Zero-Flash & Lean-Bundle Architecture:
 * 1. T = 0.0ms (Pre-JS): Browser-native MV3 `prepaint/*.css` paints `:root` in Catppuccin `base`.
 * 2. T = 0.1ms (Origin-Isolated Warm Cache): Curated hosts query `GET_WARM_CACHE` via
 *    `background.js` (`TRUSTED_CONTEXTS` `storage.session`, zero host storage) in parallel
 *    with `loadSettings()`; non-curated hosts skip pre-settings SW wakeups completely.
 * 3. Dynamic `adaptive.js` Split: `content.js` NEVER statically imports `adaptive.ts` /
 *    `adaptive-color.ts` / `adaptive-css.ts`. Unadapted sites receive `ctp-adaptive`
 *    (`adaptive.js`) at `document_start`, and live curated -> Auto-theme switches inject
 *    `adaptive.js` on demand via `ENSURE_ADAPTIVE_RUNTIME`.
 * 4. Orphan-Safe MV3 Lifecycle: Every observer, timer, and event callback checks
 *    `isRuntimeAlive()` and silently disconnects without DOM mutations when orphaned after
 *    a Chrome extension update/reload.
 */

import {
  findMatchingStyleIdsForUrl,
  hasCuratedMatchForUrl,
  type MatchedStyleIdsResult,
} from '../adapters/matcher';
import { getExtensionVersion, isExtensionContext } from '../shared/browser-api';
import {
  onContentRuntimeMessage,
  requestStyleCss,
  type ContentMessageHandler,
} from '../shared/messaging-content';
import { getFlavorPalette } from '../shared/palette';
import {
  coerceContentSettings,
  loadContentSettings,
  normalizeHostname,
  subscribeContentSettings,
} from '../shared/storage-light';
import type {
  ActiveEngine,
  EffectiveSiteConfig,
  ExtensionSettings,
  ExtMessage,
  ExtResponse,
  ExtResponseFor,
  PageDiagnostics,
} from '../shared/types';
import type { AdaptiveRuntimeBridge } from './adaptive-bridge';
import { CuratedStyleLoader, type StyleCssRequestParams } from './curated-loader';
import {
  buildEmptyOffDiagnostics,
  buildPageDiagnostics,
  createNonThemeableDocumentDiagnostics,
  disarmPrepaintIfNonThemeableHtmlWrapper,
  isHtmlThemeableDocument,
  isTopFrame,
  nowMs,
  resolveControllerHostname,
  resolveControllerUrl,
  roundMs,
  shouldBootstrapFrame,
} from './diagnostics';
import {
  applyPrimedEntryToInjector,
  loadSettingsWithSubframeContext,
  resolveInitialTopFrameHostname,
  resolveThemePlan,
  shouldAwaitCuratedPrime,
  shouldWriteDisabledWarmMarker,
} from './engine-resolution';
import {
  computeUrlBucket,
  readFastThemeCache,
  WarmCacheWriter,
  type FastThemeCacheEntry,
  type WarmCacheTransport,
} from './fast-cache';
import {
  CONTENT_BOOTSTRAPPED_KEY,
  CONTENT_OBSERVERS_ACTIVE_KEY,
  CONTENT_SETTINGS_ACTIVE_KEY,
  type FileIconsRuntimeBridge,
} from './file-icons-bridge';
import { StyleInjector, type FallbackTransport } from './injector';
import { getSystemPrefersDark, PageEnvironmentObserver } from './observer';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';
import {
  AdaptiveRuntimeSlot,
  FileIconsBridgeCoordinator,
} from './runtime-slots';
import {
  activateAdaptiveEngine,
  activateCuratedEngine,
  reconcileWarmCacheHit,
  type ThemeRunnerHost,
} from './theme-runners';

export interface ContentControllerOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly url?: string;
  readonly hostname?: string;
  readonly isTopFrame?: boolean;
  readonly topFrameHostname?: string;
  readonly loadSettingsFn?: (forceRefresh?: boolean) => Promise<ExtensionSettings>;
  readonly fetchSettingsWithContextFn?: () => Promise<ExtResponseFor<'GET_SETTINGS'>>;
  readonly subscribeSettingsFn?: (listener: (settings: ExtensionSettings) => void) => () => void;
  readonly onMessageFn?: (handler: ContentMessageHandler) => () => void;
  readonly findMatchingStyleIdsFn?: (url: string, disabledAdapters?: readonly string[]) => MatchedStyleIdsResult;
  readonly fetchStyleCssFn?: (params: StyleCssRequestParams) => Promise<ExtResponseFor<'GET_STYLE_CSS'>>;
  readonly adaptiveRuntime?: AdaptiveRuntimeBridge | null;
  readonly ensureAdaptiveRuntimeFn?: () => Promise<ExtResponseFor<'ENSURE_ADAPTIVE_RUNTIME'>>;
  readonly fileIconsBridge?: FileIconsRuntimeBridge | null;
  readonly fallbackTransport?: FallbackTransport;
  readonly warmCacheTransport?: WarmCacheTransport | null;
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
  readonly disableFastCache?: boolean;
  readonly disableObservers?: boolean;
  readonly disableOrderGuard?: boolean;
  readonly sliceBudgetMs?: number;
}

export class ContentThemeController {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly opts: ContentControllerOptions;
  private readonly explicitHostname: string | undefined;
  protected readonly topFrame: boolean;
  private readonly loadSettingsFn: (forceRefresh?: boolean) => Promise<ExtensionSettings>;
  private readonly findMatchingStyleIdsFn: (url: string, disabledAdapters?: readonly string[]) => MatchedStyleIdsResult;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;

  protected readonly injector: StyleInjector;
  private readonly curatedLoader: CuratedStyleLoader;
  private readonly cacheWriter: WarmCacheWriter;
  protected readonly adaptiveSlot: AdaptiveRuntimeSlot;
  protected readonly fileIcons: FileIconsBridgeCoordinator;
  private readonly observer: PageEnvironmentObserver;
  private readonly runnerHost: ThemeRunnerHost;

  private started = false;
  private destroyed = false;
  private setContentSettingsFlag = false;
  private setContentObserversFlag = false;
  private prefersDark = true;
  private prefersDarkResolved = false;
  private currentSettings: ExtensionSettings | null = null;
  private currentConfig: EffectiveSiteConfig | null = null;
  private activeEngine: ActiveEngine = 'off';
  private activeAdapterId: string | null = null;
  private matchedStyleIds: string[] = [];
  private lastInjectionMs = 0;
  private lastUrl = '';
  private applyGeneration = 0;
  private pendingStartPromise: Promise<void> | null = null;
  private resolvePendingStart: (() => void) | null = null;
  private pendingApplyPromise: Promise<PageDiagnostics> | null = null;
  private primedEntry: FastThemeCacheEntry | null = null;
  private primedSignature: string | null = null;
  private unsubSettings: (() => void) | null = null;
  private unsubMessages: (() => void) | null = null;
  private topFrameHostname: string | null = null;

  constructor(options: ContentControllerOptions = {}) {
    this.opts = options;
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.explicitHostname = options.hostname ? normalizeHostname(options.hostname) : undefined;
    this.topFrame = options.isTopFrame ?? isTopFrame(this.win);
    this.loadSettingsFn = options.loadSettingsFn ?? loadContentSettings;
    this.findMatchingStyleIdsFn = options.findMatchingStyleIdsFn ?? findMatchingStyleIdsForUrl;
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
    this.topFrameHostname = resolveInitialTopFrameHostname(
      this.win,
      this.topFrame,
      options.topFrameHostname,
    );

    this.injector = new StyleInjector({
      doc: this.doc,
      fallbackTransport: options.fallbackTransport,
      disableOrderGuard: options.disableOrderGuard,
      isRuntimeAlive: this.isRuntimeAlive,
    });
    this.curatedLoader = new CuratedStyleLoader(options.fetchStyleCssFn ?? requestStyleCss);
    this.cacheWriter = new WarmCacheWriter({
      doc: this.doc,
      win: this.win,
      getTarget: () => this.opts.warmCacheTransport,
      disabled: Boolean(options.disableFastCache),
      isRuntimeAlive: this.isRuntimeAlive,
    });
    this.adaptiveSlot = new AdaptiveRuntimeSlot({
      doc: this.doc,
      win: this.win,
      sliceBudgetMs: options.sliceBudgetMs,
      isRuntimeAlive: this.isRuntimeAlive,
      explicitRuntime: options.adaptiveRuntime,
      explicitEnsureFn: options.ensureAdaptiveRuntimeFn,
    });
    this.fileIcons = new FileIconsBridgeCoordinator({
      win: this.win,
      topFrame: this.topFrame,
      explicitBridge: options.fileIconsBridge,
      onCspFallbackCss: (css) => this.injector.setSupplementaryFallbackCss(css),
      checkAlive: () => !this.destroyed && this.checkAliveOrDetach(),
    });
    this.observer = new PageEnvironmentObserver(
      {
        onSystemThemeChange: (dark) => this.handleSystemThemeChange(dark),
        onHydrationCheck: () => this.handleHydrationCheck(),
        onImmediateIntegrityCheck: () => this.handleImmediateIntegrityCheck(),
        hasRootAttributeDrift: () => this.injector.hasRootAttributeDrift(),
        onBfcacheRestore: () => this.handleBfcacheRestore(),
      },
      { doc: this.doc, win: this.win, isRuntimeAlive: this.isRuntimeAlive },
    );
    this.runnerHost = {
      topFrame: this.topFrame,
      injector: this.injector,
      curatedLoader: this.curatedLoader,
      cacheWriter: this.cacheWriter,
      adaptiveSlot: this.adaptiveSlot,
      isCurrentGeneration: (gen) =>
        !this.destroyed && this.checkAliveOrDetach() && gen === this.applyGeneration,
      setPendingApply: (gen, promise) => {
        if (gen === this.applyGeneration) this.pendingApplyPromise = promise;
      },
      setAdaptiveState: () => {
        this.activeEngine = 'adaptive';
        this.activeAdapterId = null;
        this.matchedStyleIds = [];
      },
      setLastInjectionMs: (ms) => {
        this.lastInjectionMs = ms;
      },
      disableActiveEngines: () => this.disableActiveEngines(),
      getDiagnostics: () => this.getDiagnostics(),
    };
    this.lastUrl = this.getCurrentUrl();
  }

  public async primeFromFastCache(): Promise<FastThemeCacheEntry | null> {
    if (this.opts.disableFastCache || this.destroyed || !this.isRuntimeAlive()) return null;
    const startMs = nowMs();
    const url = this.getCurrentUrl();
    const hostname = this.getCurrentHostname(url);
    const expectedExtVersion = getExtensionVersion();
    const urlBucket = this.isCuratedCandidate(url) ? computeUrlBucket(url) : 'default';

    const cached = await readFastThemeCache(url, {
      hostname,
      urlBucket,
      expectedExtVersion,
      transport: this.opts.warmCacheTransport,
    });
    if (!cached || this.destroyed || !this.isRuntimeAlive() || this.applyGeneration > 0) {
      return null;
    }
    const primed = applyPrimedEntryToInjector(cached, this.topFrame, this.injector);
    if (!primed) return null;
    this.activeEngine = primed.activeEngine;
    this.activeAdapterId = primed.activeAdapterId;
    this.matchedStyleIds = primed.matchedStyleIds;
    if (primed.activeEngine === 'off') this.curatedLoader.reset();
    this.primedEntry = cached;
    this.primedSignature = primed.signature;
    if (cached.enabled) this.lastInjectionMs = roundMs(nowMs() - startMs);
    return cached;
  }

  public start(initialSettingsPromise?: Promise<ExtensionSettings>): Promise<PageDiagnostics> {
    if (this.destroyed || !this.checkAliveOrDetach()) {
      return Promise.resolve(this.getDiagnostics());
    }
    const initialUrl = this.getCurrentUrl();
    if (!this.topFrame && !this.isCuratedCandidate(initialUrl)) {
      return Promise.resolve(buildEmptyOffDiagnostics(this.getCurrentHostname(initialUrl)));
    }

    let resolveWaiter!: () => void;
    const waiter = new Promise<void>((resolve) => {
      resolveWaiter = resolve;
    });
    this.pendingStartPromise = waiter;
    this.resolvePendingStart = resolveWaiter;
    const settleWaiter = (): void => {
      if (this.pendingStartPromise === waiter) {
        this.pendingStartPromise = null;
        this.resolvePendingStart = null;
      }
      resolveWaiter();
    };
    return this.runStart(initialUrl, initialSettingsPromise).finally(settleWaiter);
  }

  private async runStart(
    initialUrl: string,
    initialSettingsPromise?: Promise<ExtensionSettings>,
  ): Promise<PageDiagnostics> {
    const genBefore = this.applyGeneration;
    let primeTask: Promise<FastThemeCacheEntry | null> | null = null;
    if (!this.started) {
      this.started = true;
      this.fileIcons.attachCspBridge();
      if (!this.opts.disableFastCache && this.isCuratedCandidate(initialUrl)) {
        primeTask = this.primeFromFastCache();
      }
      const onMsg = this.opts.onMessageFn ?? onContentRuntimeMessage;
      const subSettings = this.opts.subscribeSettingsFn ?? subscribeContentSettings;
      this.unsubMessages = onMsg((msg) => this.handleMessage(msg));
      this.unsubSettings = subSettings((next) => {
        if (!this.destroyed && this.checkAliveOrDetach()) this.applySettings(next);
      });
      if (this.topFrame) {
        this.win[CONTENT_SETTINGS_ACTIVE_KEY] = true;
        this.setContentSettingsFlag = true;
      }
      if (!this.opts.disableObservers) {
        this.observer.start();
        this.prefersDark = this.observer.getPrefersDark();
        this.prefersDarkResolved = true;
        if (this.topFrame) {
          this.win[CONTENT_OBSERVERS_ACTIVE_KEY] = true;
          this.setContentObserversFlag = true;
        }
      } else {
        this.resolvePrefersDark();
      }
    }

    const settings = await this.loadFrameSettings(initialSettingsPromise);
    if (this.destroyed || !this.checkAliveOrDetach()) return this.getDiagnostics();
    if (this.applyGeneration !== genBefore) {
      return this.awaitPendingApply(false);
    }

    if (primeTask && this.primedSignature === null) {
      const url = this.getCurrentUrl();
      if (
        shouldAwaitCuratedPrime({
          settings,
          url,
          hostname: this.getCurrentHostname(url),
          prefersDark: this.resolvePrefersDark(),
          topFrame: this.topFrame,
          topFrameHostname: this.topFrameHostname,
          findMatchingStyleIdsFn: this.findMatchingStyleIdsFn,
        })
      ) {
        await primeTask.catch(() => null);
        if (this.destroyed || !this.checkAliveOrDetach()) return this.getDiagnostics();
        if (this.applyGeneration !== genBefore) {
          return this.awaitPendingApply(false);
        }
      }
    }

    this.applySettings(settings);
    return this.awaitPendingApply(false);
  }

  public applySettings(settings: ExtensionSettings): PageDiagnostics {
    if (this.destroyed || !this.checkAliveOrDetach()) return this.getDiagnostics();
    const startMs = nowMs();
    const generation = ++this.applyGeneration;
    this.clearPendingStart();
    this.pendingApplyPromise = null;
    this.adaptiveSlot.clearReadyCallback();

    this.currentSettings = settings;
    const url = this.getCurrentUrl();
    const hostname = this.getCurrentHostname(url);
    this.lastUrl = url;

    const prefersDark = this.resolvePrefersDark();
    this.fileIcons.attachCspBridge();
    this.fileIcons.getBridge()?.syncFromSettings(settings, prefersDark);

    const plan = resolveThemePlan({
      settings,
      url,
      hostname,
      prefersDark,
      topFrame: this.topFrame,
      topFrameHostname: this.topFrameHostname,
      hasCustomMatcher: Boolean(this.opts.findMatchingStyleIdsFn),
      findMatchingStyleIdsFn: this.findMatchingStyleIdsFn,
    });
    this.currentConfig = plan.effectiveConfig;

    const primedSig = this.primedSignature;
    const primedEntry = this.primedEntry;
    this.primedSignature = null;
    this.primedEntry = null;

    this.activeEngine = plan.activeEngine;
    this.activeAdapterId = plan.adapterId;
    this.matchedStyleIds = [...plan.styleIds];

    if (
      !this.opts.disableFastCache &&
      primedSig !== null &&
      primedEntry !== null &&
      primedSig === plan.expectedSignature
    ) {
      return reconcileWarmCacheHit(this.runnerHost, plan, generation);
    }

    if (plan.activeEngine === 'off') {
      this.disableActiveEngines();
      if (
        shouldWriteDisabledWarmMarker({
          settings,
          effectiveConfig: plan.effectiveConfig,
          disabledByTopFrame: plan.disabledByTopFrame,
          hasCuratedHostMatch: plan.hasCuratedHostMatch,
          topFrame: this.topFrame,
        })
      ) {
        this.cacheWriter.enqueue({
          url,
          hostname,
          enabled: false,
          config: plan.effectiveConfig,
          engine: 'off',
          styleIds: [],
          urlBucket: plan.cacheBucket,
          customCssHash: plan.customCssHash,
          css: '',
        });
      }
      this.lastInjectionMs = roundMs(nowMs() - startMs);
      return this.getDiagnostics();
    }

    this.injector.setDisabled(false);

    if (plan.activeEngine === 'adaptive') {
      this.matchedStyleIds = [];
      this.curatedLoader.reset();
      return activateAdaptiveEngine(this.runnerHost, url, plan, startMs, generation);
    }

    return activateCuratedEngine(this.runnerHost, {
      generation,
      startMs,
      url,
      hostname,
      plan,
      primedEntry,
    });
  }

  public async reapply(explicitSettings?: ExtensionSettings): Promise<PageDiagnostics> {
    if (this.destroyed || !this.checkAliveOrDetach()) return this.getDiagnostics();
    let targetSettings: ExtensionSettings;
    if (explicitSettings !== undefined) {
      targetSettings = explicitSettings;
    } else {
      const genBefore = this.applyGeneration;
      targetSettings = await this.loadFrameSettings(undefined, true);
      if (this.destroyed || !this.checkAliveOrDetach()) return this.getDiagnostics();
      if (this.applyGeneration !== genBefore) {
        return this.awaitPendingApply(false);
      }
    }
    this.applySettings(targetSettings);
    return this.awaitPendingApply(false);
  }

  public async flushPendingApply(): Promise<PageDiagnostics> {
    const diag = await this.awaitPendingApply();
    await this.flushFastCacheWrite();
    return diag;
  }

  public flushFastCacheWrite(): Promise<boolean> {
    return this.cacheWriter.flush();
  }

  public getDiagnostics(): PageDiagnostics {
    const url = this.getCurrentUrl();
    return buildPageDiagnostics({
      hostname: this.getCurrentHostname(url),
      currentConfig: this.currentConfig,
      currentSettings: this.currentSettings,
      prefersDark: this.resolvePrefersDark(),
      activeEngine: this.activeEngine,
      activeAdapterId: this.activeAdapterId,
      matchedStyleIds: this.matchedStyleIds,
      lastInjectionMs: this.lastInjectionMs,
      styleBytes: this.injector.getStyleBytes(),
      adaptiveNodesStyled: this.adaptiveSlot.getStyledCount(),
      fileIconsBridge: this.fileIcons.getBridge(),
    });
  }

  public handleMessage(message: ExtMessage): Promise<ExtResponse | undefined> | ExtResponse | undefined {
    if (this.destroyed || !this.checkAliveOrDetach()) return undefined;
    switch (message.type) {
      case 'GET_TAB_DIAGNOSTICS':
        if (!this.topFrame) return undefined;
        if (
          this.pendingStartPromise ||
          this.pendingApplyPromise ||
          this.fileIcons.getBridge()?.hasPending()
        ) {
          return this.awaitPendingApply().then((diagnostics) => ({ ok: true as const, diagnostics }));
        }
        return { ok: true, diagnostics: this.getDiagnostics() };
      case 'REAPPLY_THEME': {
        const safeSettings = message.settings
          ? coerceContentSettings(message.settings)
          : undefined;
        if (!this.topFrame) {
          void this.reapply(safeSettings);
          return undefined;
        }
        return this.reapply(safeSettings).then((diagnostics) => ({ ok: true as const, diagnostics }));
      }
      case 'URL_CHANGED':
        if (!this.topFrame) return undefined;
        this.handleUrlChange();
        return { ok: true };
      default:
        return undefined;
    }
  }

  public teardown(): void {
    this.applyGeneration++;
    this.clearPendingStart();
    this.pendingApplyPromise = null;
    this.fileIcons.cancelRescan();
    this.curatedLoader.reset();
    this.primedEntry = null;
    this.primedSignature = null;
    this.cacheWriter.cancel();
    this.activeEngine = 'off';
    this.activeAdapterId = null;
    this.matchedStyleIds = [];
    this.fileIcons.getBridge()?.teardown();
    this.adaptiveSlot.teardown();
    this.injector.teardown();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.started = false;
    this.clearPendingStart();
    this.cacheWriter.destroy();
    this.teardown();
    this.detachLocalListeners();
  }

  private checkAliveOrDetach(): boolean {
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return false;
    }
    return true;
  }

  private detachAsOrphan(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.started = false;
    this.applyGeneration++;
    this.clearPendingStart();
    this.pendingApplyPromise = null;
    this.fileIcons.cancelRescan();
    this.cacheWriter.destroy();
    this.adaptiveSlot.detachAsOrphan();
    this.injector.disconnectWithoutDomMutation();
    this.detachLocalListeners();
  }

  private detachLocalListeners(): void {
    this.fileIcons.detachCspBridge();
    this.observer.stop();
    if (this.setContentSettingsFlag) {
      delete this.win[CONTENT_SETTINGS_ACTIVE_KEY];
      this.setContentSettingsFlag = false;
    }
    if (this.setContentObserversFlag) {
      delete this.win[CONTENT_OBSERVERS_ACTIVE_KEY];
      this.setContentObserversFlag = false;
    }
    if (this.unsubSettings) { this.unsubSettings(); this.unsubSettings = null; }
    if (this.unsubMessages) { this.unsubMessages(); this.unsubMessages = null; }
  }

  private resolvePrefersDark(): boolean {
    if (!this.prefersDarkResolved) {
      this.prefersDark = getSystemPrefersDark(this.win);
      this.prefersDarkResolved = true;
    }
    return this.prefersDark;
  }

  private loadFrameSettings(
    initialSettingsPromise?: Promise<ExtensionSettings>,
    forceRefresh = false,
  ): Promise<ExtensionSettings> {
    return loadSettingsWithSubframeContext({
      topFrame: this.topFrame,
      hasCustomLoadSettings: Boolean(this.opts.loadSettingsFn),
      loadSettingsFn: this.loadSettingsFn,
      explicitFetchSettingsWithContextFn: this.opts.fetchSettingsWithContextFn,
      initialSettingsPromise,
      forceRefresh,
      onTopFrameHostname: (host) => { this.topFrameHostname = host; },
    });
  }

  private isCuratedCandidate(url: string): boolean {
    if (!url) return false;
    return this.opts.findMatchingStyleIdsFn
      ? this.findMatchingStyleIdsFn(url).styleIds.length > 0
      : hasCuratedMatchForUrl(url);
  }

  private disableActiveEngines(): void {
    this.activeEngine = 'off';
    this.activeAdapterId = null;
    this.matchedStyleIds = [];
    this.curatedLoader.reset();
    this.adaptiveSlot.teardown();
    this.injector.teardown();
    this.injector.setDisabled(true);
  }

  private clearPendingStart(): void {
    const resolve = this.resolvePendingStart;
    this.pendingStartPromise = null;
    this.resolvePendingStart = null;
    resolve?.();
  }

  private async awaitPendingApply(includeStart = true): Promise<PageDiagnostics> {
    if (includeStart && this.pendingStartPromise) {
      await this.pendingStartPromise;
    }
    for (let i = 0; i < 4; i++) {
      const pending = this.pendingApplyPromise;
      const bridge = this.fileIcons.getBridge();
      const tasks: Promise<unknown>[] = [];
      if (pending) tasks.push(pending);
      if (bridge?.hasPending()) tasks.push(bridge.flushPending());
      if (tasks.length === 0) break;
      await Promise.all(tasks);
      if (this.pendingApplyPromise === pending) break;
    }
    return this.getDiagnostics();
  }

  private getCurrentUrl(): string {
    return resolveControllerUrl(this.win, this.opts.url, this.explicitHostname);
  }

  private getCurrentHostname(url: string): string {
    return resolveControllerHostname(this.win, url, this.explicitHostname);
  }

  private handleSystemThemeChange(prefersDark: boolean): void {
    if (this.destroyed || !this.checkAliveOrDetach()) return;
    if (this.prefersDarkResolved && this.prefersDark === prefersDark) return;
    this.prefersDark = prefersDark;
    this.prefersDarkResolved = true;
    if (this.currentSettings?.autoSystemTheme) this.applySettings(this.currentSettings);
  }

  private handleUrlChange(): void {
    this.handleImmediateIntegrityCheck();
  }

  private handleImmediateIntegrityCheck(): void {
    if (this.destroyed || !this.checkAliveOrDetach()) return;
    const latestUrl = this.getCurrentUrl();
    if (latestUrl && latestUrl !== this.lastUrl && this.currentSettings) {
      this.applySettings(this.currentSettings);
    } else if (this.activeEngine !== 'off') {
      this.injector.ensureIntact();
      if (this.activeEngine === 'adaptive') this.adaptiveSlot.ensureIntact();
    }
    const bridge = this.fileIcons.getBridge();
    if (bridge && bridge.getActiveProvider() !== null) {
      bridge.ensureIntact?.();
      this.fileIcons.scheduleRescan();
    }
  }

  private handleBfcacheRestore(): void {
    if (this.destroyed || !this.checkAliveOrDetach()) return;
    this.handleImmediateIntegrityCheck();
    const genBefore = this.applyGeneration;
    void this.loadFrameSettings(undefined, true)
      .then((fresh) => {
        if (
          !this.destroyed &&
          this.checkAliveOrDetach() &&
          this.applyGeneration === genBefore
        ) {
          this.applySettings(fresh);
        }
      })
      .catch(() => {
        // Never surface unhandled promise rejections inside host page contexts.
      });
  }

  private handleHydrationCheck(): void {
    if (this.destroyed || !this.checkAliveOrDetach()) return;
    const latestUrl = this.getCurrentUrl();
    if (latestUrl && latestUrl !== this.lastUrl && this.currentSettings) {
      this.applySettings(this.currentSettings);
      return;
    }
    const bridge = this.fileIcons.getBridge();
    if (bridge && bridge.getActiveProvider() !== null) bridge.ensureIntact?.();
    if (this.activeEngine === 'off') return;
    this.injector.ensureIntact();
    if (this.activeEngine === 'adaptive' && this.currentConfig) {
      this.adaptiveSlot.ensureIntact(
        this.currentConfig,
        getFlavorPalette(this.currentConfig.flavor, this.currentConfig.oledCrust),
      );
    }
  }
}

export function createContentController(options?: ContentControllerOptions): ContentThemeController {
  return new ContentThemeController(options);
}

export interface NonThemeableResponderOptions {
  readonly onMessageFn?: (handler: ContentMessageHandler) => () => void;
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

/**
 * Lightweight passive bootstrap for non-HTML HTTP(S) top-frame documents
 * (direct images, video/audio, PDFs, XML/RSS/Atom feeds, standalone SVGs).
 *
 * Disarms native `prepaint/*.css` on browser-synthesized HTML wrappers (leaving
 * XML/RSS/Atom/SVG roots untouched) and answers `GET_TAB_DIAGNOSTICS` /
 * `REAPPLY_THEME` with `nonThemeableDocument: true` using zero observers, zero
 * style nodes, and zero storage/warm-cache IPC.
 */
export function registerNonThemeableDocumentResponder(
  doc: Document,
  win: Window,
  options: NonThemeableResponderOptions = {},
): () => void {
  if (win[CONTENT_BOOTSTRAPPED_KEY]) {
    return () => {
      // Already bootstrapped in this isolated world.
    };
  }
  win[CONTENT_BOOTSTRAPPED_KEY] = true;
  disarmPrepaintIfNonThemeableHtmlWrapper(doc);

  const isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
  const onMsg = options.onMessageFn ?? onContentRuntimeMessage;
  let disposed = false;
  let unsubscribe: (() => void) | null = null;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    unsubscribe?.();
    unsubscribe = null;
  };

  unsubscribe = onMsg((message) => {
    if (disposed || !isRuntimeAlive()) {
      dispose();
      return undefined;
    }
    if (
      message.type === 'GET_TAB_DIAGNOSTICS' ||
      message.type === 'REAPPLY_THEME'
    ) {
      const rawHost =
        typeof win.location?.hostname === 'string' && win.location.hostname
          ? win.location.hostname
          : typeof win.location?.href === 'string'
            ? win.location.href
            : '';
      return {
        ok: true,
        diagnostics: createNonThemeableDocumentDiagnostics(rawHost),
      };
    }
    return undefined;
  });

  return () => {
    dispose();
    delete win[CONTENT_BOOTSTRAPPED_KEY];
  };
}

// Zero-FOUC Idempotent Top-Level Bootstrap (Guarded for Non-Browser Tests)
if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  typeof location !== 'undefined' &&
  (location.protocol === 'http:' || location.protocol === 'https:') &&
  isExtensionContext()
) {
  const topFrame = isTopFrame(window);
  if (!isHtmlThemeableDocument(document)) {
    if (topFrame && !window[CONTENT_BOOTSTRAPPED_KEY]) {
      registerNonThemeableDocumentResponder(document, window);
    }
  } else if (
    !window[CONTENT_BOOTSTRAPPED_KEY] &&
    shouldBootstrapFrame(location.href, topFrame)
  ) {
    window[CONTENT_BOOTSTRAPPED_KEY] = true;
    const controller = createContentController({ isTopFrame: topFrame });
    if (topFrame) {
      void controller.start(loadContentSettings());
    } else {
      void controller.start();
    }
  }
}
