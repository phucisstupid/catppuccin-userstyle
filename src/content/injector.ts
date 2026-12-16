/**
 * Zero-FOUC Cross-Browser CSS Injector (Chrome & Firefox MV3).
 *
 * Design highlights:
 * - Mounts `<style id="ctp-ext-style" data-ctp-managed="1">` immediately onto
 *   `document.documentElement` at `run_at: "document_start"` BEFORE `document.head` exists.
 * - Avoids `document.adoptedStyleSheets` in content scripts (fails under Firefox
 *   Xray wrappers, Bugzilla #1766909 / #1751346).
 * - Copies an existing page CSP `nonce` when present.
 * - Keeps `#ctp-ext-style` ordered at the end of `<head>` (or `<html>`) via a
 *   lightweight 0 ms microtask, rate-limited observer (never tight MutationObserver loops).
 * - Detects strict CSP `<style>` blocking and falls back transparently to
 *   background `scripting.insertCSS` / `scripting.removeCSS`, tracking
 *   `lastFallbackCss` locally for MV3 service-worker sleep/wake safety.
 * - Stamps lightweight `data-ctp-flavor`, `data-ctp-accent`, `data-ctp-engine`,
 *   `data-ctp-dark` attributes on `document.documentElement` and removes all styles
 *   and attributes cleanly on `teardown()`.
 */

import { isExtensionContext } from '../shared/browser-api';
import {
  requestInsertCssFallback,
  requestRemoveCssFallback,
} from '../shared/messaging-content';
import type {
  AccentId,
  ActiveEngine,
  ExtResponseFor,
  FlavorId,
} from '../shared/types';
import { getCssByteSize } from './base-css';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

export const STYLE_ELEMENT_ID = 'ctp-ext-style';
export const STYLE_MANAGED_ATTR = 'data-ctp-managed';

export const ROOT_ATTR_FLAVOR = 'data-ctp-flavor';
export const ROOT_ATTR_ACCENT = 'data-ctp-accent';
export const ROOT_ATTR_ENGINE = 'data-ctp-engine';
export const ROOT_ATTR_DARK = 'data-ctp-dark';
export const ROOT_ATTR_PENDING = 'data-ctp-pending';
export const ROOT_ATTR_DISABLED = 'data-ctp-disabled';

const ROOT_ATTRS = [
  ROOT_ATTR_FLAVOR,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_DARK,
] as const;

export const PENDING_FAILSAFE_MS = 150;
export const MAX_REPOSITIONS_PER_WINDOW = 24;
export const REPOSITION_WINDOW_MS = 1000;

export interface RootThemeMetadata {
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly engine: Exclude<ActiveEngine, 'off'>;
  readonly isDark: boolean;
}

export interface FallbackTransport {
  insertCss(
    css: string,
    previousCss?: string,
    expectedWorkerSessionId?: string,
  ): Promise<ExtResponseFor<'INSERT_CSS_FALLBACK'>>;
  removeCss(
    previousCss?: string,
  ): Promise<ExtResponseFor<'REMOVE_CSS_FALLBACK'>>;
}

export interface StyleInjectorOptions {
  readonly doc?: Document;
  readonly fallbackTransport?: FallbackTransport;
  /** Disable the debounced `<head>` ordering observer (useful for isolated unit tests). */
  readonly disableOrderGuard?: boolean;
  /** Optional runtime liveness predicate for orphaned-script detection. */
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

export interface InjectResult {
  readonly bytes: number;
  readonly blockedByCsp: boolean;
  readonly usingFallback: boolean;
  readonly changed: boolean;
}

const defaultFallbackTransport: FallbackTransport = {
  insertCss(css, previousCss, expectedWorkerSessionId) {
    return requestInsertCssFallback(css, {
      previousCss,
      expectedWorkerSessionId,
      origin: 'AUTHOR',
    });
  },
  removeCss(previousCss) {
    return requestRemoveCssFallback({ previousCss, origin: 'AUTHOR' });
  },
};

/**
 * Inspect the document for an existing CSP nonce on `<style>`, `<link>`, or `<script>` tags.
 * Modern browsers hide the `nonce` content attribute after parsing and expose it via IDL `.nonce`.
 */
export function detectPageNonce(doc: Document): string | null {
  try {
    const candidate = doc.querySelector<HTMLElement>(
      'style[nonce], link[rel="stylesheet"][nonce], script[nonce]',
    );
    if (!candidate) {
      return null;
    }
    const idlNonce = (candidate as HTMLElement & { nonce?: string }).nonce;
    if (typeof idlNonce === 'string' && idlNonce.length > 0) {
      return idlNonce;
    }
    const attrNonce = candidate.getAttribute('nonce');
    return attrNonce && attrNonce.length > 0 ? attrNonce : null;
  } catch {
    return null;
  }
}

function hasNonWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 32) {
      return true;
    }
  }
  return false;
}

