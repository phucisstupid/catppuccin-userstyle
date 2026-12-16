/**
 * Standalone Dynamic MV3 Content Script Entrypoint (`file-icons.js`) for
 * Catppuccin Web File Explorer Icons (656 vscode-icons across 7 git platforms +
 * self-hosted custom domains).
 *
 * Registered dynamically by `background.js` via `scripting.registerContentScripts`
 * (`id: "ctp-file-icons"`, `allFrames: false`, `runAt: "document_end"`) ONLY on
 * enabled git provider hosts and configured `customDomains` — keeping `content.js`
 * ~30 KiB leaner across the rest of the web.
 *
 * Idempotency & Isolated-World Bridge:
 * - Exposes a lightweight `FileIconsRuntimeBridge` on `window.__ctpFileIconsRuntime`
 *   so `content.js` can read diagnostics (`fileIconsCount`, `fileIconsProvider`),
 *   forward live settings/SPA integrity checks, and route strict-CSP supplementary
 *   CSS through `StyleInjector` (`window.__ctpFileIconsCspFallback`).
 * - Re-running this script via `scripting.executeScript` on already-open tabs when
 *   the user enables File Explorer Icons live simply triggers a fresh sync on the
 *   existing bridge — never double-mounting observers or `<style>` elements.
 */

import { isExtensionContext } from '../shared/browser-api';
import { createDefaultSettings } from '../shared/defaults';
import { matchFileExplorerProvider } from '../shared/file-icons';
import {
  requestInsertCssFallback,
  requestRemoveCssFallback,
} from '../shared/messaging-content';
import {
  findMatchingSiteRule,
  loadContentSettings,
  normalizeHostname,
  resolveEffectiveConfig,
  subscribeContentSettings,
} from '../shared/storage-light';
import type {
  ExtensionSettings,
  FileExplorerProviderId,
} from '../shared/types';
import {
  FileExplorerIconsEngine,
  type FileIconsPackFetcher,
} from './file-explorer-icons';

import {
  CONTENT_OBSERVERS_ACTIVE_KEY,
  CONTENT_SETTINGS_ACTIVE_KEY,
  FILE_ICONS_CSP_FALLBACK_KEY,
  FILE_ICONS_RUNTIME_KEY,
  type FileIconsRuntimeBridge,
} from './file-icons-bridge';
import {
  getSystemPrefersDark,
  watchSystemColorScheme,
  type SystemColorSchemeWatcher,
} from './media-query';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

export {
  CONTENT_OBSERVERS_ACTIVE_KEY,
  CONTENT_SETTINGS_ACTIVE_KEY,
  FILE_ICONS_CSP_FALLBACK_KEY,
  FILE_ICONS_RUNTIME_KEY,
  type FileIconsRuntimeBridge,
} from './file-icons-bridge';

export interface FileIconsRuntimeOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly hostname?: string;
  readonly loadSettingsFn?: (forceRefresh?: boolean) => Promise<ExtensionSettings>;
  readonly subscribeSettingsFn?: (
    listener: (settings: ExtensionSettings) => void,
  ) => () => void;
  readonly fetchFileIconsPackFn?: FileIconsPackFetcher;
  readonly disableObserver?: boolean;
  readonly disableMediaWatcher?: boolean;
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

function isTopWindow(win?: Window): boolean {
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

export function getFileIconsRuntimeBridge(
  win?: Window,
): FileIconsRuntimeBridge | null {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) {
    return null;
  }
  const bridge = target[FILE_ICONS_RUNTIME_KEY];
  return bridge && typeof bridge === 'object' ? bridge : null;
}

export class FileIconsRuntimeController implements FileIconsRuntimeBridge {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly explicitHostname: string | undefined;
  private readonly loadSettingsFn: (
    forceRefresh?: boolean,
  ) => Promise<ExtensionSettings>;
  private readonly subscribeSettingsFn: (
    listener: (settings: ExtensionSettings) => void,
  ) => () => void;
  private readonly disableMediaWatcher: boolean;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;
  private readonly engine: FileExplorerIconsEngine;

  private started = false;
  private destroyed = false;
  private prefersDark: boolean;
  private currentSettings: ExtensionSettings | null = null;
  private syncGeneration = 0;

  private unsubSettings: (() => void) | null = null;
  private mediaWatcher: SystemColorSchemeWatcher | null = null;
  private turboNavHandler: (() => void) | null = null;
  private pageshowHandler: ((event: PageTransitionEvent) => void) | null = null;

