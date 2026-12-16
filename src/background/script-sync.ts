/**
 * Dynamic MV3 content script synchronization (`ctp-prepaint`, `ctp-adaptive`,
 * `ctp-file-icons`, `ctp-curated-frames`), live open-tab script injection,
 * toolbar tooltip updates, and diagnostics enrichment.
 */

import { findMatchingStyleIdsForUrl } from '../adapters/matcher';
import {
  actionApi,
  getRawApi,
  scriptingApi,
  tabsApi,
  type BrowserTab,
  type RegisteredContentScript,
} from '../shared/browser-api';
import { matchFileExplorerProvider } from '../shared/file-icons';
import { sendTabMessage } from '../shared/messaging';
import { getFlavorPalette } from '../shared/palette';
import {
  ADAPTIVE_SCRIPT_ID,
  computeAdaptiveExcludeMatches,
  computeAdaptiveMatchPatterns,
  computeCuratedFramesExcludeMatches,
  computeCuratedFramesMatchPatterns,
  computeFileIconsExcludeMatches,
  computeFileIconsMatchPatterns,
  computePrepaintExcludeMatches,
  computePrepaintMatchPatterns,
  CURATED_FRAMES_SCRIPT_ID,
  FILE_ICONS_SCRIPT_ID,
  PREPAINT_SCRIPT_ID,
  resolvePrepaintCssPath,
} from '../shared/prepaint';
import {
  extractHostnameFromUrl,
  findMatchingSiteRule,
  isThemeableUrl,
  loadSettings,
  normalizeHostname,
  resolveEffectiveConfig,
} from '../shared/storage';
import type { ExtensionSettings, PageDiagnostics } from '../shared/types';
import type { BackgroundState } from './state';
import {
  buildWarmCacheSettingsKey,
  syncWarmCacheSettingsKeyInState,
} from './warm-cache';

export { buildWarmCacheSettingsKey };

type SyncQueueField =
  | 'prepaintSyncQueue'
  | 'fileIconsSyncQueue'
  | 'curatedFramesSyncQueue'
  | 'adaptiveSyncQueue';

function isHostOrSubdomain(host: string, target: string): boolean {
  return host === target || host.endsWith(`.${target}`);
}

function enqueueScriptSync(
  state: BackgroundState,
  queueField: SyncQueueField,
  task: () => Promise<boolean>,
): Promise<boolean> {
  return state[queueField].enqueue(task);
}

/**
 * Atomically synchronize a dynamic MV3 content script registration.
 *
 * Returns `true` if registration/update/unregistration succeeded, or `false` if
 * the browser rejected registration (so callers leave `lastSynced*Key` unset and
 * retry on the next sync rather than permanently caching a failed registration).
 */
async function syncDynamicScript(
  id: string,
  desired: RegisteredContentScript | null,
): Promise<boolean> {
  if (!desired) {
    try {
      await scriptingApi.unregisterContentScripts({ ids: [id] });
    } catch {
      // Ignore when no previous registration exists.
    }
    return true;
  }

  const rawScripting = getRawApi()?.scripting;
  const canUpdateInPlace =
    typeof rawScripting?.updateContentScripts === 'function' &&
    typeof rawScripting?.getRegisteredContentScripts === 'function';

  if (canUpdateInPlace) {
    try {
      const existingList = await scriptingApi.getRegisteredContentScripts({
        ids: [id],
      });
      const existing = existingList.find((entry) => entry.id === id);

      if (!existing) {
        await scriptingApi.registerContentScripts([desired]);
        return true;
      }

      const prevHadExcludes =
        Array.isArray(existing.excludeMatches) &&
        existing.excludeMatches.length > 0;
      const nextHasExcludes =
        Array.isArray(desired.excludeMatches) &&
        desired.excludeMatches.length > 0;

      // In Chrome & Firefox MV3, omitting `excludeMatches` on updateContentScripts
      // keeps previous exclusions, while passing `[]` throws on Firefox MV3.
      if (!(prevHadExcludes && !nextHasExcludes)) {
        const updated = await scriptingApi.updateContentScripts([desired]);
        if (updated) {
          return true;
        }
      }
    } catch {
      // Fall through to clean unregister + register fallback.
    }
  }

  try {
    await scriptingApi.unregisterContentScripts({ ids: [id] });
  } catch {
    // Ignore when no previous registration exists.
  }

  try {
    await scriptingApi.registerContentScripts([desired]);
    return true;
  } catch {
    // Never break settings saves; return false so syncSettingsSideEffects retries later.
    return false;
  }
}

