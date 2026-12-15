/**
 * Cross-browser MV3 Background Worker (Chrome service_worker / Firefox background.scripts).
 *
 * Responsibilities:
 * - Initialize & migrate default settings on extension install/update.
 * - Maintain per-tab action badge color, text, and tooltip (flavor code or OFF).
 * - Handle `toggle-site` keyboard shortcut command.
 * - Route typed ExtMessage requests from popup, options, and content scripts.
 * - Broadcast settings changes to all open themeable tabs.
 */

import { ADAPTER_METADATA } from '../adapters/metadata';
import {
  actionApi,
  commandsApi,
  isExtensionContext,
  runtimeApi,
  scriptingApi,
  storageLocal,
  tabsApi,
  type BrowserMessageSender,
  type BrowserTab,
  type RegisteredContentScript,
} from '../shared/browser-api';
import { createDefaultSettings, STORAGE_KEY } from '../shared/defaults';
import { onRuntimeMessage, sendTabMessage } from '../shared/messaging';
import { getAccentForeground, getFlavorPalette } from '../shared/palette';
import {
  computePrepaintExcludeMatches,
  PREPAINT_SCRIPT_ID,
  resolvePrepaintCssPath,
} from '../shared/prepaint';
import {
  exportSettingsJson,
  extractHostnameFromUrl,
  importSettingsJson,
  isThemeableUrl,
  loadSettings,
  migrateSettings,
  normalizeHostname,
  resolveEffectiveConfig,
  saveSettings,
  subscribeSettings,
  toggleSiteEnabled,
  updateSettings,
} from '../shared/storage';
import { instantiateStyleBundle } from '../shared/style-template';
import type {
  CompiledStyleBundle,
  ExtensionSettings,
  ExtMessage,
  ExtResponse,
  FileIconsPack,
  FlavorId,
  PageDiagnostics,
  SiteAdapterMetadata,
} from '../shared/types';

const ADAPTER_CACHE_KEY = 'catppuccin_adapters_cache';
const MAX_STYLE_BUNDLE_CACHE = 24;
const SAFE_STYLE_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,80}$/;

export type StyleBundleLoader = (
  styleId: string,
) => Promise<CompiledStyleBundle | null>;

export type FileIconsPackLoader = () => Promise<FileIconsPack | null>;

const FLAVOR_BADGE_LABELS: Readonly<Record<FlavorId, string>> = {
  latte: 'LT',
  frappe: 'FR',
  macchiato: 'MC',
  mocha: 'MO',
};

export interface ComputedBadge {
  readonly text: string;
  readonly backgroundColor: string;
  readonly textColor: string;
  readonly title: string;
}

interface TrackedFallbackCss {
  readonly tabId: number;
  readonly frameId: number;
  readonly css: string;
  readonly origin: 'AUTHOR' | 'USER';
}

let registeredAdapters: SiteAdapterMetadata[] = [...ADAPTER_METADATA];
let initialized = false;
const fallbackCssByFrame = new Map<string, TrackedFallbackCss>();
const styleBundleCache = new Map<string, CompiledStyleBundle>();
const inflightBundleLoads = new Map<string, Promise<CompiledStyleBundle | null>>();
let customStyleBundleLoader: StyleBundleLoader | null = null;
let cachedFileIconsPack: FileIconsPack | null = null;
let inflightFileIconsPackLoad: Promise<FileIconsPack | null> | null = null;
let customFileIconsPackLoader: FileIconsPackLoader | null = null;
let prepaintSyncQueue: Promise<void> = Promise.resolve();

async function performPrepaintSync(settings: ExtensionSettings): Promise<void> {
  try {
    await scriptingApi.unregisterContentScripts({ ids: [PREPAINT_SCRIPT_ID] });
  } catch {
    // Ignore when no previous pre-paint registration exists.
  }

  if (!settings.globalEnabled) {
    return;
  }

  const script: RegisteredContentScript = {
    id: PREPAINT_SCRIPT_ID,
    matches: ['http://*/*', 'https://*/*'],
    excludeMatches: computePrepaintExcludeMatches(settings),
    css: [resolvePrepaintCssPath(settings)],
    runAt: 'document_start',
    allFrames: false,
    persistAcrossSessions: true,
  };

  try {
    await scriptingApi.registerContentScripts([script]);
  } catch {
    // Never break settings saves if the host environment rejects dynamic script registration.
  }
}