  private lastStandaloneFallbackCss: string | null = null;
  private standaloneFallbackQueue: Promise<void> = Promise.resolve();

  constructor(options: FileIconsRuntimeOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.explicitHostname = options.hostname
      ? normalizeHostname(options.hostname)
      : undefined;
    this.loadSettingsFn = options.loadSettingsFn ?? loadContentSettings;
    this.subscribeSettingsFn =
      options.subscribeSettingsFn ?? subscribeContentSettings;
    this.disableMediaWatcher = Boolean(options.disableMediaWatcher);
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
    this.prefersDark = getSystemPrefersDark(this.win);

    this.engine = new FileExplorerIconsEngine({
      doc: this.doc,
      win: this.win,
      fetchPackFn: options.fetchFileIconsPackFn,
      disableObserver: options.disableObserver,
      isRuntimeAlive: this.isRuntimeAlive,
      onCspFallbackCss: (css) => {
        this.handleCspFallbackCss(css);
      },
    });
  }

  public async start(
    initialSettingsPromise?: Promise<ExtensionSettings>,
  ): Promise<void> {
    if (this.destroyed || !isTopWindow(this.win)) {
      return;
    }

    const startGen = this.syncGeneration;
    if (!this.started) {
      this.started = true;
      this.unsubSettings = this.subscribeSettingsFn((nextSettings) => {
        if (!this.isRuntimeAlive()) {
          this.detachAsOrphan();
          return;
        }
        if (this.destroyed || this.isSettingsDelegatedToContent()) {
          return;
        }
        this.syncFromSettings(nextSettings, this.prefersDark);
      });
      if (!this.disableMediaWatcher && !this.isObserversDelegatedToContent()) {
        this.attachMediaWatcher();
      }
      this.attachNavigationListeners();
    }

    let settings: ExtensionSettings;
    try {
      settings = await (initialSettingsPromise ?? this.loadSettingsFn());
    } catch {
      settings = createDefaultSettings();
    }

    if (this.destroyed) {
      return;
    }
    if (this.syncGeneration !== startGen) {
      await this.engine.flushPending();
      return;
    }

    this.syncFromSettings(settings, this.prefersDark);
    await this.engine.flushPending();
  }