async function performPrepaintSync(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  const matches = computePrepaintMatchPatterns(
    settings,
    state.registeredAdapters,
  );
  if (matches.length === 0) {
    return syncDynamicScript(PREPAINT_SCRIPT_ID, null);
  }

  const excludeMatches = computePrepaintExcludeMatches(settings);
  // Firefox MV3 rejects empty `excludeMatches: []`; omit the property when empty.
  const script: RegisteredContentScript = {
    id: PREPAINT_SCRIPT_ID,
    matches,
    ...(excludeMatches.length > 0 ? { excludeMatches } : {}),
    css: [resolvePrepaintCssPath(settings)],
    runAt: 'document_start',
    allFrames: false,
    persistAcrossSessions: true,
  };

  return syncDynamicScript(PREPAINT_SCRIPT_ID, script);
}

/**
 * Synchronize the browser-native `ctp-prepaint` MV3 dynamic CSS content script
 * with the current settings. Calls are serialized so rapid setting toggles never race.
 */
export function syncPrepaintContentScriptInState(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  return enqueueScriptSync(state, 'prepaintSyncQueue', () =>
    performPrepaintSync(state, settings),
  );
}

async function performFileIconsSync(
  settings: ExtensionSettings,
): Promise<boolean> {
  const matches = computeFileIconsMatchPatterns(settings);
  if (matches.length === 0) {
    return syncDynamicScript(FILE_ICONS_SCRIPT_ID, null);
  }

  const excludeMatches = computeFileIconsExcludeMatches(settings);
  // Firefox MV3 rejects empty `excludeMatches: []`; omit the property when empty.
  const script: RegisteredContentScript = {
    id: FILE_ICONS_SCRIPT_ID,
    matches,
    ...(excludeMatches.length > 0 ? { excludeMatches } : {}),
    js: ['file-icons.js'],
    runAt: 'document_end',
    allFrames: false,
    persistAcrossSessions: true,
  };

  return syncDynamicScript(FILE_ICONS_SCRIPT_ID, script);
}

/**
 * Synchronize the browser-native `ctp-file-icons` dynamic MV3 content script so
 * `file-icons.js` only loads on enabled git platforms & custom self-hosted domains.
 */
export function syncFileIconsContentScriptInState(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  return enqueueScriptSync(state, 'fileIconsSyncQueue', () =>
    performFileIconsSync(settings),
  );
}

async function performCuratedFramesSync(
  settings: ExtensionSettings,
): Promise<boolean> {
  const matches = computeCuratedFramesMatchPatterns(settings);
  if (matches.length === 0) {
    return syncDynamicScript(CURATED_FRAMES_SCRIPT_ID, null);
  }

  const excludeMatches = computeCuratedFramesExcludeMatches(settings);
  // Firefox MV3 rejects empty `excludeMatches: []`; omit the property when empty.
  const script: RegisteredContentScript = {
    id: CURATED_FRAMES_SCRIPT_ID,
    matches,
    ...(excludeMatches.length > 0 ? { excludeMatches } : {}),
    js: ['content.js'],
    runAt: 'document_start',
    allFrames: true,
    persistAcrossSessions: true,
  };

  return syncDynamicScript(CURATED_FRAMES_SCRIPT_ID, script);
}

/**
 * Synchronize the `ctp-curated-frames` dynamic MV3 content script (`allFrames: true`)
 * scoped strictly to dedicated curated iframe host/path patterns (while the manifest
 * static content script runs top-frame only so ad/embed iframes pay zero parse cost).
 */
export function syncCuratedFramesContentScriptInState(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  return enqueueScriptSync(state, 'curatedFramesSyncQueue', () =>
    performCuratedFramesSync(settings),
  );
}

