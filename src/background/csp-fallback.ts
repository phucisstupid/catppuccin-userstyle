/**
 * Per-frame `scripting.insertCSS` / `scripting.removeCSS` CSP fallback handler.
 *
 * Strictly scoped to `sender.tab.id` and `sender.frameId ?? 0` so a content
 * script can only mutate styles inside its own frame. All mutations for a
 * given `(tabId, frameId)` are serialized through `state.cspFallbackQueue`,
 * oversize payloads are rejected BEFORE mutating active CSS, remote `@import`s
 * are stripped, and hot-swaps insert the new CSS BEFORE removing the previous
 * CSS so strict-CSP pages never flash an unstyled frame.
 */

import {
  scriptingApi,
  type BrowserMessageSender,
} from '../shared/browser-api';
import { stripRemoteCssImports } from '../shared/css-sanitize';
import type { ExtResponseFor } from '../shared/types';
import type { BackgroundState } from './state';

const TEXT_ENCODER = new TextEncoder();
export const MAX_FALLBACK_CSS_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap

function validateAndSanitizeFallbackCss(
  rawCss: string,
  label: string,
):
  | { readonly ok: true; readonly css: string; readonly bytes: number }
  | { readonly ok: false; readonly error: string } {
  // Short-circuit clearly oversize strings (> 2 MiB UTF-16 units) and enforce
  // the 2 MiB UTF-8 byte cap BEFORE running the multi-pass lexical sanitizer.
  if (rawCss.length > MAX_FALLBACK_CSS_BYTES) {
    return {
      ok: false,
      error: `${label} exceeds maximum allowed size (${MAX_FALLBACK_CSS_BYTES} bytes).`,
    };
  }
  const rawBytes = rawCss ? TEXT_ENCODER.encode(rawCss).byteLength : 0;
  if (rawBytes > MAX_FALLBACK_CSS_BYTES) {
    return {
      ok: false,
      error: `${label} exceeds maximum allowed size (${MAX_FALLBACK_CSS_BYTES} bytes).`,
    };
  }
  const sanitizedCss = rawCss ? stripRemoteCssImports(rawCss) : '';
  const bytes = sanitizedCss ? TEXT_ENCODER.encode(sanitizedCss).byteLength : 0;
  if (bytes > MAX_FALLBACK_CSS_BYTES) {
    return {
      ok: false,
      error: `${label} exceeds maximum allowed size (${MAX_FALLBACK_CSS_BYTES} bytes).`,
    };
  }
  return { ok: true, css: sanitizedCss, bytes };
}

function fallbackFrameKey(tabId: number, frameId: number): string {
  return `${tabId}:${frameId}`;
}

function isUnsupportedDocumentIdsError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /documentIds/i.test(msg);
}

/**
 * Target exact `documentIds` on Chrome/Chromium (so a mid-flight frame
 * navigation never receives stale CSS in the new document), falling back
 * cleanly to `frameIds` on Firefox or older runtimes lacking `documentIds`.
 */
async function insertCssTargeted(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  css: string,
  origin: 'AUTHOR' | 'USER',
): Promise<void> {
  if (documentId) {
    try {
      await scriptingApi.insertCSS({
        target: { tabId, documentIds: [documentId] },
        css,
        origin,
      });
      return;
    } catch (err) {
      if (!isUnsupportedDocumentIdsError(err)) {
        throw err;
      }
    }
  }
  await scriptingApi.insertCSS({
    target: { tabId, frameIds: [frameId] },
    css,
    origin,
  });
}

async function removeCssTargeted(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  css: string,
  origin: 'AUTHOR' | 'USER',
): Promise<void> {
  if (documentId) {
    try {
      await scriptingApi.removeCSS({
        target: { tabId, documentIds: [documentId] },
        css,
        origin,
      });
      return;
    } catch (err) {
      if (!isUnsupportedDocumentIdsError(err)) {
        throw err;
      }
    }
  }
  await scriptingApi.removeCSS({
    target: { tabId, frameIds: [frameId] },
    css,
    origin,
  });
}