  /**
   * Load settings asynchronously and apply them only if no newer
   * `syncFromSettings()` or `teardown()` intervened while loading.
   */
  public async syncFromLoadedSettingsIfUnchanged(
    loadFn: () => Promise<ExtensionSettings> = () => this.loadSettingsFn(),
    prefersDark?: boolean,
  ): Promise<boolean> {
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return false;
    }
    if (this.destroyed || !isTopWindow(this.win)) {
      return false;
    }
    const genBefore = this.syncGeneration;
    const settings = await loadFn();
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return false;
    }
    if (this.destroyed || this.syncGeneration !== genBefore) {
      return false;
    }
    this.syncFromSettings(
      settings,
      prefersDark ?? getSystemPrefersDark(this.win),
    );
    return true;
  }

  public syncFromSettings(
    settings: ExtensionSettings,
    prefersDark?: boolean,
  ): void {
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return;
    }
    if (this.destroyed || !isTopWindow(this.win)) {
      return;
    }

    this.syncGeneration++;
    this.currentSettings = settings;
    if (typeof prefersDark === 'boolean') {
      this.prefersDark = prefersDark;
    }

    const hostname = this.getCurrentHostname();
    if (!hostname) {
      this.engine.sync({
        provider: null,
        flavor: settings.flavor,
        specificFolders: settings.fileExplorerIcons.specificFolders,
        monochrome: settings.fileExplorerIcons.monochrome,
      });
      return;
    }

    const effectiveConfig = resolveEffectiveConfig(
      settings,
      hostname,
      this.prefersDark,
    );
    const matchedSiteRule = findMatchingSiteRule(settings.siteRules, hostname);
    const siteToggleEnabled = matchedSiteRule
      ? matchedSiteRule.rule.enabled && matchedSiteRule.rule.mode !== 'off'
      : true;
    const provider =
      settings.globalEnabled && siteToggleEnabled
        ? matchFileExplorerProvider(hostname, effectiveConfig.fileExplorerIcons)
        : null;

    this.engine.sync({
      provider,
      flavor: effectiveConfig.flavor,
      specificFolders: effectiveConfig.fileExplorerIcons.specificFolders,
      monochrome: effectiveConfig.fileExplorerIcons.monochrome,
    });
  }

  public getStyledCount(): number {
    return this.engine.getStyledCount();
  }

  public getActiveProvider(): FileExplorerProviderId | 'custom' | null {
    return this.engine.getActiveProvider();
  }

  public hasPending(): boolean {
    return this.engine.hasPending();
  }

  public flushPending(): Promise<void> {
    return this.engine.flushPending();
  }

  public rescanSync(): number {
    return this.engine.rescanSync();
  }

  public ensureIntact(): void {
    this.engine.ensureIntact();
  }

  public isUsingCspFallback(): boolean {
    return this.engine.isUsingCspFallback();
  }

  public getEngine(): FileExplorerIconsEngine {
    return this.engine;
  }

  /**
   * Disconnect all local listeners, watchers, and observers WITHOUT touching
   * host DOM `<style>` elements or row attributes (used when orphaned after
   * a Chrome MV3 extension update/reload).
   */
  public detachAsOrphan(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.started = false;
    this.engine.detachAsOrphan();
    this.detachNavigationListeners();
    this.detachMediaWatcher();
    if (this.unsubSettings) {
      this.unsubSettings();
      this.unsubSettings = null;
    }
    if (this.win[FILE_ICONS_RUNTIME_KEY] === this) {
      delete this.win[FILE_ICONS_RUNTIME_KEY];
    }
  }

  public teardown(): void {
    this.syncGeneration++;
    this.engine.teardown();
  }

  public destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.started = false;
    this.teardown();
    this.detachNavigationListeners();
    this.detachMediaWatcher();
    if (this.unsubSettings) {
      this.unsubSettings();
      this.unsubSettings = null;
    }
    if (this.win[FILE_ICONS_RUNTIME_KEY] === this) {
      delete this.win[FILE_ICONS_RUNTIME_KEY];
    }
  }

  private getCurrentHostname(): string {
    if (this.explicitHostname) {
      return this.explicitHostname;
    }
    const rawHost =
      typeof this.win.location?.hostname === 'string' &&
      this.win.location.hostname
        ? this.win.location.hostname
        : typeof this.win.location?.href === 'string'
          ? this.win.location.href
          : '';
    return normalizeHostname(rawHost);
  }

  private handleCspFallbackCss(css: string): void {
    const sharedHandler = this.win[FILE_ICONS_CSP_FALLBACK_KEY];
    if (typeof sharedHandler === 'function') {
      sharedHandler(css);
      return;
    }

    if (!isExtensionContext()) {
      return;
    }

    const normalized = css.trim();
    this.standaloneFallbackQueue = this.standaloneFallbackQueue
      .then(async () => {
        const prev = this.lastStandaloneFallbackCss ?? undefined;
        if (!normalized) {
          if (prev) {
            this.lastStandaloneFallbackCss = null;
            await requestRemoveCssFallback({ previousCss: prev, origin: 'AUTHOR' });
          }
          return;
        }
        if (normalized === this.lastStandaloneFallbackCss) {
          return;
        }
        const res = await requestInsertCssFallback(normalized, {
          previousCss: prev,
          origin: 'AUTHOR',
        });
        if (res.ok) {
          this.lastStandaloneFallbackCss = normalized;
        }
      })
      .catch(() => {
        // Never poison the fallback queue or surface unhandled rejections on CSP IPC errors.
      });
  }

  private isObserversDelegatedToContent(): boolean {
    return this.win[CONTENT_OBSERVERS_ACTIVE_KEY] === true;
  }

  private isSettingsDelegatedToContent(): boolean {
    return this.win[CONTENT_SETTINGS_ACTIVE_KEY] === true;
  }

  private attachNavigationListeners(): void {
    if (this.turboNavHandler === null) {
      this.turboNavHandler = () => {
        if (!this.isRuntimeAlive()) {
          this.detachAsOrphan();
          return;
        }
        if (
          this.destroyed ||
          this.isObserversDelegatedToContent() ||
          this.engine.getActiveProvider() === null
        ) {
          return;
        }
        this.engine.ensureIntact();
        this.engine.rescanSync();
      };
      this.doc.addEventListener('turbo:load', this.turboNavHandler);
      this.doc.addEventListener('turbo:render', this.turboNavHandler);
    }

    if (this.pageshowHandler === null) {
      this.pageshowHandler = (event) => {
        if (!this.isRuntimeAlive()) {
          this.detachAsOrphan();
          return;
        }
        if (
          this.destroyed ||
          !event.persisted ||
          this.isObserversDelegatedToContent()
        ) {
          return;
        }
        this.engine.ensureIntact();
        void this.syncFromLoadedSettingsIfUnchanged(() =>
          this.loadSettingsFn(true),
        ).catch(() => {
          // Never surface unhandled promise rejections inside host page contexts.
        });
      };
      this.win.addEventListener('pageshow', this.pageshowHandler);
    }
  }

  private detachNavigationListeners(): void {
    if (this.turboNavHandler !== null) {
      this.doc.removeEventListener('turbo:load', this.turboNavHandler);
      this.doc.removeEventListener('turbo:render', this.turboNavHandler);
      this.turboNavHandler = null;
    }
    if (this.pageshowHandler !== null) {
      this.win.removeEventListener('pageshow', this.pageshowHandler);
      this.pageshowHandler = null;
    }
  }

  private attachMediaWatcher(): void {
    if (this.isObserversDelegatedToContent()) {
      return;
    }
    this.mediaWatcher = watchSystemColorScheme(this.win, (matches) => {
      if (!this.isRuntimeAlive()) {
        this.detachAsOrphan();
        return;
      }
      if (
        this.destroyed ||
        this.isObserversDelegatedToContent() ||
        this.prefersDark === matches
      ) {
        return;
      }
      this.prefersDark = matches;
      if (this.currentSettings?.autoSystemTheme) {
        this.syncFromSettings(this.currentSettings, this.prefersDark);
      }
    });
    this.prefersDark = this.mediaWatcher.getMatches();
  }

  private detachMediaWatcher(): void {
    if (this.mediaWatcher) {
      this.mediaWatcher.stop();
      this.mediaWatcher = null;
    }
  }
}