async function performAdaptiveSync(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  const matches = computeAdaptiveMatchPatterns(settings);
  if (matches.length === 0) {
    return syncDynamicScript(ADAPTIVE_SCRIPT_ID, null);
  }

  const excludeMatches = computeAdaptiveExcludeMatches(
    settings,
    state.registeredAdapters,
  );
  // Firefox MV3 rejects empty `excludeMatches: []`; omit the property when empty.
  const script: RegisteredContentScript = {
    id: ADAPTIVE_SCRIPT_ID,
    matches,
    ...(excludeMatches.length > 0 ? { excludeMatches } : {}),
    js: ['adaptive.js'],
    runAt: 'document_start',
    allFrames: false,
    persistAcrossSessions: true,
  };

  return syncDynamicScript(ADAPTIVE_SCRIPT_ID, script);
}

/**
 * Synchronize the `ctp-adaptive` dynamic MV3 content script (`adaptive.js`,
 * `document_start`, top-frame only) so adaptive runtime code loads natively on
 * adaptive pages while curated & disabled websites pay 0 bytes.
 */
export function syncAdaptiveContentScriptInState(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  return enqueueScriptSync(state, 'adaptiveSyncQueue', () =>
    performAdaptiveSync(state, settings),
  );
}

/**
 * Determine whether a top-frame tab URL requires `adaptive.js` given active settings.
 */
