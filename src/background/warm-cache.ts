/**
 * Trusted-context-only, origin-isolated warm theme CSS cache in `storage.session`.
 *
 * Security & Concurrency Invariants:
 * - `storage.session` stays strictly `TRUSTED_CONTEXTS` (never opened to content scripts).
 * - Origin is derived EXCLUSIVELY from the trusted browser `MessageSender` URL
 *   (`sender.url` / `sender.tab.url`), making cross-origin reading or CSS poisoning
 *   mathematically impossible.
 * - Every incoming `SET_WARM_CACHE` payload is validated against the authoritative
 *   active resolved settings (`loadSettings()` + `resolveEffectiveConfig`) AND the
 *   monotonic `warmCacheEpoch` (checked before & after async hops), discarding stale
 *   in-flight writes (`{ ok: true, stored: false }`) so purged previous-flavor CSS can
 *   never repopulate the cache.
 * - The theme-affecting settings fingerprint is persisted under
 *   `ctp_warm_v2:__settings_key` in `storage.session` (and cached on `BackgroundState`),
 *   so MV3 service worker idle restarts never spuriously purge warm CSS on unrelated
 *   setting changes.
 * - All writes, clears, expired-key pruning, and LRU index updates are serialized
 *   through one background promise queue, eliminating cross-tab index RMW races
 *   and orphaned/ghost entries.
 */

import {
  getStorageSession,
  type BrowserMessageSender,
} from '../shared/browser-api';
import { isValidWarmCachePayload } from '../shared/messaging';
import {
  extractHostnameFromUrl,
  isThemeableUrl,
  loadSettings,
  normalizeHostname,
  resolveEffectiveConfig,
  stripRemoteCssImports,
} from '../shared/storage';
import {
  isPlainRecord,
  type EffectiveSiteConfig,
  type ExtensionSettings,
  type ExtResponseFor,
  type WarmCachePayload,
} from '../shared/types';
import {
  computeAdaptiveCacheFlags,
  exceedsUtf8ByteLimit,
  hashCustomCss,
  WARM_CACHE_INDEX_KEY,
  WARM_CACHE_MAX_CSS_BYTES,
  WARM_CACHE_MAX_ENTRIES,
  WARM_CACHE_PREFIX,
  WARM_CACHE_SETTINGS_KEY,
  WARM_CACHE_TTL_MS,
} from '../shared/warm-cache-utils';
import type { BackgroundState } from './state';

export {
  WARM_CACHE_INDEX_KEY,
  WARM_CACHE_MAX_CSS_BYTES,
  WARM_CACHE_MAX_ENTRIES,
  WARM_CACHE_PREFIX,
  WARM_CACHE_SETTINGS_KEY,
  WARM_CACHE_TTL_MS,
};

interface SenderOriginInfo {
  readonly origin: string;
  readonly hostname: string;
}

function enqueueWarmCacheOp<T>(
  state: BackgroundState,
  task: () => Promise<T>,
): Promise<T> {
  return state.warmCacheQueue.enqueue(task);
}

function isWarmCacheEntryKey(key: string): boolean {
  return (
    key.startsWith(WARM_CACHE_PREFIX) &&
    key !== WARM_CACHE_INDEX_KEY &&
    key !== WARM_CACHE_SETTINGS_KEY
  );
}

function getOriginEpoch(state: BackgroundState, origin: string): number {
  return state.warmCacheOriginEpochs.get(origin) ?? 0;
}

function bumpOriginEpoch(state: BackgroundState, origin: string): void {
  state.warmCacheOriginEpochs.set(origin, getOriginEpoch(state, origin) + 1);
}

/**
 * Deterministic fingerprint of all theme-affecting settings fields that invalidate
 * cached warm CSS (excludes unrelated settings such as `fileExplorerIcons`).
 */