/**
 * Mount (or reuse) the isolated-world `FileIconsRuntimeBridge` on `win.__ctpFileIconsRuntime`.
 * Returns `null` when invoked inside a subframe (`window !== window.top`).
 */
export function mountFileIconsRuntime(
  options: FileIconsRuntimeOptions = {},
): FileIconsRuntimeController | null {
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win || !isTopWindow(win)) {
    return null;
  }

  const existing = getFileIconsRuntimeBridge(win);
  if (existing instanceof FileIconsRuntimeController) {
    return existing;
  }

  const controller = new FileIconsRuntimeController({ ...options, win });
  win[FILE_ICONS_RUNTIME_KEY] = controller;
  return controller;
}

// ---------------------------------------------------------------------------
// Idempotent Dynamic Script Bootstrap (Guarded for Non-Browser / Test Imports)
// ---------------------------------------------------------------------------

function isHtmlDocument(doc: Document): boolean {
  const ct =
    typeof doc.contentType === 'string' ? doc.contentType.toLowerCase() : '';
  if (
    typeof XMLDocument !== 'undefined' &&
    doc instanceof XMLDocument &&
    ct !== 'application/xhtml+xml'
  ) {
    return false;
  }
  if (
    ct &&
    (ct.startsWith('image/') ||
      ct.startsWith('video/') ||
      ct.startsWith('audio/') ||
      ct === 'application/pdf' ||
      ct === 'application/xml' ||
      ct === 'text/xml' ||
      (ct.endsWith('+xml') && ct !== 'application/xhtml+xml'))
  ) {
    return false;
  }
  const ns = doc.documentElement?.namespaceURI;
  return !ns || ns === 'http://www.w3.org/1999/xhtml';
}

function isThemeableTopDocument(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof location === 'undefined'
  ) {
    return false;
  }
  if (location.protocol !== 'http:' && location.protocol !== 'https:') {
    return false;
  }
  if (!isHtmlDocument(document)) {
    return false;
  }
  return isTopWindow(window);
}

if (isThemeableTopDocument() && isExtensionContext()) {
  const existing = getFileIconsRuntimeBridge(window);
  if (existing) {
    // Idempotent re-injection (e.g. via scripting.executeScript on open tab):
    // trigger a fresh sync without duplicating observers or <style> elements,
    // aborting if a newer sync intervenes while settings are loading.
    if (existing instanceof FileIconsRuntimeController) {
      void existing
        .syncFromLoadedSettingsIfUnchanged(() => loadContentSettings())
        .catch(() => {
          // Never surface unhandled promise rejections inside host page contexts.
        });
    } else {
      void loadContentSettings()
        .then((settings) => {
          existing.syncFromSettings(settings, getSystemPrefersDark(window));
        })
        .catch(() => {
          // Never surface unhandled promise rejections inside host page contexts.
        });
    }
  } else {
    const initialSettingsPromise = loadContentSettings();
    const runtime = mountFileIconsRuntime();
    if (runtime) {
      void runtime.start(initialSettingsPromise);
    }
  }
}