export function clearFallbackCssForTab(
  state: BackgroundState,
  tabId: number,
): void {
  const prefix = `${tabId}:`;
  for (const key of state.fallbackCssByFrame.keys()) {
    if (key.startsWith(prefix)) {
      state.fallbackCssByFrame.delete(key);
    }
  }
}

export async function handleInsertCssFallback(
  state: BackgroundState,
  message: {
    readonly css: string;
    readonly previousCss?: string;
    readonly expectedWorkerSessionId?: string;
    readonly origin?: 'AUTHOR' | 'USER';
  },
  sender: BrowserMessageSender,
): Promise<ExtResponseFor<'INSERT_CSS_FALLBACK'>> {
  const tabId = sender.tab?.id;
  if (tabId === undefined) {
    return {
      ok: false,
      error: 'INSERT_CSS_FALLBACK must originate from a tab content script.',
    };
  }

  // Validate size cap BEFORE queuing or mutating active fallback CSS.
  const validatedCss = validateAndSanitizeFallbackCss(
    message.css,
    'CSS fallback payload',
  );
  if (!validatedCss.ok) {
    return validatedCss;
  }
  const sanitizedCss = validatedCss.css;
  const bytes = validatedCss.bytes;

  let sanitizedPrevFallback: string | undefined;
  if (message.previousCss) {
    const validatedPrev = validateAndSanitizeFallbackCss(
      message.previousCss,
      'CSS fallback previousCss payload',
    );
    if (!validatedPrev.ok) {
      return validatedPrev;
    }
    sanitizedPrevFallback = validatedPrev.css || undefined;
  }

  const frameId = sender.frameId ?? 0;
  const documentId =
    typeof sender.documentId === 'string' && sender.documentId.length > 0
      ? sender.documentId
      : undefined;
  const origin = message.origin ?? 'AUTHOR';
  const key = fallbackFrameKey(tabId, frameId);

  return state.cspFallbackQueue.enqueue(key, async () => {
    const tracked = state.fallbackCssByFrame.get(key);
    const sameDocumentTracked =
      tracked && tracked.documentId === documentId ? tracked : undefined;
    const prevCss = sameDocumentTracked?.css ?? sanitizedPrevFallback;
    const prevOrigin = sameDocumentTracked?.origin ?? origin;
    // Signal `previousCssUnknown` whenever a live caller omitted `previousCss`
    // (proven by a non-empty `expectedWorkerSessionId`) and no tracked entry
    // exists for this document — whether due to a Service Worker restart OR a
    // mid-session `clearFallbackCssForTab()` triggered by `tabs.onUpdated`.
    const previousCssUnknown = Boolean(
      !sameDocumentTracked &&
        !sanitizedPrevFallback &&
        message.expectedWorkerSessionId,
    );

    if (!sanitizedCss) {
      if (prevCss) {
        try {
          await removeCssTargeted(
            tabId,
            frameId,
            sameDocumentTracked?.documentId ?? documentId,
            prevCss,
            prevOrigin,
          );
        } catch {
          // Previous document may have navigated away; safe to continue.
        }
        state.fallbackCssByFrame.delete(key);
      }
      return {
        ok: true,
        bytes: 0,
        workerSessionId: state.workerSessionId,
        ...(previousCssUnknown ? { previousCssUnknown: true } : {}),
      };
    }

    // Only short-circuit as a zero-IPC no-op when the caller confirms it belongs
    // to this live document/worker session (either via matching `previousCss` or
    // via a matching `expectedWorkerSessionId`). A freshly loaded or reloaded
    // subframe sends neither (or a new `documentId`) and MUST execute `insertCSS`.
    const hasMatchingCallerPrev =
      typeof sanitizedPrevFallback === 'string' &&
      sanitizedPrevFallback.length > 0 &&
      sanitizedPrevFallback === sanitizedCss;
    const hasMatchingWorkerSession =
      typeof message.expectedWorkerSessionId === 'string' &&
      message.expectedWorkerSessionId.length > 0 &&
      message.expectedWorkerSessionId === state.workerSessionId;
    if (
      (hasMatchingCallerPrev || hasMatchingWorkerSession) &&
      sameDocumentTracked &&
      sameDocumentTracked.css === sanitizedCss &&
      sameDocumentTracked.origin === origin
    ) {
      return {
        ok: true,
        bytes,
        workerSessionId: state.workerSessionId,
      };
    }

    // Zero-flash hot-swap: insert the new CSS FIRST, then remove the old CSS
    // once the replacement is live so strict-CSP pages never show an unstyled frame.
    try {
      await insertCssTargeted(tabId, frameId, documentId, sanitizedCss, origin);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    state.fallbackCssByFrame.set(key, {
      tabId,
      frameId,
      ...(documentId !== undefined ? { documentId } : {}),
      css: sanitizedCss,
      origin,
    });

    if (prevCss && (prevCss !== sanitizedCss || prevOrigin !== origin)) {
      try {
        await removeCssTargeted(
          tabId,
          frameId,
          sameDocumentTracked?.documentId ?? documentId,
          prevCss,
          prevOrigin,
        );
      } catch {
        // Previous document may have navigated away; replacement is already live.
      }
    }

    return {
      ok: true,
      bytes,
      workerSessionId: state.workerSessionId,
      ...(previousCssUnknown ? { previousCssUnknown: true } : {}),
    };
  });
}

export async function handleRemoveCssFallback(
  state: BackgroundState,
  message: {
    readonly previousCss?: string;
    readonly origin?: 'AUTHOR' | 'USER';
  },
  sender: BrowserMessageSender,
): Promise<ExtResponseFor<'REMOVE_CSS_FALLBACK'>> {
  const tabId = sender.tab?.id;
  if (tabId === undefined) {
    return { ok: true, removed: false };
  }
  let sanitizedPrevFallback: string | undefined;
  if (message.previousCss) {
    const validatedPrev = validateAndSanitizeFallbackCss(
      message.previousCss,
      'CSS fallback previousCss payload',
    );
    if (!validatedPrev.ok) {
      return validatedPrev;
    }
    sanitizedPrevFallback = validatedPrev.css || undefined;
  }
  const frameId = sender.frameId ?? 0;
  const documentId =
    typeof sender.documentId === 'string' && sender.documentId.length > 0
      ? sender.documentId
      : undefined;
  const requestedOrigin = message.origin ?? 'AUTHOR';
  const key = fallbackFrameKey(tabId, frameId);

  return state.cspFallbackQueue.enqueue(key, async () => {
    const tracked = state.fallbackCssByFrame.get(key);
    const sameDocumentTracked =
      tracked && tracked.documentId === documentId ? tracked : undefined;

    // When a content script passes an explicit `previousCss` that differs from
    // the currently tracked stylesheet (e.g. post-SW-restart cleanup right after
    // `INSERT_CSS_FALLBACK` signaled `previousCssUnknown: true`), remove ONLY
    // that orphaned stylesheet and leave the newly inserted active CSS tracked.
    const removingOrphanedOnly = Boolean(
      sanitizedPrevFallback &&
        sameDocumentTracked &&
        (sameDocumentTracked.css !== sanitizedPrevFallback ||
          sameDocumentTracked.origin !== requestedOrigin),
    );
    const cssToRemove = removingOrphanedOnly
      ? sanitizedPrevFallback
      : (sameDocumentTracked?.css ?? sanitizedPrevFallback);
    const originToRemove = removingOrphanedOnly
      ? requestedOrigin
      : (sameDocumentTracked?.origin ?? requestedOrigin);

    if (!cssToRemove) {
      return { ok: true, removed: false };
    }

    if (sameDocumentTracked && !removingOrphanedOnly) {
      state.fallbackCssByFrame.delete(key);
    }
    try {
      await removeCssTargeted(
        tabId,
        frameId,
        sameDocumentTracked?.documentId ?? documentId,
        cssToRemove,
        originToRemove,
      );
    } catch {
      // Tab or frame may already be gone.
    }
    return { ok: true, removed: true };
  });
}