export function buildWarmCacheSettingsKey(settings: ExtensionSettings): string {
  return JSON.stringify([
    settings.globalEnabled,
    settings.flavor,
    settings.autoSystemTheme,
    settings.lightFlavor,
    settings.darkFlavor,
    settings.accent,
    settings.oledCrust,
    settings.customScrollbars,
    settings.customSelection,
    settings.adaptiveFallback,
    settings.adaptiveContrastBoost,
    settings.preserveMedia,
    [...settings.disabledAdapters].sort(),
    Object.entries(settings.siteRules)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, r]) => [
        k,
        r.enabled,
        r.mode,
        r.flavor ?? '',
        r.accent ?? '',
        r.customCss ?? '',
      ]),
  ]);
}

function extractOriginInfoFromSender(
  sender: BrowserMessageSender | undefined,
): SenderOriginInfo | null {
  // Subframes (frameId > 0) MUST derive origin strictly from `sender.url` —
  // never falling back to a potentially cross-origin top-frame `sender.tab.url`
  // when `sender.url` is absent or non-http(s) (`about:blank`, `blob:`, `data:`).
  const candidates =
    (sender?.frameId ?? 0) > 0
      ? [sender?.url]
      : [sender?.url, sender?.tab?.url];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return {
          origin: parsed.origin.toLowerCase(),
          hostname: parsed.hostname.toLowerCase(),
        };
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Derive a canonical `http:` / `https:` origin strictly from the browser-populated
 * `MessageSender` (never from any content-script-supplied payload field).
 */
export function extractOriginFromSender(
  sender: BrowserMessageSender | undefined,
): string | null {
  return extractOriginInfoFromSender(sender)?.origin ?? null;
}

function makeWarmCacheKey(origin: string, urlBucket: string): string {
  return `${WARM_CACHE_PREFIX}${origin}:${urlBucket}`;
}

function parseStoredEntry(raw: unknown): WarmCachePayload | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  if ('entry' in raw && isValidWarmCachePayload(raw.entry)) {
    return raw.entry;
  }
  if (isValidWarmCachePayload(raw)) {
    return raw;
  }
  return null;
}

function isEntryFresh(
  entry: WarmCachePayload,
  expectedExtVersion?: string,
): boolean {
  if (Date.now() - entry.savedAt > WARM_CACHE_TTL_MS) {
    return false;
  }
  if (
    expectedExtVersion !== undefined &&
    expectedExtVersion.length > 0 &&
    entry.extVersion !== expectedExtVersion
  ) {
    return false;
  }
  return true;
}

function doesEntryMatchResolvedConfig(
  entry: WarmCachePayload,
  config: EffectiveSiteConfig,
  isTopFrame: boolean,
): boolean {
  if (entry.enabled !== (entry.engine !== 'off')) {
    return false;
  }
  if (
    entry.flavor !== config.flavor ||
    entry.accent !== config.accent ||
    entry.oledCrust !== config.oledCrust
  ) {
    return false;
  }

  if (!config.enabled) {
    if (entry.enabled) {
      return false;
    }
  } else if (entry.enabled) {
    if (entry.engine === 'curated') {
      if (config.mode === 'adaptive') {
        return false;
      }
      if (config.disabledAdapters.length > 0 && entry.styleIds.length > 0) {
        const disabled = new Set(config.disabledAdapters);
        for (const styleId of entry.styleIds) {
          if (disabled.has(styleId)) {
            return false;
          }
        }
      }
    } else if (entry.engine === 'adaptive') {
      if (
        !isTopFrame ||
        config.mode === 'curated' ||
        (config.mode === 'auto' && !config.adaptiveFallback)
      ) {
        return false;
      }
    }
  } else {
    // Reject `!entry.enabled` tombstones whenever the origin's resolved config
    // allows adaptive theming — regardless of `isTopFrame`, so a curated subframe
    // (which never runs Adaptive) cannot overwrite the top-frame origin's
    // adaptive warm-cache bucket (e.g. `discord.com/widget` clobbering `discord.com`).
    const adaptiveAllowedForOrigin =
      config.mode === 'adaptive' ||
      (config.mode === 'auto' && config.adaptiveFallback);
    if (adaptiveAllowedForOrigin) {
      return false;
    }
  }

  if (entry.adaptiveFlags !== undefined) {
    const expectedFlags = computeAdaptiveCacheFlags(config, entry.engine);
    if (entry.adaptiveFlags !== expectedFlags) {
      return false;
    }
  }

  if (entry.customCssHash !== hashCustomCss(config.customCss)) {
    return false;
  }

  return true;
}

