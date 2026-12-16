/**
 * Test seam exporting background state helpers, cache reset hooks, and
 * loader overrides without polluting the production `src/background/index.ts`
 * entrypoint.
 */

import type { BrowserTab } from '../shared/browser-api';
import type {
  ExtensionSettings,
  PageDiagnostics,
  SiteAdapterMetadata,
} from '../shared/types';
import {
  computeTabTitle,
  ensureSettingsInitialized,
  handleRuntimeMessage,
  initBackground,
  isAuthorizedSender,
} from './index';
import {
  broadcastSettingsToTabsInState,
  clearPersistedSyncKeys,
  enrichPageDiagnosticsInState,
  injectRuntimeIntoTab,
  SYNC_KEYS_SESSION_KEY,
  syncAdaptiveContentScriptInState,
  syncCuratedFramesContentScriptInState,
  syncFileIconsContentScriptInState,
  syncPrepaintContentScriptInState,
  syncSettingsSideEffects,
  updateTitleForTabInState,
} from './script-sync';
import {
  backgroundState,
  createBackgroundState,
  registerAdaptersInState,
  resetFallbackAndSyncState,
  resetFileIconsPackState,
  resetStyleCaches,
  resetTabTitleState,
  type BackgroundState,
  type FileIconsPackLoader,
  type StyleBundleLoader,
} from './state';
import { clearWarmCacheInState } from './warm-cache';

export {
  backgroundState,
  computeTabTitle,
  createBackgroundState,
  ensureSettingsInitialized,
  handleRuntimeMessage,
  initBackground,
  injectRuntimeIntoTab,
  isAuthorizedSender,
  SYNC_KEYS_SESSION_KEY,
  syncSettingsSideEffects,
  type BackgroundState,
  type FileIconsPackLoader,
  type StyleBundleLoader,
};

export function syncPrepaintContentScript(
  settings: ExtensionSettings,
): Promise<boolean> {
  return syncPrepaintContentScriptInState(backgroundState, settings);
}

export function syncFileIconsContentScript(
  settings: ExtensionSettings,
): Promise<boolean> {
  return syncFileIconsContentScriptInState(backgroundState, settings);
}

export function syncCuratedFramesContentScript(
  settings: ExtensionSettings,
): Promise<boolean> {
  return syncCuratedFramesContentScriptInState(backgroundState, settings);
}

export function syncAdaptiveContentScript(
  settings: ExtensionSettings,
): Promise<boolean> {
  return syncAdaptiveContentScriptInState(backgroundState, settings);
}

export function clearFallbackCssCache(): void {
  resetFallbackAndSyncState(backgroundState);
  void clearPersistedSyncKeys(backgroundState);
}

export function clearTabTitleCache(): void {
  resetTabTitleState(backgroundState);
}

export function clearStyleBundleCache(): void {
  resetStyleCaches(backgroundState);
}

export function clearWarmCache(): void {
  clearWarmCacheInState(backgroundState);
}

export function setStyleBundleLoader(loader: StyleBundleLoader | null): void {
  backgroundState.customStyleBundleLoader = loader;
}

export function clearFileIconsPackCache(): void {
  resetFileIconsPackState(backgroundState);
}

export function setFileIconsPackLoader(
  loader: FileIconsPackLoader | null,
): void {
  backgroundState.customFileIconsPackLoader = loader;
}

export function registerBackgroundAdapters(
  adapters: readonly SiteAdapterMetadata[],
): void {
  registerAdaptersInState(backgroundState, adapters);
}

export function enrichPageDiagnostics(
  diagnostics: PageDiagnostics | null,
): PageDiagnostics | null {
  return enrichPageDiagnosticsInState(backgroundState, diagnostics);
}

export function updateTitleForTab(
  tab: BrowserTab,
  settings?: ExtensionSettings,
  diagnostics?: PageDiagnostics | null,
): Promise<void> {
  return updateTitleForTabInState(backgroundState, tab, settings, diagnostics);
}

export function broadcastSettingsToTabs(
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  return broadcastSettingsToTabsInState(backgroundState, settings, targetHost);
}
