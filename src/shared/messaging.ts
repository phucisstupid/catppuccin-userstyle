/**
 * Typed runtime & tab messaging helpers built on `browser-api.ts`.
 */

import {
  runtimeApi,
  tabsApi,
  type BrowserMessageSender,
} from './browser-api';
import { isEngineMode } from './defaults';
import {
  isContentIncomingMessage,
  onContentRuntimeMessage,
  requestClearWarmCache,
  requestEnsureAdaptiveRuntime,
  requestFileIconsPack,
  requestInsertCssFallback,
  requestRemoveCssFallback,
  requestSettings,
  requestStoreWarmCache,
  requestStyleCss,
  requestWarmCache,
  sendRuntimeMessage,
  type ContentIncomingMessage,
  type ContentMessageHandler,
} from './messaging-content';
import { isAccentId, isFlavorId } from './palette';
import {
  isPlainRecord,
  type ActiveEngine,
  type ExtensionSettings,
  type ExtMessage,
  type ExtMessageType,
  type ExtResponse,
  type ExtResponseFor,
  type SiteRule,
  type WarmCachePayload,
} from './types';

export {
  isContentIncomingMessage,
  onContentRuntimeMessage,
  requestClearWarmCache,
  requestEnsureAdaptiveRuntime,
  requestFileIconsPack,
  requestInsertCssFallback,
  requestRemoveCssFallback,
  requestSettings,
  requestStoreWarmCache,
  requestStyleCss,
  requestWarmCache,
  sendRuntimeMessage,
  type ContentIncomingMessage,
  type ContentMessageHandler,
};
import {
  exceedsUtf8ByteLimit,
  WARM_CACHE_MAX_CSS_BYTES,
} from './warm-cache-utils';

const MAX_STYLE_ID_LENGTH = 80;
const MAX_STYLE_IDS_PER_REQUEST = 32;
const MAX_WARM_CACHE_BUCKET_LENGTH = 128;
const MAX_WARM_CACHE_STRING_LENGTH = 256;
// Allows lowercase alphanumeric segments separated by single `.` or `-`
// (supporting dotted domain slugs like `chess.com`, `crates.io`, `go.dev`, `react.dev`)
// while strictly blocking `..`, leading/trailing dots, slashes, and traversal.
const SAFE_STYLE_ID_REGEX = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

/**
 * Validate a compiled style bundle identifier against path traversal and malformed characters.
 */
export function isSafeStyleId(styleId: string): boolean {
  return (
    styleId.length > 0 &&
    styleId.length <= MAX_STYLE_ID_LENGTH &&
    SAFE_STYLE_ID_REGEX.test(styleId)
  );
}

function isValidTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidCssOrigin(value: unknown): value is 'AUTHOR' | 'USER' {
  return value === 'AUTHOR' || value === 'USER';
}

function isValidActiveEngine(value: unknown): value is ActiveEngine {
  return value === 'curated' || value === 'adaptive' || value === 'off';
}

function isBoundedWarmBucket(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WARM_CACHE_BUCKET_LENGTH
  );
}

export function isValidSiteRulePayload(value: unknown): value is SiteRule {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (
    typeof value.hostname !== 'string' ||
    typeof value.enabled !== 'boolean' ||
    !isEngineMode(value.mode)
  ) {
    return false;
  }
  if (value.flavor !== undefined && !isFlavorId(value.flavor)) {
    return false;
  }
  if (value.accent !== undefined && !isAccentId(value.accent)) {
    return false;
  }
  if (value.customCss !== undefined && typeof value.customCss !== 'string') {
    return false;
  }
  return true;
}