function doesWarmEntryMatchSettings(
  entry: WarmCachePayload,
  settings: ExtensionSettings,
  hostname: string,
  frameId: number,
): boolean {
  const isTopFrame = frameId === 0;
  const darkCfg = resolveEffectiveConfig(settings, hostname, true);
  if (doesEntryMatchResolvedConfig(entry, darkCfg, isTopFrame)) {
    return true;
  }
  if (settings.autoSystemTheme) {
    const lightCfg = resolveEffectiveConfig(settings, hostname, false);
    if (doesEntryMatchResolvedConfig(entry, lightCfg, isTopFrame)) {
      return true;
    }
  }
  return false;
}

function setMemoryEntry(
  state: BackgroundState,
  key: string,
  entry: WarmCachePayload,
): void {
  state.warmCacheMemory.delete(key);
  state.warmCacheMemory.set(key, entry);
  while (state.warmCacheMemory.size > WARM_CACHE_MAX_ENTRIES) {
    const oldest = state.warmCacheMemory.keys().next().value;
    if (oldest === undefined) break;
    state.warmCacheMemory.delete(oldest);
  }
}

async function readIndexUnlocked(
  session: NonNullable<ReturnType<typeof getStorageSession>>,
): Promise<string[]> {
  const idxMap = await session.get<Record<string, unknown>>(
    WARM_CACHE_INDEX_KEY,
  );
  if (Array.isArray(idxMap[WARM_CACHE_INDEX_KEY])) {
    return (idxMap[WARM_CACHE_INDEX_KEY] as unknown[]).filter(
      (k): k is string => typeof k === 'string' && isWarmCacheEntryKey(k),
    );
  }
  const all = await session.get<Record<string, unknown>>(null);
  return Object.keys(all).filter(isWarmCacheEntryKey);
}

async function removeKeysAndPruneIndexUnlocked(
  state: BackgroundState,
  keysToRemove: readonly string[],
): Promise<void> {
  if (keysToRemove.length === 0) {
    return;
  }
  const removeSet = new Set(keysToRemove);
  for (const key of keysToRemove) {
    state.warmCacheMemory.delete(key);
  }
  const session = getStorageSession();
  if (!session) {
    return;
  }
  try {
    const index = await readIndexUnlocked(session);
    const nextIndex = index.filter((k) => !removeSet.has(k));
    await session.remove([...keysToRemove]);
    await session.set({ [WARM_CACHE_INDEX_KEY]: nextIndex });
  } catch {
    // Ignore session cleanup errors.
  }
}

async function purgeAllWarmCacheUnlocked(
  state: BackgroundState,
  nextSettingsKey?: string,
): Promise<void> {
  state.warmCacheMemory.clear();
  state.warmCacheOriginEpochs.clear();
  const session = getStorageSession();
  if (!session) {
    state.warmCacheEpoch++;
    return;
  }
  try {
    const all = await session.get<Record<string, unknown>>(null);
    const warmKeys = Object.keys(all).filter((k) =>
      nextSettingsKey !== undefined
        ? isWarmCacheEntryKey(k) || k === WARM_CACHE_INDEX_KEY
        : k.startsWith(WARM_CACHE_PREFIX),
    );
    if (warmKeys.length > 0) {
      await session.remove(warmKeys);
    }
    if (nextSettingsKey !== undefined) {
      await session.set({ [WARM_CACHE_SETTINGS_KEY]: nextSettingsKey });
    }
  } catch {
    // Ignore session purge errors.
  } finally {
    // Second bracket bump: invalidates any read/write that started before purge finished.
    state.warmCacheEpoch++;
  }
}