/**
 * Detect whether a connected `<style>` element's rules were blocked by a strict host CSP.
 */
export function isStyleBlockedByCsp(
  styleEl: HTMLStyleElement,
  css: string,
): boolean {
  if (!hasNonWhitespace(css) || !styleEl.isConnected) {
    return false;
  }
  try {
    const sheet = styleEl.sheet;
    if (!sheet) {
      return true;
    }
    const rules = sheet.cssRules;
    return !rules || rules.length === 0;
  } catch {
    return true;
  }
}

function getMountTarget(doc: Document): Element | null {
  return doc.head ?? doc.documentElement;
}

export class StyleInjector {
  private readonly doc: Document;
  private readonly transport: FallbackTransport | null;
  private readonly disableOrderGuard: boolean;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;

  private styleEl: HTMLStyleElement | null = null;
  private currentCss = '';
  private mountedCss = '';
  private currentBytes = 0;
  private currentMeta: RootThemeMetadata | null = null;

  private usingCspFallback = false;
  private lastFallbackCss: string | null = null;
  private lastFallbackWorkerSessionId: string | null = null;
  private supplementaryFallbackCss = '';
  private fallbackQueue: Promise<void> = Promise.resolve();
  private fallbackGeneration = 0;

  private orderObserver: MutationObserver | null = null;
  private observedTarget: Node | null = null;
  private pendingFailsafeTimer: ReturnType<typeof setTimeout> | null = null;
  private repositionRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private repositionWindowStart = 0;
  private repositionsInWindow = 0;

  constructor(options: StyleInjectorOptions = {}) {
    this.doc = options.doc ?? document;
    this.disableOrderGuard = Boolean(options.disableOrderGuard);
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
    if (options.fallbackTransport) {
      this.transport = options.fallbackTransport;
    } else if (isExtensionContext()) {
      this.transport = defaultFallbackTransport;
    } else {
      this.transport = null;
    }
  }

  /**
   * Stamp root metadata attributes on `document.documentElement`.
   */
  public stampRootAttributes(meta: RootThemeMetadata): void {
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    this.currentMeta = meta;
    this.setAttrIfChanged(root, ROOT_ATTR_FLAVOR, meta.flavor);
    this.setAttrIfChanged(root, ROOT_ATTR_ACCENT, meta.accent);
    this.setAttrIfChanged(root, ROOT_ATTR_ENGINE, meta.engine);
    this.setAttrIfChanged(root, ROOT_ATTR_DARK, meta.isDark ? 'true' : 'false');
  }

  /**
   * Remove all extension `data-ctp-*` root attributes from `document.documentElement`.
   */
  public clearRootAttributes(): void {
    this.currentMeta = null;
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    for (const attr of ROOT_ATTRS) {
      if (root.hasAttribute(attr)) {
        root.removeAttribute(attr);
      }
    }
  }

  /**
   * Verify root attributes are still intact (useful after SPA hydration).
   */
  public hasRootAttributeDrift(): boolean {
    if (!this.currentMeta) {
      return false;
    }
    const root = this.doc.documentElement;
    if (!root) {
      return false;
    }
    return (
      root.getAttribute(ROOT_ATTR_FLAVOR) !== this.currentMeta.flavor ||
      root.getAttribute(ROOT_ATTR_ACCENT) !== this.currentMeta.accent ||
      root.getAttribute(ROOT_ATTR_ENGINE) !== this.currentMeta.engine ||
      root.getAttribute(ROOT_ATTR_DARK) !==
        (this.currentMeta.isDark ? 'true' : 'false')
    );
  }

