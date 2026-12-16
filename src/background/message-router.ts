/**
 * Least-privilege runtime message router for the MV3 background worker.
 *
 * Enforces fail-closed own-extension sender authorization (permitting Popup and
 * own-extension `options.html` tabs while strictly blocking web content scripts,
 * missing-URL senders, external pages, and foreign extensions) and validates
 * message payloads before dispatching.
 */

import {
  getRuntimeId,
  getRuntimeUrl,
  scriptingApi,
  tabsApi,
  type BrowserMessageSender,
  type BrowserTab,
} from '../shared/browser-api';
import { matchFileExplorerProvider } from '../shared/file-icons';
import { isExtMessage, sendTabMessage } from '../shared/messaging';
import {
  exportSettingsJson,
  extractHostnameFromUrl,
  importSettingsJson,
  isThemeableUrl,
  loadSettings,
  migrateSettings,
  normalizeHostname,
  removeSiteRule,
  replaceSiteRule,
  resolveEffectiveConfig,
  saveSettings,
  toggleSiteEnabled,
  updateSettings,
} from '../shared/storage';
import {
  isPlainRecord,
  type ExtMessage,
  type ExtMessageType,
  type ExtResponse,
} from '../shared/types';
import {
  handleInsertCssFallback,
  handleRemoveCssFallback,
} from './csp-fallback';
import {
  broadcastSettingsToTabsInState,
  enrichPageDiagnosticsInState,
  syncSettingsSideEffects,
  tabNeedsAdaptiveRuntime,
  updateTitleForTabInState,
} from './script-sync';
import type { BackgroundState } from './state';
import { handleGetFileIconsPack, handleGetStyleCss } from './style-cache';
import {
  handleClearWarmCache,
  handleGetWarmCache,
  handleSetWarmCache,
} from './warm-cache';

const PRIVILEGED_MESSAGE_TYPES: ReadonlySet<ExtMessageType> = new Set([
  'UPDATE_SETTINGS',
  'IMPORT_SETTINGS',
  'EXPORT_SETTINGS',
  'TOGGLE_SITE',
  'UPSERT_SITE_RULE',
  'REMOVE_SITE_RULE',
  'GET_TAB_DIAGNOSTICS',
  'REAPPLY_THEME',
  'GET_ADAPTERS',
]);

const EXTENSION_ORIGIN_PREFIXES = [
  'chrome-extension://',
  'moz-extension://',
  'safari-web-extension://',
] as const;

function isExtensionUrl(url: string): boolean {
  return EXTENSION_ORIGIN_PREFIXES.some((prefix) => url.startsWith(prefix));
}

/**
 * Verify whether `sender` is authorized to invoke `messageType`.
 *
 * Privileged mutations and cross-tab inspection are strictly restricted to
 * pages running on this extension's own origin (both Popup AND `options_ui`
 * tabs where Chrome/Firefox populate `sender.tab`). Fails closed whenever
 * `sender.id` mismatches or `sender.url` is missing/non-own-origin.
 *
 * Content scripts on web origins may only invoke read-only / self-origin /
 * own-frame messages (`GET_SETTINGS`, `GET_STYLE_CSS`, `GET_FILE_ICONS_PACK`,
 * `GET_WARM_CACHE`, `SET_WARM_CACHE`, `INSERT_CSS_FALLBACK`, `REMOVE_CSS_FALLBACK`).
 */
export function isAuthorizedSender(
  messageType: ExtMessageType,
  sender: BrowserMessageSender | undefined,
): boolean {
  if (!PRIVILEGED_MESSAGE_TYPES.has(messageType)) {
    return true;
  }

  const ownOrigin = getRuntimeUrl('');
  const ownId = getRuntimeId();
  if (!isExtensionUrl(ownOrigin) || !sender) {
    return false;
  }
  if (ownId && sender.id !== ownId) {
    return false;
  }
  if (typeof sender.url !== 'string' || !sender.url.startsWith(ownOrigin)) {
    return false;
  }
  if (
    sender.tab != null &&
    typeof sender.tab.url === 'string' &&
    sender.tab.url.length > 0 &&
    !sender.tab.url.startsWith(ownOrigin)
  ) {
    return false;
  }
  return true;
}

export async function withSelfSettingsSave<T>(
  state: BackgroundState,
  fn: () => Promise<T>,
): Promise<T> {
  state.selfSettingsSaveDepth++;
  try {
    return await fn();
  } finally {
    state.selfSettingsSaveDepth--;
  }
}

async function resolveTargetTab(
  explicitTabId?: number,
  sender?: BrowserMessageSender,
): Promise<BrowserTab | null> {
  if (typeof explicitTabId === 'number') {
    return tabsApi.get(explicitTabId);
  }
  if (sender?.tab?.id !== undefined && isThemeableUrl(sender.tab.url)) {
    return sender.tab;
  }
  return tabsApi.getActiveTab();
}

