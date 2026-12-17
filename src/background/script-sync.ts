/**
 * Dynamic MV3 content script synchronization (`ctp-prepaint`, `ctp-adaptive`,
 * `ctp-file-icons`, `ctp-curated-frames`), session sync-key hydration, and
 * FIFO-serialized settings side-effect orchestration.
 *
 * Tab tooltip formatting & diagnostics enrichment live in `./tab-titles.ts`;
 * live open-tab script injection & broadcast live in `./tab-injection.ts`.
 */

import {
  getRawApi,
  scriptingApi,
  storageSession,
  type RegisteredContentScript,
} from '../shared/browser-api';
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
import { isPlainRecord, type ExtensionSettings } from '../shared/types';
import type { BackgroundState } from './state';
import {
  broadcastSettingsToTabsInState,
  injectContentIntoOpenTabs,
  injectFileIconsIntoOpenTabs,
  injectRuntimeIntoTab,
  tabNeedsAdaptiveRuntime,
} from './tab-injection';
import {
  buildTitleSettingsKey,
  clearTabDiagnosticsCacheForTab,
  computeTabTitle,
  enrichPageDiagnosticsInState,
  refreshTabTitles,
  updateTitleForTabInState,
} from './tab-titles';
import {
  buildWarmCacheSettingsKey,
  seedWarmCacheSettingsKeyInState,
  syncWarmCacheSettingsKeyInState,
} from './warm-cache';

export {
  broadcastSettingsToTabsInState,
  buildWarmCacheSettingsKey,
  clearTabDiagnosticsCacheForTab,
  computeTabTitle,
  enrichPageDiagnosticsInState,
  injectContentIntoOpenTabs,
  injectFileIconsIntoOpenTabs,
  injectRuntimeIntoTab,
  refreshTabTitles,
  tabNeedsAdaptiveRuntime,
  updateTitleForTabInState,
};

export const SYNC_KEYS_SESSION_KEY = 'ctp_sync_keys_v1';

