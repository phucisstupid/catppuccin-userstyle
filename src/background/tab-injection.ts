/**
 * Open-tab runtime injection (`adaptive.js` -> `content.js` -> `file-icons.js`)
 * and explicit `REAPPLY_THEME` tab broadcast for the MV3 background worker.
 */

import { findMatchingStyleIdsForUrl } from '../adapters/matcher';
import {
  hasHostPermissions,
  scriptingApi,
  tabsApi,
} from '../shared/browser-api';
import { matchFileExplorerProvider } from '../shared/file-icons';
import { sendTabMessage } from '../shared/messaging';
import {
  extractHostnameFromUrl,
  isThemeableUrl,
  normalizeHostname,
  resolveEffectiveConfig,
} from '../shared/storage';
import type { ExtensionSettings } from '../shared/types';
import type { BackgroundState } from './state';
import {
  enrichPageDiagnosticsInState,
  isHostOrSubdomain,
  updateTitleForTabInState,
} from './tab-titles';

/**
 * Determine whether a top-frame tab URL requires `adaptive.js` given active settings.
 *
 * When `allowCuratedFallback` is `true` (used by `ENSURE_ADAPTIVE_RUNTIME` when a
 * curated style fetch fails at runtime), allows Adaptive fallback on curated hosts
 * whenever `mode === 'auto'` and `adaptiveFallback === true`.
 */
export function tabNeedsAdaptiveRuntime(
  settings: ExtensionSettings,
  url: string | undefined,
  host: string,
  allowCuratedFallback = false,
): boolean {
  if (!settings.globalEnabled || !url || !host) {
    return false;
  }
  const effective = resolveEffectiveConfig(settings, host, true);
  if (!effective.enabled) {
    return false;
  }
  if (effective.mode === 'adaptive') {
    return true;
  }
  if (effective.mode !== 'auto' || !effective.adaptiveFallback) {
    return false;
  }
  if (allowCuratedFallback) {
    return true;
  }
  return (
    findMatchingStyleIdsForUrl(url, effective.disabledAdapters).primaryId ===
    null
  );
}

/**
 * Single shared runtime injection sequence (`adaptive.js` -> `content.js` ->
 * `file-icons.js`) for a themeable top-frame tab. Used by both open-tab
 * install/permission activation and single-tab `REAPPLY_THEME` recovery.
 */
export async function injectRuntimeIntoTab(
  tabId: number,
  url: string | undefined,
  settings: ExtensionSettings,
  options: { readonly forceContent?: boolean } = {},
): Promise<boolean> {
  if (!isThemeableUrl(url)) {
    return false;
  }
  const host = extractHostnameFromUrl(url);
  if (!host) {
    return false;
  }
  const effectiveEnabled =
    settings.globalEnabled &&
    resolveEffectiveConfig(settings, host, true).enabled;
  if (!effectiveEnabled && !options.forceContent) {
    return false;
  }

  const shouldInjectAdaptive = tabNeedsAdaptiveRuntime(settings, url, host);
  const shouldInjectFileIcons =
    effectiveEnabled &&
    settings.fileExplorerIcons.enabled &&
    matchFileExplorerProvider(host, settings.fileExplorerIcons);

  if (shouldInjectAdaptive) {
    await scriptingApi.executeScript({
      target: { tabId, allFrames: false },
      files: ['adaptive.js'],
    });
  }
  await scriptingApi.executeScript({
    target: { tabId, allFrames: false },
    files: ['content.js'],
  });
  if (shouldInjectFileIcons) {
    await scriptingApi
      .executeScript({
        target: { tabId, allFrames: false },
        files: ['file-icons.js'],
      })
      .catch(() => {
        // Ignore closed/restricted tab races.
      });
  }
  return true;
}

/**
 * Inject `adaptive.js` (only when needed), `content.js`, and sequentially
 * `file-icons.js` on matching git hosts into already-open themeable `http(s)`
 * tabs. Used on extension install/update and after Firefox MV3 optional host
 * permissions are granted post-install.
 */
export async function injectContentIntoOpenTabs(
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  if (!settings.globalEnabled) {
    return;
  }
  const tabs = await tabsApi.query({});
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';
  const tasks: Promise<void>[] = [];

  for (const tab of tabs) {
    if (tab.id === undefined || !isThemeableUrl(tab.url)) continue;
    const host = extractHostnameFromUrl(tab.url);
    if (!host) continue;
    if (normalizedTarget && !isHostOrSubdomain(host, normalizedTarget)) {
      continue;
    }

    const tabId = tab.id;
    const tabUrl = tab.url;
    tasks.push(
      injectRuntimeIntoTab(tabId, tabUrl, settings)
        .then(() => undefined)
        .catch(() => {
          // Tab may be discarded, restricted, or navigated away.
        }),
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

export async function injectFileIconsIntoOpenTabs(
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  if (!settings.globalEnabled || !settings.fileExplorerIcons.enabled) {
    return;
  }
  const tabs = await tabsApi.query({});
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';
  const tasks: Promise<void>[] = [];

  for (const tab of tabs) {
    if (tab.id === undefined || !isThemeableUrl(tab.url)) continue;
    const host = extractHostnameFromUrl(tab.url);
    if (!host) continue;
    if (normalizedTarget && !isHostOrSubdomain(host, normalizedTarget)) {
      continue;
    }
    if (!matchFileExplorerProvider(host, settings.fileExplorerIcons)) continue;
    if (!resolveEffectiveConfig(settings, host, true).enabled) continue;

    tasks.push(
      scriptingApi
        .executeScript({
          target: { tabId: tab.id },
          files: ['file-icons.js'],
        })
        .catch(() => {
          // Tab may be discarded, restricted, or navigated away.
        }),
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

/**
 * Refresh tooltips (with a single hoisted host-permission check) and explicitly
 * broadcast `REAPPLY_THEME` to all open themeable tabs.
 */
export async function broadcastSettingsToTabsInState(
  state: BackgroundState,
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  const [tabs, hostPermissionsGranted] = await Promise.all([
    tabsApi.query({}),
    hasHostPermissions(),
  ]);
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';

  const tasks = tabs.map(async (tab) => {
    if (tab.id === undefined) return;
    await updateTitleForTabInState(
      state,
      tab,
      settings,
      undefined,
      hostPermissionsGranted,
    );

    if (!isThemeableUrl(tab.url)) return;
    if (normalizedTarget) {
      const tabHost = extractHostnameFromUrl(tab.url);
      if (!isHostOrSubdomain(tabHost, normalizedTarget)) {
        return;
      }
    }

    try {
      const res = await sendTabMessage(tab.id, {
        type: 'REAPPLY_THEME',
        tabId: tab.id,
        settings,
      });
      if (res.ok && res.diagnostics) {
        await updateTitleForTabInState(
          state,
          tab,
          settings,
          enrichPageDiagnosticsInState(state, res.diagnostics),
          hostPermissionsGranted,
        );
      }
    } catch {
      // Content script may not be loaded on discarded or restricted tabs.
    }
  });

  await Promise.allSettled(tasks);
}