  /**
   * Apply (or hot-swap) CSS and root attributes synchronously on the fast `<style>` path,
   * falling back automatically to background `scripting.insertCSS` if host CSP blocks `<style>`.
   */
  public applyCss(css: string, meta?: RootThemeMetadata): InjectResult {
    if (meta) {
      this.stampRootAttributes(meta);
    }

    // Fast no-op path BEFORE UTF-8 byte counting when CSS hasn't changed and our
    // active mechanism is still healthy.
    if (
      css === this.currentCss &&
      ((this.usingCspFallback &&
        this.lastFallbackCss === this.composeFallbackPayload(css)) ||
        (!this.usingCspFallback &&
          this.styleEl !== null &&
          this.styleEl.isConnected))
    ) {
      if (!this.usingCspFallback) {
        this.ensureStyleAtEnd();
      }
      return {
        bytes: this.currentBytes,
        blockedByCsp: this.usingCspFallback,
        usingFallback: this.usingCspFallback,
        changed: false,
      };
    }

    const nonEmpty = hasNonWhitespace(css);
    const bytes = nonEmpty ? getCssByteSize(css) : 0;

    this.currentCss = css;
    this.currentBytes = bytes;

    if (!nonEmpty) {
      this.removeStyleElement();
      this.usingCspFallback = false;
      const remaining = this.supplementaryFallbackCss.trim();
      if (remaining && this.transport) {
        this.enqueueFallbackInsert(remaining);
      } else {
        this.fallbackGeneration++;
        this.enqueueFallbackRemoval();
      }
      return {
        bytes: 0,
        blockedByCsp: false,
        usingFallback: false,
        changed: true,
      };
    }

    // Once CSP blocking is confirmed for this document, go directly through
    // background `scripting.insertCSS` on subsequent hot-swaps to avoid
    // triggering repeated CSP violation errors in the console.
    if (this.usingCspFallback && this.transport) {
      this.removeStyleElement();
      this.enqueueFallbackInsert(this.composeFallbackPayload(css));
      return {
        bytes,
        blockedByCsp: true,
        usingFallback: true,
        changed: true,
      };
    }

    const styleEl = this.ensureStyleElement();
    if (!styleEl) {
      if (this.transport) {
        this.usingCspFallback = true;
        this.enqueueFallbackInsert(this.composeFallbackPayload(css));
        return {
          bytes,
          blockedByCsp: true,
          usingFallback: true,
          changed: true,
        };
      }
      return {
        bytes: 0,
        blockedByCsp: false,
        usingFallback: false,
        changed: false,
      };
    }

    if (this.mountedCss !== css) {
      styleEl.textContent = css;
      this.mountedCss = css;
    }
    this.ensureStyleAtEnd();

    const blocked = isStyleBlockedByCsp(styleEl, css);
    if (blocked && this.transport) {
      this.usingCspFallback = true;
      this.disconnectOrderGuard();
      this.removeStyleElement();
      this.enqueueFallbackInsert(this.composeFallbackPayload(css));
      return {
        bytes,
        blockedByCsp: true,
        usingFallback: true,
        changed: true,
      };
    }

    // If we previously had fallback CSS applied or queued (e.g. recovered), cancel/clean it up
    // unless supplementary CSP fallback CSS is still active.
    if (!this.supplementaryFallbackCss.trim()) {
      this.fallbackGeneration++;
      this.enqueueFallbackRemoval();
    }

    if (!this.disableOrderGuard) {
      this.ensureOrderGuard();
    }

    return {
      bytes,
      blockedByCsp: blocked,
      usingFallback: false,
      changed: true,
    };
  }

  /**
   * Re-assert DOM style mounting and root metadata after SPA hydration or head swap.
   */
  public ensureIntact(): void {
    if (!this.isRuntimeAlive()) {
      this.disconnectWithoutDomMutation();
      return;
    }
    if (this.currentMeta && this.hasRootAttributeDrift()) {
      this.stampRootAttributes(this.currentMeta);
    }

    if (!hasNonWhitespace(this.currentCss) || this.usingCspFallback) {
      return;
    }

    if (!this.styleEl || !this.styleEl.isConnected) {
      const el = this.ensureStyleElement();
      if (el) {
        el.textContent = this.currentCss;
        this.mountedCss = this.currentCss;
        this.ensureStyleAtEnd();
        if (!this.disableOrderGuard) {
          this.ensureOrderGuard();
        }
      }
      return;
    }

    this.ensureStyleAtEnd();
  }

