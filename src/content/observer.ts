/**
 * Lightweight Runtime Environment Observer:
 * 1. Watches OS/browser `prefers-color-scheme: dark` changes for live `autoSystemTheme`.
 * 2. Instant (0ms) SPA navigation recovery (`turbo:before-render`, `turbo:render`,
 *    `turbo:load`, `yt-navigate-start`, `yt-navigate-finish`, `popstate`, `hashchange`,
 *    `navigation` API `navigatesuccess` for `history.pushState` SPAs, and `pageshow`)
 *    plus immediate `data-ctp-*` root-attribute restoration BEFORE browser paint.
 * 3. Debounced `<html>`/`<body>` `style` / `class` hydration guard without expensive
 *    subtree observers.
 */

import type { NavigationEventTargetLike } from './file-icons-bridge';
import {
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
} from './injector';
import {
  getSystemPrefersDark,
  watchSystemColorScheme,
  type SystemColorSchemeWatcher,
} from './media-query';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

export { getSystemPrefersDark } from './media-query';

export interface PageObserverCallbacks {
  readonly onSystemThemeChange: (prefersDark: boolean) => void;
  readonly onHydrationCheck: () => void;
  /** Immediate (0ms, pre-paint) integrity & SPA recovery callback. */
  readonly onImmediateIntegrityCheck?: () => void;
  /**
   * Optional predicate returning `true` when `document.documentElement`'s `data-ctp-*`
   * attributes no longer match the injector's expected metadata. When provided, our own
   * attribute writes (and unchanged writes) are ignored instead of self-triggering
   * `onImmediateIntegrityCheck`.
   */
  readonly hasRootAttributeDrift?: () => boolean;
  /** Fired on `pageshow` when `event.persisted === true` (browser bfcache restore). */
  readonly onBfcacheRestore?: () => void;
}

export interface PageObserverOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly debounceMs?: number;
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

const DEFAULT_HYDRATION_DEBOUNCE_MS = 100;
const ROOT_WATCHED_ATTRS = [
  ROOT_ATTR_FLAVOR,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_DARK,
  'style',
  'class',
];
const BODY_WATCHED_ATTRS = ['style', 'class'];

const DOC_SPA_EVENTS = [
  'turbo:before-render',
  'turbo:render',
  'turbo:load',
] as const;

const WIN_SPA_EVENTS = [
  'yt-navigate-start',
  'yt-navigate-finish',
  'popstate',
  'hashchange',
] as const;

export class PageEnvironmentObserver {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly callbacks: PageObserverCallbacks;
  private readonly debounceMs: number;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;

  private started = false;
  private mediaWatcher: SystemColorSchemeWatcher | null = null;
  private navApiAttached = false;

  private rootObserver: MutationObserver | null = null;
  private bodyObserver: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private hydrationTimer: number | null = null;

  private spaNavHandler: (() => void) | null = null;
  private pageshowHandler: ((e: PageTransitionEvent) => void) | null = null;
  private domReadyHandler: (() => void) | null = null;

  constructor(
    callbacks: PageObserverCallbacks,
    options: PageObserverOptions = {},
  ) {
    this.callbacks = callbacks;
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.debounceMs = options.debounceMs ?? DEFAULT_HYDRATION_DEBOUNCE_MS;
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
  }

  public getPrefersDark(): boolean {
    if (this.mediaWatcher) {
      return this.mediaWatcher.getMatches();
    }
    return getSystemPrefersDark(this.win);
  }