export function tabNeedsAdaptiveRuntime(
  settings: ExtensionSettings,
  url: string | undefined,
  host: string,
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
  return (
    findMatchingStyleIdsForUrl(url, effective.disabledAdapters).styleIds
      .length === 0
  );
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
    if (!resolveEffectiveConfig(settings, host, true).enabled) continue;

    const shouldInjectAdaptive = tabNeedsAdaptiveRuntime(
      settings,
      tab.url,
      host,
    );
    const shouldInjectFileIcons =
      settings.fileExplorerIcons.enabled &&
      matchFileExplorerProvider(host, settings.fileExplorerIcons);

    const tabId = tab.id;
    tasks.push(
      (async () => {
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
      })().catch(() => {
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
 * Enrich content-script diagnostics with adapter display metadata (`adapterName`,
 * `adapterUpstreamRef`, `adapterCaveat`, `matchedStyleNames`) so the Popup UI
 * does not need to bundle the static adapter catalog.
 */
export function enrichPageDiagnosticsInState(
  state: BackgroundState,
  diagnostics: PageDiagnostics | null,
): PageDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  const primaryMeta = diagnostics.adapterId
    ? state.registeredAdaptersById.get(diagnostics.adapterId)
    : undefined;

  const adapterName = diagnostics.adapterName ?? primaryMeta?.name ?? null;
  const adapterUpstreamRef =
    diagnostics.adapterUpstreamRef ?? primaryMeta?.upstreamRef;
  const adapterCaveat = diagnostics.adapterCaveat ?? primaryMeta?.caveat;

  let matchedStyleNames = diagnostics.matchedStyleNames;
  if (
    !matchedStyleNames &&
    diagnostics.matchedStyleIds &&
    diagnostics.matchedStyleIds.length > 0
  ) {
    matchedStyleNames = diagnostics.matchedStyleIds.map(
      (id) => state.registeredAdaptersById.get(id)?.name ?? id,
    );
  }

  const enriched: PageDiagnostics = {
    ...diagnostics,
    adapterName,
  };
  if (adapterUpstreamRef !== undefined) {
    enriched.adapterUpstreamRef = adapterUpstreamRef;
  }
  if (adapterCaveat !== undefined) {
    enriched.adapterCaveat = adapterCaveat;
  }
  if (matchedStyleNames !== undefined) {
    enriched.matchedStyleNames = matchedStyleNames;
  }
  return enriched;
}

/**
 * Compute deterministic toolbar hover tooltip title for a tab URL and settings.
 *
 * When `autoSystemTheme` is active with distinct light/dark flavors and no
 * page-reported `diagnostics` have arrived yet, emits a neutral system-auto
 * label instead of guessing dark mode inside headless Chrome MV3 service workers.
 */
export function computeTabTitle(
  settings: ExtensionSettings,
  url: string | undefined,
  diagnostics?: PageDiagnostics | null,
): string {
  const hostname = extractHostnameFromUrl(url);
  if (!hostname) {
    return 'Catppuccin Web Theme — Inactive on browser pages';
  }

  if (!settings.globalEnabled) {
    return 'Catppuccin Web Theme — Disabled globally';
  }

  const effective = resolveEffectiveConfig(settings, hostname, true);
  const effectiveEnabled = diagnostics ? diagnostics.enabled : effective.enabled;
  if (!effectiveEnabled) {
    return `Catppuccin Web Theme — Disabled on ${hostname}`;
  }

  const effectiveAccent = diagnostics?.accent ?? effective.accent;
  const matchedRule = findMatchingSiteRule(settings.siteRules, hostname)?.rule;
  const hasExplicitFlavor =
    diagnostics?.flavor !== undefined ||
    matchedRule?.flavor !== undefined ||
    !settings.autoSystemTheme ||
    settings.lightFlavor === settings.darkFlavor;

  const engineTag = diagnostics?.adapterName
    ? ` • ${diagnostics.adapterName}`
    : diagnostics?.activeEngine === 'adaptive'
      ? ' • Adaptive'
      : '';

  if (!hasExplicitFlavor) {
    const accentName =
      getFlavorPalette(settings.darkFlavor, false).colors[effectiveAccent].name;
    return `Catppuccin Auto (System) (${accentName})${engineTag} — ${hostname}`;
  }

  const effectiveFlavor = diagnostics?.flavor ?? effective.flavor;
  const palette = getFlavorPalette(effectiveFlavor, effective.oledCrust);
  const accentColor = palette.colors[effectiveAccent];
  return `Catppuccin ${palette.name} (${accentColor.name})${engineTag} — ${hostname}`;
}

/**
 * Update the toolbar hover tooltip for a specific tab, skipping unchanged titles
 * to avoid redundant `action.setTitle` IPC calls.
 */
export async function updateTitleForTabInState(
  state: BackgroundState,
  tab: BrowserTab,
  settings?: ExtensionSettings,
  diagnostics?: PageDiagnostics | null,
): Promise<void> {
  if (tab.id === undefined) {
    return;
  }
  const activeSettings = settings ?? (await loadSettings());
  const title = computeTabTitle(activeSettings, tab.url, diagnostics);

  if (state.lastTitleByTab.get(tab.id) === title) {
    return;
  }
  state.lastTitleByTab.set(tab.id, title);
  await actionApi.setTitle({ tabId: tab.id, title });
}

export function buildPrepaintSettingsKey(
  state: BackgroundState,
  settings: ExtensionSettings,
): string {
  if (!settings.globalEnabled) {
    return 'off';
  }
  const matches = computePrepaintMatchPatterns(
    settings,
    state.registeredAdapters,
  );
  if (matches.length === 0) {
    return 'off';
  }
  const disabledAdaptersKey = settings.adaptiveFallback
    ? ''
    : [...settings.disabledAdapters].sort().join(',');
  return [
    resolvePrepaintCssPath(settings),
    settings.adaptiveFallback ? '1' : '0',
    disabledAdaptersKey,
    matches.join(','),
    computePrepaintExcludeMatches(settings).join(','),
  ].join('|');
}

export function buildFileIconsSettingsKey(settings: ExtensionSettings): string {
  const matches = computeFileIconsMatchPatterns(settings);
  if (matches.length === 0) {
    return 'off';
  }
  return `${matches.join(',')}|${computeFileIconsExcludeMatches(settings).join(',')}`;
}

export function buildCuratedFramesSettingsKey(
  settings: ExtensionSettings,
): string {
  const matches = computeCuratedFramesMatchPatterns(settings);
  if (matches.length === 0) {
    return 'off';
  }
  return `${matches.join(',')}|${computeCuratedFramesExcludeMatches(settings).join(',')}`;
}

export function buildAdaptiveSettingsKey(
  state: BackgroundState,
  settings: ExtensionSettings,
): string {
  const matches = computeAdaptiveMatchPatterns(settings);
  if (matches.length === 0) {
    return 'off';
  }
  return `${matches.join(',')}|${computeAdaptiveExcludeMatches(settings, state.registeredAdapters).join(',')}`;
}

function buildTitleSettingsKey(settings: ExtensionSettings): string {
  return JSON.stringify([
    settings.globalEnabled,
    settings.flavor,
    settings.autoSystemTheme,
    settings.lightFlavor,
    settings.darkFlavor,
    settings.accent,
    settings.oledCrust,
    Object.entries(settings.siteRules)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, r]) => [k, r.enabled, r.mode, r.flavor ?? '', r.accent ?? '']),
  ]);
}