interface PersistedSyncKeys {
  readonly prepaintKey: string | null;
  readonly fileIconsKey: string | null;
  readonly curatedFramesKey: string | null;
  readonly adaptiveKey: string | null;
  readonly actionTitleKey: string | null;
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Hydrate persisted dynamic-script & tab-title sync fingerprints once per
 * Service Worker lifetime from `TRUSTED_CONTEXTS`-only `storage.session` so
 * idle SW restarts do not re-register unchanged scripts or churn `setTitle`.
 */
export async function hydrateSyncKeysFromSession(
  state: BackgroundState,
): Promise<void> {
  if (state.syncKeysHydrated) {
    return;
  }
  if (state.hydrateSyncKeysPromise) {
    return state.hydrateSyncKeysPromise;
  }
  if (!getRawApi()?.storage?.session) {
    state.syncKeysHydrated = true;
    return;
  }

  let loadPromise: Promise<void> | null = null;
  loadPromise = (async () => {
    try {
      const rawMap = await storageSession.get<Record<string, unknown>>(
        SYNC_KEYS_SESSION_KEY,
      );
      if (state.hydrateSyncKeysPromise !== loadPromise) {
        return;
      }
      const saved = rawMap[SYNC_KEYS_SESSION_KEY];
      if (!isPlainRecord(saved)) {
        return;
      }
      if (state.lastSyncedPrepaintKey === null) {
        state.lastSyncedPrepaintKey = readNullableString(saved.prepaintKey);
      }
      if (state.lastSyncedFileIconsKey === null) {
        state.lastSyncedFileIconsKey = readNullableString(saved.fileIconsKey);
      }
      if (state.lastSyncedCuratedFramesKey === null) {
        state.lastSyncedCuratedFramesKey = readNullableString(
          saved.curatedFramesKey,
        );
      }
      if (state.lastSyncedAdaptiveKey === null) {
        state.lastSyncedAdaptiveKey = readNullableString(saved.adaptiveKey);
      }
      if (state.lastSyncedTitleSettingsKey === null) {
        state.lastSyncedTitleSettingsKey = readNullableString(
          saved.actionTitleKey,
        );
      }
    } catch {
      // Best-effort session hydration; falls back cleanly to syncing.
    } finally {
      if (state.hydrateSyncKeysPromise === loadPromise) {
        state.hydrateSyncKeysPromise = null;
        state.syncKeysHydrated = true;
      }
    }
  })();

  state.hydrateSyncKeysPromise = loadPromise;
  return loadPromise;
}

export async function persistSyncKeysToSession(
  state: BackgroundState,
): Promise<void> {
  if (!getRawApi()?.storage?.session) {
    return;
  }
  const payload: PersistedSyncKeys = {
    prepaintKey: state.lastSyncedPrepaintKey,
    fileIconsKey: state.lastSyncedFileIconsKey,
    curatedFramesKey: state.lastSyncedCuratedFramesKey,
    adaptiveKey: state.lastSyncedAdaptiveKey,
    actionTitleKey: state.lastSyncedTitleSettingsKey,
  };
  try {
    await storageSession.set({ [SYNC_KEYS_SESSION_KEY]: payload });
  } catch {
    // Ignore transient session persistence errors.
  }
}

export async function clearPersistedSyncKeys(
  state: BackgroundState,
): Promise<void> {
  state.syncKeysHydrated = false;
  state.hydrateSyncKeysPromise = null;
  if (!getRawApi()?.storage?.session) {
    return;
  }
  try {
    await storageSession.remove(SYNC_KEYS_SESSION_KEY);
  } catch {
    // Ignore transient session removal errors.
  }
}

type SyncQueueField =
  | 'prepaintSyncQueue'
  | 'fileIconsSyncQueue'
  | 'curatedFramesSyncQueue'
  | 'adaptiveSyncQueue';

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

function buildOptionalExcludeFields(
  excludeMatches: string[],
): { readonly excludeMatches: string[] } | Record<string, never> {
  // Firefox MV3 rejects empty `excludeMatches: []`; omit the property when empty.
  return excludeMatches.length > 0 ? { excludeMatches } : {};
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
  const script: RegisteredContentScript = {
    id: PREPAINT_SCRIPT_ID,
    matches,
    ...buildOptionalExcludeFields(computePrepaintExcludeMatches(settings)),
    css: [resolvePrepaintCssPath(settings)],
    runAt: 'document_start',
    allFrames: false,
    persistAcrossSessions: true,
  };
  return syncDynamicScript(PREPAINT_SCRIPT_ID, script);
}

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
  const script: RegisteredContentScript = {
    id: FILE_ICONS_SCRIPT_ID,
    matches,
    ...buildOptionalExcludeFields(computeFileIconsExcludeMatches(settings)),
    js: ['file-icons.js'],
    runAt: 'document_end',
    allFrames: false,
    persistAcrossSessions: true,
  };
  return syncDynamicScript(FILE_ICONS_SCRIPT_ID, script);
}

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
  const script: RegisteredContentScript = {
    id: CURATED_FRAMES_SCRIPT_ID,
    matches,
    ...buildOptionalExcludeFields(computeCuratedFramesExcludeMatches(settings)),
    js: ['content.js'],
    runAt: 'document_start',
    allFrames: true,
    persistAcrossSessions: true,
  };
  return syncDynamicScript(CURATED_FRAMES_SCRIPT_ID, script);
}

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
  const script: RegisteredContentScript = {
    id: ADAPTIVE_SCRIPT_ID,
    matches,
    ...buildOptionalExcludeFields(
      computeAdaptiveExcludeMatches(settings, state.registeredAdapters),
    ),
    js: ['adaptive.js'],
    runAt: 'document_start',
    allFrames: false,
    persistAcrossSessions: true,
  };
  return syncDynamicScript(ADAPTIVE_SCRIPT_ID, script);
}