/**
 * Synchronize the browser-native `ctp-prepaint` MV3 dynamic CSS content script
 * with the current settings. Calls are serialized so rapid setting toggles never race.
 */
export function syncPrepaintContentScript(
  settings: ExtensionSettings,
): Promise<void> {
  const next = prepaintSyncQueue.then(
    () => performPrepaintSync(settings),
    () => performPrepaintSync(settings),
  );
  prepaintSyncQueue = next;
  return next;
}

function fallbackFrameKey(tabId: number, frameId: number): string {
  return `${tabId}:${frameId}`;
}

/**
 * Clear tracked CSP fallback CSS map (intended for test isolation).
 */
export function clearFallbackCssCache(): void {
  fallbackCssByFrame.clear();
}

/**
 * Clear the in-memory compiled style bundle LRU cache (intended for tests).
 */
export function clearStyleBundleCache(): void {
  styleBundleCache.clear();
  inflightBundleLoads.clear();
}

/**
 * Override the style bundle loader (pass `null` to restore default extension `fetch()` loader).
 * Intended for unit/integration testing without network/extension URLs.
 */
export function setStyleBundleLoader(loader: StyleBundleLoader | null): void {
  customStyleBundleLoader = loader;
}

/**
 * Clear the cached File Explorer Icons pack (intended for tests).
 */
export function clearFileIconsPackCache(): void {
  cachedFileIconsPack = null;
  inflightFileIconsPackLoad = null;
}

/**
 * Override the File Explorer Icons pack loader (pass `null` to restore default fetch loader).
 */
export function setFileIconsPackLoader(loader: FileIconsPackLoader | null): void {
  customFileIconsPackLoader = loader;
}

async function defaultLoadFileIconsPack(): Promise<FileIconsPack | null> {
  const url = runtimeApi.getURL('icons-pack/file-explorer-icons.json');
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as FileIconsPack).version === 1 &&
      typeof (parsed as FileIconsPack).icons === 'object' &&
      (parsed as FileIconsPack).icons !== null &&
      typeof (parsed as FileIconsPack).associations === 'object' &&
      (parsed as FileIconsPack).associations !== null
    ) {
      return parsed as FileIconsPack;
    }
    return null;
  } catch {
    return null;
  }
}

async function loadFileIconsPackCached(): Promise<FileIconsPack | null> {
  if (cachedFileIconsPack) {
    return cachedFileIconsPack;
  }
  if (inflightFileIconsPackLoad) {
    return inflightFileIconsPackLoad;
  }

  const loader = customFileIconsPackLoader ?? defaultLoadFileIconsPack;
  const promise = Promise.resolve()
    .then(() => loader())
    .then((pack) => {
      if (pack) {
        cachedFileIconsPack = pack;
      }
      return pack;
    })
    .catch(() => null)
    .finally(() => {
      inflightFileIconsPackLoad = null;
    });

  inflightFileIconsPackLoad = promise;
  return promise;
}

async function defaultLoadStyleBundle(
  styleId: string,
): Promise<CompiledStyleBundle | null> {
  if (!SAFE_STYLE_ID_REGEX.test(styleId)) {
    return null;
  }
  const url = runtimeApi.getURL(`styles/${styleId}.json`);
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as CompiledStyleBundle).version === 1 &&
      Array.isArray((parsed as CompiledStyleBundle).groups)
    ) {
      return parsed as CompiledStyleBundle;
    }
    return null;
  } catch {
    return null;
  }
}

