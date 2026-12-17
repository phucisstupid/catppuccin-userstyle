/**
 * Open Shadow DOM stylesheet & MutationObserver lifecycle manager for
 * `AdaptiveHarmonizer`.
 *
 * Manages per-shadow-root `<style data-ctp-managed="1" data-ctp-adaptive-shadow="1">`
 * injection, orphan adoption across Chrome MV3 reloads, CSP nonce copying,
 * disconnected-host pruning, and clean teardown.
 */

import {
  stripHarmonizerAttributes,
  VISIBILITY_ATTRIBUTES,
} from './adaptive-dom';
import { detectPageNonce, STYLE_MANAGED_ATTR } from './injector';
import { getMutationObserverCtor } from './runtime-liveness';

const SHADOW_STYLE_ATTR = 'data-ctp-adaptive-shadow';

export class AdaptiveShadowManager {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly shadowRoots = new Set<ShadowRoot>();
  private readonly shadowObservers = new Map<ShadowRoot, MutationObserver>();
  private shadowStyles = new WeakMap<ShadowRoot, HTMLStyleElement>();
  private currentShadowCss = '';

  constructor(doc: Document, win: Window) {
    this.doc = doc;
    this.win = win;
  }

  public setCss(css: string): void {
    this.currentShadowCss = css;
  }

  public getTrackedCount(): number {
    return this.shadowRoots.size;
  }

  public forEachRoot(fn: (shadow: ShadowRoot) => void): void {
    for (const shadow of this.shadowRoots) {
      fn(shadow);
    }
  }

  public ensureThemed(
    shadow: ShadowRoot,
    onMutations: (records: MutationRecord[]) => void,
  ): void {
    if (!this.currentShadowCss) {
      return;
    }

    if (!this.shadowRoots.has(shadow)) {
      this.shadowRoots.add(shadow);
    }

    let styleEl = this.shadowStyles.get(shadow);
    if (!styleEl || !styleEl.isConnected) {
      // Adopt an existing managed shadow `<style>` left behind by an orphaned
      // Chrome MV3 instance and prune any duplicates so reload never stacks nodes.
      const existingStyles = shadow.querySelectorAll<HTMLStyleElement>(
        `style[${SHADOW_STYLE_ATTR}="1"]`,
      );
      let adopted: HTMLStyleElement | null = null;
      for (let i = 0; i < existingStyles.length; i++) {
        const candidate = existingStyles[i]!;
        if (!adopted && candidate.isConnected) {
          adopted = candidate;
        } else {
          candidate.parentNode?.removeChild(candidate);
        }
      }

      if (adopted) {
        styleEl = adopted;
        styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');
        if (styleEl.textContent !== this.currentShadowCss) {
          styleEl.textContent = this.currentShadowCss;
        }
      } else {
        styleEl = this.doc.createElement('style');
        styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');
        styleEl.setAttribute(SHADOW_STYLE_ATTR, '1');
        const nonce = detectPageNonce(this.doc);
        if (nonce) {
          styleEl.setAttribute('nonce', nonce);
          try {
            (styleEl as HTMLStyleElement & { nonce?: string }).nonce = nonce;
          } catch {
            // Ignore read-only nonce IDL property in restricted environments.
          }
        }
        styleEl.textContent = this.currentShadowCss;
        shadow.appendChild(styleEl);
      }
      this.shadowStyles.set(shadow, styleEl);
    } else if (styleEl.textContent !== this.currentShadowCss) {
      styleEl.textContent = this.currentShadowCss;
    }

    const ObserverCtor = getMutationObserverCtor(this.win);
    if (!this.shadowObservers.has(shadow) && ObserverCtor) {
      const obs = new ObserverCtor(onMutations);
      obs.observe(shadow, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: VISIBILITY_ATTRIBUTES,
      });
      this.shadowObservers.set(shadow, obs);
    }
  }

  public pruneDisconnected(): void {
    if (this.shadowRoots.size === 0) {
      return;
    }
    for (const shadow of this.shadowRoots) {
      if (!shadow.host || !shadow.host.isConnected) {
        const obs = this.shadowObservers.get(shadow);
        if (obs) {
          obs.disconnect();
          this.shadowObservers.delete(shadow);
        }
        const styleEl = this.shadowStyles.get(shadow);
        if (styleEl) {
          styleEl.parentNode?.removeChild(styleEl);
          this.shadowStyles.delete(shadow);
        }
        this.shadowRoots.delete(shadow);
      }
    }
  }

  public refreshStyles(): void {
    if (this.shadowRoots.size === 0) {
      return;
    }
    this.pruneDisconnected();
    for (const shadow of this.shadowRoots) {
      const styleEl = this.shadowStyles.get(shadow);
      if (styleEl && styleEl.isConnected) {
        if (styleEl.textContent !== this.currentShadowCss) {
          styleEl.textContent = this.currentShadowCss;
        }
      } else {
        this.shadowStyles.delete(shadow);
      }
    }
  }

  /**
   * Disconnect all shadow observers without mutating host shadow DOM styles or attributes.
   */
  public detachAsOrphan(): void {
    this.currentShadowCss = '';
    for (const obs of this.shadowObservers.values()) {
      obs.disconnect();
    }
    this.shadowObservers.clear();
    this.shadowRoots.clear();
  }

  /**
   * Disconnect observers, remove managed shadow `<style>` nodes, and strip attributes.
   */
  public teardown(): void {
    this.currentShadowCss = '';
    for (const obs of this.shadowObservers.values()) {
      obs.disconnect();
    }
    this.shadowObservers.clear();

    for (const shadow of this.shadowRoots) {
      const styleEl = this.shadowStyles.get(shadow);
      if (styleEl) {
        styleEl.parentNode?.removeChild(styleEl);
      }
      try {
        const strays = shadow.querySelectorAll(
          `style[${SHADOW_STYLE_ATTR}="1"]`,
        );
        for (let i = 0; i < strays.length; i++) {
          const stray = strays[i];
          stray?.parentNode?.removeChild(stray);
        }
        stripHarmonizerAttributes(shadow);
      } catch {
        // Ignore detached shadow roots.
      }
    }
    this.shadowStyles = new WeakMap<ShadowRoot, HTMLStyleElement>();
    this.shadowRoots.clear();
  }
}