function touchWarmCacheIndexKey(
  state: BackgroundState,
  origin: string,
  key: string,
  globalEpoch: number,
  originEpoch: number,
): void {
  const session = getStorageSession();
  if (!session) {
    return;
  }
  void enqueueWarmCacheOp(state, async () => {
    if (
      state.warmCacheEpoch !== globalEpoch ||
      getOriginEpoch(state, origin) !== originEpoch
    ) {
      return;
    }
    try {
      const index = await readIndexUnlocked(session);
      const existingIdx = index.indexOf(key);
      // Skip write when key was evicted/purged or is already at MRU tail.
      if (existingIdx === -1 || existingIdx === index.length - 1) {
        return;
      }
      const nextIndex = index.filter((k) => k !== key);
      nextIndex.push(key);
      await session.set({ [WARM_CACHE_INDEX_KEY]: nextIndex });
    } catch {
      // Best-effort LRU index refresh; never disrupt reads.
    }
  });
}

async function readSingleKey(
  state: BackgroundState,
  origin: string,
  key: string,
  expectedExtVersion?: string,
  accept?: (entry: WarmCachePayload) => boolean,
): Promise<WarmCachePayload | null> {
  const globalEpoch = state.warmCacheEpoch;
  const originEpoch = getOriginEpoch(state, origin);
  const memHit = state.warmCacheMemory.get(key);
  if (memHit) {
    if (isEntryFresh(memHit, expectedExtVersion)) {
      if (accept && !accept(memHit)) {
        return null;
      }
      state.warmCacheMemory.delete(key);
      state.warmCacheMemory.set(key, memHit);
      touchWarmCacheIndexKey(state, origin, key, globalEpoch, originEpoch);
      return memHit;
    }
    state.warmCacheMemory.delete(key);
    void enqueueWarmCacheOp(state, () =>
      state.warmCacheEpoch === globalEpoch &&
      getOriginEpoch(state, origin) === originEpoch
        ? removeKeysAndPruneIndexUnlocked(state, [key])
        : Promise.resolve(),
    );
  }

  const session = getStorageSession();
  if (!session) {
    return null;
  }

  try {
    const data = await session.get<Record<string, unknown>>(key);
    // Abort without re-populating warmCacheMemory if a global purge or same-origin clear occurred mid-read.
    if (
      state.warmCacheEpoch !== globalEpoch ||
      getOriginEpoch(state, origin) !== originEpoch
    ) {
      return null;
    }
    const entry = parseStoredEntry(data[key]);
    if (!entry) {
      return null;
    }
    if (!isEntryFresh(entry, expectedExtVersion)) {
      void enqueueWarmCacheOp(state, () =>
        state.warmCacheEpoch === globalEpoch &&
        getOriginEpoch(state, origin) === originEpoch
          ? removeKeysAndPruneIndexUnlocked(state, [key])
          : Promise.resolve(),
      );
      return null;
    }
    if (accept && !accept(entry)) {
      return null;
    }
    setMemoryEntry(state, key, entry);
    touchWarmCacheIndexKey(state, origin, key, globalEpoch, originEpoch);
    return entry;
  } catch {
    return null;
  }
}