async function loadStyleBundleCached(
  styleId: string,
): Promise<CompiledStyleBundle | null> {
  if (!SAFE_STYLE_ID_REGEX.test(styleId)) {
    return null;
  }

  const cached = styleBundleCache.get(styleId);
  if (cached) {
    // Refresh LRU recency
    styleBundleCache.delete(styleId);
    styleBundleCache.set(styleId, cached);
    return cached;
  }

  const inflight = inflightBundleLoads.get(styleId);
  if (inflight) {
    return inflight;
  }

  const loader = customStyleBundleLoader ?? defaultLoadStyleBundle;
  const promise = Promise.resolve()
    .then(() => loader(styleId))
    .then((bundle) => {
      if (bundle) {
        if (styleBundleCache.size >= MAX_STYLE_BUNDLE_CACHE) {
          const oldestKey = styleBundleCache.keys().next().value;
          if (oldestKey !== undefined) {
            styleBundleCache.delete(oldestKey);
          }
        }
        styleBundleCache.set(styleId, bundle);
      }
      return bundle;
    })
    .catch(() => null)
    .finally(() => {
      inflightBundleLoads.delete(styleId);
    });

  inflightBundleLoads.set(styleId, promise);
  return promise;
}

/**
 * Optionally pre-register adapter metadata in the background context.
 */
export function registerBackgroundAdapters(
  adapters: readonly SiteAdapterMetadata[],
): void {
  registeredAdapters = [...adapters];
}

/**
 * Safely detect system dark preference when `matchMedia` exists (e.g. Firefox background page),
 * defaulting to `true` in headless Chrome MV3 service workers.
 */