  public start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.attachMediaWatcher();
    this.attachNavigationListeners();
    this.attachRootGuard();
    this.attachBodyGuard();
  }

  public stop(): void {
    if (!this.started) {
      return;
    }
    this.started = false;

    if (this.hydrationTimer !== null) {
      this.win.clearTimeout(this.hydrationTimer);
      this.hydrationTimer = null;
    }

    this.detachMediaWatcher();
    this.detachNavigationListeners();

    if (this.rootObserver) {
      this.rootObserver.disconnect();
      this.rootObserver = null;
    }
    if (this.bodyObserver) {
      this.bodyObserver.disconnect();
      this.bodyObserver = null;
    }
    this.observedBody = null;
  }

  // -------------------------------------------------------------------------
  // Internal Listeners
  // -------------------------------------------------------------------------

  private checkAliveOrStop(): boolean {
    if (!this.isRuntimeAlive()) {
      this.stop();
      return false;
    }
    return true;
  }

  private triggerImmediateCheck(): void {
    if (!this.started || !this.checkAliveOrStop()) {
      return;
    }
    if (this.callbacks.onImmediateIntegrityCheck) {
      this.callbacks.onImmediateIntegrityCheck();
    } else {
      this.scheduleHydrationCheck();
    }
  }

  private scheduleHydrationCheck(): void {
    if (!this.started || !this.checkAliveOrStop()) {
      return;
    }
    if (this.hydrationTimer !== null) {
      return;
    }
    this.hydrationTimer = this.win.setTimeout(() => {
      this.hydrationTimer = null;
      if (!this.started || !this.checkAliveOrStop()) return;
      this.callbacks.onHydrationCheck();
    }, this.debounceMs);
  }

  private attachMediaWatcher(): void {
    this.mediaWatcher = watchSystemColorScheme(this.win, (prefersDark) => {
      if (this.started && this.checkAliveOrStop()) {
        this.callbacks.onSystemThemeChange(prefersDark);
      }
    });
  }

  private detachMediaWatcher(): void {
    if (this.mediaWatcher) {
      this.mediaWatcher.stop();
      this.mediaWatcher = null;
    }
  }

  private attachNavigationListeners(): void {
    this.spaNavHandler = () => {
      if (!this.checkAliveOrStop()) return;
      this.attachBodyGuard();
      this.triggerImmediateCheck();
    };
    this.pageshowHandler = (event) => {
      if (!this.checkAliveOrStop()) return;
      if (event.persisted) {
        this.attachBodyGuard();
        if (this.callbacks.onBfcacheRestore) {
          this.callbacks.onBfcacheRestore();
        } else {
          this.triggerImmediateCheck();
        }
      }
    };

    for (const evt of DOC_SPA_EVENTS) {
      this.doc.addEventListener(evt, this.spaNavHandler);
    }
    for (const evt of WIN_SPA_EVENTS) {
      this.win.addEventListener(evt, this.spaNavHandler);
    }
    this.win.addEventListener('pageshow', this.pageshowHandler);

    // Feature-detected Navigation API (zero polling — catches history.pushState SPAs)
    try {
      const nav = (this.win as unknown as { navigation?: NavigationEventTargetLike })
        .navigation;
      if (nav && typeof nav.addEventListener === 'function') {
        nav.addEventListener('navigatesuccess', this.spaNavHandler);
        this.navApiAttached = true;
      }
    } catch {
      // Ignore synthetic environments with restricted navigation getters.
    }

    if (this.doc.readyState === 'loading') {
      this.domReadyHandler = () => {
        this.domReadyHandler = null;
        if (!this.started || !this.checkAliveOrStop()) return;
        this.attachBodyGuard();
        this.triggerImmediateCheck();
      };
      this.doc.addEventListener('DOMContentLoaded', this.domReadyHandler, {
        once: true,
      });
    }
  }

  private detachNavigationListeners(): void {
    if (this.spaNavHandler) {
      for (const evt of DOC_SPA_EVENTS) {
        this.doc.removeEventListener(evt, this.spaNavHandler);
      }
      for (const evt of WIN_SPA_EVENTS) {
        this.win.removeEventListener(evt, this.spaNavHandler);
      }
      if (this.navApiAttached) {
        try {
          const nav = (
            this.win as unknown as { navigation?: NavigationEventTargetLike }
          ).navigation;
          if (nav && typeof nav.removeEventListener === 'function') {
            nav.removeEventListener('navigatesuccess', this.spaNavHandler);
          }
        } catch {
          // Ignore cleanup errors.
        }
        this.navApiAttached = false;
      }
      this.spaNavHandler = null;
    }
    if (this.pageshowHandler) {
      this.win.removeEventListener('pageshow', this.pageshowHandler);
      this.pageshowHandler = null;
    }
    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }
  }

  private getMutationObserverCtor(): typeof MutationObserver | undefined {
    if (typeof this.win.MutationObserver === 'function') {
      return this.win.MutationObserver;
    }
    return typeof MutationObserver !== 'undefined'
      ? MutationObserver
      : undefined;
  }

  private attachRootGuard(): void {
    const ObserverCtor = this.getMutationObserverCtor();
    if (!ObserverCtor) {
      return;
    }
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    this.rootObserver = new ObserverCtor((records) => {
      if (!this.checkAliveOrStop()) {
        return;
      }
      let ctpAttrMutated = false;
      let bodySwapped = false;
      let otherAttrMutated = false;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        if (!rec) continue;
        if (rec.type === 'childList') {
          if (this.doc.body && this.doc.body !== this.observedBody) {
            bodySwapped = true;
          }
          continue;
        }
        const attr = rec.attributeName;
        if (attr && attr.startsWith('data-ctp-')) {
          if (root.getAttribute(attr) !== rec.oldValue) {
            ctpAttrMutated = true;
          }
        } else {
          otherAttrMutated = true;
        }
      }
      if (bodySwapped) {
        this.attachBodyGuard();
        this.triggerImmediateCheck();
      } else if (
        ctpAttrMutated &&
        (this.callbacks.hasRootAttributeDrift
          ? this.callbacks.hasRootAttributeDrift()
          : true)
      ) {
        // Restore wiped `data-ctp-*` root attributes immediately (0ms, before paint)
        this.triggerImmediateCheck();
      } else if (otherAttrMutated) {
        this.scheduleHydrationCheck();
      }
    });
    this.rootObserver.observe(root, {
      attributes: true,
      attributeFilter: ROOT_WATCHED_ATTRS,
      attributeOldValue: true,
      childList: true,
    });
  }

  private attachBodyGuard(): void {
    const ObserverCtor = this.getMutationObserverCtor();
    if (!ObserverCtor) {
      return;
    }

    // At document_start, `document.body` may not exist yet — `rootObserver`
    // (`childList: true` on `document.documentElement`) will invoke `attachBodyGuard()`
    // the instant `<body>` mounts or is swapped by an SPA (e.g. Turbo).
    const body = this.doc.body;
    if (!body) {
      return;
    }

    if (this.bodyObserver) {
      if (this.observedBody === body && body.isConnected) {
        return;
      }
      this.bodyObserver.disconnect();
      this.bodyObserver = null;
    }
    this.observedBody = body;
    this.bodyObserver = new ObserverCtor(() => {
      if (!this.checkAliveOrStop()) {
        return;
      }
      this.scheduleHydrationCheck();
    });
    this.bodyObserver.observe(body, {
      attributes: true,
      attributeFilter: BODY_WATCHED_ATTRS,
    });
  }
}