export function isValidWarmCachePayload(
  value: unknown,
  checkCssBytes = true,
): value is WarmCachePayload {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (
    value.v !== 2 ||
    typeof value.hostname !== 'string' ||
    value.hostname.length > 253 ||
    typeof value.enabled !== 'boolean' ||
    !isFlavorId(value.flavor) ||
    !isAccentId(value.accent) ||
    typeof value.oledCrust !== 'boolean' ||
    typeof value.isDark !== 'boolean' ||
    typeof value.baseBg !== 'string' ||
    value.baseBg.length > 64 ||
    !isValidActiveEngine(value.engine) ||
    !Array.isArray(value.styleIds) ||
    value.styleIds.length > MAX_STYLE_IDS_PER_REQUEST ||
    !value.styleIds.every(
      (id) => typeof id === 'string' && isSafeStyleId(id),
    ) ||
    !isBoundedWarmBucket(value.urlBucket) ||
    typeof value.customCssHash !== 'string' ||
    value.customCssHash.length > MAX_WARM_CACHE_STRING_LENGTH ||
    typeof value.css !== 'string' ||
    typeof value.savedAt !== 'number' ||
    !Number.isFinite(value.savedAt)
  ) {
    return false;
  }
  if (
    value.extVersion !== undefined &&
    (typeof value.extVersion !== 'string' ||
      value.extVersion.length > MAX_WARM_CACHE_STRING_LENGTH)
  ) {
    return false;
  }
  if (
    value.adaptiveFlags !== undefined &&
    (typeof value.adaptiveFlags !== 'number' ||
      !Number.isInteger(value.adaptiveFlags) ||
      value.adaptiveFlags < 0)
  ) {
    return false;
  }
  if (
    checkCssBytes &&
    exceedsUtf8ByteLimit(value.css, WARM_CACHE_MAX_CSS_BYTES)
  ) {
    return false;
  }
  return true;
}

/**
 * Strict runtime type guard checking whether an incoming payload is a valid
 * `ExtMessage` with validated payload field types (zero unvalidated casts).
 */
export function isExtMessage(value: unknown): value is ExtMessage {
  if (!isPlainRecord(value) || typeof value.type !== 'string') {
    return false;
  }

  switch (value.type as ExtMessageType) {
    case 'GET_SETTINGS':
    case 'GET_ADAPTERS':
    case 'EXPORT_SETTINGS':
    case 'GET_FILE_ICONS_PACK':
      return true;

    case 'ENSURE_ADAPTIVE_RUNTIME':
      return value.fallback === undefined || typeof value.fallback === 'boolean';

    case 'UPDATE_SETTINGS':
      return (
        isPlainRecord(value.patch) &&
        (value.replace === undefined || typeof value.replace === 'boolean')
      );

    case 'GET_TAB_DIAGNOSTICS':
      return value.tabId === undefined || isValidTabId(value.tabId);

    case 'REAPPLY_THEME':
      return (
        (value.tabId === undefined || isValidTabId(value.tabId)) &&
        (value.settings === undefined || isPlainRecord(value.settings))
      );

    case 'TOGGLE_SITE':
      return (
        (value.hostname === undefined || typeof value.hostname === 'string') &&
        (value.tabId === undefined || isValidTabId(value.tabId)) &&
        (value.enabled === undefined || typeof value.enabled === 'boolean')
      );

    case 'UPSERT_SITE_RULE':
      return (
        typeof value.hostname === 'string' &&
        value.hostname.length > 0 &&
        value.hostname.length <= 253 &&
        isValidSiteRulePayload(value.rule) &&
        (value.previousHostname === undefined ||
          (typeof value.previousHostname === 'string' &&
            value.previousHostname.length <= 253))
      );

    case 'REMOVE_SITE_RULE':
      return (
        typeof value.hostname === 'string' &&
        value.hostname.length > 0 &&
        value.hostname.length <= 253
      );

    case 'IMPORT_SETTINGS':
      return typeof value.json === 'string';

    case 'INSERT_CSS_FALLBACK':
      return (
        typeof value.css === 'string' &&
        (value.previousCss === undefined ||
          typeof value.previousCss === 'string') &&
        (value.expectedWorkerSessionId === undefined ||
          (typeof value.expectedWorkerSessionId === 'string' &&
            value.expectedWorkerSessionId.length <= 128)) &&
        (value.origin === undefined || isValidCssOrigin(value.origin))
      );

    case 'REMOVE_CSS_FALLBACK':
      return (
        (value.previousCss === undefined ||
          typeof value.previousCss === 'string') &&
        (value.origin === undefined || isValidCssOrigin(value.origin))
      );

    case 'GET_STYLE_CSS':
      return (
        Array.isArray(value.styleIds) &&
        value.styleIds.length <= MAX_STYLE_IDS_PER_REQUEST &&
        value.styleIds.every(
          (id) => typeof id === 'string' && isSafeStyleId(id),
        ) &&
        typeof value.url === 'string' &&
        isFlavorId(value.flavor) &&
        isAccentId(value.accent) &&
        (value.oledCrust === undefined || typeof value.oledCrust === 'boolean')
      );

    case 'GET_WARM_CACHE':
      return (
        isBoundedWarmBucket(value.urlBucket) &&
        (value.expectedExtVersion === undefined ||
          (typeof value.expectedExtVersion === 'string' &&
            value.expectedExtVersion.length <= MAX_WARM_CACHE_STRING_LENGTH))
      );

    case 'SET_WARM_CACHE':
      return (
        isBoundedWarmBucket(value.urlBucket) &&
        isValidWarmCachePayload(value.entry, false)
      );

    case 'CLEAR_WARM_CACHE':
      return (
        value.urlBucket === undefined || isBoundedWarmBucket(value.urlBucket)
      );

    case 'URL_CHANGED':
      return typeof value.url === 'string' && value.url.length <= 8192;

    default:
      return false;
  }
}

