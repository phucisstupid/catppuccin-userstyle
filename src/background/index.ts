/**
 * Cross-browser MV3 Background Worker (Chrome service_worker / Firefox background.scripts).
 *
 * Lean production lifecycle entrypoint delegating state, style/icon caching,
 * trusted origin-isolated warm cache, CSP fallback, dynamic content-script sync,
 * and fail-closed message routing to focused modules. Test seams live in
 * `src/background/testing.ts`.
 */

import {
  actionApi,
  commandsApi,
  isExtensionContext,
  onPermissionsAdded,
  onPermissionsRemoved,
  runtimeApi,
  tabsApi,
  type BrowserMessageSender,
} from '../shared/browser-api';
import { onRuntimeMessage, sendTabMessage } from '../shared/messaging';
import {
  ensureSettingsInitialized,
  extractHostnameFromUrl,
  isThemeableUrl,
  loadSettings,
  subscribeSettings,
  toggleSiteEnabled,
} from '../shared/storage';
import { isRestrictedWebHost } from '../shared/storage-light';
import type { ExtMessage, ExtResponse } from '../shared/types';
import { clearFallbackCssForTab } from './csp-fallback';
import {
  handleRuntimeMessageInState,
  isAuthorizedSender,
  withSelfSettingsSave,
} from './message-router';
import {
  broadcastSettingsToTabsInState,
  buildAdaptiveSettingsKey,
  buildCuratedFramesSettingsKey,
  buildFileIconsSettingsKey,
  buildPrepaintSettingsKey,
  clearPersistedSyncKeys,
  clearTabDiagnosticsCacheForTab,
  computeTabTitle,
  injectContentIntoOpenTabs,
  persistSyncKeysToSession,
  refreshTabTitles,
  syncAdaptiveContentScriptInState,
  syncCuratedFramesContentScriptInState,
  syncFileIconsContentScriptInState,
  syncPrepaintContentScriptInState,
  syncSettingsSideEffects,
  updateTitleForTabInState,
} from './script-sync';
import { backgroundState } from './state';
import { seedWarmCacheSettingsKeyInState } from './warm-cache';

export { computeTabTitle, ensureSettingsInitialized, isAuthorizedSender };

export function handleRuntimeMessage(
  message: ExtMessage,
  sender: BrowserMessageSender = {},
): Promise<ExtResponse> {
  return handleRuntimeMessageInState(backgroundState, message, sender);
}

/**
 * Wire all MV3 background listeners (install, startup, permissions, messages,
 * tabs, keyboard commands, storage). Note: `storage.session` stays strictly
 * `TRUSTED_CONTEXTS` only; content scripts access origin-isolated warm cache
 * exclusively via `GET_WARM_CACHE` / `SET_WARM_CACHE` messages.
 */