export async function handleGetWarmCache(
  state: BackgroundState,
  params: {
    readonly urlBucket: string;
    readonly expectedExtVersion?: string;
  },
  sender: BrowserMessageSender,
): Promise<ExtResponseFor<'GET_WARM_CACHE'>> {
  const origin = extractOriginFromSender(sender);
  if (!origin) {
    return { ok: true, entry: null };
  }

  // Curated subframes embedded inside a globally-disabled or explicitly
  // disabled top-frame website must never prime warm CSS from the iframe
  // origin's cache (prevents a visible flash before `disabledByTopFrame` runs).
  if ((sender.frameId ?? 0) > 0 && isThemeableUrl(sender.tab?.url)) {
    const topHost = extractHostnameFromUrl(sender.tab?.url);
    if (topHost) {
      const settings = await loadSettings();
      if (
        !settings.globalEnabled ||
        !resolveEffectiveConfig(settings, topHost, true).enabled
      ) {
        return { ok: true, entry: null };
      }
    }
  }

  const key = makeWarmCacheKey(origin, params.urlBucket);
  const direct = await readSingleKey(
    state,
    origin,
    key,
    params.expectedExtVersion,
  );
  if (direct) {
    return { ok: true, entry: direct };
  }

  // Disabled sites persist under `'default'`; allow non-default buckets to
  // inherit a cached disabled marker (`entry.enabled === false`) immediately.
  if (params.urlBucket !== 'default') {
    const defaultKey = makeWarmCacheKey(origin, 'default');
    const fallback = await readSingleKey(
      state,
      origin,
      defaultKey,
      params.expectedExtVersion,
      (entry) => !entry.enabled,
    );
    if (fallback) {
      return { ok: true, entry: fallback };
    }
  }

  return { ok: true, entry: null };
}

export async function handleSetWarmCache(
  state: BackgroundState,
  params: {
    readonly urlBucket: string;
    readonly entry: WarmCachePayload;
  },
  sender: BrowserMessageSender,
): Promise<ExtResponseFor<'SET_WARM_CACHE'>> {
  const originInfo = extractOriginInfoFromSender(sender);
  if (!originInfo) {
    return { ok: false, error: 'Warm cache requires an http(s) page origin.' };
  }

  const normalizedSenderHost = normalizeHostname(originInfo.hostname);
  if (
    !isValidWarmCachePayload(params.entry, false) ||
    params.entry.urlBucket !== params.urlBucket ||
    !normalizedSenderHost ||
    normalizeHostname(params.entry.hostname) !== normalizedSenderHost
  ) {
    return { ok: false, error: 'Invalid warm cache payload.' };
  }

  if (exceedsUtf8ByteLimit(params.entry.css, WARM_CACHE_MAX_CSS_BYTES)) {
    return { ok: false, error: 'Warm cache CSS exceeds 450 KiB limit.' };
  }

  const sanitizedCss = stripRemoteCssImports(params.entry.css);

  const sanitizedEntry: WarmCachePayload =
    sanitizedCss === params.entry.css
      ? params.entry
      : { ...params.entry, css: sanitizedCss };

  // Snapshot both global and per-origin epochs BEFORE awaiting settings so any
  // concurrent global purge or same-origin clear invalidates this write without
  // unrelated origins interfering with each other.
  const writeGlobalEpoch = state.warmCacheEpoch;
  const writeOriginEpoch = getOriginEpoch(state, originInfo.origin);
  const activeSettings = await loadSettings();
  if (
    state.warmCacheEpoch !== writeGlobalEpoch ||
    getOriginEpoch(state, originInfo.origin) !== writeOriginEpoch
  ) {
    return { ok: true, stored: false };
  }

  if (
    !doesWarmEntryMatchSettings(
      sanitizedEntry,
      activeSettings,
      originInfo.hostname,
      sender.frameId ?? 0,
    )
  ) {
    return { ok: true, stored: false };
  }

  const activeSettingsKey = buildWarmCacheSettingsKey(activeSettings);
  const key = makeWarmCacheKey(originInfo.origin, params.urlBucket);

  const stored = await enqueueWarmCacheOp(state, async () => {
    if (
      state.warmCacheEpoch !== writeGlobalEpoch ||
      getOriginEpoch(state, originInfo.origin) !== writeOriginEpoch
    ) {
      return false;
    }
    if (
      state.lastSyncedWarmCacheKey !== null &&
      state.lastSyncedWarmCacheKey !== activeSettingsKey
    ) {
      return false;
    }

    const session = getStorageSession();
    if (!session) {
      state.lastSyncedWarmCacheKey = activeSettingsKey;
      setMemoryEntry(state, key, sanitizedEntry);
      return true;
    }

    try {
      const index = await readIndexUnlocked(session);
      const nextIndex = index.filter((k) => k !== key);
      nextIndex.push(key);

      const evicted: string[] = [];
      while (nextIndex.length > WARM_CACHE_MAX_ENTRIES) {
        const oldest = nextIndex.shift();
        if (oldest) {
          evicted.push(oldest);
        }
      }

      if (evicted.length > 0) {
        await session.remove(evicted);
        for (const oldest of evicted) {
          state.warmCacheMemory.delete(oldest);
        }
      }
      await session.set({
        [key]: sanitizedEntry,
        [WARM_CACHE_INDEX_KEY]: nextIndex,
        [WARM_CACHE_SETTINGS_KEY]: activeSettingsKey,
      });

      // Commit in-memory LRU state ONLY AFTER storage.session.set() resolves so
      // quota or storage write failures never diverge warmCacheMemory from session.
      if (
        state.warmCacheEpoch !== writeGlobalEpoch ||
        getOriginEpoch(state, originInfo.origin) !== writeOriginEpoch
      ) {
        return false;
      }
      state.lastSyncedWarmCacheKey = activeSettingsKey;
      setMemoryEntry(state, key, sanitizedEntry);
      return true;
    } catch {
      return false;
    }
  });

  return { ok: true, stored };
}

