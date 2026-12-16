/**
 * Lean runtime messaging client & incoming message validator for content scripts
 * (`content.js` and `file-icons.js`).
 *
 * Intentionally excludes background-only `isExtMessage()` validators
 * (`UPDATE_SETTINGS`, `IMPORT_SETTINGS`, `UPSERT_SITE_RULE`, `SET_WARM_CACHE`,
 * etc.) and `tabsApi` helpers so content bundles validate ONLY the 3 message
 * variants dispatched into web frames (`REAPPLY_THEME`, `GET_TAB_DIAGNOSTICS`,
 * `URL_CHANGED`).
 */

import {
  runtimeApi,
  type BrowserMessageSender,
} from './browser-api';
import {
  isPlainRecord,
  type AccentId,
  type ExtMessage,
  type ExtResponse,
  type ExtResponseFor,
  type FlavorId,
  type WarmCachePayload,
} from './types';

export type ContentIncomingMessage = Extract<
  ExtMessage,
  { readonly type: 'REAPPLY_THEME' | 'GET_TAB_DIAGNOSTICS' | 'URL_CHANGED' }
>;

export type ContentMessageHandler = (
  message: ContentIncomingMessage,
  sender: BrowserMessageSender,
) => Promise<ExtResponse | undefined> | ExtResponse | undefined;

function isValidTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Strict runtime type guard validating ONLY the 3 message types content scripts
 * are permitted to receive from the background worker.
 */
export function isContentIncomingMessage(
  value: unknown,
): value is ContentIncomingMessage {
  if (!isPlainRecord(value) || typeof value.type !== 'string') {
    return false;
  }

  switch (value.type) {
    case 'GET_TAB_DIAGNOSTICS':
      return value.tabId === undefined || isValidTabId(value.tabId);

    case 'REAPPLY_THEME':
      return (
        (value.tabId === undefined || isValidTabId(value.tabId)) &&
        (value.settings === undefined || isPlainRecord(value.settings))
      );

    case 'URL_CHANGED':
      return typeof value.url === 'string' && value.url.length <= 8192;

    default:
      return false;
  }
}

/**
 * Send a typed message to the extension background worker (or runtime listeners).
 */
export async function sendRuntimeMessage<T extends ExtMessage>(
  message: T,
): Promise<ExtResponseFor<T['type']>> {
  try {
    const response = await runtimeApi.sendMessage<ExtResponseFor<T['type']>>(
      message,
    );
    if (!response || typeof response !== 'object') {
      return { ok: false, error: 'Empty response from extension runtime.' };
    }
    return response;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Subscribe to validated content-script incoming messages (`REAPPLY_THEME`,
 * `GET_TAB_DIAGNOSTICS`, `URL_CHANGED`). Unrecognized payloads are ignored.
 */
export function onContentRuntimeMessage(
  handler: ContentMessageHandler,
): () => void {
  return runtimeApi.onMessage((raw, sender) => {
    if (!isContentIncomingMessage(raw)) {
      return undefined;
    }
    return handler(raw, sender);
  });
}

// ---------------------------------------------------------------------------
// Content-Script Runtime Request Helpers
// ---------------------------------------------------------------------------

export function requestSettings(): Promise<ExtResponseFor<'GET_SETTINGS'>> {
  return sendRuntimeMessage({ type: 'GET_SETTINGS' });
}

export function requestInsertCssFallback(
  css: string,
  options: {
    previousCss?: string;
    expectedWorkerSessionId?: string;
    origin?: 'AUTHOR' | 'USER';
  } = {},
): Promise<ExtResponseFor<'INSERT_CSS_FALLBACK'>> {
  return sendRuntimeMessage({
    type: 'INSERT_CSS_FALLBACK',
    css,
    ...(options.previousCss !== undefined
      ? { previousCss: options.previousCss }
      : {}),
    ...(options.expectedWorkerSessionId !== undefined
      ? { expectedWorkerSessionId: options.expectedWorkerSessionId }
      : {}),
    origin: options.origin ?? 'AUTHOR',
  });
}

export function requestRemoveCssFallback(
  options: { previousCss?: string; origin?: 'AUTHOR' | 'USER' } = {},
): Promise<ExtResponseFor<'REMOVE_CSS_FALLBACK'>> {
  return sendRuntimeMessage({
    type: 'REMOVE_CSS_FALLBACK',
    previousCss: options.previousCss,
    origin: options.origin ?? 'AUTHOR',
  });
}

export function requestStyleCss(params: {
  styleIds: readonly string[];
  url: string;
  flavor: FlavorId;
  accent: AccentId;
  oledCrust?: boolean;
}): Promise<ExtResponseFor<'GET_STYLE_CSS'>> {
  return sendRuntimeMessage({
    type: 'GET_STYLE_CSS',
    styleIds: params.styleIds,
    url: params.url,
    flavor: params.flavor,
    accent: params.accent,
    oledCrust: params.oledCrust,
  });
}

export function requestFileIconsPack(): Promise<
  ExtResponseFor<'GET_FILE_ICONS_PACK'>
> {
  return sendRuntimeMessage({ type: 'GET_FILE_ICONS_PACK' });
}

export function requestWarmCache(params: {
  urlBucket: string;
  expectedExtVersion?: string;
}): Promise<ExtResponseFor<'GET_WARM_CACHE'>> {
  return sendRuntimeMessage({
    type: 'GET_WARM_CACHE',
    urlBucket: params.urlBucket,
    expectedExtVersion: params.expectedExtVersion,
  });
}

export function requestStoreWarmCache(params: {
  urlBucket: string;
  entry: WarmCachePayload;
}): Promise<ExtResponseFor<'SET_WARM_CACHE'>> {
  return sendRuntimeMessage({
    type: 'SET_WARM_CACHE',
    urlBucket: params.urlBucket,
    entry: params.entry,
  });
}

export function requestClearWarmCache(
  urlBucket?: string,
): Promise<ExtResponseFor<'CLEAR_WARM_CACHE'>> {
  return sendRuntimeMessage(
    urlBucket !== undefined
      ? { type: 'CLEAR_WARM_CACHE', urlBucket }
      : { type: 'CLEAR_WARM_CACHE' },
  );
}

export function requestEnsureAdaptiveRuntime(
  options: { readonly fallback?: boolean } = {},
): Promise<ExtResponseFor<'ENSURE_ADAPTIVE_RUNTIME'>> {
  return sendRuntimeMessage(
    options.fallback !== undefined
      ? { type: 'ENSURE_ADAPTIVE_RUNTIME', fallback: options.fallback }
      : { type: 'ENSURE_ADAPTIVE_RUNTIME' },
  );
}