async function refreshTabTitles(
  state: BackgroundState,
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  const tabs = await tabsApi.query({});
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';
  const tasks: Promise<void>[] = [];

  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    if (normalizedTarget) {
      if (!isThemeableUrl(tab.url)) continue;
      const tabHost = extractHostnameFromUrl(tab.url);
      if (!isHostOrSubdomain(tabHost, normalizedTarget)) {
        continue;
      }
    }
    tasks.push(updateTitleForTabInState(state, tab, settings));
  }

  await Promise.allSettled(tasks);
}

/**
 * Deduplicated side-effect runner for settings changes: syncs `ctp-prepaint`,
 * `ctp-file-icons`, `ctp-curated-frames`, warm-cache invalidation, and changed
 * tab tooltips at most once per settings revision. Only commits `lastSynced*Key`
 * AFTER each dynamic script registration resolves cleanly so transient failures retry.
 */
export async function syncSettingsSideEffects(
  state: BackgroundState,
  settings: ExtensionSettings,
  targetHost?: string,
  forceSync = false,
  maybeInjectOpenFileIconTabs = false,
): Promise<void> {
  const prepaintKey = buildPrepaintSettingsKey(state, settings);
  const fileIconsKey = buildFileIconsSettingsKey(settings);
  const curatedFramesKey = buildCuratedFramesSettingsKey(settings);
  const adaptiveKey = buildAdaptiveSettingsKey(state, settings);
  const titleKey = buildTitleSettingsKey(settings);
  const warmCacheKey = buildWarmCacheSettingsKey(settings);

  const tasks: Promise<void>[] = [];
  if (forceSync || warmCacheKey !== state.lastSyncedWarmCacheKey) {
    tasks.push(syncWarmCacheSettingsKeyInState(state, warmCacheKey, forceSync));
  }
  if (forceSync || prepaintKey !== state.lastSyncedPrepaintKey) {
    tasks.push(
      syncPrepaintContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedPrepaintKey = ok ? prepaintKey : null;
      }),
    );
  }
  const fileIconsChanged = fileIconsKey !== state.lastSyncedFileIconsKey;
  if (forceSync || fileIconsChanged) {
    tasks.push(
      syncFileIconsContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedFileIconsKey = ok ? fileIconsKey : null;
      }),
    );
    if (fileIconsKey !== 'off' && maybeInjectOpenFileIconTabs) {
      tasks.push(injectFileIconsIntoOpenTabs(settings, targetHost));
    }
  }
  if (forceSync || curatedFramesKey !== state.lastSyncedCuratedFramesKey) {
    tasks.push(
      syncCuratedFramesContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedCuratedFramesKey = ok ? curatedFramesKey : null;
      }),
    );
  }
  if (forceSync || adaptiveKey !== state.lastSyncedAdaptiveKey) {
    tasks.push(
      syncAdaptiveContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedAdaptiveKey = ok ? adaptiveKey : null;
      }),
    );
  }
  if (forceSync || titleKey !== state.lastSyncedTitleSettingsKey) {
    state.lastSyncedTitleSettingsKey = titleKey;
    tasks.push(refreshTabTitles(state, settings, targetHost));
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

/**
 * Refresh tooltips and explicitly broadcast `REAPPLY_THEME` to all open themeable tabs
 * (used for explicit `REAPPLY_THEME` requests and extension install/update).
 */
export async function broadcastSettingsToTabsInState(
  state: BackgroundState,
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  const tabs = await tabsApi.query({});
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';

  const tasks = tabs.map(async (tab) => {
    if (tab.id === undefined) return;
    await updateTitleForTabInState(state, tab, settings);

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
        );
      }
    } catch {
      // Content script may not be loaded on discarded or restricted tabs.
    }
  });

  await Promise.allSettled(tasks);
}
