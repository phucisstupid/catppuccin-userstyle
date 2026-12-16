/**
 * Standalone Dynamic MV3 Content Script Entrypoint (`adaptive.js`) for the
 * Smart Universal Adaptive Theming Engine (Layer A CSS + Layer B Harmonizer).
 *
 * Registered dynamically by `background.js` via `scripting.registerContentScripts`
 * (`id: "ctp-adaptive"`, `runAt: "document_start"`, `allFrames: false`) ONLY on
 * sites where adaptive theming may run — keeping `content.js` ~35 KiB smaller on
 * curated and disabled sites.
 *
 * Also injected on demand via `ENSURE_ADAPTIVE_RUNTIME` when a user switches an
 * open curated tab to Auto-theme live.
 */

import { AdaptiveHarmonizer, buildAdaptiveCss } from './adaptive';
import {
  ADAPTIVE_READY_CALLBACK_KEY,
  ADAPTIVE_RUNTIME_KEY,
  type AdaptiveRuntimeBridge,
} from './adaptive-bridge';

export {
  ADAPTIVE_READY_CALLBACK_KEY,
  ADAPTIVE_RUNTIME_KEY,
  type AdaptiveHarmonizerCreateOptions,
  type AdaptiveHarmonizerHandle,
  type AdaptiveRuntimeBridge,
} from './adaptive-bridge';

/**
 * Create an `AdaptiveRuntimeBridge` backed by the full Layer A + Layer B engine.
 */
export function createAdaptiveRuntime(): AdaptiveRuntimeBridge {
  return {
    createHarmonizer(options) {
      return new AdaptiveHarmonizer(options);
    },
    buildAdaptiveCss,
  };
}

/**
 * Mount (or return existing) `AdaptiveRuntimeBridge` onto `win.__ctpAdaptiveRuntime`
 * and notify any waiting `content.js` controller callback immediately.
 */
export function mountAdaptiveRuntime(
  win?: Window,
): AdaptiveRuntimeBridge | null {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) {
    return null;
  }
  const existing = target[ADAPTIVE_RUNTIME_KEY];
  if (existing && typeof existing === 'object') {
    return existing;
  }
  const runtime = createAdaptiveRuntime();
  target[ADAPTIVE_RUNTIME_KEY] = runtime;
  const onReady = target[ADAPTIVE_READY_CALLBACK_KEY];
  if (typeof onReady === 'function') {
    onReady(runtime);
  }
  return runtime;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const proto = window.location?.protocol;
  if (proto === 'http:' || proto === 'https:') {
    mountAdaptiveRuntime(window);
  }
}