function detectPrefersDark(): boolean {
  try {
    const mm = (globalThis as { matchMedia?: (q: string) => { matches: boolean } })
      .matchMedia;
    if (typeof mm === 'function') {
      return mm('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    // Ignore in service worker environments without matchMedia.
  }
  return true;
}

/**
 * Compute deterministic toolbar badge appearance for a tab URL and settings.
 */
export function computeTabBadge(
  settings: ExtensionSettings,
  url: string | undefined,
  prefersDark = detectPrefersDark(),
  diagnostics?: PageDiagnostics | null,
): ComputedBadge {
  const hostname = extractHostnameFromUrl(url);
  if (!hostname) {
    return {
      text: '',
      backgroundColor: '#45475a',
      textColor: '#cdd6f4',
      title: 'Catppuccin Web Theme — Inactive on browser pages',
    };
  }

  const effective = resolveEffectiveConfig(settings, hostname, prefersDark);
  const effectiveFlavor = diagnostics?.flavor ?? effective.flavor;
  const effectiveAccent = diagnostics?.accent ?? effective.accent;
  const effectiveEnabled = diagnostics ? diagnostics.enabled : effective.enabled;
  const palette = getFlavorPalette(effectiveFlavor, effective.oledCrust);

  if (!settings.globalEnabled) {
    return {
      text: 'OFF',
      backgroundColor: palette.colors.surface1.hex,
      textColor: palette.colors.subtext0.hex,
      title: 'Catppuccin Web Theme — Disabled globally',
    };
  }

  if (!effectiveEnabled) {
    return {
      text: 'OFF',
      backgroundColor: palette.colors.surface1.hex,
      textColor: palette.colors.text.hex,
      title: `Catppuccin Web Theme — Disabled on ${hostname}`,
    };
  }

  const accentColor = palette.colors[effectiveAccent];
  const accentFg = getAccentForeground(palette, effectiveAccent);
  const engineTag =
    diagnostics?.adapterName
      ? ` • ${diagnostics.adapterName}`
      : diagnostics?.activeEngine === 'adaptive'
        ? ' • Adaptive'
        : '';

  return {
    text: FLAVOR_BADGE_LABELS[effectiveFlavor],
    backgroundColor: accentColor.hex,
    textColor: accentFg.hex,
    title: `Catppuccin ${palette.name} (${accentColor.name})${engineTag} — ${hostname}`,
  };
}

/**
 * Apply badge text, colors, and title for a specific tab.
 */
export async function updateBadgeForTab(
  tab: BrowserTab,
  settings?: ExtensionSettings,
  diagnostics?: PageDiagnostics | null,
): Promise<void> {
  if (tab.id === undefined) {
    return;
  }
  const activeSettings = settings ?? (await loadSettings());
  const badge = computeTabBadge(
    activeSettings,
    tab.url,
    detectPrefersDark(),
    diagnostics,
  );

  await Promise.allSettled([
    actionApi.setBadgeText({ tabId: tab.id, text: badge.text }),
    actionApi.setBadgeBackgroundColor({
      tabId: tab.id,
      color: badge.backgroundColor,
    }),
    actionApi.setBadgeTextColor({ tabId: tab.id, color: badge.textColor }),
    actionApi.setTitle({ tabId: tab.id, title: badge.title }),
  ]);
}

/**
 * Refresh badges and broadcast `REAPPLY_THEME` to all open themeable tabs.
 */
export async function broadcastSettingsToTabs(
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  const tabs = await tabsApi.query({});
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';

  const tasks = tabs.map(async (tab) => {
    if (tab.id === undefined) return;
    await updateBadgeForTab(tab, settings);

    if (!isThemeableUrl(tab.url)) return;
    if (normalizedTarget) {
      const tabHost = extractHostnameFromUrl(tab.url);
      if (
        tabHost !== normalizedTarget &&
        !tabHost.endsWith(`.${normalizedTarget}`)
      ) {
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
        await updateBadgeForTab(tab, settings, res.diagnostics);
      }
    } catch {
      // Content script may not be loaded on discarded or restricted tabs.
    }
  });

  await Promise.allSettled(tasks);
}

async function resolveTargetTab(
  explicitTabId?: number,
  sender?: BrowserMessageSender,
): Promise<BrowserTab | null> {
  if (typeof explicitTabId === 'number') {
    return tabsApi.get(explicitTabId);
  }
  if (sender?.tab?.id !== undefined) {
    return sender.tab;
  }
  return tabsApi.getActiveTab();
}

async function resolveAdaptersList(): Promise<SiteAdapterMetadata[]> {
  if (registeredAdapters.length > 0) {
    return [...registeredAdapters];
  }

  // Try asking an active or open themeable tab's content script for live adapter metadata
  const tabs = await tabsApi.query({});
  const themeable = tabs.filter(
    (t) => t.id !== undefined && isThemeableUrl(t.url),
  );
  // Check active tab first
  themeable.sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)));

  for (const tab of themeable) {
    if (tab.id === undefined) continue;
    const res = await sendTabMessage(tab.id, { type: 'GET_ADAPTERS' });
    if (res.ok && Array.isArray(res.adapters) && res.adapters.length > 0) {
      registeredAdapters = [...res.adapters];
      await storageLocal.set({ [ADAPTER_CACHE_KEY]: registeredAdapters });
      return [...registeredAdapters];
    }
  }

  // Fallback to cached metadata persisted during prior sessions
  const cached = await storageLocal.get<Record<string, unknown>>(
    ADAPTER_CACHE_KEY,
  );
  const list = cached[ADAPTER_CACHE_KEY];
  if (Array.isArray(list)) {
    return list as SiteAdapterMetadata[];
  }

  return [];
}

/**
 * Core message router handling all `ExtMessage` variants.
 */
