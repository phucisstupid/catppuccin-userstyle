/**
 * Typed runtime & tab messaging helpers built on `browser-api.ts`.
 */

import {
  runtimeApi,
  tabsApi,
  type BrowserMessageSender,
} from './browser-api';
import type {
  AccentId,
  ExtensionSettings,
  ExtMessage,
  ExtMessageType,
  ExtResponse,
  ExtResponseFor,
  FlavorId,
} from './types';

const MESSAGE_TYPES: ReadonlySet<string> = new Set<ExtMessageType>([
  'GET_SETTINGS',
  'UPDATE_SETTINGS',
  'GET_TAB_DIAGNOSTICS',
  'REAPPLY_THEME',
  'TOGGLE_SITE',
  'GET_ADAPTERS',
  'EXPORT_SETTINGS',
  'IMPORT_SETTINGS',
  'INSERT_CSS_FALLBACK',
  'REMOVE_CSS_FALLBACK',
  'GET_STYLE_CSS',
  'GET_FILE_ICONS_PACK',
]);

/**
 * Runtime type guard checking whether an incoming payload is a recognized `ExtMessage`.
 */
export function isExtMessage(value: unknown): value is ExtMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && MESSAGE_TYPES.has(type);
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
// Ergonomic Typed Client Helpers (for Popup, Options, and Content Scripts)
// ---------------------------------------------------------------------------

export function requestSettings(): Promise<ExtResponseFor<'GET_SETTINGS'>> {
  return sendRuntimeMessage({ type: 'GET_SETTINGS' });
}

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

export function requestInsertCssFallback(
  css: string,
  options: { previousCss?: string; origin?: 'AUTHOR' | 'USER' } = {},
): Promise<ExtResponseFor<'INSERT_CSS_FALLBACK'>> {
  return sendRuntimeMessage({
    type: 'INSERT_CSS_FALLBACK',
    css,
    previousCss: options.previousCss,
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
