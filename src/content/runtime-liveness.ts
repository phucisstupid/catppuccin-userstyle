/**
 * Extension Runtime Liveness Guard (Chrome MV3 Orphaned-Script Protection).
 *
 * When a Chrome MV3 extension updates or reloads while tabs are open, existing
 * content-script isolated worlds remain alive with their `MutationObserver`s,
 * timers, and DOM listeners while `chrome.runtime.id` becomes `undefined` (or
 * throws) and a fresh content script is injected into the same tab.
 *
 * Semantics:
 * - Components constructed inside an active extension runtime (`isExtensionContext()`)
 *   become orphaned the instant `chrome.runtime?.id` disappears.
 * - Components constructed outside an extension runtime (e.g. unit tests without
 *   `chrome.runtime.id`) stay alive unless an explicit `isRuntimeAlive` predicate
 *   is injected and returns `false`.
 * - On orphan detection, components MUST disconnect local observers, timers, and
 *   listeners WITHOUT touching `#ctp-ext-style` or host DOM attributes so the
 *   newly injected content script owns the document cleanly.
 */

import { isExtensionContext } from '../shared/browser-api';

export type RuntimeLivenessCheck = () => boolean;

export function safeIsExtensionContext(): boolean {
  try {
    return isExtensionContext();
  } catch {
    return false;
  }
}

export function createRuntimeLivenessGuard(
  explicitCheck?: RuntimeLivenessCheck,
): RuntimeLivenessCheck {
  if (explicitCheck) {
    return () => {
      try {
        return explicitCheck();
      } catch {
        return false;
      }
    };
  }
  const boundToExtension = safeIsExtensionContext();
  if (!boundToExtension) {
    return () => true;
  }
  return safeIsExtensionContext;
}

type WindowWithMutationObserver = Window & {
  MutationObserver?: typeof MutationObserver;
};

/**
 * Resolve the active `MutationObserver` constructor from a specific `Window`
 * instance (supporting Happy DOM / iframe windows) with global fallback.
 */
export function getMutationObserverCtor(
  win: Window,
): typeof MutationObserver | undefined {
  const winCtor = (win as WindowWithMutationObserver).MutationObserver;
  if (typeof winCtor === 'function') {
    return winCtor;
  }
  return typeof MutationObserver !== 'undefined' ? MutationObserver : undefined;
}