export async function handleRuntimeMessage(
  message: ExtMessage,
  sender: BrowserMessageSender,
): Promise<ExtResponse> {
  switch (message.type) {
    case 'GET_SETTINGS': {
      const settings = await loadSettings();
      return { ok: true, settings };
    }

    case 'UPDATE_SETTINGS': {
      const settings = await updateSettings(
        message.patch,
        Boolean(message.replace),
      );
      await Promise.all([
        syncPrepaintContentScript(settings),
        broadcastSettingsToTabs(settings),
      ]);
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
        if (res.diagnostics) {
          const settings = await loadSettings();
          await updateBadgeForTab(tab, settings, res.diagnostics);
        }
        return { ok: true, diagnostics: res.diagnostics };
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
        const res = await sendTabMessage(tab.id, {
          type: 'REAPPLY_THEME',
          tabId: tab.id,
          settings,
        });
        const diagnostics = res.ok ? (res.diagnostics ?? null) : null;
        await updateBadgeForTab(tab, settings, diagnostics);
        return { ok: true, diagnostics };
      }

      await broadcastSettingsToTabs(settings);
      return { ok: true };
    }

    case 'TOGGLE_SITE': {
      let hostname = message.hostname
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

      const toggled = await toggleSiteEnabled(hostname, message.enabled);
      await Promise.all([
        syncPrepaintContentScript(toggled.settings),
        broadcastSettingsToTabs(toggled.settings, toggled.hostname),
      ]);

      return {
        ok: true,
        hostname: toggled.hostname,
        enabled: toggled.enabled,
        settings: toggled.settings,
      };
    }

    case 'GET_ADAPTERS': {
      const adapters = await resolveAdaptersList();
      return { ok: true, adapters };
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
      const saved = await saveSettings(result.settings);
      await Promise.all([
        syncPrepaintContentScript(saved),
        broadcastSettingsToTabs(saved),
      ]);
      return { ok: true, settings: saved };
    }

    case 'INSERT_CSS_FALLBACK': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) {
        return {
          ok: false,
          error: 'INSERT_CSS_FALLBACK must originate from a tab content script.',
        };
      }
      const frameId = sender.frameId ?? 0;
      const origin = message.origin ?? 'AUTHOR';
      const key = fallbackFrameKey(tabId, frameId);
      const tracked = fallbackCssByFrame.get(key);
      const prevCss = tracked?.css ?? message.previousCss;
      const prevOrigin = tracked?.origin ?? origin;

      if (prevCss) {
        try {
          await scriptingApi.removeCSS({
            target: { tabId, frameIds: [frameId] },
            css: prevCss,
            origin: prevOrigin,
          });
        } catch {
          // Previous document may have navigated away; safe to continue.
        }
        fallbackCssByFrame.delete(key);
      }

      if (!message.css) {
        return { ok: true, bytes: 0 };
      }

      try {
        await scriptingApi.insertCSS({
          target: { tabId, frameIds: [frameId] },
          css: message.css,
          origin,
        });
        fallbackCssByFrame.set(key, {
          tabId,
          frameId,
          css: message.css,
          origin,
        });
        const bytes = new TextEncoder().encode(message.css).byteLength;
        return { ok: true, bytes };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case 'REMOVE_CSS_FALLBACK': {
      const tabId = sender.tab?.id;
      if (tabId === undefined) {
        return { ok: true, removed: false };
      }
      const frameId = sender.frameId ?? 0;
      const key = fallbackFrameKey(tabId, frameId);
      const tracked = fallbackCssByFrame.get(key);
      const prevCss = tracked?.css ?? message.previousCss;
      const prevOrigin = tracked?.origin ?? message.origin ?? 'AUTHOR';
      if (!prevCss) {
        return { ok: true, removed: false };
      }

      fallbackCssByFrame.delete(key);
      try {
        await scriptingApi.removeCSS({
          target: { tabId, frameIds: [frameId] },
          css: prevCss,
          origin: prevOrigin,
        });
      } catch {
        // Tab or frame may already be gone.
      }
      return { ok: true, removed: true };
    }

    case 'GET_STYLE_CSS': {
      const startedAt = performance.now();
      const seen = new Set<string>();
      const uniqueIds: string[] = [];
      for (const rawId of message.styleIds) {
        if (typeof rawId !== 'string' || !rawId || seen.has(rawId)) continue;
        seen.add(rawId);
        uniqueIds.push(rawId);
      }

      if (uniqueIds.length === 0) {
        return { ok: true, css: '', renderMs: 0, bytes: 0 };
      }

      const bundles = await Promise.all(
        uniqueIds.map((id) => loadStyleBundleCached(id)),
      );

      const hostname = normalizeHostname(message.url);
      const chunks: string[] = [];
      for (const bundle of bundles) {
        if (!bundle) continue;
        const rendered = instantiateStyleBundle(
          bundle,
          message.flavor,
          message.accent,
          message.url,
          hostname,
          Boolean(message.oledCrust),
        );
        if (rendered) {
          chunks.push(rendered);
        }
      }

      const css = chunks.length <= 1 ? (chunks[0] ?? '') : chunks.join('\n');
      const bytes = new TextEncoder().encode(css).byteLength;
      const renderMs = Number((performance.now() - startedAt).toFixed(3));
      return { ok: true, css, renderMs, bytes };
    }

    case 'GET_FILE_ICONS_PACK': {
      const pack = await loadFileIconsPackCached();
      if (!pack) {
        return {
          ok: false,
          error: 'File explorer icon pack is unavailable.',
        };
      }
      return { ok: true, pack };
    }
  }
}