  /**
   * Merge supplementary CSS (e.g. File Explorer Icons stylesheet when a strict
   * self-hosted CSP blocks inline `<style>`) into the frame's single fallback slot.
   */
  public setSupplementaryFallbackCss(css: string): void {
    const normalized = css.trim();
    if (normalized === this.supplementaryFallbackCss) {
      return;
    }
    this.supplementaryFallbackCss = normalized;
    if (!this.transport) {
      return;
    }
    const primary = this.usingCspFallback ? this.currentCss : '';
    const combined = this.composeFallbackPayload(primary);
    if (combined.trim()) {
      this.enqueueFallbackInsert(combined);
    } else {
      this.fallbackGeneration++;
      this.enqueueFallbackRemoval();
    }
  }

  /**
   * Toggle `data-ctp-pending="1"` on `document.documentElement` to shield cold-cache
   * first paint during async bundle fetch, backed by a strict 150ms failsafe timer.
   */
  public setPending(pending: boolean): void {
    const root = this.doc.documentElement;
    if (this.pendingFailsafeTimer !== null) {
      clearTimeout(this.pendingFailsafeTimer);
      this.pendingFailsafeTimer = null;
    }

    if (!pending) {
      if (root && root.hasAttribute(ROOT_ATTR_PENDING)) {
        root.removeAttribute(ROOT_ATTR_PENDING);
      }
      return;
    }

    if (root) {
      this.setAttrIfChanged(root, ROOT_ATTR_PENDING, '1');
      this.pendingFailsafeTimer = setTimeout(() => {
        this.pendingFailsafeTimer = null;
        if (!this.isRuntimeAlive()) {
          this.disconnectWithoutDomMutation();
          return;
        }
        if (root.hasAttribute(ROOT_ATTR_PENDING)) {
          root.removeAttribute(ROOT_ATTR_PENDING);
        }
      }, PENDING_FAILSAFE_MS);
    }
  }

  /**
   * Toggle `data-ctp-disabled="1"` on `document.documentElement` so browser-native
   * `prepaint/*.css` rules immediately stand down on excluded/disabled sites.
   */
  public setDisabled(disabled: boolean): void {
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    if (disabled) {
      this.setPending(false);
      this.setAttrIfChanged(root, ROOT_ATTR_DISABLED, '1');
    } else if (root.hasAttribute(ROOT_ATTR_DISABLED)) {
      root.removeAttribute(ROOT_ATTR_DISABLED);
    }
  }

  /**
   * Disconnect all local observers and timers WITHOUT touching `#ctp-ext-style`
   * or host `data-ctp-*` attributes (used when this content script is orphaned
   * after a Chrome extension update/reload and a fresh instance now owns the DOM).
   */
  public disconnectWithoutDomMutation(): void {
    this.fallbackGeneration++;
    this.disconnectOrderGuard();
    if (this.pendingFailsafeTimer !== null) {
      clearTimeout(this.pendingFailsafeTimer);
      this.pendingFailsafeTimer = null;
    }
    this.currentCss = '';
    this.mountedCss = '';
    this.currentMeta = null;
    this.styleEl = null;
    this.lastFallbackWorkerSessionId = null;
  }

  /**
   * Cleanly tear down all injected styles, CSP fallback CSS, root attributes, and observers.
   */
  public teardown(): void {
    this.fallbackGeneration++;
    this.disconnectOrderGuard();
    this.setPending(false);
    this.setDisabled(false);
    this.removeStyleElement();
    this.clearRootAttributes();

    this.currentCss = '';
    this.currentBytes = 0;
    this.usingCspFallback = false;

    const remaining = this.supplementaryFallbackCss.trim();
    if (remaining && this.transport) {
      this.enqueueFallbackInsert(remaining);
    } else {
      this.enqueueFallbackRemoval();
    }
  }

  private composeFallbackPayload(primaryCss: string): string {
    const p = primaryCss.trim();
    const s = this.supplementaryFallbackCss.trim();
    if (p && s) {
      return `${p}\n${s}`;
    }
    return p || s;
  }

  /**
   * Wait for any in-flight CSP fallback IPC calls to settle (helpful for diagnostics/tests).
   */
  public flushFallback(): Promise<void> {
    return this.fallbackQueue;
  }

  public getStyleBytes(): number {
    return this.currentBytes;
  }

  public isUsingCspFallback(): boolean {
    return this.usingCspFallback;
  }

  public getLastFallbackCss(): string | null {
    return this.lastFallbackCss;
  }

  public getStyleElement(): HTMLStyleElement | null {
    return this.styleEl;
  }

  // -------------------------------------------------------------------------
  // Internal DOM & Ordering Helpers
  // -------------------------------------------------------------------------