export async function handleClearWarmCache(
  state: BackgroundState,
  params: { readonly urlBucket?: string },
  sender: BrowserMessageSender,
): Promise<ExtResponseFor<'CLEAR_WARM_CACHE'>> {
  const origin = extractOriginFromSender(sender);
  if (!origin) {
    return { ok: true, cleared: false };
  }

  // Bracket bump (before + after async session hop) scoped strictly to `origin`
  // so clearing origin A never voids concurrent SET_WARM_CACHE writes for origin B.
  bumpOriginEpoch(state, origin);
  const cleared = await enqueueWarmCacheOp(state, async () => {
    try {
      if (params.urlBucket !== undefined) {
        const key = makeWarmCacheKey(origin, params.urlBucket);
        await removeKeysAndPruneIndexUnlocked(state, [key]);
        return true;
      }

      const originPrefix = `${WARM_CACHE_PREFIX}${origin}:`;
      const keysToRemove = new Set<string>();
      for (const key of state.warmCacheMemory.keys()) {
        if (key.startsWith(originPrefix)) {
          keysToRemove.add(key);
        }
      }
      const session = getStorageSession();
      if (session) {
        try {
          const index = await readIndexUnlocked(session);
          for (const key of index) {
            if (key.startsWith(originPrefix)) {
              keysToRemove.add(key);
            }
          }
        } catch {
          // Ignore session read errors.
        }
      }
      if (keysToRemove.size > 0) {
        await removeKeysAndPruneIndexUnlocked(state, Array.from(keysToRemove));
      }
      return true;
    } finally {
      bumpOriginEpoch(state, origin);
    }
  });

  return { ok: true, cleared };
}

/**
 * Purge ALL warm-cache entries from both in-memory mirror and trusted
 * `storage.session` (invoked when theme-affecting settings change so repeat
 * visits never double-paint stale previous-flavor CSS).
 *
 * When `nextSettingsKey` is supplied, atomically persists `WARM_CACHE_SETTINGS_KEY`
 * so subsequent SW idle restarts preserve warm cache across unrelated setting edits.
 */