/**
 * Send a typed message to a specific tab's content script.
 */
export async function sendTabMessage<T extends ExtMessage>(
  tabId: number,
  message: T,
): Promise<ExtResponseFor<T['type']>> {
  try {
    const response = await tabsApi.sendMessage<ExtResponseFor<T['type']>>(
      tabId,
      message,
    );
    if (!response || typeof response !== 'object') {
      return { ok: false, error: 'Empty response from content script.' };
    }
    return response;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type TypedMessageHandler = (
  message: ExtMessage,
  sender: BrowserMessageSender,
) => Promise<ExtResponse | undefined> | ExtResponse | undefined;

/**
 * Subscribe to validated `ExtMessage` payloads. Unrecognized messages are ignored
 * so unrelated extension listeners are never disrupted.
 */
export function onRuntimeMessage(handler: TypedMessageHandler): () => void {
  return runtimeApi.onMessage((raw, sender) => {
    if (!isExtMessage(raw)) {
      return undefined;
    }
    return handler(raw, sender);
  });
}

// ---------------------------------------------------------------------------
// Ergonomic Typed Client Helpers (for Popup & Options Pages)
// ---------------------------------------------------------------------------

export function requestUpdateSettings(
  patch: Partial<ExtensionSettings>,
  replace?: boolean,
): Promise<ExtResponseFor<'UPDATE_SETTINGS'>> {
  return sendRuntimeMessage({ type: 'UPDATE_SETTINGS', patch, replace });
}

export function requestTabDiagnostics(
  tabId?: number,
): Promise<ExtResponseFor<'GET_TAB_DIAGNOSTICS'>> {
  return sendRuntimeMessage({ type: 'GET_TAB_DIAGNOSTICS', tabId });
}

export function requestReapplyTheme(
  options: { tabId?: number; settings?: ExtensionSettings } = {},
): Promise<ExtResponseFor<'REAPPLY_THEME'>> {
  return sendRuntimeMessage({
    type: 'REAPPLY_THEME',
    tabId: options.tabId,
    settings: options.settings,
  });
}

export function requestToggleSite(
  options: { hostname?: string; tabId?: number; enabled?: boolean } = {},
): Promise<ExtResponseFor<'TOGGLE_SITE'>> {
  return sendRuntimeMessage({
    type: 'TOGGLE_SITE',
    hostname: options.hostname,
    tabId: options.tabId,
    enabled: options.enabled,
  });
}

export function requestUpsertSiteRule(params: {
  hostname: string;
  rule: SiteRule;
  previousHostname?: string;
}): Promise<ExtResponseFor<'UPSERT_SITE_RULE'>> {
  return sendRuntimeMessage({
    type: 'UPSERT_SITE_RULE',
    hostname: params.hostname,
    rule: params.rule,
    ...(params.previousHostname !== undefined
      ? { previousHostname: params.previousHostname }
      : {}),
  });
}

export function requestRemoveSiteRule(
  hostname: string,
): Promise<ExtResponseFor<'REMOVE_SITE_RULE'>> {
  return sendRuntimeMessage({
    type: 'REMOVE_SITE_RULE',
    hostname,
  });
}

export function requestAdapters(): Promise<ExtResponseFor<'GET_ADAPTERS'>> {
  return sendRuntimeMessage({ type: 'GET_ADAPTERS' });
}

export function requestExportSettings(): Promise<
  ExtResponseFor<'EXPORT_SETTINGS'>
> {
  return sendRuntimeMessage({ type: 'EXPORT_SETTINGS' });
}

export function requestImportSettings(
  json: string,
): Promise<ExtResponseFor<'IMPORT_SETTINGS'>> {
  return sendRuntimeMessage({ type: 'IMPORT_SETTINGS', json });
}
