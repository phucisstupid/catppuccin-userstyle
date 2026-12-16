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

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const proto = window.location?.protocol;
  if ((proto === 'http:' || proto === 'https:') && isHtmlDocument(document)) {
    mountAdaptiveRuntime(window);
  }
}