export function purgeAllWarmCacheInState(
  state: BackgroundState,
  nextSettingsKey?: string,
): Promise<void> {
  state.warmCacheEpoch++;
  state.warmCacheMemory.clear();
  if (nextSettingsKey !== undefined) {
    state.lastSyncedWarmCacheKey = nextSettingsKey;
  } else {
    state.lastSyncedWarmCacheKey = null;
  }
  return enqueueWarmCacheOp(state, () =>
    purgeAllWarmCacheUnlocked(state, nextSettingsKey),
  );
}

/**
 * Synchronize `state.lastSyncedWarmCacheKey` with `warmCacheKey`, hydrating from
 * `storage.session` (`ctp_warm_v2:__settings_key`) on cold SW wake so unrelated
 * settings changes after an MV3 service-worker restart never spuriously purge
 * valid warm CSS.
 */
export function syncWarmCacheSettingsKeyInState(
  state: BackgroundState,
  warmCacheKey: string,
  forceSync = false,
): Promise<void> {
  if (
    forceSync ||
    (state.lastSyncedWarmCacheKey !== null &&
      state.lastSyncedWarmCacheKey !== warmCacheKey)
  ) {
    return purgeAllWarmCacheInState(state, warmCacheKey);
  }

  if (state.lastSyncedWarmCacheKey === warmCacheKey) {
    return Promise.resolve();
  }

  return enqueueWarmCacheOp(state, async () => {
    if (state.lastSyncedWarmCacheKey === warmCacheKey) {
      return;
    }

    let prevKey = state.lastSyncedWarmCacheKey;
    const session = getStorageSession();
    if (prevKey === null && session) {
      try {
        const data = await session.get<Record<string, unknown>>(
          WARM_CACHE_SETTINGS_KEY,
        );
        if (typeof data[WARM_CACHE_SETTINGS_KEY] === 'string') {
          prevKey = data[WARM_CACHE_SETTINGS_KEY];
        }
      } catch {
        // Fall through to safe purge when session storage cannot be read.
      }
    }

    if (prevKey === warmCacheKey) {
      state.lastSyncedWarmCacheKey = warmCacheKey;
      return;
    }

    state.lastSyncedWarmCacheKey = warmCacheKey;
    state.warmCacheEpoch++;
    await purgeAllWarmCacheUnlocked(state, warmCacheKey);
  });
}

/**
 * Seed `state.lastSyncedWarmCacheKey` (and `ctp_warm_v2:__settings_key` in
 * `storage.session`) on browser startup (`onStartup`), purging only if a
 * previously persisted settings fingerprint disagrees with the active settings.
 */
export function seedWarmCacheSettingsKeyInState(
  state: BackgroundState,
  settings: ExtensionSettings,
): Promise<void> {
  const warmCacheKey = buildWarmCacheSettingsKey(settings);
  return enqueueWarmCacheOp(state, async () => {
    const session = getStorageSession();
    if (!session) {
      state.lastSyncedWarmCacheKey = warmCacheKey;
      return;
    }

    let persistedKey: string | null = null;
    try {
      const data = await session.get<Record<string, unknown>>(
        WARM_CACHE_SETTINGS_KEY,
      );
      if (typeof data[WARM_CACHE_SETTINGS_KEY] === 'string') {
        persistedKey = data[WARM_CACHE_SETTINGS_KEY];
      }
    } catch {
      // Ignore read failure and re-seed below.
    }

    if (persistedKey === warmCacheKey) {
      state.lastSyncedWarmCacheKey = warmCacheKey;
      return;
    }

    if (persistedKey !== null) {
      state.lastSyncedWarmCacheKey = warmCacheKey;
      state.warmCacheEpoch++;
      await purgeAllWarmCacheUnlocked(state, warmCacheKey);
      return;
    }

    state.lastSyncedWarmCacheKey = warmCacheKey;
    try {
      await session.set({ [WARM_CACHE_SETTINGS_KEY]: warmCacheKey });
    } catch {
      // Ignore startup seed persistence errors.
    }
  });
}

export function clearWarmCacheInState(state: BackgroundState): void {
  void purgeAllWarmCacheInState(state);
}
