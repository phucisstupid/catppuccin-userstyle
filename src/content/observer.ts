/**
 * Lightweight Runtime Environment Observer:
 * 1. Watches OS/browser `prefers-color-scheme: dark` changes for live `autoSystemTheme`.
 * 2. Debounced SPA / hydration guard that watches `<html>` (`data-ctp-*` removal)
 *    and `<body>` (`style` / `class` hydration overwrites, e.g. X/Twitter & Next.js)
 *    plus `pageshow` / `popstate` transitions without expensive subtree observers.
 */

import {
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
} from './injector';

export interface PageObserverCallbacks {
  readonly onSystemThemeChange: (prefersDark: boolean) => void;
  readonly onHydrationCheck: () => void;
}

export interface PageObserverOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly debounceMs?: number;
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

/**
 * Safely query `prefers-color-scheme: dark` in browsers and happy-dom/Node tests.
 */
export function getSystemPrefersDark(win?: Window): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  try {
    if (target && typeof target.matchMedia === 'function') {
      return target.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    // Ignore in environments without matchMedia support.
  }
  return true;
}

export class PageEnvironmentObserver {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly callbacks: PageObserverCallbacks;
  private readonly debounceMs: number;

  private started = false;
  private mediaQuery: MediaQueryList | null = null;
  private mediaListener: ((e: MediaQueryListEvent) => void) | null = null;

  private rootObserver: MutationObserver | null = null;
  private bodyObserver: MutationObserver | null = null;
  private bodyWaitObserver: MutationObserver | null = null;
  private hydrationTimer: ReturnType<typeof setTimeout> | null = null;

  private popstateHandler: (() => void) | null = null;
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
  }

  public getPrefersDark(): boolean {
    if (this.mediaQuery) {
      return this.mediaQuery.matches;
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
      clearTimeout(this.hydrationTimer);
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
    if (this.bodyWaitObserver) {
      this.bodyWaitObserver.disconnect();
      this.bodyWaitObserver = null;
    }
  }

  // -------------------------------------------------------------------------
  // Internal Listeners
  // -------------------------------------------------------------------------

  private scheduleHydrationCheck(): void {
    if (!this.started) {
      return;
    }
    if (this.hydrationTimer !== null) {
      return;
    }
    this.hydrationTimer = setTimeout(() => {
      this.hydrationTimer = null;
      if (!this.started) return;
      this.callbacks.onHydrationCheck();
    }, this.debounceMs);
  }

  private attachMediaWatcher(): void {
    try {
      if (typeof this.win.matchMedia !== 'function') {
        return;
      }
      const mql = this.win.matchMedia('(prefers-color-scheme: dark)');
      this.mediaQuery = mql;
      const listener = (event: MediaQueryListEvent): void => {
        if (!this.started) return;
        this.callbacks.onSystemThemeChange(event.matches);
      };
      this.mediaListener = listener;

      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', listener);
      } else if (
        typeof (mql as MediaQueryList & { addListener?: (fn: (e: MediaQueryListEvent) => void) => void }).addListener === 'function'
      ) {
        (mql as MediaQueryList & { addListener: (fn: (e: MediaQueryListEvent) => void) => void }).addListener(listener);
      }
    } catch {
      // Ignore matchMedia limitations in synthetic environments.
    }
  }

  private detachMediaWatcher(): void {
    if (!this.mediaQuery || !this.mediaListener) {
      this.mediaQuery = null;
      this.mediaListener = null;
      return;
    }
    try {
      if (typeof this.mediaQuery.removeEventListener === 'function') {
        this.mediaQuery.removeEventListener('change', this.mediaListener);
      } else if (
        typeof (this.mediaQuery as MediaQueryList & { removeListener?: (fn: (e: MediaQueryListEvent) => void) => void }).removeListener === 'function'
      ) {
        (this.mediaQuery as MediaQueryList & { removeListener: (fn: (e: MediaQueryListEvent) => void) => void }).removeListener(this.mediaListener);
      }
    } catch {
      // Ignore cleanup errors.
    }
    this.mediaQuery = null;
    this.mediaListener = null;
  }

  private attachNavigationListeners(): void {
    this.popstateHandler = () => {
      this.scheduleHydrationCheck();
    };
    this.pageshowHandler = (event) => {
      if (event.persisted) {
        this.scheduleHydrationCheck();
      }
    };
    this.win.addEventListener('popstate', this.popstateHandler);
    this.win.addEventListener('pageshow', this.pageshowHandler);

    if (this.doc.readyState === 'loading') {
      this.domReadyHandler = () => {
        this.domReadyHandler = null;
        if (!this.started) return;
        this.attachBodyGuard();
        this.scheduleHydrationCheck();
      };
      this.doc.addEventListener('DOMContentLoaded', this.domReadyHandler, {
        once: true,
      });
    }
  }

  private detachNavigationListeners(): void {
    if (this.popstateHandler) {
      this.win.removeEventListener('popstate', this.popstateHandler);
      this.popstateHandler = null;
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

  private attachRootGuard(): void {
    if (typeof MutationObserver === 'undefined') {
      return;
    }
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    this.rootObserver = new MutationObserver(() => {
      this.scheduleHydrationCheck();
    });
    this.rootObserver.observe(root, {
      attributes: true,
      attributeFilter: ROOT_WATCHED_ATTRS,
    });
  }

  private attachBodyGuard(): void {
    if (typeof MutationObserver === 'undefined') {
      return;
    }

    if (this.doc.body) {
      if (this.bodyWaitObserver) {
        this.bodyWaitObserver.disconnect();
        this.bodyWaitObserver = null;
      }
      if (!this.bodyObserver) {
        this.bodyObserver = new MutationObserver(() => {
          this.scheduleHydrationCheck();
        });
        this.bodyObserver.observe(this.doc.body, {
          attributes: true,
          attributeFilter: BODY_WATCHED_ATTRS,
        });
      }
      return;
    }

    // At document_start, `document.body` does not exist yet — wait once for it.
    const root = this.doc.documentElement;
    if (!root || this.bodyWaitObserver) {
      return;
    }
    this.bodyWaitObserver = new MutationObserver(() => {
      if (this.doc.body) {
        this.attachBodyGuard();
        this.scheduleHydrationCheck();
      }
    });
    this.bodyWaitObserver.observe(root, { childList: true });
  }
}