export function initBackground(): void {
  if (backgroundState.initialized) return;
  backgroundState.initialized = true;

  runtimeApi.onInstalled((details) => {
    void (async () => {
      await actionApi.setBadgeText({ text: '' });
      const settings = await withSelfSettingsSave(backgroundState, () =>
        ensureSettingsInitialized(),
      );
      await clearPersistedSyncKeys(backgroundState);
      await syncSettingsSideEffects(
        backgroundState,
        settings,
        undefined,
        true,
        false,
      );
      if (details.reason === 'install' || details.reason === 'update') {
        await injectContentIntoOpenTabs(settings);
        await broadcastSettingsToTabsInState(backgroundState, settings);
      }
    })().catch(() => {});
  });

  runtimeApi.onStartup(() => {
    void (async () => {
      await actionApi.setBadgeText({ text: '' });
      await backgroundState.sideEffectsQueue.enqueue(async () => {
        const settings = await loadSettings();
        backgroundState.hydrateSyncKeysPromise = null;
        const prepaintKey = buildPrepaintSettingsKey(backgroundState, settings);
        const fileIconsKey = buildFileIconsSettingsKey(settings);
        const curatedFramesKey = buildCuratedFramesSettingsKey(settings);
        const adaptiveKey = buildAdaptiveSettingsKey(backgroundState, settings);
        await Promise.all([
          seedWarmCacheSettingsKeyInState(backgroundState, settings),
          syncPrepaintContentScriptInState(backgroundState, settings).then(
            (ok) => {
              backgroundState.lastSyncedPrepaintKey = ok ? prepaintKey : null;
            },
          ),
          syncFileIconsContentScriptInState(backgroundState, settings).then(
            (ok) => {
              backgroundState.lastSyncedFileIconsKey = ok ? fileIconsKey : null;
            },
          ),
          syncCuratedFramesContentScriptInState(backgroundState, settings).then(
            (ok) => {
              backgroundState.lastSyncedCuratedFramesKey = ok
                ? curatedFramesKey
                : null;
            },
          ),
          syncAdaptiveContentScriptInState(backgroundState, settings).then(
            (ok) => {
              backgroundState.lastSyncedAdaptiveKey = ok ? adaptiveKey : null;
            },
          ),
        ]);
        backgroundState.syncKeysHydrated = true;
        await persistSyncKeysToSession(backgroundState);
      });
    })().catch(() => {});
  });

  onPermissionsAdded((perms) => {
    if (!perms.origins || perms.origins.length === 0) {
      return;
    }
    void (async () => {
      const settings = await loadSettings();
      await syncSettingsSideEffects(
        backgroundState,
        settings,
        undefined,
        true,
        false,
      );
      await injectContentIntoOpenTabs(settings);
      await broadcastSettingsToTabsInState(backgroundState, settings);
      await refreshTabTitles(backgroundState, settings);
    })().catch(() => {});
  });

  onPermissionsRemoved((perms) => {
    if (!perms.origins || perms.origins.length === 0) {
      return;
    }
    void (async () => {
      backgroundState.tabDiagnosticsCache.clear();
      const settings = await loadSettings();
      await refreshTabTitles(backgroundState, settings);
    })().catch(() => {});
  });

  onRuntimeMessage((message, sender) =>
    handleRuntimeMessageInState(backgroundState, message, sender, true),
  );

  commandsApi.onCommand((command, tab) => {
    if (command !== 'toggle-site') return;
    void (async () => {
      const targetTab = tab ?? (await tabsApi.getActiveTab());
      const hostname = extractHostnameFromUrl(targetTab?.url);
      if (!hostname || isRestrictedWebHost(hostname)) return;
      const toggled = await withSelfSettingsSave(backgroundState, () =>
        toggleSiteEnabled(hostname),
      );
      await syncSettingsSideEffects(
        backgroundState,
        toggled.settings,
        toggled.hostname,
        false,
        toggled.enabled,
      );
    })().catch(() => {});
  });

  tabsApi.onActivated(({ tabId }) => {
    void (async () => {
      const [tab, settings] = await Promise.all([
        tabsApi.get(tabId),
        loadSettings(),
      ]);
      if (tab) {
        await updateTitleForTabInState(backgroundState, tab, settings);
      }
    })().catch(() => {});
  });

  tabsApi.onUpdated((tabId, changeInfo, tab) => {
    // Only clear tracked CSP fallback CSS on real document navigations, NOT on
    // SPA history pushState (`changeInfo.url` without `status: 'loading'`).
    if (changeInfo.status === 'loading') {
      clearFallbackCssForTab(backgroundState, tabId);
      clearTabDiagnosticsCacheForTab(backgroundState, tabId);
    } else if (changeInfo.url) {
      clearTabDiagnosticsCacheForTab(backgroundState, tabId);
      if (isThemeableUrl(changeInfo.url)) {
        // Notify the content script of SPA pushState/replaceState URL changes so
        // Firefox < 147 (lacking the Navigation API) immediately re-evaluates URL sections.
        void sendTabMessage(tabId, {
          type: 'URL_CHANGED',
          url: changeInfo.url,
        }).catch(() => {});
      }
    }
    if (!changeInfo.url && changeInfo.status !== 'complete') {
      return;
    }
    void (async () => {
      const settings = await loadSettings();
      await updateTitleForTabInState(backgroundState, tab, settings);
    })().catch(() => {});
  });

  tabsApi.onRemoved((tabId) => {
    backgroundState.lastTitleByTab.delete(tabId);
    clearTabDiagnosticsCacheForTab(backgroundState, tabId);
    clearFallbackCssForTab(backgroundState, tabId);
  });

  subscribeSettings((nextSettings) => {
    if (backgroundState.selfSettingsSaveDepth > 0) {
      return;
    }
    void syncSettingsSideEffects(
      backgroundState,
      nextSettings,
      undefined,
      false,
      true,
    ).catch(() => {});
  });
}

// Auto-initialize when loaded as an extension background worker/script
if (isExtensionContext()) {
  initBackground();
}