/**
 * Core message router handling all validated `ExtMessage` variants.
 *
 * When invoked via `onRuntimeMessage`, `alreadyValidated` is `true` (because
 * `onRuntimeMessage` already ran `isExtMessage()`). Direct callers (such as unit
 * tests) run the same unified `isExtMessage()` guard once right after sender
 * authorization so payload schemas stay in a single source of truth.
 */
export async function handleRuntimeMessageInState(
  state: BackgroundState,
  message: ExtMessage,
  sender: BrowserMessageSender = {},
  alreadyValidated = false,
): Promise<ExtResponse> {
  if (!isPlainRecord(message) || typeof message.type !== 'string') {
    return { ok: false, error: 'Invalid message payload.' };
  }

  const messageType = message.type as ExtMessageType;
  if (!isAuthorizedSender(messageType, sender)) {
    return { ok: false, error: 'Unauthorized sender' };
  }

  if (!alreadyValidated && !isExtMessage(message)) {
    return { ok: false, error: `Invalid ${messageType} payload.` };
  }

  try {
    switch (message.type) {
    case 'GET_SETTINGS': {
      const settings = await loadSettings();
      const topFrameHostname =
        sender.frameId !== undefined &&
        sender.frameId > 0 &&
        isThemeableUrl(sender.tab?.url)
          ? extractHostnameFromUrl(sender.tab?.url) || undefined
          : undefined;
      return topFrameHostname !== undefined
        ? { ok: true, settings, topFrameHostname }
        : { ok: true, settings };
    }

    case 'UPDATE_SETTINGS': {
      const settings = await withSelfSettingsSave(state, () =>
        updateSettings(message.patch, Boolean(message.replace)),
      );
      const shouldInjectIcons =
        Boolean(message.replace) ||
        message.patch.fileExplorerIcons !== undefined ||
        message.patch.globalEnabled === true ||
        message.patch.siteRules !== undefined;
      await syncSettingsSideEffects(
        state,
        settings,
        undefined,
        false,
        shouldInjectIcons,
      );
      return { ok: true, settings };
    }

    case 'GET_TAB_DIAGNOSTICS': {
      const tab = await resolveTargetTab(message.tabId, sender);
      if (!tab || tab.id === undefined || !isThemeableUrl(tab.url)) {
        return { ok: true, diagnostics: null };
      }

      const res = await sendTabMessage(tab.id, {
        type: 'GET_TAB_DIAGNOSTICS',
        tabId: tab.id,
      });

      if (res.ok) {
        const diagnostics = enrichPageDiagnosticsInState(
          state,
          res.diagnostics,
        );
        if (diagnostics) {
          const settings = await loadSettings();
          await updateTitleForTabInState(state, tab, settings, diagnostics);
        }
        return { ok: true, diagnostics };
      }

      return { ok: true, diagnostics: null };
    }

    case 'REAPPLY_THEME': {
      const settings = message.settings
        ? migrateSettings(message.settings)
        : await loadSettings();

      if (typeof message.tabId === 'number') {
        const tab = await tabsApi.get(message.tabId);
        if (!tab || tab.id === undefined || !isThemeableUrl(tab.url)) {
          return { ok: true, diagnostics: null };
        }
        let res = await sendTabMessage(tab.id, {
          type: 'REAPPLY_THEME',
          tabId: tab.id,
          settings,
        });
        // If no content script listener was active yet (e.g. Firefox MV3 right
        // after granting optional host permissions on an already-open tab),
        // inject `content.js` (+ `file-icons.js` when matched) and retry once.
        if (!res.ok) {
          try {
            const host = extractHostnameFromUrl(tab.url);
            if (host && tabNeedsAdaptiveRuntime(settings, tab.url, host)) {
              await scriptingApi.executeScript({
                target: { tabId: tab.id, allFrames: false },
                files: ['adaptive.js'],
              });
            }
            await scriptingApi.executeScript({
              target: { tabId: tab.id, allFrames: false },
              files: ['content.js'],
            });
            if (
              host &&
              settings.globalEnabled &&
              settings.fileExplorerIcons.enabled &&
              matchFileExplorerProvider(host, settings.fileExplorerIcons) &&
              resolveEffectiveConfig(settings, host, true).enabled
            ) {
              await scriptingApi
                .executeScript({
                  target: { tabId: tab.id, allFrames: false },
                  files: ['file-icons.js'],
                })
                .catch(() => {});
            }
            res = await sendTabMessage(tab.id, {
              type: 'REAPPLY_THEME',
              tabId: tab.id,
              settings,
            });
          } catch {
            // Restricted or closed tab; degrade gracefully.
          }
        }
        const diagnostics = res.ok
          ? enrichPageDiagnosticsInState(state, res.diagnostics ?? null)
          : null;
        await updateTitleForTabInState(state, tab, settings, diagnostics);
        return { ok: true, diagnostics };
      }

      await broadcastSettingsToTabsInState(state, settings);
      return { ok: true };
    }

    case 'TOGGLE_SITE': {
      let hostname =
        typeof message.hostname === 'string' && message.hostname
          ? normalizeHostname(message.hostname)
          : '';

      if (!hostname) {
        const tab = await resolveTargetTab(message.tabId, sender);
        hostname = extractHostnameFromUrl(tab?.url);
      }

      if (!hostname) {
        return {
          ok: false,
          error: 'No themeable website found for the active tab.',
        };
      }

      const toggled = await withSelfSettingsSave(state, () =>
        toggleSiteEnabled(hostname, message.enabled),
      );
      await syncSettingsSideEffects(
        state,
        toggled.settings,
        toggled.hostname,
        false,
        toggled.enabled,
      );

      return {
        ok: true,
        hostname: toggled.hostname,
        enabled: toggled.enabled,
        settings: toggled.settings,
      };
    }

    case 'UPSERT_SITE_RULE': {
      const host = normalizeHostname(message.hostname);
      if (!host) {
        return { ok: false, error: 'Invalid UPSERT_SITE_RULE payload.' };
      }
      const prevHost =
        message.previousHostname
          ? normalizeHostname(message.previousHostname)
          : undefined;
      const saved = await withSelfSettingsSave(state, () =>
        replaceSiteRule(host, message.rule, prevHost),
      );
      await syncSettingsSideEffects(
        state,
        saved.settings,
        prevHost && prevHost !== saved.hostname ? undefined : saved.hostname,
        false,
        message.rule.enabled,
      );
      return {
        ok: true,
        hostname: saved.hostname,
        settings: saved.settings,
      };
    }

    case 'REMOVE_SITE_RULE': {
      const host = normalizeHostname(message.hostname);
      if (!host) {
        return { ok: false, error: 'Invalid REMOVE_SITE_RULE hostname.' };
      }
      const settings = await withSelfSettingsSave(state, () =>
        removeSiteRule(host),
      );
      await syncSettingsSideEffects(state, settings, host, false, true);
      return {
        ok: true,
        hostname: host,
        settings,
      };
    }

    case 'GET_ADAPTERS': {
      return { ok: true, adapters: [...state.registeredAdapters] };
    }

    case 'EXPORT_SETTINGS': {
      const settings = await loadSettings();
      return {
        ok: true,
        json: exportSettingsJson(settings),
        settings,
      };
    }

    case 'IMPORT_SETTINGS': {
      const result = importSettingsJson(message.json);
      if (!result.ok) {
        return result;
      }
      const saved = await withSelfSettingsSave(state, () =>
        saveSettings(result.settings),
      );
      await syncSettingsSideEffects(state, saved, undefined, false, true);
      return { ok: true, settings: saved };
    }

    case 'INSERT_CSS_FALLBACK': {
      return handleInsertCssFallback(state, message, sender);
    }

    case 'REMOVE_CSS_FALLBACK': {
      return handleRemoveCssFallback(state, message, sender);
    }

    case 'GET_STYLE_CSS': {
      return handleGetStyleCss(state, message);
    }

    case 'GET_FILE_ICONS_PACK': {
      return handleGetFileIconsPack(state);
    }

    case 'GET_WARM_CACHE': {
      return handleGetWarmCache(state, message, sender);
    }

    case 'SET_WARM_CACHE': {
      return handleSetWarmCache(state, message, sender);
    }

    case 'CLEAR_WARM_CACHE': {
      return handleClearWarmCache(state, message, sender);
    }

    case 'ENSURE_ADAPTIVE_RUNTIME': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) {
        return {
          ok: false,
          error: 'ENSURE_ADAPTIVE_RUNTIME must originate from a tab content script.',
        };
      }
      if ((sender.frameId ?? 0) !== 0) {
        return { ok: true, injected: false };
      }
      const tabUrl = sender.tab?.url ?? sender.url;
      if (!isThemeableUrl(tabUrl)) {
        return { ok: true, injected: false };
      }
      const host = extractHostnameFromUrl(tabUrl);
      const settings = await loadSettings();
      if (!host || !tabNeedsAdaptiveRuntime(settings, tabUrl, host)) {
        return { ok: true, injected: false };
      }
      try {
        await scriptingApi.executeScript({
          target: { tabId, frameIds: [0] },
          files: ['adaptive.js'],
        });
        return { ok: true, injected: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

      default:
        return { ok: false, error: 'Unsupported message type.' };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
