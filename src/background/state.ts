/**
 * Centralized state container for the MV3 background worker.
 *
 * Encapsulates adapter metadata, LRU style/icon caches, per-frame CSP fallback
 * tracking, and serialized MV3 script sync queues in one resettable object.
 */

import { ADAPTER_METADATA } from '../adapters/metadata';
import {
  createKeyedSerialQueue,
  createSerialQueue,
  type KeyedSerialQueue,
  type SerialQueue,
} from '../shared/serial-queue';
import type {
  CompiledStyleBundle,
  FileIconsPack,
  PageDiagnostics,
  SiteAdapterMetadata,
  WarmCachePayload,
} from '../shared/types';

export type StyleBundleLoader = (
  styleId: string,
) => Promise<CompiledStyleBundle | null>;

export type FileIconsPackLoader = () => Promise<FileIconsPack | null>;

export interface TrackedFallbackCss {
  readonly tabId: number;
  readonly frameId: number;
  readonly documentId?: string;
  readonly css: string;
  readonly origin: 'AUTHOR' | 'USER';
}

export interface CachedRenderedCss {
  readonly css: string;
  readonly bytes: number;
}

export interface CachedTabDiagnostics {
  readonly url: string;
  readonly settingsKey: string;
  readonly diagnostics: PageDiagnostics;
}

function generateWorkerSessionId(): string {
  return `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface BackgroundState {
  workerSessionId: string;
  registeredAdapters: SiteAdapterMetadata[];
  registeredAdaptersById: Map<string, SiteAdapterMetadata>;
  initialized: boolean;
  readonly fallbackCssByFrame: Map<string, TrackedFallbackCss>;
  readonly cspFallbackQueue: KeyedSerialQueue;
  readonly styleBundleCache: Map<string, CompiledStyleBundle>;
  readonly missingStyleIds: Set<string>;
  readonly renderedCssCache: Map<string, CachedRenderedCss>;
  readonly inflightBundleLoads: Map<string, Promise<CompiledStyleBundle | null>>;
  customStyleBundleLoader: StyleBundleLoader | null;
  cachedFileIconsPack: FileIconsPack | null;
  inflightFileIconsPackLoad: Promise<FileIconsPack | null> | null;
  customFileIconsPackLoader: FileIconsPackLoader | null;
  readonly prepaintSyncQueue: SerialQueue;
  readonly fileIconsSyncQueue: SerialQueue;
  readonly curatedFramesSyncQueue: SerialQueue;
  readonly adaptiveSyncQueue: SerialQueue;
  readonly sideEffectsQueue: SerialQueue;
  readonly warmCacheQueue: SerialQueue;
  warmCacheEpoch: number;
  readonly warmCacheOriginEpochs: Map<string, number>;
  readonly warmCacheMemory: Map<string, WarmCachePayload>;
  readonly lastTitleByTab: Map<number, string>;
  readonly tabDiagnosticsCache: Map<number, CachedTabDiagnostics>;
  lastSyncedPrepaintKey: string | null;
  lastSyncedFileIconsKey: string | null;
  lastSyncedCuratedFramesKey: string | null;
  lastSyncedAdaptiveKey: string | null;
  lastSyncedTitleSettingsKey: string | null;
  lastSyncedWarmCacheKey: string | null;
  syncKeysHydrated: boolean;
  hydrateSyncKeysPromise: Promise<void> | null;
  selfSettingsSaveDepth: number;
}

export function createBackgroundState(
  initialAdapters: readonly SiteAdapterMetadata[] = ADAPTER_METADATA,
): BackgroundState {
  return {
    workerSessionId: generateWorkerSessionId(),
    registeredAdapters: [...initialAdapters],
    registeredAdaptersById: new Map(
      initialAdapters.map((entry) => [entry.id, entry]),
    ),
    initialized: false,
    fallbackCssByFrame: new Map(),
    cspFallbackQueue: createKeyedSerialQueue(),
    styleBundleCache: new Map(),
    missingStyleIds: new Set(),
    renderedCssCache: new Map(),
    inflightBundleLoads: new Map(),
    customStyleBundleLoader: null,
    cachedFileIconsPack: null,
    inflightFileIconsPackLoad: null,
    customFileIconsPackLoader: null,
    prepaintSyncQueue: createSerialQueue(),
    fileIconsSyncQueue: createSerialQueue(),
    curatedFramesSyncQueue: createSerialQueue(),
    adaptiveSyncQueue: createSerialQueue(),
    sideEffectsQueue: createSerialQueue(),
    warmCacheQueue: createSerialQueue(),
    warmCacheEpoch: 0,
    warmCacheOriginEpochs: new Map(),
    warmCacheMemory: new Map(),
    lastTitleByTab: new Map(),
    tabDiagnosticsCache: new Map(),
    lastSyncedPrepaintKey: null,
    lastSyncedFileIconsKey: null,
    lastSyncedCuratedFramesKey: null,
    lastSyncedAdaptiveKey: null,
    lastSyncedTitleSettingsKey: null,
    lastSyncedWarmCacheKey: null,
    syncKeysHydrated: false,
    hydrateSyncKeysPromise: null,
    selfSettingsSaveDepth: 0,
  };
}

export const backgroundState: BackgroundState = createBackgroundState();

export function registerAdaptersInState(
  state: BackgroundState,
  adapters: readonly SiteAdapterMetadata[],
): void {
  state.registeredAdapters = [...adapters];
  state.registeredAdaptersById = new Map(
    adapters.map((entry) => [entry.id, entry]),
  );
  state.lastSyncedPrepaintKey = null;
  state.lastSyncedCuratedFramesKey = null;
  state.lastSyncedAdaptiveKey = null;
}

export function resetFallbackAndSyncState(state: BackgroundState): void {
  state.workerSessionId = generateWorkerSessionId();
  state.fallbackCssByFrame.clear();
  state.cspFallbackQueue.clear();
  state.lastTitleByTab.clear();
  state.tabDiagnosticsCache.clear();
  state.lastSyncedPrepaintKey = null;
  state.lastSyncedFileIconsKey = null;
  state.lastSyncedCuratedFramesKey = null;
  state.lastSyncedAdaptiveKey = null;
  state.lastSyncedTitleSettingsKey = null;
  state.lastSyncedWarmCacheKey = null;
  state.syncKeysHydrated = false;
  state.hydrateSyncKeysPromise = null;
}

export function resetTabTitleState(state: BackgroundState): void {
  state.lastTitleByTab.clear();
  state.tabDiagnosticsCache.clear();
  state.lastSyncedPrepaintKey = null;
  state.lastSyncedFileIconsKey = null;
  state.lastSyncedCuratedFramesKey = null;
  state.lastSyncedAdaptiveKey = null;
  state.lastSyncedTitleSettingsKey = null;
  state.syncKeysHydrated = false;
  state.hydrateSyncKeysPromise = null;
}

export function resetStyleCaches(state: BackgroundState): void {
  state.styleBundleCache.clear();
  state.missingStyleIds.clear();
  state.renderedCssCache.clear();
  state.inflightBundleLoads.clear();
  state.warmCacheEpoch++;
  state.warmCacheOriginEpochs.clear();
  state.warmCacheMemory.clear();
  state.lastSyncedWarmCacheKey = null;
}

export function resetFileIconsPackState(state: BackgroundState): void {
  state.cachedFileIconsPack = null;
  state.inflightFileIconsPackLoad = null;
}