  private setAttrIfChanged(el: Element, name: string, value: string): void {
    if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  private ensureStyleElement(): HTMLStyleElement | null {
    const target = getMountTarget(this.doc);
    if (!target) {
      return null;
    }

    if (this.styleEl && this.styleEl.isConnected) {
      return this.styleEl;
    }

    const existing = this.doc.getElementById(STYLE_ELEMENT_ID);
    if (existing && existing.tagName.toUpperCase() === 'STYLE') {
      const reused = existing as HTMLStyleElement;
      reused.setAttribute(STYLE_MANAGED_ATTR, '1');
      this.styleEl = reused;
      this.mountedCss = '';
      return reused;
    }

    const styleEl = this.doc.createElement('style');
    styleEl.id = STYLE_ELEMENT_ID;
    styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');

    const nonce = detectPageNonce(this.doc);
    if (nonce) {
      styleEl.setAttribute('nonce', nonce);
      try {
        (styleEl as HTMLStyleElement & { nonce?: string }).nonce = nonce;
      } catch {
        // Ignore read-only nonce IDL property in restricted environments.
      }
    }

    target.appendChild(styleEl);
    this.styleEl = styleEl;
    this.mountedCss = '';
    return styleEl;
  }

  private removeStyleElement(): void {
    this.clearRepositionRetryTimer();
    if (this.styleEl) {
      if (this.styleEl.parentNode) {
        this.styleEl.parentNode.removeChild(this.styleEl);
      }
      this.styleEl = null;
    }
    this.mountedCss = '';
    const stray = this.doc.getElementById(STYLE_ELEMENT_ID);
    if (stray && stray.getAttribute(STYLE_MANAGED_ATTR) === '1') {
      stray.parentNode?.removeChild(stray);
    }
  }

  /**
   * Ensure `#ctp-ext-style` sits at the end of `<head>` (once `<head>` exists)
   * or at the end of `<html>` at `document_start`, rate-limited to avoid host fights.
   */
  private ensureStyleAtEnd(): void {
    const styleEl = this.styleEl;
    if (!styleEl) {
      return;
    }
    const target = getMountTarget(this.doc);
    if (!target) {
      return;
    }
    if (styleEl.parentNode === target && target.lastElementChild === styleEl) {
      this.clearRepositionRetryTimer();
      return;
    }

    const now = Date.now();
    if (now - this.repositionWindowStart >= REPOSITION_WINDOW_MS) {
      this.repositionWindowStart = now;
      this.repositionsInWindow = 0;
    }
    if (this.repositionsInWindow >= MAX_REPOSITIONS_PER_WINDOW) {
      this.scheduleRepositionRetry(now);
      return;
    }
    this.clearRepositionRetryTimer();
    this.repositionsInWindow++;

    target.appendChild(styleEl);

    // If `<head>` just appeared, upgrade the order observer from `<html>` to `<head>`.
    if (
      !this.disableOrderGuard &&
      this.doc.head &&
      this.observedTarget !== this.doc.head
    ) {
      this.ensureOrderGuard();
    }
  }

  private ensureOrderGuard(): void {
    const view = this.doc.defaultView;
    const ObserverCtor =
      view && typeof view.MutationObserver === 'function'
        ? view.MutationObserver
        : typeof MutationObserver !== 'undefined'
          ? MutationObserver
          : undefined;
    if (!ObserverCtor) {
      return;
    }
    const target = getMountTarget(this.doc);
    if (!target) {
      return;
    }
    if (this.orderObserver && this.observedTarget === target) {
      return;
    }

    this.disconnectOrderGuard();

    this.orderObserver = new ObserverCtor((records) => {
      if (!this.isRuntimeAlive()) {
        this.disconnectWithoutDomMutation();
        return;
      }
      if (this.usingCspFallback || !this.currentCss.trim()) {
        return;
      }

      let removedOurs = false;
      let relevantAdded = false;
      for (const rec of records) {
        for (let i = 0; i < rec.removedNodes.length; i++) {
          if (rec.removedNodes[i] === this.styleEl) {
            removedOurs = true;
            break;
          }
        }
        if (removedOurs) break;

        for (let i = 0; i < rec.addedNodes.length; i++) {
          const node = rec.addedNodes[i];
          if (!node || node === this.styleEl || node.nodeType !== 1) {
            continue;
          }
          const tag = (node as Element).tagName.toUpperCase();
          if (tag === 'HEAD' || tag === 'STYLE' || tag === 'LINK') {
            relevantAdded = true;
            break;
          }
        }
        if (relevantAdded) break;
      }

      if (!removedOurs && !relevantAdded) {
        return;
      }

      // Execute immediately inside the MutationObserver microtask (0ms — BEFORE paint!)
      // so SPA head swaps or late Polymer/React <style> injections never flash even 1 frame.
      if (removedOurs) {
        this.ensureIntact();
        return;
      }

      const mountTarget = getMountTarget(this.doc);
      if (
        !this.styleEl ||
        !this.styleEl.isConnected ||
        !mountTarget ||
        this.styleEl.parentNode !== mountTarget ||
        mountTarget.lastElementChild !== this.styleEl
      ) {
        this.ensureIntact();
      }
    });

    // Observe direct children ONLY (no subtree, no attributes) for minimal overhead.
    this.orderObserver.observe(target, { childList: true });
    this.observedTarget = target;
  }

  private scheduleRepositionRetry(now: number): void {
    if (this.repositionRetryTimer !== null) {
      return;
    }
    const elapsed = now - this.repositionWindowStart;
    const delayMs = Math.max(1, REPOSITION_WINDOW_MS - elapsed);
    this.repositionRetryTimer = setTimeout(() => {
      this.repositionRetryTimer = null;
      if (!this.isRuntimeAlive()) {
        this.disconnectWithoutDomMutation();
        return;
      }
      if (this.usingCspFallback || !hasNonWhitespace(this.currentCss)) {
        return;
      }
      this.ensureIntact();
    }, delayMs);
  }

  private clearRepositionRetryTimer(): void {
    if (this.repositionRetryTimer !== null) {
      clearTimeout(this.repositionRetryTimer);
      this.repositionRetryTimer = null;
    }
  }

  private disconnectOrderGuard(): void {
    this.clearRepositionRetryTimer();
    if (this.orderObserver) {
      this.orderObserver.disconnect();
      this.orderObserver = null;
    }
    this.observedTarget = null;
  }

  // -------------------------------------------------------------------------
  // Serialized CSP Fallback Queue (MV3 Service-Worker Sleep Safe)
  // -------------------------------------------------------------------------

  private enqueueFallbackInsert(css: string): void {
    const transport = this.transport;
    if (!transport) {
      return;
    }
    const gen = ++this.fallbackGeneration;
    this.fallbackQueue = this.fallbackQueue
      .then(async () => {
        // Drop stale superseded inserts before hitting IPC.
        if (gen !== this.fallbackGeneration) {
          return;
        }
        const prevCss = this.lastFallbackCss;
        const expectedWorkerSessionId =
          this.lastFallbackWorkerSessionId ?? undefined;
        // Omit `previousCss` on steady-state updates so strict-CSP pages avoid
        // sending duplicate up-to-2-MiB payloads over IPC; the background worker
        // tracks active CSS per frame and signals `previousCssUnknown` only if
        // a Service Worker restart evicted its in-memory tracking map.
        const res = await transport.insertCss(
          css,
          undefined,
          expectedWorkerSessionId,
        );
        if (res.ok) {
          this.lastFallbackCss = css;
          this.lastFallbackWorkerSessionId = res.workerSessionId ?? null;
          if (res.previousCssUnknown === true && prevCss && prevCss !== css) {
            // Follow up AFTER the replacement CSS is live so strict-CSP pages
            // never flash an unstyled frame while cleaning up pre-restart CSS.
            try {
              await transport.removeCss(prevCss);
            } catch {
              // Tab or worker may have navigated/closed; safe to ignore.
            }
          }
        }
      })
      .catch(() => {
        // Never surface unhandled promise rejections inside host page contexts.
      });
  }

  private enqueueFallbackRemoval(): void {
    const transport = this.transport;
    if (!transport) {
      this.lastFallbackCss = null;
      this.lastFallbackWorkerSessionId = null;
      return;
    }
    this.fallbackQueue = this.fallbackQueue
      .then(async () => {
        const previousCss = this.lastFallbackCss;
        if (!previousCss) {
          this.lastFallbackWorkerSessionId = null;
          return;
        }
        this.lastFallbackCss = null;
        this.lastFallbackWorkerSessionId = null;
        await transport.removeCss(previousCss);
      })
      .catch(() => {
        // Tab or worker may have navigated/closed; safe to ignore.
      });
  }
}