/**
 * Ensure persisted settings exist and are migrated to the latest schema version.
 */
export async function ensureSettingsInitialized(): Promise<ExtensionSettings> {
  const raw = await storageLocal.get<Record<string, unknown>>(STORAGE_KEY);
  const existing = raw[STORAGE_KEY];
  if (!existing) {
    const defaults = createDefaultSettings();
    return saveSettings(defaults);
  }
  const migrated = migrateSettings(existing);
  return saveSettings(migrated);
}

/**
 * Wire all MV3 background listeners (install, messages, tabs, keyboard commands, storage).
 */
export function initBackground(): void {
  if (initialized) return;
  initialized = true;

  runtimeApi.onInstalled((details) => {
    void (async () => {
      const settings = await ensureSettingsInitialized();
      await syncPrepaintContentScript(settings);
      if (details.reason === 'install' || details.reason === 'update') {
        await broadcastSettingsToTabs(settings);
      }
    })();
  });

  runtimeApi.onStartup(() => {
    void (async () => {
      const settings = await loadSettings();
      await syncPrepaintContentScript(settings);
    })();
  });

  onRuntimeMessage((message, sender) => handleRuntimeMessage(message, sender));

  commandsApi.onCommand((command, tab) => {
    if (command !== 'toggle-site') return;
    void (async () => {
      const targetTab = tab ?? (await tabsApi.getActiveTab());
      const hostname = extractHostnameFromUrl(targetTab?.url);
      if (!hostname) return;
      const toggled = await toggleSiteEnabled(hostname);
      await Promise.all([
        syncPrepaintContentScript(toggled.settings),
        broadcastSettingsToTabs(toggled.settings, toggled.hostname),
      ]);
    })();
  });

  tabsApi.onActivated(({ tabId }) => {
    void (async () => {
      const [tab, settings] = await Promise.all([
        tabsApi.get(tabId),
        loadSettings(),
      ]);
      if (tab) {
        await updateBadgeForTab(tab, settings);
      }
    })();
  });

  tabsApi.onUpdated((_tabId, changeInfo, tab) => {
    if (!changeInfo.url && changeInfo.status !== 'complete') {
      return;
    }
    void (async () => {
      const settings = await loadSettings();
      await updateBadgeForTab(tab, settings);
    })();
  });

  tabsApi.onRemoved((tabId) => {
    const prefix = `${tabId}:`;
    for (const key of fallbackCssByFrame.keys()) {
      if (key.startsWith(prefix)) {
        fallbackCssByFrame.delete(key);
      }
    }
  });

  subscribeSettings((nextSettings) => {
    void (async () => {
      await syncPrepaintContentScript(nextSettings);
      const tabs = await tabsApi.query({});
      await Promise.allSettled(
        tabs.map((tab) => updateBadgeForTab(tab, nextSettings)),
      );
    })();
  });
}

// Auto-initialize when loaded as an extension background worker/script
if (isExtensionContext()) {
  initBackground();
}