export function syncAdaptiveContentScriptInState(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<boolean> {
  return enqueueScriptSync(state, 'adaptiveSyncQueue', () =>
    performAdaptiveSync(state, settings),
  );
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

function enqueueDynamicScriptSyncTasks(
  state: BackgroundState,
  settings: ExtensionSettings,
  options: {
    readonly forceSync: boolean;
    readonly maybeInjectOpenFileIconTabs: boolean;
    readonly targetHost?: string;
  },
): Promise<void>[] {
  const prepaintKey = buildPrepaintSettingsKey(state, settings);
  const fileIconsKey = buildFileIconsSettingsKey(settings);
  const curatedFramesKey = buildCuratedFramesSettingsKey(settings);
  const adaptiveKey = buildAdaptiveSettingsKey(state, settings);
  const tasks: Promise<void>[] = [];

  if (options.forceSync || prepaintKey !== state.lastSyncedPrepaintKey) {
    tasks.push(
      syncPrepaintContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedPrepaintKey = ok ? prepaintKey : null;
      }),
    );
  }
  const fileIconsChanged = fileIconsKey !== state.lastSyncedFileIconsKey;
  if (options.forceSync || fileIconsChanged) {
    tasks.push(
      syncFileIconsContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedFileIconsKey = ok ? fileIconsKey : null;
      }),
    );
    if (fileIconsKey !== 'off' && options.maybeInjectOpenFileIconTabs) {
      tasks.push(injectFileIconsIntoOpenTabs(settings, options.targetHost));
    }
  }
  if (
    options.forceSync ||
    curatedFramesKey !== state.lastSyncedCuratedFramesKey
  ) {
    tasks.push(
      syncCuratedFramesContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedCuratedFramesKey = ok ? curatedFramesKey : null;
      }),
    );
  }
  if (options.forceSync || adaptiveKey !== state.lastSyncedAdaptiveKey) {
    tasks.push(
      syncAdaptiveContentScriptInState(state, settings).then((ok) => {
        state.lastSyncedAdaptiveKey = ok ? adaptiveKey : null;
      }),
    );
  }
  return tasks;
}

/**
 * Startup-specific serialized sync (`runtime.onStartup`): seeds the warm-cache
 * fingerprint without purging and force-syncs all 4 dynamic content scripts.
 */
export function syncStartupScriptsInState(
  state: BackgroundState,
  loadLatestSettings: () => Promise<ExtensionSettings>,
): Promise<void> {
  return state.sideEffectsQueue.enqueue(async () => {
    const settings = await loadLatestSettings();
    state.hydrateSyncKeysPromise = null;
    const tasks: Promise<void>[] = [
      seedWarmCacheSettingsKeyInState(state, settings),
      ...enqueueDynamicScriptSyncTasks(state, settings, {
        forceSync: true,
        maybeInjectOpenFileIconTabs: false,
      }),
    ];
    await Promise.all(tasks);
    state.syncKeysHydrated = true;
    await persistSyncKeysToSession(state);
  });
}

/**
 * Deduplicated side-effect runner for settings changes: syncs `ctp-prepaint`,
 * `ctp-file-icons`, `ctp-curated-frames`, `ctp-adaptive`, warm-cache invalidation,
 * and changed tab tooltips at most once per settings revision.
 */
export function syncSettingsSideEffects(
  state: BackgroundState,
  settings: ExtensionSettings,
  targetHost?: string,
  forceSync = false,
  maybeInjectOpenFileIconTabs = false,
): Promise<void> {
  return state.sideEffectsQueue.enqueue(async () => {
    if (forceSync) {
      state.syncKeysHydrated = true;
      state.hydrateSyncKeysPromise = null;
    } else {
      await hydrateSyncKeysFromSession(state);
    }

    const titleKey = buildTitleSettingsKey(settings);
    const warmCacheKey = buildWarmCacheSettingsKey(settings);

    const prevPrepaint = state.lastSyncedPrepaintKey;
    const prevFileIcons = state.lastSyncedFileIconsKey;
    const prevCuratedFrames = state.lastSyncedCuratedFramesKey;
    const prevAdaptive = state.lastSyncedAdaptiveKey;
    const prevTitle = state.lastSyncedTitleSettingsKey;

    const tasks: Promise<void>[] = [];
    if (forceSync || warmCacheKey !== state.lastSyncedWarmCacheKey) {
      tasks.push(syncWarmCacheSettingsKeyInState(state, warmCacheKey, forceSync));
    }
    tasks.push(
      ...enqueueDynamicScriptSyncTasks(state, settings, {
        forceSync,
        maybeInjectOpenFileIconTabs,
        targetHost,
      }),
    );
    if (forceSync || titleKey !== state.lastSyncedTitleSettingsKey) {
      state.lastSyncedTitleSettingsKey = titleKey;
      tasks.push(refreshTabTitles(state, settings, targetHost));
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }

    if (
      forceSync ||
      state.lastSyncedPrepaintKey !== prevPrepaint ||
      state.lastSyncedFileIconsKey !== prevFileIcons ||
      state.lastSyncedCuratedFramesKey !== prevCuratedFrames ||
      state.lastSyncedAdaptiveKey !== prevAdaptive ||
      state.lastSyncedTitleSettingsKey !== prevTitle
    ) {
      await persistSyncKeysToSession(state);
    }
  });
}
