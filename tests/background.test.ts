import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_METADATA, PRIMARY_SITE_COUNT } from '../src/adapters/metadata';
import {
  backgroundState,
  clearFallbackCssCache,
  clearStyleBundleCache,
  clearTabTitleCache,
  computeTabTitle,
  createBackgroundState,
  enrichPageDiagnostics,
  ensureSettingsInitialized,
  handleRuntimeMessage,
  initBackground,
  isAuthorizedSender,
  registerBackgroundAdapters,
  setStyleBundleLoader,
  syncAdaptiveContentScript,
} from '../src/background/testing';
import {
  MAX_FALLBACK_CSS_BYTES,
  clearFallbackCssForTab,
  handleInsertCssFallback,
  handleRemoveCssFallback,
} from '../src/background/csp-fallback';
import { handleRuntimeMessageInState } from '../src/background/message-router';
import {
  SYNC_KEYS_SESSION_KEY,
  clearPersistedSyncKeys,
  clearTabDiagnosticsCacheForTab,
  hydrateSyncKeysFromSession,
  injectRuntimeIntoTab,
  syncSettingsSideEffects,
  tabNeedsAdaptiveRuntime,
  updateTitleForTabInState,
} from '../src/background/script-sync';
import { resetStyleCaches } from '../src/background/state';
import { handleGetStyleCss } from '../src/background/style-cache';
import {
  WARM_CACHE_MAX_CSS_BYTES,
  WARM_CACHE_PREFIX,
  WARM_CACHE_SETTINGS_KEY,
  handleClearWarmCache,
  handleGetWarmCache,
  handleSetWarmCache,
  purgeAllWarmCacheInState,
} from '../src/background/warm-cache';
import { ADAPTIVE_SCRIPT_ID } from '../src/shared/prepaint';
import {
  WARM_CACHE_INDEX_KEY,
  WARM_CACHE_MAX_CSS_BYTES as SHARED_WARM_CACHE_MAX_CSS_BYTES,
  exceedsUtf8ByteLimit,
} from '../src/shared/warm-cache-utils';
import { isExtMessage } from '../src/shared/messaging';
import { isContentIncomingMessage } from '../src/shared/messaging-content';
import {
  getCommandShortcut,
  getStorageSession,
  hasHostPermissions,
  requestHostPermissions,
  runtimeApi,
  scriptingApi,
  type BrowserMessageSender,
  type BrowserTab,
  type ScriptingCssInjection,
} from '../src/shared/browser-api';
import {
  STORAGE_KEY,
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';
import { PALETTES } from '../src/shared/palette';
import { exportSettingsJson, resetSettingsCache } from '../src/shared/storage';
import type {
  AccentId,
  CompiledStyleBundle,
  ExtensionSettings,
  PageDiagnostics,
  SiteAdapterMetadata,
} from '../src/shared/types';

interface MockChromeEnv {
  store: Record<string, unknown>;
  tabs: BrowserTab[];
  tabMessages: Array<{ tabId: number; message: unknown }>;
  insertedCss: ScriptingCssInjection[];
  removedCss: ScriptingCssInjection[];
  badgeCalls: {
    text: Array<{ text: string; tabId?: number }>;
    bg: Array<{ color: string | [number, number, number, number]; tabId?: number }>;
    fg: Array<{ color: string | [number, number, number, number]; tabId?: number }>;
    title: Array<{ title: string; tabId?: number }>;
  };
  tabMessageResponder: (tabId: number, message: unknown) => unknown;
  cleanup(): void;
}

const OWN_EXT_SENDER: BrowserMessageSender = {
  id: 'catppuccin-test-id',
  url: 'chrome-extension://catppuccin-test-id/ui/popup/popup.html',
};

function installMockChromeEnv(initialTabs: BrowserTab[] = []): MockChromeEnv {
  const store: Record<string, unknown> = {};
  const tabs: BrowserTab[] = [...initialTabs];
  const tabMessages: Array<{ tabId: number; message: unknown }> = [];
  const insertedCss: ScriptingCssInjection[] = [];
  const removedCss: ScriptingCssInjection[] = [];
  const badgeCalls: MockChromeEnv['badgeCalls'] = {
    text: [],
    bg: [],
    fg: [],
    title: [],
  };

  let tabMessageResponder: (tabId: number, message: unknown) => unknown = () => ({
    ok: true,
    diagnostics: null,
  });

  const prevChrome = (globalThis as Record<string, unknown>).chrome;
  const prevBrowser = (globalThis as Record<string, unknown>).browser;
  delete (globalThis as Record<string, unknown>).browser;

  (globalThis as Record<string, unknown>).chrome = {
    runtime: {
      id: 'catppuccin-test-id',
      lastError: undefined,
      getURL: (p: string) => `chrome-extension://catppuccin-test-id/${p}`,
    },
    storage: {
      local: {
        get(
          keys: string | string[] | Record<string, unknown> | null,
          cb?: (items: Record<string, unknown>) => void,
        ) {
          const out: Record<string, unknown> = {};
          if (keys === null || keys === undefined) {
            Object.assign(out, store);
          } else if (typeof keys === 'string') {
            if (keys in store) out[keys] = store[keys];
          } else if (Array.isArray(keys)) {
            for (const k of keys) {
              if (k in store) out[k] = store[k];
            }
          } else {
            for (const [k, def] of Object.entries(keys)) {
              out[k] = k in store ? store[k] : def;
            }
          }
          if (cb) {
            cb(out);
            return undefined;
          }
          return Promise.resolve(out);
        },
        set(items: Record<string, unknown>, cb?: () => void) {
          Object.assign(store, items);
          if (cb) {
            cb();
            return undefined;
          }
          return Promise.resolve();
        },
        remove(keys: string | string[], cb?: () => void) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
          if (cb) {
            cb();
            return undefined;
          }
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    tabs: {
      query(
        info: { active?: boolean; currentWindow?: boolean },
        cb?: (res: BrowserTab[]) => void,
      ) {
        const filtered = tabs.filter((t) => {
          if (info.active !== undefined && Boolean(t.active) !== info.active) {
            return false;
          }
          return true;
        });
        if (cb) {
          cb(filtered);
          return undefined;
        }
        return Promise.resolve(filtered);
      },
      get(tabId: number, cb?: (tab: BrowserTab) => void) {
        const found = tabs.find((t) => t.id === tabId);
        if (!found) {
          throw new Error(`No tab with id ${tabId}`);
        }
        if (cb) {
          cb(found);
          return undefined;
        }
        return Promise.resolve(found);
      },
      sendMessage(
        tabId: number,
        message: unknown,
        cb?: (res: unknown) => void,
      ) {
        tabMessages.push({ tabId, message });
        const response = tabMessageResponder(tabId, message);
        if (cb) {
          cb(response);
          return undefined;
        }
        return Promise.resolve(response);
      },
    },
    scripting: {
      insertCSS(injection: ScriptingCssInjection, cb?: () => void) {
        insertedCss.push(injection);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      removeCSS(injection: ScriptingCssInjection, cb?: () => void) {
        removedCss.push(injection);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
    },
    action: {
      setBadgeText(details: { text: string; tabId?: number }, cb?: () => void) {
        badgeCalls.text.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      setBadgeBackgroundColor(
        details: { color: string | [number, number, number, number]; tabId?: number },
        cb?: () => void,
      ) {
        badgeCalls.bg.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      setBadgeTextColor(
        details: { color: string | [number, number, number, number]; tabId?: number },
        cb?: () => void,
      ) {
        badgeCalls.fg.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      setTitle(details: { title: string; tabId?: number }, cb?: () => void) {
        badgeCalls.title.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
    },
  };

  const env: MockChromeEnv = {
    store,
    tabs,
    tabMessages,
    insertedCss,
    removedCss,
    badgeCalls,
    get tabMessageResponder() {
      return tabMessageResponder;
    },
    set tabMessageResponder(fn) {
      tabMessageResponder = fn;
    },
    cleanup() {
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = prevChrome;
      }
      if (prevBrowser !== undefined) {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    },
  };

  return env;
}

describe('computeTabTitle', () => {
  it('returns inactive tooltip title on non-themeable browser pages', () => {
    const settings = createDefaultSettings();
    const title = computeTabTitle(settings, 'chrome://extensions');
    expect(title).toContain('Inactive');

    const emptyUrl = computeTabTitle(settings, undefined);
    expect(emptyUrl).toContain('Inactive');
  });

  it('reports disabled tooltip title when globally disabled or disabled on site', () => {
    const globalOff: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: false,
    };
    const globalTitle = computeTabTitle(globalOff, 'https://github.com/catppuccin');
    expect(globalTitle).toContain('Disabled globally');

    const siteOff: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
      },
    };
    const siteTitle = computeTabTitle(siteOff, 'https://gist.github.com/test');
    expect(siteTitle).toContain('Disabled on gist.github.com');
  });

  it('formats dynamic tooltip titles across all 4 flavors, page diagnostics, and neutral Auto (System) mode', () => {
    for (const flavor of ['latte', 'frappe', 'macchiato', 'mocha'] as const) {
      const settings: ExtensionSettings = {
        ...createDefaultSettings(),
        flavor,
        accent: 'blue',
      };
      const title = computeTabTitle(settings, 'https://github.com');
      const palette = PALETTES[flavor];
      expect(title).toContain(palette.name);
      expect(title).toContain('github.com');
    }

    // Neutral Auto (System) title when autoSystemTheme is active and no page diagnostics arrived yet (Round 9 P2 #5)
    const autoTitle = computeTabTitle(
      {
        ...createDefaultSettings(),
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'mocha',
        accent: 'blue',
      },
      'https://github.com',
    );
    expect(autoTitle).toContain('Auto (System)');
    expect(autoTitle).not.toContain('Mocha');
    expect(autoTitle).not.toContain('Latte');

    const diagnostics: PageDiagnostics = {
      hostname: 'github.com',
      enabled: true,
      activeEngine: 'curated',
      adapterId: 'github',
      adapterName: 'GitHub',
      flavor: 'latte',
      accent: 'mauve',
      injectionMs: 1.2,
      styleBytes: 4200,
      adaptiveNodesStyled: 0,
    };
    const withDiag = computeTabTitle(
      { ...createDefaultSettings(), autoSystemTheme: true },
      'https://github.com',
      diagnostics,
    );
    expect(withDiag).toContain('Latte');
    expect(withDiag).toContain('GitHub');

    const adaptiveDiag: PageDiagnostics = {
      ...diagnostics,
      activeEngine: 'adaptive',
      adapterId: null,
      adapterName: null,
    };
    const withAdaptive = computeTabTitle(
      createDefaultSettings(),
      'https://example.com',
      adaptiveDiag,
    );
    expect(withAdaptive).toContain('Adaptive');
  });
});

describe('background runtime message routing', () => {
  let env: MockChromeEnv;

  beforeEach(() => {
    resetSettingsCache();
    clearFallbackCssCache();
    clearStyleBundleCache();
    clearTabTitleCache();
    setStyleBundleLoader(null);
    registerBackgroundAdapters(ADAPTER_METADATA);
    env = installMockChromeEnv([
      { id: 1, url: 'https://github.com/catppuccin', active: true },
      { id: 2, url: 'https://gist.github.com/demo', active: false },
      { id: 3, url: 'https://example.com/', active: false },
      { id: 4, url: 'chrome://extensions', active: false },
    ]);
  });

  afterEach(() => {
    resetSettingsCache();
    clearFallbackCssCache();
    clearStyleBundleCache();
    clearTabTitleCache();
    setStyleBundleLoader(null);
    registerBackgroundAdapters(ADAPTER_METADATA);
    env.cleanup();
  });

  it('handles GET_SETTINGS and UPDATE_SETTINGS without redundant REAPPLY_THEME IPC or setBadgeText calls', async () => {
    const getRes = await handleRuntimeMessage({ type: 'GET_SETTINGS' }, {});
    expect(getRes.ok).toBe(true);
    if (getRes.ok && 'settings' in getRes) {
      expect(getRes.settings.flavor).toBe('mocha');
    }

    const updRes = await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'frappe', accent: 'teal' } },
      OWN_EXT_SENDER,
    );
    expect(updRes.ok).toBe(true);
    if (updRes.ok && 'settings' in updRes) {
      expect(updRes.settings.flavor).toBe('frappe');
      expect(updRes.settings.accent).toBe('teal');
    }

    // Tabs receive new settings directly via chrome.storage.onChanged — ZERO duplicate REAPPLY_THEME IPC
    expect(env.tabMessages).toHaveLength(0);
    // Badge text is cleared globally on install/startup — ZERO per-tab setBadgeText IPC
    expect(env.badgeCalls.text).toHaveLength(0);
    // Titles updated once per tab (ids 1..4)
    expect(env.badgeCalls.title.map((c) => c.tabId).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      1, 2, 3, 4,
    ]);

    // Repeating an identical update must deduplicate unchanged tab titles (0 additional setTitle calls)
    const titlesBefore = env.badgeCalls.title.length;
    await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'frappe', accent: 'teal' } },
      OWN_EXT_SENDER,
    );
    expect(env.badgeCalls.title.length).toBe(titlesBefore);
  });

  it('handles TOGGLE_SITE by hostname and active tab, updating titles only for matching domain & subdomains', async () => {
    const res = await handleRuntimeMessage(
      { type: 'TOGGLE_SITE', hostname: 'github.com' },
      OWN_EXT_SENDER,
    );
    expect(res.ok).toBe(true);
    if (res.ok && 'enabled' in res && 'hostname' in res) {
      expect(res.hostname).toBe('github.com');
      expect(res.enabled).toBe(false);
    }

    // Tabs react via chrome.storage.onChanged (no duplicate REAPPLY_THEME IPC)
    expect(env.tabMessages).toHaveLength(0);
    // Only github.com (tab 1) and gist.github.com (tab 2) have tooltip titles updated, not example.com (tab 3)
    const updatedTitleTabIds = env.badgeCalls.title
      .map((c) => c.tabId)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(updatedTitleTabIds).toEqual([1, 2]);

    // Toggling non-themeable tab returns an error cleanly
    const errRes = await handleRuntimeMessage({ type: 'TOGGLE_SITE', tabId: 4 }, OWN_EXT_SENDER);
    expect(errRes.ok).toBe(false);
  });

  it('enriches PageDiagnostics with adapter metadata (adapterName, adapterUpstreamRef, adapterCaveat, matchedStyleNames)', () => {
    const raw: PageDiagnostics = {
      hostname: 'www.youtube.com',
      enabled: true,
      activeEngine: 'curated',
      adapterId: 'youtube',
      adapterName: null,
      matchedStyleIds: ['youtube'],
      flavor: 'mocha',
      accent: 'mauve',
      injectionMs: 1.5,
      styleBytes: 120_000,
      adaptiveNodesStyled: 0,
    };
    const enriched = enrichPageDiagnostics(raw);
    expect(enriched?.adapterName).toBe('YouTube');
    expect(enriched?.adapterUpstreamRef).toBe('PR #2341 + 2026 v2_0 Fix');
    expect(enriched?.matchedStyleNames).toEqual(['YouTube']);
  });

  it('handles EXPORT_SETTINGS and IMPORT_SETTINGS (both valid and invalid JSON)', async () => {
    const expRes = await handleRuntimeMessage({ type: 'EXPORT_SETTINGS' }, OWN_EXT_SENDER);
    expect(expRes.ok).toBe(true);
    if (!expRes.ok || !('json' in expRes)) {
      throw new Error('Expected export response');
    }

    const customSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'latte',
      accent: 'sapphire',
      oledCrust: false,
    };
    const importPayload = exportSettingsJson(customSettings);

    const impOk = await handleRuntimeMessage(
      { type: 'IMPORT_SETTINGS', json: importPayload },
      OWN_EXT_SENDER,
    );
    expect(impOk.ok).toBe(true);
    if (impOk.ok && 'settings' in impOk) {
      expect(impOk.settings.flavor).toBe('latte');
      expect(impOk.settings.accent).toBe('sapphire');
    }

    // Invalid JSON must fail cleanly and NOT overwrite stored settings
    const impBad = await handleRuntimeMessage(
      { type: 'IMPORT_SETTINGS', json: '{corrupted' },
      OWN_EXT_SENDER,
    );
    expect(impBad.ok).toBe(false);

    const afterBad = await handleRuntimeMessage({ type: 'GET_SETTINGS' }, {});
    expect(afterBad.ok).toBe(true);
    if (afterBad.ok && 'settings' in afterBad) {
      expect(afterBad.settings.flavor).toBe('latte');
    }
  });

  it('handles GET_ADAPTERS via default 130-entry ADAPTER_METADATA wiring (129 primary sites + 1 overlay) with zero web tabs', async () => {
    // Even with zero open tabs, background returns all 130 catalog entries (129 primary + seventv-twitch overlay)
    env.tabs.length = 0;
    expect(PRIMARY_SITE_COUNT).toBe(129);
    const builtInRes = await handleRuntimeMessage({ type: 'GET_ADAPTERS' }, OWN_EXT_SENDER);
    expect(builtInRes.ok).toBe(true);
    if (builtInRes.ok && 'adapters' in builtInRes) {
      expect(builtInRes.adapters).toHaveLength(130);
      const ids = builtInRes.adapters.map((a) => a.id);
      expect(ids).toContain('github');
      expect(ids).toContain('youtube');
      expect(ids).toContain('twitch');
      expect(ids).toContain('seventv-twitch');
      expect(ids).toContain('discord');
      expect(ids).toContain('gitlab');
    }

    const sampleAdapters: SiteAdapterMetadata[] = [
      {
        id: 'github',
        name: 'GitHub',
        category: 'code',
        hosts: ['github.com', 'gist.github.com'],
        description: 'Primer token theme for GitHub',
        supportsLight: true,
      },
    ];
    registerBackgroundAdapters(sampleAdapters);

    const res = await handleRuntimeMessage({ type: 'GET_ADAPTERS' }, OWN_EXT_SENDER);
    expect(res.ok).toBe(true);
    if (res.ok && 'adapters' in res) {
      expect(res.adapters).toEqual(sampleAdapters);
    }
  });

  it('handles GET_STYLE_CSS with LRU caching, multi-style concatenation (twitch + seventv-twitch), and missing-style resilience', async () => {
    const makeMockBundle = (
      id: string,
      domain: string,
      mochaBase: string,
      latteBase: string,
    ): CompiledStyleBundle => ({
      version: 1,
      id,
      flavorGroup: { latte: 0, frappe: 0, macchiato: 0, mocha: 0 },
      groups: [
        {
          sections: [
            {
              rules: [{ type: 'domain', value: domain }],
              template: `.${id}{background:\x000\x00;color:\x001\x00}`,
            },
          ],
          flavorSlotCount: 1,
          flavorSlots: {
            latte: [latteBase],
            frappe: ['#303446'],
            macchiato: ['#24273a'],
            mocha: [mochaBase],
          },
          accentSlots: {
            latte: { mauve: ['#8839ef'], blue: ['#1e66f5'] } as unknown as Record<AccentId, readonly string[]>,
            frappe: { mauve: ['#ca9ee6'], blue: ['#8caaee'] } as unknown as Record<AccentId, readonly string[]>,
            macchiato: { mauve: ['#c6a0f6'], blue: ['#8aadf4'] } as unknown as Record<AccentId, readonly string[]>,
            mocha: { mauve: ['#cba6f7'], blue: ['#89b4fa'] } as unknown as Record<AccentId, readonly string[]>,
          },
        },
      ],
    });

    const bundles: Record<string, CompiledStyleBundle> = {
      twitch: makeMockBundle('twitch', 'twitch.tv', '#1e1e2e', '#eff1f5'),
      'seventv-twitch': makeMockBundle('seventv-twitch', 'twitch.tv', '#181825', '#e6e9ef'),
    };
    const loader = vi.fn(async (id: string) => bundles[id] ?? null);
    setStyleBundleLoader(loader);

    // 1. Multi-style concatenation (`twitch` + `seventv-twitch`)
    const firstRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['twitch', 'seventv-twitch', 'twitch'], // duplicate should dedupe
        url: 'https://www.twitch.tv/shroud',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(firstRes.ok).toBe(true);
    if (firstRes.ok && 'css' in firstRes) {
      expect(firstRes.css).toBe(
        '.twitch{background:#1e1e2e;color:#cba6f7}\n.seventv-twitch{background:#181825;color:#cba6f7}',
      );
      expect(firstRes.bytes).toBe(new TextEncoder().encode(firstRes.css).byteLength);
      expect(firstRes.renderMs).toBeGreaterThanOrEqual(0);
    }
    expect(loader).toHaveBeenCalledTimes(2);

    // 2. LRU cache hit — second request with different flavor/accent must NOT re-invoke loader
    const secondRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['twitch', 'seventv-twitch'],
        url: 'https://www.twitch.tv/shroud',
        flavor: 'latte',
        accent: 'blue',
      },
      {},
    );
    expect(secondRes.ok).toBe(true);
    if (secondRes.ok && 'css' in secondRes) {
      expect(secondRes.css).toBe(
        '.twitch{background:#eff1f5;color:#1e66f5}\n.seventv-twitch{background:#e6e9ef;color:#1e66f5}',
      );
    }
    expect(loader).toHaveBeenCalledTimes(2);

    // 2.5. Cross-URL Rendered-CSS LRU cache hit on identical section match (e.g. different path on same domain)
    const cachedSameRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['twitch', 'seventv-twitch'],
        url: 'https://www.twitch.tv/another-channel',
        flavor: 'latte',
        accent: 'blue',
      },
      {},
    );
    expect(cachedSameRes.ok).toBe(true);
    if (cachedSameRes.ok && 'css' in cachedSameRes) {
      expect(cachedSameRes.css).toBe(
        '.twitch{background:#eff1f5;color:#1e66f5}\n.seventv-twitch{background:#e6e9ef;color:#1e66f5}',
      );
      expect(cachedSameRes.renderMs).toBeGreaterThanOrEqual(0);
      expect(cachedSameRes.renderMs).toBeLessThan(25);
    }
    expect(loader).toHaveBeenCalledTimes(2);
    expect(backgroundState.renderedCssCache.size).toBeGreaterThan(0);

    // 3. Valid unknown style ID degrades cleanly; malformed/traversal IDs fail closed under unified isExtMessage() validation
    const missingRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['nonexistent-style'],
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(missingRes).toMatchObject({ ok: true, css: '', bytes: 0 });

    const mixedTraversalRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['nonexistent-style', '../evil-path'],
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(mixedTraversalRes).toEqual({ ok: false, error: 'Invalid GET_STYLE_CSS payload.' });

    // Direct handleGetStyleCss() retains defense-in-depth filtering of unsafe IDs
    const directRes = await handleGetStyleCss(backgroundState, {
      styleIds: ['nonexistent-style', '../evil-path'],
      url: 'https://example.com/',
      flavor: 'mocha',
      accent: 'mauve',
    });
    expect(directRes).toMatchObject({ ok: true, css: '', bytes: 0 });
  });

  it('loads all 21 dotted style IDs cleanly via GET_STYLE_CSS while strictly rejecting traversal/malformed IDs before loader', async () => {
    const dottedIds = [
      'alacritty.org',
      'chess.com',
      'crates.io',
      'dev.to',
      'docs.deno.com',
      'docs.rs',
      'ghostty.org',
      'gleam.run',
      'go.dev',
      'ichi.moe',
      'keybr.com',
      'lobste.rs',
      'neovim.io',
      'paste.rs',
      'pronouns.cc',
      'pronouns.page',
      'react.dev',
      'rentry.co',
      'status.cafe',
      'web.dev',
      'wiki.nixos.org',
    ];

    const stylesDir = path.join(process.cwd(), 'generated', 'styles');
    const loader = vi.fn(async (id: string) => {
      const file = path.join(stylesDir, `${id}.json`);
      return fs.existsSync(file)
        ? (JSON.parse(fs.readFileSync(file, 'utf8')) as CompiledStyleBundle)
        : null;
    });
    setStyleBundleLoader(loader);

    for (const id of dottedIds) {
      const res = await handleRuntimeMessage(
        {
          type: 'GET_STYLE_CSS',
          styleIds: [id],
          url: `https://${id}/`,
          flavor: 'mocha',
          accent: 'mauve',
        },
        {},
      );
      expect(res.ok, `${id} ok`).toBe(true);
      if (res.ok && 'css' in res) {
        expect(res.css.length, `${id} rendered CSS non-empty`).toBeGreaterThan(50);
      }
    }
    expect(loader).toHaveBeenCalledTimes(dottedIds.length);

    // Path traversal / consecutive-dot / malformed IDs MUST fail closed under unified isExtMessage() BEFORE loader
    loader.mockClear();
    const badIds = [
      '../secret',
      'a..b',
      '.hidden',
      'trailing.',
      'a/b',
      'foo--bar',
      'a.-b',
      'a'.repeat(85),
    ];
    const badRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: badIds,
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(badRes).toEqual({ ok: false, error: 'Invalid GET_STYLE_CSS payload.' });
    expect(loader).not.toHaveBeenCalled();

    // Direct handleGetStyleCss() also filters unsafe IDs defense-in-depth without invoking loader
    const directBadRes = await handleGetStyleCss(backgroundState, {
      styleIds: badIds,
      url: 'https://example.com/',
      flavor: 'mocha',
      accent: 'mauve',
    });
    expect(directBadRes).toMatchObject({ ok: true, css: '', bytes: 0 });
    expect(loader).not.toHaveBeenCalled();
  });

  it('handles INSERT_CSS_FALLBACK and REMOVE_CSS_FALLBACK including MV3 SW wake previousCss fallback', async () => {
    const sender: BrowserMessageSender = { tab: { id: 1 }, frameId: 0 };

    // Missing sender tab rejected
    const noTabRes = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: 'body{color:red;}' },
      {},
    );
    expect(noTabRes.ok).toBe(false);

    // 1. Initial insert
    const css1 = ':root{--ctp-base:#1e1e2e;}';
    const ins1 = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: css1, origin: 'AUTHOR' },
      sender,
    );
    expect(ins1).toEqual({
      ok: true,
      bytes: new TextEncoder().encode(css1).byteLength,
      workerSessionId: expect.any(String),
    });
    expect(env.insertedCss).toHaveLength(1);
    expect(env.insertedCss[0]).toEqual({
      target: { tabId: 1, frameIds: [0] },
      css: css1,
      origin: 'AUTHOR',
    });
    expect(env.removedCss).toHaveLength(0);

    // 2. Hot-swap while SW is warm: automatically removes css1 before inserting css2
    const css2 = ':root{--ctp-base:#eff1f5;}';
    const ins2 = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: css2, origin: 'AUTHOR' },
      sender,
    );
    expect(ins2.ok).toBe(true);
    expect(env.removedCss).toHaveLength(1);
    expect(env.removedCss[0]?.css).toBe(css1);
    expect(env.insertedCss).toHaveLength(2);
    expect(env.insertedCss[1]?.css).toBe(css2);

    // 3. Simulate MV3 service worker sleep/restart by clearing in-memory cache
    clearFallbackCssCache();

    // Update after SW restart passes previousCss so old CSS is STILL cleanly removed
    const css3 = ':root{--ctp-base:#24273a;}';
    const ins3 = await handleRuntimeMessage(
      {
        type: 'INSERT_CSS_FALLBACK',
        css: css3,
        previousCss: css2,
        origin: 'AUTHOR',
      },
      sender,
    );
    expect(ins3.ok).toBe(true);
    expect(env.removedCss).toHaveLength(2);
    expect(env.removedCss[1]?.css).toBe(css2);
    expect(env.insertedCss[2]?.css).toBe(css3);

    // 4. Simulate SW sleep again, then REMOVE_CSS_FALLBACK with previousCss
    clearFallbackCssCache();
    const remWake = await handleRuntimeMessage(
      { type: 'REMOVE_CSS_FALLBACK', previousCss: css3, origin: 'AUTHOR' },
      sender,
    );
    expect(remWake).toEqual({ ok: true, removed: true });
    expect(env.removedCss).toHaveLength(3);
    expect(env.removedCss[2]?.css).toBe(css3);

    // 5. Removing again with neither tracked CSS nor previousCss is a clean no-op
    const remNoop = await handleRuntimeMessage(
      { type: 'REMOVE_CSS_FALLBACK' },
      sender,
    );
    expect(remNoop).toEqual({ ok: true, removed: false });
  });

  it('initializes default settings on install and migrates existing settings on update', async () => {
    const initialized = await ensureSettingsInitialized();
    expect(initialized).toEqual(createDefaultSettings());
    expect(env.store[STORAGE_KEY]).toEqual(createDefaultSettings());

    // Simulate legacy/partial stored settings
    env.store[STORAGE_KEY] = { flavor: 'frappe', version: 0 };
    resetSettingsCache();
    const migrated = await ensureSettingsInitialized();
    expect(migrated.flavor).toBe('frappe');
    expect(migrated.version).toBe(1);
  });

  it('enforces least-privilege sender authorization on all privileged messages and strict payload validation in isExtMessage()', async () => {
    // Configure extension runtime.getURL so origin check runs against a real extension URL
    const chromeObj = (globalThis as Record<string, unknown>).chrome as {
      runtime: Record<string, unknown>;
    };
    chromeObj.runtime.getURL = (p: string) => `chrome-extension://catppuccin-test-id/${p}`;

    const contentSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      tab: { id: 1, url: 'https://github.com/catppuccin' },
      url: 'https://github.com/catppuccin',
      frameId: 0,
    };
    const externalWebSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      url: 'https://evil.example/page.html',
    };
    const foreignExtSender: BrowserMessageSender = {
      id: 'other-extension-id',
      url: 'chrome-extension://other-extension-id/popup.html',
    };
    const wrongIdSender: BrowserMessageSender = {
      id: 'spoofed-foreign-id',
      url: 'chrome-extension://catppuccin-test-id/ui/popup/popup.html',
    };
    const missingUrlSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
    };
    const ownPopupSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      url: 'chrome-extension://catppuccin-test-id/ui/popup/popup.html',
    };
    const optionsTabSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      tab: {
        id: 5,
        url: 'chrome-extension://catppuccin-test-id/ui/options/options.html',
      },
      url: 'chrome-extension://catppuccin-test-id/ui/options/options.html',
    };

    const privilegedMessages = [
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
      { type: 'IMPORT_SETTINGS', json: '{}' },
      { type: 'EXPORT_SETTINGS' },
      { type: 'TOGGLE_SITE', hostname: 'github.com' },
      { type: 'GET_TAB_DIAGNOSTICS', tabId: 1 },
      { type: 'REAPPLY_THEME', tabId: 1 },
      { type: 'GET_ADAPTERS' },
    ] as const;

    for (const msg of privilegedMessages) {
      expect(isAuthorizedSender(msg.type, contentSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, externalWebSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, foreignExtSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, wrongIdSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, missingUrlSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, ownPopupSender)).toBe(true);
      expect(isAuthorizedSender(msg.type, optionsTabSender)).toBe(true);

      const resFromContent = await handleRuntimeMessage(msg, contentSender);
      expect(resFromContent).toEqual({ ok: false, error: 'Unauthorized sender' });

      const resFromForeign = await handleRuntimeMessage(msg, foreignExtSender);
      expect(resFromForeign).toEqual({ ok: false, error: 'Unauthorized sender' });

      const resFromMissingUrl = await handleRuntimeMessage(msg, missingUrlSender);
      expect(resFromMissingUrl).toEqual({ ok: false, error: 'Unauthorized sender' });
    }

    // Options page hosted in a real tab (open_in_tab: true) MUST succeed on privileged saves!
    const optionsSave = await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
      optionsTabSender,
    );
    expect(optionsSave.ok).toBe(true);

    // Content scripts ARE allowed read-only & own-frame messages
    expect(isAuthorizedSender('GET_SETTINGS', contentSender)).toBe(true);
    expect(isAuthorizedSender('GET_STYLE_CSS', contentSender)).toBe(true);
    expect(isAuthorizedSender('GET_FILE_ICONS_PACK', contentSender)).toBe(true);
    expect(isAuthorizedSender('INSERT_CSS_FALLBACK', contentSender)).toBe(true);
    expect(isAuthorizedSender('REMOVE_CSS_FALLBACK', contentSender)).toBe(true);

    const contentGetSettings = await handleRuntimeMessage({ type: 'GET_SETTINGS' }, contentSender);
    expect(contentGetSettings.ok).toBe(true);

    // Strict payload validation in isExtMessage()
    expect(isExtMessage(null)).toBe(false);
    expect(isExtMessage({ type: 'UNKNOWN_TYPE' })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: 'not-an-object' })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: [], replace: true })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' }, replace: 'yes' })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' }, replace: false })).toBe(true);
    expect(isExtMessage({ type: 'TOGGLE_SITE', tabId: -1 })).toBe(false);
    expect(isExtMessage({ type: 'TOGGLE_SITE', tabId: 1.5 })).toBe(false);
    expect(isExtMessage({ type: 'TOGGLE_SITE', hostname: 'github.com', enabled: false })).toBe(true);
    expect(isExtMessage({ type: 'IMPORT_SETTINGS', json: 123 })).toBe(false);
    expect(isExtMessage({ type: 'INSERT_CSS_FALLBACK', css: 'a{}', origin: 'INVALID' })).toBe(false);
    expect(isExtMessage({ type: 'INSERT_CSS_FALLBACK', css: 'a{}', origin: 'AUTHOR' })).toBe(true);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['github'],
        url: 'https://github.com/',
        flavor: 'invalid-flavor',
        accent: 'mauve',
      }),
    ).toBe(false);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['github'],
        url: 'https://github.com/',
        flavor: 'mocha',
        accent: 'not-an-accent',
      }),
    ).toBe(false);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['../secret'],
        url: 'https://github.com/',
        flavor: 'mocha',
        accent: 'mauve',
      }),
    ).toBe(false);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['chess.com'],
        url: 'https://chess.com/',
        flavor: 'mocha',
        accent: 'mauve',
      }),
    ).toBe(true);
  });

  it('wires initBackground() lifecycle listeners (onInstalled, onStartup, commands, tabs, storage.onChanged) cleanly', async () => {
    const prevInit = backgroundState.initialized;
    backgroundState.initialized = false;

    const listeners: {
      onInstalled?: (d: { reason: string }) => void;
      onStartup?: () => void;
      onCommand?: (cmd: string, tab?: BrowserTab) => void;
      onActivated?: (info: { tabId: number; windowId: number }) => void;
      onUpdated?: (tabId: number, info: { status?: string; url?: string }, tab: BrowserTab) => void;
      onRemoved?: (tabId: number) => void;
      onChanged?: (changes: Record<string, { newValue?: unknown }>, area: string) => void;
      onPermissionsAdded?: (perms: { origins?: string[]; permissions?: string[] }) => void;
    } = {};

    const setAccessLevelSpy = vi.fn(async (_opts: { accessLevel: string }) => {});
    const registerScriptsSpy = vi.fn(async () => {});
    const unregisterScriptsSpy = vi.fn(async () => {});
    const executeScriptSpy = vi.fn(async () => []);
    const chromeObj = (globalThis as Record<string, unknown>).chrome as Record<string, Record<string, unknown>>;

    chromeObj.runtime = {
      ...chromeObj.runtime,
      onInstalled: { addListener: (fn: (d: { reason: string }) => void) => { listeners.onInstalled = fn; }, removeListener: () => {} },
      onStartup: { addListener: (fn: () => void) => { listeners.onStartup = fn; }, removeListener: () => {} },
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    };
    chromeObj.permissions = {
      onAdded: {
        addListener: (fn: (perms: { origins?: string[]; permissions?: string[] }) => void) => {
          listeners.onPermissionsAdded = fn;
        },
        removeListener: () => {},
      },
    };
    chromeObj.storage = {
      ...chromeObj.storage,
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
        setAccessLevel: setAccessLevelSpy,
      },
      onChanged: {
        addListener: (fn: (c: Record<string, { newValue?: unknown }>, area: string) => void) => {
          listeners.onChanged = fn;
        },
        removeListener: () => {},
      },
    };
    chromeObj.commands = {
      onCommand: { addListener: (fn: (cmd: string, tab?: BrowserTab) => void) => { listeners.onCommand = fn; }, removeListener: () => {} },
    };
    chromeObj.tabs = {
      ...chromeObj.tabs,
      onActivated: { addListener: (fn: (info: { tabId: number; windowId: number }) => void) => { listeners.onActivated = fn; }, removeListener: () => {} },
      onUpdated: { addListener: (fn: (tabId: number, info: { status?: string; url?: string }, tab: BrowserTab) => void) => { listeners.onUpdated = fn; }, removeListener: () => {} },
      onRemoved: { addListener: (fn: (tabId: number) => void) => { listeners.onRemoved = fn; }, removeListener: () => {} },
    };
    chromeObj.scripting = {
      ...chromeObj.scripting,
      getRegisteredContentScripts: async () => [],
      registerContentScripts: registerScriptsSpy,
      unregisterContentScripts: unregisterScriptsSpy,
      executeScript: executeScriptSpy,
    };

    try {
      initBackground();
      // storage.session MUST stay TRUSTED_CONTEXTS only — setAccessLevel('TRUSTED_AND_UNTRUSTED_CONTEXTS') must NEVER be called!
      expect(setAccessLevelSpy).not.toHaveBeenCalled();

      // onInstalled initializes defaults + syncs prepaint/file-icons + injects open tabs
      listeners.onInstalled?.({ reason: 'install' });
      await vi.waitFor(
        () => {
          expect(env.store[STORAGE_KEY]).toBeDefined();
          expect(registerScriptsSpy).toHaveBeenCalled();
          expect(executeScriptSpy).toHaveBeenCalled();
        },
        { timeout: 2000, interval: 5 },
      );

      // Firefox MV3 permissions.onAdded syncs dynamic scripts & activates already-open themeable tabs
      const execBeforePerm = executeScriptSpy.mock.calls.length;
      listeners.onPermissionsAdded?.({ origins: ['https://*/*'] });
      await vi.waitFor(
        () => {
          expect(executeScriptSpy.mock.calls.length).toBeGreaterThan(execBeforePerm);
        },
        { timeout: 2000, interval: 5 },
      );

      // onStartup re-syncs prepaint & file-icons
      const regBeforeStartup = registerScriptsSpy.mock.calls.length;
      listeners.onStartup?.();
      await vi.waitFor(
        () => {
          expect(registerScriptsSpy.mock.calls.length).toBeGreaterThan(regBeforeStartup);
        },
        { timeout: 2000, interval: 5 },
      );

      // commands.onCommand('toggle-site') disables github.com on tab 1
      listeners.onCommand?.('toggle-site', env.tabs[0]);
      await vi.waitFor(
        () => {
          const afterToggle = env.store[STORAGE_KEY] as ExtensionSettings;
          expect(afterToggle.siteRules['github.com']?.enabled).toBe(false);
        },
        { timeout: 2000, interval: 5 },
      );

      // REAPPLY_THEME falls back to scripting.executeScript(['content.js']) when tab has no listener yet
      const execBeforeReapply = executeScriptSpy.mock.calls.length;
      env.tabMessageResponder = () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      };
      await handleRuntimeMessage({ type: 'REAPPLY_THEME', tabId: 1 }, OWN_EXT_SENDER);
      expect(executeScriptSpy.mock.calls.length).toBeGreaterThan(execBeforeReapply);

      // tabs.onActivated / onUpdated / onRemoved run cleanly without throwing
      listeners.onActivated?.({ tabId: 1, windowId: 1 });
      listeners.onUpdated?.(1, { url: 'https://github.com/pulls' }, env.tabs[0]!);
      listeners.onRemoved?.(1);
      await backgroundState.sideEffectsQueue.enqueue(async () => {});
    } finally {
      backgroundState.initialized = prevInit;
    }
  });

  it('enforces origin-isolated GET_WARM_CACHE/SET_WARM_CACHE, serialized 12-entry LRU, and 2 MiB CSP cap', async () => {
    const sessionStore = new Map<string, unknown>();
    const chromeObj = (globalThis as Record<string, unknown>).chrome as Record<string, Record<string, unknown>>;
    chromeObj.storage = {
      ...chromeObj.storage,
      session: {
        get(keys?: string | string[] | null) {
          const out: Record<string, unknown> = {};
          if (!keys) {
            for (const [k, v] of sessionStore) out[k] = v;
          } else {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              if (sessionStore.has(k)) out[k] = sessionStore.get(k);
            }
          }
          return Promise.resolve(out);
        },
        set(items: Record<string, unknown>) {
          for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          return Promise.resolve();
        },
        remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) sessionStore.delete(k);
          return Promise.resolve();
        },
      },
    };
    backgroundState.warmCacheMemory.clear();

    const makePayload = (hostname: string, css: string) => ({
      v: 2 as const,
      extVersion: '1.2.0',
      hostname,
      enabled: true,
      flavor: 'mocha' as const,
      accent: 'mauve' as const,
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'curated' as const,
      styleIds: ['github'],
      urlBucket: 'default',
      customCssHash: '',
      css,
      savedAt: Date.now(),
    });

    const senderA: BrowserMessageSender = {
      tab: { id: 1, url: 'https://site-a.example/page' },
      url: 'https://site-a.example/page',
    };
    const senderB: BrowserMessageSender = {
      tab: { id: 2, url: 'https://bank.example/account' },
      url: 'https://bank.example/account',
    };

    // Spoofed entry.hostname ('bank.example') from site-a.example MUST be rejected fail-closed!
    const spoofedRes = await handleRuntimeMessage(
      {
        type: 'SET_WARM_CACHE',
        urlBucket: 'default',
        entry: makePayload('bank.example', '@import "https://evil.test/x.css"; .ok{color:#cdd6f4}'),
      },
      senderA,
    );
    expect(spoofedRes).toEqual({ ok: false, error: 'Invalid warm cache payload.' });

    const setRes = await handleRuntimeMessage(
      {
        type: 'SET_WARM_CACHE',
        urlBucket: 'default',
        entry: makePayload('site-a.example', '@import "https://evil.test/x.css"; .ok{color:#cdd6f4}'),
      },
      senderA,
    );
    expect(setRes).toEqual({ ok: true, stored: true });

    const getFromB = await handleRuntimeMessage(
      { type: 'GET_WARM_CACHE', urlBucket: 'default', expectedExtVersion: '1.2.0' },
      senderB,
    );
    expect(getFromB).toEqual({ ok: true, entry: null });

    const getFromA = await handleRuntimeMessage(
      { type: 'GET_WARM_CACHE', urlBucket: 'default', expectedExtVersion: '1.2.0' },
      senderA,
    );
    expect(getFromA.ok).toBe(true);
    if (getFromA.ok && 'entry' in getFromA) {
      expect(getFromA.entry?.css).toContain('.ok{color:#cdd6f4}');
      expect(getFromA.entry?.css).not.toContain('evil.test');
    }

    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        handleRuntimeMessage(
          {
            type: 'SET_WARM_CACHE',
            urlBucket: 'default',
            entry: makePayload(`concurrent-${i}.example`, `.c${i}{}`),
          },
          { tab: { id: 10 + i, url: `https://concurrent-${i}.example/` }, url: `https://concurrent-${i}.example/` },
        ),
      ),
    );
    const lruIndex = sessionStore.get('ctp_warm_v2:__index') as string[];
    expect(lruIndex).toHaveLength(12);

    const hugeFallback = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: 'a'.repeat(2 * 1024 * 1024 + 64), origin: 'AUTHOR' },
      senderA,
    );
    expect(hugeFallback.ok).toBe(false);
  });

  it('enforces strict receiver this-binding across browser-api.ts wrappers (zero Illegal invocation)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const strictRuntime = {
      id: 'strict-this-id',
      getURL(p: string) {
        if (this !== strictRuntime) throw new TypeError('Illegal invocation');
        return `chrome-extension://strict-this-id/${p}`;
      },
      getManifest() {
        if (this !== strictRuntime) throw new TypeError('Illegal invocation');
        return { version: '1.2.0' };
      },
      openOptionsPage() {
        if (this !== strictRuntime) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
    };
    const strictSession = {
      get() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve({ ok: 1 });
      },
      set() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
      remove() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
      setAccessLevel() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
    };
    const strictPerms = {
      contains() {
        if (this !== strictPerms) throw new TypeError('Illegal invocation');
        return Promise.resolve(true);
      },
      request() {
        if (this !== strictPerms) throw new TypeError('Illegal invocation');
        return Promise.resolve(true);
      },
    };
    const strictCommands = {
      getAll() {
        if (this !== strictCommands) throw new TypeError('Illegal invocation');
        return Promise.resolve([{ name: 'toggle-site', shortcut: '⌥⇧C' }]);
      },
    };
    let executeScriptCalled = false;
    const strictScripting = {
      executeScript() {
        if (this !== strictScripting) throw new TypeError('Illegal invocation');
        executeScriptCalled = true;
        return Promise.resolve([]);
      },
    };
    (globalThis as Record<string, unknown>).chrome = {
      runtime: strictRuntime,
      storage: { session: strictSession },
      permissions: strictPerms,
      commands: strictCommands,
      scripting: strictScripting,
    };

    try {
      expect(runtimeApi.getURL('a')).toBe('chrome-extension://strict-this-id/a');
      expect(runtimeApi.getManifest().version).toBe('1.2.0');
      await runtimeApi.openOptionsPage();
      const sClient = getStorageSession();
      expect(sClient).not.toBeNull();
      expect(await sClient!.get('ok')).toEqual({ ok: 1 });
      await sClient!.set({ a: 1 });
      await sClient!.remove('a');
      await sClient!.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      expect(await hasHostPermissions()).toBe(true);
      expect(await requestHostPermissions()).toBe(true);
      expect(await getCommandShortcut('toggle-site')).toBe('⌥⇧C');
      await expect(
        scriptingApi.executeScript({ target: { tabId: 1 }, files: ['content.js'] }),
      ).resolves.toBeUndefined();
      expect(executeScriptCalled).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('prevents concurrent GET_WARM_CACHE suspended on session.get from resurrecting stale purged CSS in warmCacheMemory', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const bgState = createBackgroundState();
    const staleOrigin = 'https://race.example';
    const staleKey = `${WARM_CACHE_PREFIX}${staleOrigin}:default`;
    const staleEntry = {
      v: 2 as const,
      extVersion: '1.2.0',
      hostname: 'race.example',
      enabled: true,
      flavor: 'mocha' as const,
      accent: 'mauve' as const,
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'curated' as const,
      styleIds: ['github'],
      urlBucket: 'default',
      customCssHash: '',
      css: '.stale-mocha{background:#1e1e2e}',
      savedAt: Date.now(),
    };
    const sessionStore = new Map<string, unknown>([
      [staleKey, { entry: staleEntry }],
    ]);

    let releaseStalledRead!: (val: Record<string, unknown>) => void;
    let firstReadPaused = false;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'warm-race-ext' },
      storage: {
        session: {
          get: (keys?: string | string[] | null) => {
            if (!firstReadPaused && keys === staleKey) {
              firstReadPaused = true;
              return new Promise<Record<string, unknown>>((resolve) => {
                releaseStalledRead = resolve;
              });
            }
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return Promise.resolve(out);
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              sessionStore.delete(k);
            }
          },
        },
      },
    };

    try {
      const sender: BrowserMessageSender = {
        id: 'warm-race-ext',
        url: `${staleOrigin}/page`,
        tab: { id: 1, url: `${staleOrigin}/page` },
      };

      // 1. Start GET_WARM_CACHE -> pauses inside session.get(staleKey) before purge
      const pendingRead = handleGetWarmCache(bgState, { urlBucket: 'default' }, sender);
      expect(firstReadPaused).toBe(true);

      // 2. While GET_WARM_CACHE is suspended, purgeAllWarmCacheInState() runs to completion
      await purgeAllWarmCacheInState(bgState);
      expect(sessionStore.has(staleKey)).toBe(false);

      // 3. Now resolve the stale pre-purge session.get snapshot
      releaseStalledRead({ [staleKey]: { entry: staleEntry } });
      const res = await pendingRead;

      // Epoch guard MUST discard the stale snapshot and NEVER resurrect it into warmCacheMemory!
      expect(res).toEqual({ ok: true, entry: null });
      expect(bgState.warmCacheMemory.size).toBe(0);
      expect(bgState.warmCacheMemory.has(staleKey)).toBe(false);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('rejects mismatched-flavor and stale in-flight SET_WARM_CACHE writes', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const activeSettings = createDefaultSettings(); // flavor: 'mocha', accent: 'mauve'
    const localStore: Record<string, unknown> = { [STORAGE_KEY]: activeSettings };
    const sessionStore = new Map<string, unknown>();

    let pauseNextLocalGet = false;
    let releaseLocalGet!: (val: Record<string, unknown>) => void;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'warm-r5-ext' },
      storage: {
        local: {
          get: () => {
            if (pauseNextLocalGet) {
              pauseNextLocalGet = false;
              return new Promise<Record<string, unknown>>((resolve) => {
                releaseLocalGet = resolve;
              });
            }
            return Promise.resolve({ ...localStore });
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
          remove: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    };

    try {
      const bg1 = createBackgroundState();
      const sender: BrowserMessageSender = {
        id: 'warm-r5-ext',
        url: 'https://r5.example/page',
        tab: { id: 1, url: 'https://r5.example/page' },
      };

      // Mismatched flavor (latte entry while active settings are mocha) -> discarded (stored: false)
      const mismatchedRes = await handleSetWarmCache(
        bg1,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'r5.example',
            enabled: true,
            flavor: 'latte',
            accent: 'blue',
            oledCrust: false,
            isDark: false,
            baseBg: '#eff1f5',
            engine: 'adaptive',
            styleIds: [],
            urlBucket: 'default',
            customCssHash: '',
            css: '.wrong-flavor{}',
            savedAt: Date.now(),
          },
        },
        sender,
      );
      expect(mismatchedRes).toEqual({ ok: true, stored: false });
      expect(bg1.warmCacheMemory.size).toBe(0);
      expect(sessionStore.size).toBe(0);

      // Stale in-flight SET_WARM_CACHE suspended on loadSettings() while purgeAllWarmCacheInState() runs -> discarded
      resetSettingsCache();
      pauseNextLocalGet = true;
      const inflightSet = handleSetWarmCache(
        bg1,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'r5.example',
            enabled: true,
            flavor: 'mocha',
            accent: 'mauve',
            oledCrust: false,
            isDark: true,
            baseBg: '#1e1e2e',
            engine: 'adaptive',
            styleIds: [],
            urlBucket: 'default',
            customCssHash: '',
            css: '.stale-inflight{}',
            savedAt: Date.now(),
          },
        },
        sender,
      );
      await purgeAllWarmCacheInState(bg1);
      releaseLocalGet({ [STORAGE_KEY]: activeSettings });
      const inflightRes = await inflightSet;
      expect(inflightRes).toEqual({ ok: true, stored: false });
      expect(bg1.warmCacheMemory.size).toBe(0);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('preserves warm cache across SW restarts on unrelated setting changes', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const activeSettings = createDefaultSettings();
    const localStore: Record<string, unknown> = { [STORAGE_KEY]: activeSettings };
    const sessionStore = new Map<string, unknown>();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'warm-sw-restart-ext' },
      storage: {
        local: {
          get: async () => ({ ...localStore }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
          remove: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: { query: async () => [] },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        updateContentScripts: async () => {},
        unregisterContentScripts: async () => {},
      },
    };

    try {
      const bg1 = createBackgroundState();
      const sender: BrowserMessageSender = {
        id: 'warm-sw-restart-ext',
        url: 'https://r5.example/page',
        tab: { id: 1, url: 'https://r5.example/page' },
      };

      const validRes = await handleSetWarmCache(
        bg1,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'r5.example',
            enabled: true,
            flavor: 'mocha',
            accent: 'mauve',
            oledCrust: false,
            isDark: true,
            baseBg: '#1e1e2e',
            engine: 'adaptive',
            styleIds: [],
            urlBucket: 'default',
            customCssHash: '',
            css: '.survives-sw-restart{}',
            savedAt: Date.now(),
          },
        },
        sender,
      );
      expect(validRes).toEqual({ ok: true, stored: true });
      expect(sessionStore.has(WARM_CACHE_SETTINGS_KEY)).toBe(true);

      // Fresh BackgroundState simulates cold SW restart (lastSyncedWarmCacheKey === null, empty memory)
      const bg2 = createBackgroundState();
      expect(bg2.lastSyncedWarmCacheKey).toBeNull();
      const unrelatedChange: ExtensionSettings = {
        ...activeSettings,
        fileExplorerIcons: {
          ...activeSettings.fileExplorerIcons,
          monochrome: !activeSettings.fileExplorerIcons.monochrome,
        },
      };
      await syncSettingsSideEffects(bg2, unrelatedChange);
      await bg2.warmCacheQueue.idle();

      const afterRestart = await handleGetWarmCache(bg2, { urlBucket: 'default' }, sender);
      expect(afterRestart.ok).toBe(true);
      if (afterRestart.ok) {
        expect(afterRestart.entry?.css).toBe('.survives-sw-restart{}');
      }
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('validates CSP fallback size before removing active CSS, serializes per-frame ops FIFO, and preserves tracking across SPA pushState URL changes', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const ops: string[] = [];
    let releaseFirstInsert!: () => void;
    let firstInsertDeferred = true;
    const updatedListeners: Array<
      (tabId: number, changeInfo: { status?: string; url?: string }, tab: BrowserTab) => void
    > = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: 'csp-r5-ext',
        getURL: (p: string) => `chrome-extension://csp-r5-ext/${p}`,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: createDefaultSettings() }),
          set: async () => {},
          remove: async () => {},
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [],
        onActivated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onUpdated: {
          addListener: (
            fn: (
              tabId: number,
              changeInfo: { status?: string; url?: string },
              tab: BrowserTab,
            ) => void,
          ) => {
            updatedListeners.push(fn);
          },
        },
      },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      commands: { onCommand: { addListener: () => {} } },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        updateContentScripts: async () => {},
        unregisterContentScripts: async () => {},
        insertCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`insert:start:${inj.css}`);
          if (firstInsertDeferred && inj.css === '.fifo-1{}') {
            firstInsertDeferred = false;
            await new Promise<void>((resolve) => {
              releaseFirstInsert = resolve;
            });
          }
          ops.push(`insert:end:${inj.css}`);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`remove:${inj.css}`);
        },
      },
    };

    try {
      const bg = createBackgroundState();
      const sender: BrowserMessageSender = {
        id: 'csp-r5-ext',
        tab: { id: 7, url: 'https://csp.example/' },
        frameId: 0,
      };

      // 1. Mount active fallback CSS, then send oversize (> 2 MiB) payload -> rejected WITHOUT removing active CSS!
      const initial = await handleInsertCssFallback(bg, { css: '.active-csp{}' }, sender);
      expect(initial).toEqual({ ok: true, bytes: 13, workerSessionId: bg.workerSessionId });
      ops.length = 0;

      const oversize = await handleInsertCssFallback(
        bg,
        { css: 'x'.repeat(MAX_FALLBACK_CSS_BYTES + 16) },
        sender,
      );
      expect(oversize.ok).toBe(false);
      expect(ops).toEqual([]); // removeCSS MUST NOT be called when oversize payload is rejected!
      expect(bg.fallbackCssByFrame.get('7:0')?.css).toBe('.active-csp{}');

      // 2. Per-frame FIFO serialization & zero-flash insert-before-remove hot-swap order (Round 10 P2 #4):
      //    each replacement inserts the new CSS FIRST and removes the superseded CSS AFTER!
      ops.length = 0;
      const p1 = handleInsertCssFallback(bg, { css: '.fifo-1{}' }, sender);
      const p2 = handleInsertCssFallback(bg, { css: '.fifo-2{}' }, sender);
      // Let p1 enter slow insertCSS('.fifo-1{}') — active CSS MUST remain applied until insert finishes!
      await vi.waitFor(
        () => {
          expect(ops).toEqual(['insert:start:.fifo-1{}']);
        },
        { timeout: 2000, interval: 5 },
      );
      releaseFirstInsert();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(ops).toEqual([
        'insert:start:.fifo-1{}',
        'insert:end:.fifo-1{}',
        'remove:.active-csp{}',
        'insert:start:.fifo-2{}',
        'insert:end:.fifo-2{}',
        'remove:.fifo-1{}',
      ]);
      expect(bg.fallbackCssByFrame.get('7:0')?.css).toBe('.fifo-2{}');

      // 3. tabs.onUpdated: SPA pushState (changeInfo.url without status === 'loading') keeps fallback tracking intact,
      // while full document navigation (changeInfo.status === 'loading') clears fallback tracking!
      clearFallbackCssCache();
      initBackground();
      backgroundState.fallbackCssByFrame.set('7:0', {
        tabId: 7,
        frameId: 0,
        css: '.spa-kept{}',
        origin: 'AUTHOR',
      });
      const tab7: BrowserTab = { id: 7, url: 'https://csp.example/route-2' };
      for (const fn of updatedListeners) {
        fn(7, { url: 'https://csp.example/route-2' }, tab7);
      }
      expect(backgroundState.fallbackCssByFrame.get('7:0')?.css).toBe('.spa-kept{}');

      for (const fn of updatedListeners) {
        fn(7, { status: 'loading' }, tab7);
      }
      expect(backgroundState.fallbackCssByFrame.has('7:0')).toBe(false);

      // 4. Canonical warm-cache byte cap (450 KiB) & exact multi-byte UTF-8 boundary check (Round 6 P2-3)
      expect(SHARED_WARM_CACHE_MAX_CSS_BYTES).toBe(450 * 1024);
      expect(WARM_CACHE_MAX_CSS_BYTES).toBe(SHARED_WARM_CACHE_MAX_CSS_BYTES);

      // ASCII fast-path and exact boundary
      expect(exceedsUtf8ByteLimit('a'.repeat(10), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('a'.repeat(30), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('a'.repeat(31), 30)).toBe(true);
      // 3-byte UTF-8 char ('漢'): 10 chars = 30 bytes (fits), 11 chars = 33 bytes (exceeds)
      expect(exceedsUtf8ByteLimit('漢'.repeat(10), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('漢'.repeat(11), 30)).toBe(true);
      // 4-byte UTF-8 surrogate pair ('🎨', UTF-16 length = 2): 7 emojis = 28 bytes (fits), 8 emojis = 32 bytes (exceeds)
      expect(exceedsUtf8ByteLimit('🎨'.repeat(7), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('🎨'.repeat(8), 30)).toBe(true);
    } finally {
      clearFallbackCssCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('enforces strictly sequential single content.js -> file-icons.js open-tab injection on onInstalled & onPermissionsAdded, and strips remote @import on CSP fallback boundary', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const execOrder: string[] = [];
    const insertedCss: string[] = [];
    const removedCss: string[] = [];
    const onInstalledListeners: Array<(details: { reason: string }) => void> = [];
    const onPermsAddedListeners: Array<(perms: { origins?: string[] }) => void> = [];

    const gitTab: BrowserTab = {
      id: 42,
      url: 'https://github.com/catppuccin/userstyles',
      active: true,
    };

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: 'r7-bg-ext',
        getURL: (p: string) => `chrome-extension://r7-bg-ext/${p}`,
        onInstalled: {
          addListener: (fn: (details: { reason: string }) => void) => {
            onInstalledListeners.push(fn);
          },
        },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: createDefaultSettings() }),
          set: async () => {},
          remove: async () => {},
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [gitTab],
        onActivated: { addListener: () => {} },
        onUpdated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
      },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      commands: { onCommand: { addListener: () => {} } },
      permissions: {
        onAdded: {
          addListener: (fn: (perms: { origins?: string[] }) => void) => {
            onPermsAddedListeners.push(fn);
          },
          removeListener: () => {},
        },
      },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        updateContentScripts: async () => {},
        unregisterContentScripts: async () => {},
        executeScript: async (details: { target: { tabId: number }; files?: string[] }) => {
          const file = details.files?.[0] ?? 'unknown';
          execOrder.push(`start:${details.target.tabId}:${file}`);
          if (file === 'content.js') {
            await new Promise<void>((resolve) => {
              releaseContentInject = resolve;
            });
          }
          execOrder.push(`end:${details.target.tabId}:${file}`);
          return [];
        },
        insertCSS: async (inj: ScriptingCssInjection) => {
          insertedCss.push(inj.css);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          removedCss.push(inj.css);
        },
      },
    };
    let releaseContentInject: (() => void) | null = null;

    try {
      vi.resetModules();
      const freshBg = await import('../src/background/testing');
      const freshCsp = await import('../src/background/csp-fallback');
      freshBg.clearFallbackCssCache();
      freshBg.initBackground();
      expect(onInstalledListeners.length).toBeGreaterThan(0);
      expect(onPermsAddedListeners.length).toBeGreaterThan(0);

      // 1. onInstalled: strictly sequential content.js -> file-icons.js, exactly 1 file-icons.js per Git tab!
      execOrder.length = 0;
      releaseContentInject = null;
      onInstalledListeners[onInstalledListeners.length - 1]!({ reason: 'install' });
      await vi.waitFor(
        () => {
          expect(releaseContentInject).not.toBeNull();
          expect(execOrder).toEqual(['start:42:content.js']);
        },
        { timeout: 2000, interval: 5 },
      );
      (releaseContentInject as (() => void) | null)?.();
      await vi.waitFor(
        () => {
          expect(execOrder).toEqual([
            'start:42:content.js',
            'end:42:content.js',
            'start:42:file-icons.js',
            'end:42:file-icons.js',
          ]);
        },
        { timeout: 2000, interval: 5 },
      );

      // 2. permissions.onAdded: strictly sequential content.js -> file-icons.js, exactly 1 file-icons.js per Git tab!
      execOrder.length = 0;
      releaseContentInject = null;
      onPermsAddedListeners[onPermsAddedListeners.length - 1]!({
        origins: ['http://*/*', 'https://*/*'],
      });
      await vi.waitFor(
        () => {
          expect(releaseContentInject).not.toBeNull();
          expect(execOrder).toEqual(['start:42:content.js']);
        },
        { timeout: 2000, interval: 5 },
      );
      (releaseContentInject as (() => void) | null)?.();
      await vi.waitFor(
        () => {
          expect(execOrder).toEqual([
            'start:42:content.js',
            'end:42:content.js',
            'start:42:file-icons.js',
            'end:42:file-icons.js',
          ]);
        },
        { timeout: 2000, interval: 5 },
      );

      // 3. CSP fallback boundary strips remote @import on BOTH handleInsertCssFallback & handleRemoveCssFallback (P2 #3)
      const bg = freshBg.createBackgroundState();
      const sender: BrowserMessageSender = {
        id: 'r7-bg-ext',
        tab: { id: 42, url: 'https://github.com/catppuccin/userstyles' },
        frameId: 0,
      };
      const dirtyCss = '@import url("https://evil.example/exfil.css");\n.clean-csp{color:#cdd6f4;}';
      const insRes = await freshCsp.handleInsertCssFallback(bg, { css: dirtyCss }, sender);
      expect(insRes.ok).toBe(true);
      expect(insertedCss).toHaveLength(1);
      expect(insertedCss[0]).not.toContain('evil.example');
      expect(insertedCss[0]).toContain('.clean-csp{color:#cdd6f4;}');
      expect(bg.fallbackCssByFrame.get('42:0')?.css).not.toContain('evil.example');

      // Simulate SW restart clearing in-memory map -> handleRemoveCssFallback sanitizes previousCss too
      bg.fallbackCssByFrame.clear();
      const remRes = await freshCsp.handleRemoveCssFallback(bg, { previousCss: dirtyCss }, sender);
      expect(remRes).toEqual({ ok: true, removed: true });
      expect(removedCss).toHaveLength(1);
      expect(removedCss[0]).not.toContain('evil.example');
      expect(removedCss[0]).toContain('.clean-csp{color:#cdd6f4;}');
    } finally {
      clearFallbackCssCache();
      resetSettingsCache();
      vi.resetModules();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('supports UPSERT_SITE_RULE/REMOVE_SITE_RULE deltas, subframe topFrameHostname, per-origin CLEAR_WARM_CACHE epochs, and deferred lastSyncedKey retries (Round 9)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const initial = createDefaultSettings();
    const localStore: Record<string, unknown> = { [STORAGE_KEY]: initial };
    const sessionStore = new Map<string, unknown>();
    let failPrepaintRegister = false;
    let prepaintRegisterCalls = 0;
    let pauseNextLocalGet = false;
    let releaseLocalGet!: (val: Record<string, unknown>) => void;

    const extId = 'r9-bg-ext';
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: () => {
            if (pauseNextLocalGet) {
              pauseNextLocalGet = false;
              return new Promise<Record<string, unknown>>((resolve) => {
                releaseLocalGet = resolve;
              });
            }
            return Promise.resolve({ ...localStore });
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
          remove: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: { query: async () => [] },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async (scripts: Array<{ id: string }>) => {
          if (scripts.some((s) => s.id === 'ctp-prepaint')) {
            prepaintRegisterCalls++;
            if (failPrepaintRegister) {
              throw new Error('Transient MV3 registerContentScripts failure');
            }
          }
        },
        updateContentScripts: async () => {},
        unregisterContentScripts: async () => {},
      },
    };

    try {
      const bg = createBackgroundState();
      const optionsSender: BrowserMessageSender = {
        id: extId,
        url: `chrome-extension://${extId}/ui/options/options.html`,
      };

      // 1. Delta UPSERT_SITE_RULE (add + atomic rename) & REMOVE_SITE_RULE preserve unrelated site rules
      const t1 = await handleRuntimeMessageInState(
        bg,
        { type: 'TOGGLE_SITE', hostname: 'other.example', enabled: false },
        optionsSender,
      );
      expect(t1.ok).toBe(true);

      const u1 = await handleRuntimeMessageInState(
        bg,
        {
          type: 'UPSERT_SITE_RULE',
          hostname: 'old.example',
          rule: createDefaultSiteRule('old.example', { flavor: 'latte', accent: 'blue' }),
        },
        optionsSender,
      );
      expect(u1.ok).toBe(true);
      if (u1.ok && 'settings' in u1) {
        expect(u1.settings.siteRules['old.example']?.flavor).toBe('latte');
        expect(u1.settings.siteRules['other.example']?.enabled).toBe(false);
      }

      // Atomic rename old.example -> new.example via previousHostname
      const u2 = await handleRuntimeMessageInState(
        bg,
        {
          type: 'UPSERT_SITE_RULE',
          previousHostname: 'old.example',
          hostname: 'new.example',
          rule: createDefaultSiteRule('new.example', { flavor: 'frappe', accent: 'peach' }),
        },
        optionsSender,
      );
      expect(u2.ok).toBe(true);
      if (u2.ok && 'settings' in u2) {
        expect(u2.settings.siteRules['old.example']).toBeUndefined();
        expect(u2.settings.siteRules['new.example']?.flavor).toBe('frappe');
        expect(u2.settings.siteRules['other.example']?.enabled).toBe(false);
      }

      const r1 = await handleRuntimeMessageInState(
        bg,
        { type: 'REMOVE_SITE_RULE', hostname: 'new.example' },
        optionsSender,
      );
      expect(r1.ok).toBe(true);
      if (r1.ok && 'settings' in r1) {
        expect(r1.settings.siteRules['new.example']).toBeUndefined();
        expect(r1.settings.siteRules['other.example']?.enabled).toBe(false);
      }

      // 2. GET_SETTINGS includes topFrameHostname ONLY for subframes (frameId > 0)
      const subRes = await handleRuntimeMessageInState(
        bg,
        { type: 'GET_SETTINGS' },
        {
          id: extId,
          frameId: 5,
          url: 'https://www.youtube.com/embed/abc',
          tab: { id: 1, url: 'https://other.example/article' },
        },
      );
      expect(subRes.ok).toBe(true);
      if (subRes.ok && 'topFrameHostname' in subRes) {
        expect(subRes.topFrameHostname).toBe('other.example');
      }

      const topRes = await handleRuntimeMessageInState(
        bg,
        { type: 'GET_SETTINGS' },
        {
          id: extId,
          frameId: 0,
          url: 'https://other.example/article',
          tab: { id: 1, url: 'https://other.example/article' },
        },
      );
      expect(topRes.ok).toBe(true);
      if (topRes.ok && 'topFrameHostname' in topRes) {
        expect(topRes.topFrameHostname).toBeUndefined();
      }

      // 3. Per-origin CLEAR_WARM_CACHE epoch isolation: origin A clearing does NOT void origin B's in-flight SET_WARM_CACHE!
      resetSettingsCache();
      pauseNextLocalGet = true;
      const senderA: BrowserMessageSender = {
        id: extId,
        url: 'https://origin-a.example/page',
        tab: { id: 1, url: 'https://origin-a.example/page' },
      };
      const senderB: BrowserMessageSender = {
        id: extId,
        url: 'https://origin-b.example/page',
        tab: { id: 2, url: 'https://origin-b.example/page' },
      };
      const inflightB = handleSetWarmCache(
        bg,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'origin-b.example',
            enabled: true,
            flavor: 'mocha',
            accent: 'mauve',
            oledCrust: false,
            isDark: true,
            baseBg: '#1e1e2e',
            engine: 'adaptive',
            styleIds: [],
            urlBucket: 'default',
            customCssHash: '',
            css: '.origin-b-isolated{}',
            savedAt: Date.now(),
          },
        },
        senderB,
      );
      // Origin A clears its own cache while Origin B's write is suspended
      await handleClearWarmCache(bg, { urlBucket: 'default' }, senderA);
      releaseLocalGet({ [STORAGE_KEY]: localStore[STORAGE_KEY] });
      const resB = await inflightB;
      expect(resB).toEqual({ ok: true, stored: true });
      const readB = await handleGetWarmCache(bg, { urlBucket: 'default' }, senderB);
      expect(readB.ok).toBe(true);
      if (readB.ok) {
        expect(readB.entry?.css).toBe('.origin-b-isolated{}');
      }

      // 4. Deferred lastSyncedPrepaintKey commit: failed registration leaves key null so retry succeeds cleanly!
      const freshSyncBg = createBackgroundState();
      prepaintRegisterCalls = 0;
      failPrepaintRegister = true;
      await syncSettingsSideEffects(freshSyncBg, initial);
      const callsAfterFailedSync = prepaintRegisterCalls;
      expect(callsAfterFailedSync).toBeGreaterThanOrEqual(1);
      expect(freshSyncBg.lastSyncedPrepaintKey).toBeNull();

      // Retrying with the exact SAME settings retries registration & commits lastSyncedPrepaintKey on success!
      failPrepaintRegister = false;
      await syncSettingsSideEffects(freshSyncBg, initial);
      expect(prepaintRegisterCalls).toBeGreaterThan(callsAfterFailedSync);
      expect(freshSyncBg.lastSyncedPrepaintKey).not.toBeNull();
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('syncs ctp-adaptive registration, handles ENSURE_ADAPTIVE_RUNTIME, dispatches SPA URL_CHANGED on tabs.onUpdated, and prunes warmCacheOriginEpochs on purge (Round 10)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    vi.resetModules();

    const registeredScripts = new Map<string, Record<string, unknown>>();
    const executedScripts: Array<{ target: Record<string, unknown>; files?: string[] }> = [];
    const sentTabMessages: Array<{ tabId: number; msg: unknown }> = [];
    const updatedListeners: Array<
      (tabId: number, changeInfo: { status?: string; url?: string }, tab: BrowserTab) => void
    > = [];
    const sessionStore = new Map<string, unknown>();

    const extId = 'r10-bg-ext';
    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: createDefaultSettings() }),
          set: async () => {},
          remove: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [],
        sendMessage: async (tabId: number, msg: unknown) => {
          sentTabMessages.push({ tabId, msg });
          return { ok: true };
        },
        onActivated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onUpdated: {
          addListener: (
            fn: (
              tabId: number,
              changeInfo: { status?: string; url?: string },
              tab: BrowserTab,
            ) => void,
          ) => {
            updatedListeners.push(fn);
          },
        },
      },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      commands: { onCommand: { addListener: () => {} } },
      scripting: {
        getRegisteredContentScripts: async (filter?: { ids?: string[] }) => {
          const ids = filter?.ids ?? Array.from(registeredScripts.keys());
          return ids.map((id) => registeredScripts.get(id)).filter(Boolean);
        },
        registerContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) registeredScripts.set(String(s.id), s);
        },
        updateContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) registeredScripts.set(String(s.id), s);
        },
        unregisterContentScripts: async (filter?: { ids?: string[] }) => {
          for (const id of filter?.ids ?? []) registeredScripts.delete(id);
        },
        executeScript: async (injection: { target: Record<string, unknown>; files?: string[] }) => {
          executedScripts.push(injection);
          return [];
        },
      },
    };

    try {
      const defaults = createDefaultSettings();

      // 1. syncAdaptiveContentScript: registers adaptive.js excluding curated hosts unless overridden to mode='adaptive'
      await syncAdaptiveContentScript(defaults);
      const regDefault = registeredScripts.get(ADAPTIVE_SCRIPT_ID);
      expect(regDefault).toBeDefined();
      expect(regDefault?.js).toEqual(['adaptive.js']);
      expect(regDefault?.allFrames).toBe(false);
      expect(regDefault?.runAt).toBe('document_start');
      expect(regDefault?.excludeMatches as string[]).toContain('*://github.com/*');

      // When adaptiveFallback=false and no mode='adaptive' rules -> unregisters ctp-adaptive cleanly!
      await syncAdaptiveContentScript({ ...defaults, adaptiveFallback: false });
      expect(registeredScripts.has(ADAPTIVE_SCRIPT_ID)).toBe(false);

      // When adaptiveFallback=false WITH an explicit mode='adaptive' rule -> registers ONLY that host!
      await syncAdaptiveContentScript({
        ...defaults,
        adaptiveFallback: false,
        siteRules: {
          'github.com': createDefaultSiteRule('github.com', { enabled: true, mode: 'adaptive' }),
        },
      });
      const regScoped = registeredScripts.get(ADAPTIVE_SCRIPT_ID);
      expect(regScoped?.matches).toContain('*://github.com/*');
      expect(regScoped?.matches).not.toContain('http://*/*');

      // When globalEnabled=false -> unregisters ctp-adaptive cleanly!
      await syncAdaptiveContentScript({ ...defaults, globalEnabled: false });
      expect(registeredScripts.has(ADAPTIVE_SCRIPT_ID)).toBe(false);

      // 2. ENSURE_ADAPTIVE_RUNTIME checks authoritative settings before injecting adaptive.js:
      //    curated github.com under mode='auto' returns { ok: true, injected: false } (zero wasted 38 KiB injection),
      //    while unadapted docs.google.com returns { ok: true, injected: true } on { tabId, frameIds: [0] }!
      const bg = createBackgroundState();
      const curatedRes = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME' },
        { id: extId, frameId: 0, url: 'https://github.com/', tab: { id: 42, url: 'https://github.com/' } },
      );
      expect(curatedRes).toEqual({ ok: true, injected: false });
      expect(executedScripts).toHaveLength(0);

      const topRes = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME' },
        {
          id: extId,
          frameId: 0,
          url: 'https://docs.google.com/document/d/1',
          tab: { id: 42, url: 'https://docs.google.com/document/d/1' },
        },
      );
      expect(topRes).toEqual({ ok: true, injected: true });
      expect(executedScripts).toContainEqual({
        target: { tabId: 42, frameIds: [0] },
        files: ['adaptive.js'],
      });

      const execCountBeforeSub = executedScripts.length;
      const subRes = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME' },
        {
          id: extId,
          frameId: 3,
          url: 'https://www.youtube.com/embed/abc',
          tab: { id: 42, url: 'https://github.com/' },
        },
      );
      expect(subRes).toEqual({ ok: true, injected: false });
      expect(executedScripts.length).toBe(execCountBeforeSub);

      const nonTabRes = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME' },
        { id: extId, url: `chrome-extension://${extId}/ui/popup/popup.html` },
      );
      expect(nonTabRes.ok).toBe(false);

      // 3. tabs.onUpdated dispatches { type: 'URL_CHANGED', url } ONLY on SPA pushState (not status==='loading')
      const freshBgMod = await import('../src/background/testing');
      freshBgMod.initBackground();
      const tab42: BrowserTab = { id: 42, url: 'https://github.com/org/repo/pulls' };
      for (const fn of updatedListeners) {
        fn(42, { url: 'https://github.com/org/repo/pulls' }, tab42);
      }
      expect(sentTabMessages).toContainEqual({
        tabId: 42,
        msg: { type: 'URL_CHANGED', url: 'https://github.com/org/repo/pulls' },
      });

      const sentBeforeLoading = sentTabMessages.length;
      for (const fn of updatedListeners) {
        fn(42, { status: 'loading', url: 'https://github.com/org/repo/issues' }, tab42);
      }
      expect(sentTabMessages.length).toBe(sentBeforeLoading);

      // 4. purgeAllWarmCacheInState() clears warmCacheOriginEpochs (strictly bounded map!)
      await handleClearWarmCache(
        bg,
        { urlBucket: 'default' },
        { id: extId, url: 'https://origin-a.example/', tab: { id: 1, url: 'https://origin-a.example/' } },
      );
      await handleClearWarmCache(
        bg,
        { urlBucket: 'default' },
        { id: extId, url: 'https://origin-b.example/', tab: { id: 2, url: 'https://origin-b.example/' } },
      );
      expect(bg.warmCacheOriginEpochs.size).toBe(2);
      await purgeAllWarmCacheInState(bg);
      expect(bg.warmCacheOriginEpochs.size).toBe(0);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      vi.resetModules();
    }
  });

  it('re-inserts CSP fallback CSS for fresh/reloaded documents (previousCss undefined or new documentId), preserves warmCacheMemory on QuotaExceededError, and negatively caches missing style IDs (Round 11)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const extId = 'r11-bg-ext';
    const insertCalls: string[] = [];
    const removeCalls: string[] = [];
    let failSessionSet = false;
    const sessionStore = new Map<string, unknown>();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: createDefaultSettings() }),
          set: async () => {},
          remove: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            if (failSessionSet) {
              throw new Error('QUOTA_BYTES quota exceeded');
            }
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        insertCSS: async (inj: ScriptingCssInjection) => {
          insertCalls.push(inj.css);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          removeCalls.push(inj.css);
        },
      },
    };

    try {
      const bg = createBackgroundState();

      // 1. CSP fallback fresh-document & new-documentId re-insertion (Opus P1 #2)
      const doc1Sender: BrowserMessageSender = {
        id: extId,
        tab: { id: 9, url: 'https://strict-csp.example/' },
        frameId: 4,
        documentId: 'doc-1',
      };
      const first = await handleInsertCssFallback(bg, { css: '.theme-mocha{}' }, doc1Sender);
      expect(first).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toEqual(['.theme-mocha{}']);

      // Same document explicitly passing matching previousCss -> true no-op short-circuit!
      const sameDocNoop = await handleInsertCssFallback(
        bg,
        { css: '.theme-mocha{}', previousCss: '.theme-mocha{}' },
        doc1Sender,
      );
      expect(sameDocNoop).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toHaveLength(1);

      // Fresh/reloaded document with previousCss: undefined -> MUST execute insertCSS (never stay unstyled!)
      const freshReload = await handleInsertCssFallback(bg, { css: '.theme-mocha{}' }, doc1Sender);
      expect(freshReload).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toHaveLength(2);

      // Navigated subframe with a brand-new documentId -> MUST execute insertCSS even if previousCss passed!
      const doc2Sender: BrowserMessageSender = { ...doc1Sender, documentId: 'doc-2' };
      const newDocInsert = await handleInsertCssFallback(
        bg,
        { css: '.theme-mocha{}', previousCss: '.theme-mocha{}' },
        doc2Sender,
      );
      expect(newDocInsert).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toHaveLength(3);
      expect(bg.fallbackCssByFrame.get('9:4')?.documentId).toBe('doc-2');
      expect(removeCalls.length).toBeGreaterThanOrEqual(0);

      // 2. Post-persistence warm-cache commit: QuotaExceededError leaves warmCacheMemory strictly clean (Neon P2 #4)
      failSessionSet = true;
      const quotaRes = await handleSetWarmCache(
        bg,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'quota.example',
            enabled: true,
            flavor: 'mocha',
            accent: 'mauve',
            oledCrust: false,
            isDark: true,
            baseBg: '#1e1e2e',
            engine: 'adaptive',
            styleIds: [],
            urlBucket: 'default',
            customCssHash: '',
            css: '.quota-fail{}',
            savedAt: Date.now(),
          },
        },
        { id: extId, url: 'https://quota.example/', tab: { id: 1, url: 'https://quota.example/' } },
      );
      expect(quotaRes).toEqual({ ok: true, stored: false });
      expect(bg.warmCacheMemory.size).toBe(0);
      expect(bg.lastSyncedWarmCacheKey).toBeNull();
      expect(sessionStore.size).toBe(0);

      // 3. Bounded negative style-bundle cache (Opus P2 #7): missing style ID loads ONCE, then short-circuits;
      //    resetStyleCaches(bg) clears missingStyleIds so subsequent loads retry cleanly!
      const loaderSpy = vi.fn(async () => null);
      bg.customStyleBundleLoader = loaderSpy;

      await handleGetStyleCss(bg, {
        styleIds: ['nonexistent-site'],
        url: 'https://nonexistent.example/',
        flavor: 'mocha',
        accent: 'mauve',
      });
      await handleGetStyleCss(bg, {
        styleIds: ['nonexistent-site'],
        url: 'https://nonexistent.example/page-2',
        flavor: 'latte',
        accent: 'blue',
      });
      expect(loaderSpy).toHaveBeenCalledTimes(1);
      expect(bg.missingStyleIds.has('nonexistent-site')).toBe(true);

      resetStyleCaches(bg);
      expect(bg.missingStyleIds.size).toBe(0);
      await handleGetStyleCss(bg, {
        styleIds: ['nonexistent-site'],
        url: 'https://nonexistent.example/',
        flavor: 'mocha',
        accent: 'mauve',
      });
      expect(loaderSpy).toHaveBeenCalledTimes(2);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('enforces strict fail-closed auth without runtime.getURL, workerSessionId zero-previousCss CSP swap + orphan cleanup, true storage.session LRU promotion, DOM-clobbering guard, and lean isContentIncomingMessage (Round 12)', async () => {
    const extId = 'r12-ext-id';
    const localStore: Record<string, unknown> = { [STORAGE_KEY]: createDefaultSettings() };
    const sessionStore = new Map<string, unknown>();
    let sessionSetCount = 0;
    const ops: string[] = [];

    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevBrowser = (globalThis as Record<string, unknown>).browser;
    resetSettingsCache();

    let runtimeGetUrl: ((p: string) => string) | undefined = (p: string) =>
      `chrome-extension://${extId}/${p}`;

    const mockChrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        get getURL() {
          return runtimeGetUrl;
        },
      },
      storage: {
        local: {
          get: async () => ({ ...localStore }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            sessionSetCount++;
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        insertCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`insert:${inj.css}`);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`remove:${inj.css}`);
        },
      },
    };
    (globalThis as Record<string, unknown>).chrome = mockChrome;
    delete (globalThis as Record<string, unknown>).browser;

    try {
      // 1. Strict fail-closed isAuthorizedSender() when runtime.getURL is missing or non-extension (#345 A1/S1)
      runtimeGetUrl = undefined;
      expect(isAuthorizedSender('UPDATE_SETTINGS', {})).toBe(false);
      expect(
        isAuthorizedSender('UPDATE_SETTINGS', {
          id: extId,
          url: `chrome-extension://${extId}/ui/popup/popup.html`,
        }),
      ).toBe(false);
      const bgAuth = createBackgroundState();
      const unauthRes = await handleRuntimeMessageInState(
        bgAuth,
        { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
        {},
      );
      expect(unauthRes.ok).toBe(false);

      runtimeGetUrl = () => 'https://not-an-extension.example/';
      expect(isAuthorizedSender('UPDATE_SETTINGS', {})).toBe(false);
      runtimeGetUrl = (p: string) => `chrome-extension://${extId}/${p}`;

      // 2. workerSessionId steady-state zero-previousCss CSP swap, SW-restart previousCssUnknown: true,
      //    and post-restart orphan handleRemoveCssFallback leaving active tracked CSS intact (#345 P2)
      const bg1 = createBackgroundState();
      const cspSender: BrowserMessageSender = {
        id: extId,
        tab: { id: 12, url: 'https://strict-csp.example/' },
        frameId: 0,
        documentId: 'doc-csp-1',
      };
      const ins1 = await handleInsertCssFallback(bg1, { css: '.v1{}' }, cspSender);
      expect(ins1).toEqual({ ok: true, bytes: 5, workerSessionId: bg1.workerSessionId });

      // Steady-state unchanged CSS with matching expectedWorkerSessionId -> zero-IPC short-circuit
      ops.length = 0;
      const noopRes = await handleInsertCssFallback(
        bg1,
        { css: '.v1{}', expectedWorkerSessionId: bg1.workerSessionId },
        cspSender,
      );
      expect(noopRes).toEqual({ ok: true, bytes: 5, workerSessionId: bg1.workerSessionId });
      expect(ops).toEqual([]);

      // Steady-state update with matching expectedWorkerSessionId and NO previousCss -> swaps cleanly via tracked CSS
      const ins2 = await handleInsertCssFallback(
        bg1,
        { css: '.v2{}', expectedWorkerSessionId: bg1.workerSessionId },
        cspSender,
      );
      expect(ins2).toEqual({ ok: true, bytes: 5, workerSessionId: bg1.workerSessionId });
      expect(ops).toEqual(['insert:.v2{}', 'remove:.v1{}']);

      // Simulate Service Worker restart (fresh BackgroundState with new workerSessionId & empty map)
      const bgRestarted = createBackgroundState();
      expect(bgRestarted.workerSessionId).not.toBe(bg1.workerSessionId);
      ops.length = 0;
      const insAfterRestart = await handleInsertCssFallback(
        bgRestarted,
        { css: '.v3{}', expectedWorkerSessionId: bg1.workerSessionId },
        cspSender,
      );
      expect(insAfterRestart).toEqual({
        ok: true,
        bytes: 5,
        workerSessionId: bgRestarted.workerSessionId,
        previousCssUnknown: true,
      });
      expect(ops).toEqual(['insert:.v3{}']);

      // Follow-up orphan removal passes old '.v2{}' -> removes ONLY '.v2{}' while leaving tracked '.v3{}' intact!
      ops.length = 0;
      const orphanRem = await handleRemoveCssFallback(
        bgRestarted,
        { previousCss: '.v2{}', origin: 'AUTHOR' },
        cspSender,
      );
      expect(orphanRem).toEqual({ ok: true, removed: true });
      expect(ops).toEqual(['remove:.v2{}']);
      expect(bgRestarted.fallbackCssByFrame.get('12:0')?.css).toBe('.v3{}');

      // 3. True storage.session LRU hit-promotion surviving Service Worker restart (#345 P1)
      const bgWarm1 = createBackgroundState();
      const makeWarmEntry = (idx: number) => ({
        v: 2 as const,
        extVersion: '1.2.0',
        hostname: `site-${idx}.example`,
        enabled: true,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        oledCrust: false,
        isDark: true,
        baseBg: '#1e1e2e',
        engine: 'curated' as const,
        styleIds: ['github'],
        urlBucket: 'default',
        customCssHash: '',
        css: `.site-${idx}{color:#cdd6f4}`,
        savedAt: Date.now(),
      });
      for (let i = 0; i < 12; i++) {
        const res = await handleSetWarmCache(
          bgWarm1,
          { urlBucket: 'default', entry: makeWarmEntry(i) },
          { id: extId, url: `https://site-${i}.example/`, tab: { id: i + 1, url: `https://site-${i}.example/` } },
        );
        expect(res).toEqual({ ok: true, stored: true });
      }
      // Hit oldest origin (site-0) to promote it to MRU tail of WARM_CACHE_INDEX_KEY
      const hit0 = await handleGetWarmCache(
        bgWarm1,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        { id: extId, url: 'https://site-0.example/', tab: { id: 1, url: 'https://site-0.example/' } },
      );
      expect(hit0.ok && 'entry' in hit0 && hit0.entry?.hostname).toBe('site-0.example');
      await bgWarm1.warmCacheQueue.enqueue(async () => {});

      const promotedIndex = sessionStore.get(WARM_CACHE_INDEX_KEY) as string[];
      expect(promotedIndex).toHaveLength(12);
      expect(promotedIndex[promotedIndex.length - 1]).toBe(
        `${WARM_CACHE_PREFIX}https://site-0.example:default`,
      );

      // Re-hitting the current MRU tail must skip redundant storage.session.set writes
      const setsBeforeMruHit = sessionSetCount;
      await handleGetWarmCache(
        bgWarm1,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        { id: extId, url: 'https://site-0.example/', tab: { id: 1, url: 'https://site-0.example/' } },
      );
      await bgWarm1.warmCacheQueue.enqueue(async () => {});
      expect(sessionSetCount).toBe(setsBeforeMruHit);

      // Simulate Service Worker restart (fresh BackgroundState reading same storage.session),
      // then insert 13th origin (site-12) -> site-1 MUST be evicted while promoted site-0 SURVIVES!
      const bgWarm2 = createBackgroundState();
      const res12 = await handleSetWarmCache(
        bgWarm2,
        { urlBucket: 'default', entry: makeWarmEntry(12) },
        { id: extId, url: 'https://site-12.example/', tab: { id: 99, url: 'https://site-12.example/' } },
      );
      expect(res12).toEqual({ ok: true, stored: true });
      expect(sessionStore.has(`${WARM_CACHE_PREFIX}https://site-1.example:default`)).toBe(false);
      expect(sessionStore.has(`${WARM_CACHE_PREFIX}https://site-0.example:default`)).toBe(true);
      expect(sessionStore.has(`${WARM_CACHE_PREFIX}https://site-12.example:default`)).toBe(true);

      // 4. DOM-clobbering guard in browser-api.ts (#345 Q2/R2):
      //    <form id="browser"><input name="runtime"></form> on globalThis.browser MUST be ignored!
      (globalThis as Record<string, unknown>).browser = {
        nodeType: 1,
        tagName: 'FORM',
        runtime: { nodeType: 1, tagName: 'INPUT', id: 'spoofed-input-id' },
      };
      expect(runtimeApi.getURL('ui/popup/popup.html')).toBe(
        `chrome-extension://${extId}/ui/popup/popup.html`,
      );
      // Even a non-DOM spoofed object without string runtime.id is ignored in favor of chrome
      (globalThis as Record<string, unknown>).browser = { runtime: { id: 123 } };
      expect(runtimeApi.getURL('test.css')).toBe(`chrome-extension://${extId}/test.css`);
      delete (globalThis as Record<string, unknown>).browser;

      // 5. Lean content incoming validator isContentIncomingMessage() (#345 P4)
      expect(isContentIncomingMessage({ type: 'REAPPLY_THEME' })).toBe(true);
      expect(isContentIncomingMessage({ type: 'REAPPLY_THEME', tabId: 3, settings: { flavor: 'mocha' } })).toBe(true);
      expect(isContentIncomingMessage({ type: 'GET_TAB_DIAGNOSTICS', tabId: 0 })).toBe(true);
      expect(isContentIncomingMessage({ type: 'URL_CHANGED', url: 'https://github.com/org/repo' })).toBe(true);
      // Background-only & malformed messages MUST be rejected
      expect(isContentIncomingMessage({ type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } })).toBe(false);
      expect(isContentIncomingMessage({ type: 'IMPORT_SETTINGS', json: '{}' })).toBe(false);
      expect(isContentIncomingMessage({ type: 'TOGGLE_SITE', hostname: 'github.com' })).toBe(false);
      expect(isContentIncomingMessage({ type: 'GET_STYLE_CSS', styleIds: ['github'], url: 'https://github.com/', flavor: 'mocha', accent: 'mauve' })).toBe(false);
      expect(isContentIncomingMessage({ type: 'SET_WARM_CACHE', urlBucket: 'default', entry: {} })).toBe(false);
      expect(isContentIncomingMessage({ type: 'URL_CHANGED', url: 'x'.repeat(9000) })).toBe(false);
      expect(isContentIncomingMessage({ type: 'REAPPLY_THEME', tabId: -1 })).toBe(false);
      expect(isContentIncomingMessage(null)).toBe(false);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      if (prevBrowser === undefined) {
        delete (globalThis as Record<string, unknown>).browser;
      } else {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    }
  });

  it('supports ENSURE_ADAPTIVE_RUNTIME { fallback: true }, Chrome documentIds CSP targeting with navigated-doc propagation, and SYNC_KEYS_SESSION_KEY persistence across SW restarts (Round 13)', async () => {
    const extId = 'r13-ext-id';
    let storedSettings: ExtensionSettings = createDefaultSettings();
    const sessionStore = new Map<string, unknown>();
    const executeScriptCalls: Array<Record<string, unknown>> = [];
    const insertTargets: Array<Record<string, unknown>> = [];
    const removeTargets: Array<Record<string, unknown>> = [];
    const registeredScripts: Array<Record<string, unknown>> = [];
    let registerCalls = 0;
    let updateCalls = 0;
    let setTitleCalls = 0;
    let insertBehavior: 'ok' | 'unsupported-doc-ids' | 'navigated-away' = 'ok';

    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: storedSettings }),
          set: async (items: Record<string, unknown>) => {
            if (STORAGE_KEY in items) {
              storedSettings = items[STORAGE_KEY] as ExtensionSettings;
            }
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://github.com/catppuccin/userstyle' }],
      },
      action: {
        setTitle: async () => {
          setTitleCalls++;
        },
        setBadgeText: async () => {},
      },
      scripting: {
        getRegisteredContentScripts: async () => [...registeredScripts],
        registerContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          registerCalls++;
          for (const s of scripts) {
            const idx = registeredScripts.findIndex((r) => r.id === s.id);
            if (idx >= 0) registeredScripts[idx] = s;
            else registeredScripts.push(s);
          }
        },
        updateContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          updateCalls++;
          for (const s of scripts) {
            const idx = registeredScripts.findIndex((r) => r.id === s.id);
            if (idx >= 0) registeredScripts[idx] = s;
            else registeredScripts.push(s);
          }
        },
        unregisterContentScripts: async (filter?: { ids?: string[] }) => {
          const ids = new Set(filter?.ids ?? []);
          for (let i = registeredScripts.length - 1; i >= 0; i--) {
            if (ids.has(String(registeredScripts[i]?.id))) {
              registeredScripts.splice(i, 1);
            }
          }
        },
        executeScript: async (details: Record<string, unknown>) => {
          executeScriptCalls.push(details);
          return [];
        },
        insertCSS: async (inj: ScriptingCssInjection) => {
          insertTargets.push(inj.target as unknown as Record<string, unknown>);
          if (insertBehavior === 'unsupported-doc-ids' && inj.target.documentIds) {
            throw new TypeError('Unexpected property "documentIds" in target');
          }
          if (insertBehavior === 'navigated-away' && inj.target.documentIds) {
            throw new Error('No document with id doc-stale');
          }
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          removeTargets.push(inj.target as unknown as Record<string, unknown>);
        },
      },
    };

    try {
      // 1. ENSURE_ADAPTIVE_RUNTIME { fallback: true } on curated host (#369 P1 #2)
      const bg = createBackgroundState();
      const ghSender: BrowserMessageSender = {
        id: extId,
        frameId: 0,
        url: 'https://github.com/catppuccin/userstyle',
        tab: { id: 1, url: 'https://github.com/catppuccin/userstyle' },
      };

      // Unflagged request on curated host in mode=auto -> rejected (0 executeScript calls)
      const unflagged = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME' },
        ghSender,
      );
      expect(unflagged).toEqual({ ok: true, injected: false });
      expect(executeScriptCalls).toHaveLength(0);

      // Flagged { fallback: true } on curated host in mode=auto + adaptiveFallback=true -> ALLOWED!
      const fallbackOk = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME', fallback: true },
        ghSender,
      );
      expect(fallbackOk).toEqual({ ok: true, injected: true });
      expect(executeScriptCalls).toHaveLength(1);
      expect(executeScriptCalls[0]?.files).toEqual(['adaptive.js']);

      // Rejected when adaptiveFallback=false
      executeScriptCalls.length = 0;
      storedSettings = { ...createDefaultSettings(), adaptiveFallback: false };
      resetSettingsCache();
      const fallbackOff = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME', fallback: true },
        ghSender,
      );
      expect(fallbackOff).toEqual({ ok: true, injected: false });
      expect(executeScriptCalls).toHaveLength(0);

      // Rejected when site rule forces mode='curated'
      storedSettings = {
        ...createDefaultSettings(),
        adaptiveFallback: true,
        siteRules: {
          'github.com': createDefaultSiteRule('github.com', { enabled: true, mode: 'curated' }),
        },
      };
      resetSettingsCache();
      const curatedOnly = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME', fallback: true },
        ghSender,
      );
      expect(curatedOnly).toEqual({ ok: true, injected: false });
      expect(executeScriptCalls).toHaveLength(0);

      // 2. Chrome documentIds targeting in csp-fallback.ts (#368 P2 #8)
      const bgCsp = createBackgroundState();
      const docSender: BrowserMessageSender = {
        id: extId,
        tab: { id: 5, url: 'https://strict.example/' },
        frameId: 0,
        documentId: 'doc-abc',
      };
      const c1 = await handleInsertCssFallback(bgCsp, { css: '.v1{}' }, docSender);
      expect(c1.ok).toBe(true);
      expect(insertTargets).toEqual([{ tabId: 5, documentIds: ['doc-abc'] }]);

      // Hot-swap removes superseded CSS using documentIds too
      const c2 = await handleInsertCssFallback(
        bgCsp,
        { css: '.v2{}', expectedWorkerSessionId: bgCsp.workerSessionId },
        docSender,
      );
      expect(c2.ok).toBe(true);
      expect(insertTargets[1]).toEqual({ tabId: 5, documentIds: ['doc-abc'] });
      expect(removeTargets[0]).toEqual({ tabId: 5, documentIds: ['doc-abc'] });

      // Unsupported documentIds property falls back cleanly to frameIds
      insertTargets.length = 0;
      insertBehavior = 'unsupported-doc-ids';
      const cFallback = await handleInsertCssFallback(
        bgCsp,
        { css: '.v3{}', expectedWorkerSessionId: bgCsp.workerSessionId },
        docSender,
      );
      expect(cFallback.ok).toBe(true);
      expect(insertTargets).toEqual([
        { tabId: 5, documentIds: ['doc-abc'] },
        { tabId: 5, frameIds: [0] },
      ]);

      // Navigated-away documentId error propagates failure WITHOUT falling back to frameIds!
      insertTargets.length = 0;
      insertBehavior = 'navigated-away';
      const staleSender: BrowserMessageSender = { ...docSender, documentId: 'doc-stale' };
      const cStale = await handleInsertCssFallback(bgCsp, { css: '.stale{}' }, staleSender);
      expect(cStale.ok).toBe(false);
      expect(insertTargets).toEqual([{ tabId: 5, documentIds: ['doc-stale'] }]);
      insertBehavior = 'ok';

      // 3. SYNC_KEYS_SESSION_KEY persistence across simulated SW restart (#368 P2 #11)
      storedSettings = createDefaultSettings();
      resetSettingsCache();
      sessionStore.clear();
      registerCalls = 0;
      updateCalls = 0;
      setTitleCalls = 0;

      const bgSync1 = createBackgroundState();
      await syncSettingsSideEffects(bgSync1, storedSettings);
      expect(sessionStore.has(SYNC_KEYS_SESSION_KEY)).toBe(true);
      expect(registerCalls).toBeGreaterThan(0);
      expect(setTitleCalls).toBe(1);

      // Simulate MV3 Service Worker restart (brand-new BackgroundState against same storage.session):
      // identical settings MUST skip redundant register/updateContentScripts and action.setTitle!
      registerCalls = 0;
      updateCalls = 0;
      setTitleCalls = 0;
      const bgSync2 = createBackgroundState();
      await syncSettingsSideEffects(bgSync2, storedSettings);
      expect(registerCalls).toBe(0);
      expect(updateCalls).toBe(0);
      expect(setTitleCalls).toBe(0);

      // After clearPersistedSyncKeys(), a restarted worker re-syncs scripts cleanly
      await clearPersistedSyncKeys(bgSync2);
      expect(sessionStore.has(SYNC_KEYS_SESSION_KEY)).toBe(false);
      const bgSync3 = createBackgroundState();
      await syncSettingsSideEffects(bgSync3, storedSettings);
      expect(registerCalls + updateCalls).toBeGreaterThan(0);
      expect(setTitleCalls).toBe(1);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('serializes overlapping A->B->A syncSettingsSideEffects() cleanly with coalesced hydration and suppresses curated subframe warm-cache on disabled top-frame sites (Round 16 #1 & #4)', async () => {
    const extId = 'r16-ext-id';
    let storedSettings: ExtensionSettings = createDefaultSettings();
    const sessionStore = new Map<string, unknown>();
    let sessionGetCount = 0;
    let releaseHydrateGet: (() => void) | null = null;
    let holdFirstPrepaintUpdate = false;
    let releaseFirstPrepaintUpdate: (() => void) | null = null;
    const registeredScripts = new Map<string, Record<string, unknown>>();
    const prepaintCssHistory: string[] = [];

    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: storedSettings }),
          set: async (items: Record<string, unknown>) => {
            if (STORAGE_KEY in items) {
              storedSettings = items[STORAGE_KEY] as ExtensionSettings;
            }
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            sessionGetCount++;
            if (releaseHydrateGet === null && keys === SYNC_KEYS_SESSION_KEY) {
              await new Promise<void>((resolve) => {
                releaseHydrateGet = resolve;
              });
            }
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://github.com/catppuccin/userstyle' }],
      },
      action: {
        setTitle: async () => {},
        setBadgeText: async () => {},
      },
      scripting: {
        getRegisteredContentScripts: async () => Array.from(registeredScripts.values()),
        registerContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) {
            registeredScripts.set(String(s.id), s);
            if (s.id === 'ctp-prepaint' && Array.isArray(s.css)) {
              prepaintCssHistory.push(String(s.css[0] ?? ''));
            }
          }
        },
        updateContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          const isPrepaint = scripts.some((s) => s.id === 'ctp-prepaint');
          if (isPrepaint && holdFirstPrepaintUpdate) {
            holdFirstPrepaintUpdate = false;
            await new Promise<void>((resolve) => {
              releaseFirstPrepaintUpdate = resolve;
            });
          }
          for (const s of scripts) {
            registeredScripts.set(String(s.id), s);
            if (s.id === 'ctp-prepaint' && Array.isArray(s.css)) {
              prepaintCssHistory.push(String(s.css[0] ?? ''));
            }
          }
        },
        unregisterContentScripts: async (filter?: { ids?: string[] }) => {
          for (const id of filter?.ids ?? []) registeredScripts.delete(id);
        },
      },
    };

    try {
      // 1. Coalesced cold-wake hydrateSyncKeysFromSession(): concurrent callers share 1 storage.session.get IPC
      const bgHydrate = createBackgroundState();
      sessionGetCount = 0;
      const h1 = hydrateSyncKeysFromSession(bgHydrate);
      const h2 = hydrateSyncKeysFromSession(bgHydrate);
      expect(bgHydrate.syncKeysHydrated).toBe(false);
      await Promise.resolve();
      (releaseHydrateGet as (() => void) | null)?.();
      await Promise.all([h1, h2]);
      expect(sessionGetCount).toBe(1);
      expect(bgHydrate.syncKeysHydrated).toBe(true);

      // 2. Rapid overlapping A -> B -> A (Mocha -> Latte -> Mocha) syncSettingsSideEffects():
      //    MUST converge strictly FIFO to final Mocha (not stale Latte!) and keep SET_WARM_CACHE unlocked!
      const bg = createBackgroundState();
      bg.syncKeysHydrated = true;
      const mochaSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'mocha' };
      const latteSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'latte' };

      storedSettings = mochaSettings;
      resetSettingsCache();
      await syncSettingsSideEffects(bg, mochaSettings);
      expect(prepaintCssHistory[prepaintCssHistory.length - 1]).toContain('mocha');

      // Launch overlapping Latte (delayed in updateContentScripts) followed immediately by Mocha!
      holdFirstPrepaintUpdate = true;
      storedSettings = latteSettings;
      resetSettingsCache();
      const latteSync = syncSettingsSideEffects(bg, latteSettings);

      // Wait deterministically until Latte sync has entered the held updateContentScripts call
      await vi.waitFor(
        () => {
          expect(releaseFirstPrepaintUpdate).not.toBeNull();
        },
        { timeout: 2000, interval: 5 },
      );
      storedSettings = mochaSettings;
      resetSettingsCache();
      const mochaSync = syncSettingsSideEffects(bg, mochaSettings);

      (releaseFirstPrepaintUpdate as (() => void) | null)?.();
      await Promise.all([latteSync, mochaSync]);

      // Final registered prepaint MUST be Mocha (NOT stale Latte!)
      expect(prepaintCssHistory[prepaintCssHistory.length - 1]).toContain('mocha');

      // Warm cache MUST NOT be locked out on stale Latte lastSyncedWarmCacheKey!
      const setWarmRes = await handleSetWarmCache(
        bg,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'github.com',
            enabled: true,
            flavor: 'mocha',
            accent: 'mauve',
            oledCrust: false,
            isDark: true,
            baseBg: '#1e1e2e',
            engine: 'curated',
            styleIds: ['github'],
            urlBucket: 'default',
            customCssHash: '',
            css: '.gh-mocha{color:#cdd6f4}',
            savedAt: Date.now(),
          },
        },
        { id: extId, url: 'https://github.com/', tab: { id: 1, url: 'https://github.com/' } },
      );
      expect(setWarmRes).toEqual({ ok: true, stored: true });

      // 3. Curated subframe warm-cache suppression on disabled top-frame sites (#404 Defect #4)
      const ytEntry = {
        v: 2 as const,
        extVersion: '1.2.0',
        hostname: 'www.youtube.com',
        enabled: true,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        oledCrust: false,
        isDark: true,
        baseBg: '#1e1e2e',
        engine: 'curated' as const,
        styleIds: ['youtube'],
        urlBucket: 'default',
        customCssHash: '',
        css: '.yt-embed{background:#1e1e2e}',
        savedAt: Date.now(),
      };
      const ytStored = await handleSetWarmCache(
        bg,
        { urlBucket: 'default', entry: ytEntry },
        {
          id: extId,
          frameId: 0,
          url: 'https://www.youtube.com/embed/abc',
          tab: { id: 2, url: 'https://www.youtube.com/embed/abc' },
        },
      );
      expect(ytStored).toEqual({ ok: true, stored: true });

      // Enabled top-frame host -> curated subframe receives cached CSS cleanly
      const enabledSubframe = await handleGetWarmCache(
        bg,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        {
          id: extId,
          frameId: 5,
          url: 'https://www.youtube.com/embed/abc',
          tab: { id: 3, url: 'https://myblog.example/post' },
        },
      );
      expect(enabledSubframe.ok && 'entry' in enabledSubframe && enabledSubframe.entry?.css).toBe(
        '.yt-embed{background:#1e1e2e}',
      );

      // Explicitly disabled top-frame host -> curated subframe MUST get entry: null (zero flash!)
      storedSettings = {
        ...mochaSettings,
        siteRules: {
          'myblog.example': createDefaultSiteRule('myblog.example', { enabled: false, mode: 'off' }),
        },
      };
      resetSettingsCache();
      const disabledSubframe = await handleGetWarmCache(
        bg,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        {
          id: extId,
          frameId: 5,
          url: 'https://www.youtube.com/embed/abc',
          tab: { id: 3, url: 'https://myblog.example/post' },
        },
      );
      expect(disabledSubframe).toEqual({ ok: true, entry: null });

      // Globally paused (globalEnabled: false) -> curated subframe MUST also get entry: null!
      storedSettings = { ...mochaSettings, globalEnabled: false };
      resetSettingsCache();
      const globalOffSubframe = await handleGetWarmCache(
        bg,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        {
          id: extId,
          frameId: 5,
          url: 'https://www.youtube.com/embed/abc',
          tab: { id: 3, url: 'https://other.example/post' },
        },
      );
      expect(globalOffSubframe).toEqual({ ok: true, entry: null });
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('serializes runtimeApi.onStartup strictly FIFO through backgroundState.sideEffectsQueue against concurrent UPDATE_SETTINGS (Round 17 #1)', async () => {
    const extId = 'r17-startup-ext';
    let storedSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'mocha' };
    const sessionStore = new Map<string, unknown>();
    const registeredScripts = new Map<string, Record<string, unknown>>();
    const prepaintCssLog: string[] = [];
    const onStartupListeners: Array<() => void> = [];
    let holdStartupPrepaint = true;
    let releaseStartupPrepaint: (() => void) | null = null;

    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
        onInstalled: { addListener: () => {}, removeListener: () => {} },
        onStartup: {
          addListener: (fn: () => void) => {
            onStartupListeners.push(fn);
          },
          removeListener: () => {},
        },
        onMessage: { addListener: () => {}, removeListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: storedSettings }),
          set: async (items: Record<string, unknown>) => {
            if (STORAGE_KEY in items) {
              storedSettings = items[STORAGE_KEY] as ExtensionSettings;
            }
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [{ id: 1, url: 'https://github.com/catppuccin/userstyle' }],
        onActivated: { addListener: () => {}, removeListener: () => {} },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} },
      },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      commands: { onCommand: { addListener: () => {}, removeListener: () => {} } },
      permissions: { onAdded: { addListener: () => {}, removeListener: () => {} } },
      scripting: {
        getRegisteredContentScripts: async () => Array.from(registeredScripts.values()),
        registerContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          const isPrepaint = scripts.some((s) => s.id === 'ctp-prepaint');
          if (isPrepaint && holdStartupPrepaint) {
            holdStartupPrepaint = false;
            await new Promise<void>((resolve) => {
              releaseStartupPrepaint = resolve;
            });
          }
          for (const s of scripts) {
            registeredScripts.set(String(s.id), s);
            if (s.id === 'ctp-prepaint' && Array.isArray(s.css)) {
              prepaintCssLog.push(String(s.css[0] ?? ''));
            }
          }
        },
        updateContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) {
            registeredScripts.set(String(s.id), s);
            if (s.id === 'ctp-prepaint' && Array.isArray(s.css)) {
              prepaintCssLog.push(String(s.css[0] ?? ''));
            }
          }
        },
        unregisterContentScripts: async (filter?: { ids?: string[] }) => {
          for (const id of filter?.ids ?? []) registeredScripts.delete(id);
        },
      },
    };

    try {
      vi.resetModules();
      const freshBg = await import('../src/background/testing');
      freshBg.clearFallbackCssCache();
      freshBg.initBackground();
      expect(onStartupListeners.length).toBeGreaterThan(0);

      // Fire browser onStartup (pauses inside registerContentScripts for ctp-prepaint with Mocha)
      onStartupListeners[onStartupListeners.length - 1]!();
      await vi.waitFor(
        () => {
          expect(releaseStartupPrepaint).not.toBeNull();
        },
        { timeout: 2000, interval: 5 },
      );

      // Concurrently update settings to Latte while onStartup is still paused in sideEffectsQueue!
      const updatePromise = freshBg.handleRuntimeMessage(
        { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
        { id: extId, url: `chrome-extension://${extId}/ui/popup/popup.html` },
      );

      // Release onStartup -> FIFO queue finishes startup (Mocha), then runs Latte sync AFTER it!
      (releaseStartupPrepaint as (() => void) | null)?.();
      const updRes = await updatePromise;
      expect(updRes.ok).toBe(true);
      await freshBg.backgroundState.sideEffectsQueue.enqueue(async () => {});

      expect(prepaintCssLog[prepaintCssLog.length - 1]).toContain('latte');
      expect(freshBg.backgroundState.lastSyncedPrepaintKey).toContain('latte');
      expect(freshBg.backgroundState.syncKeysHydrated).toBe(true);
      expect(String(sessionStore.get(WARM_CACHE_SETTINGS_KEY) ?? '')).toContain('latte');
    } finally {
      vi.resetModules();
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('returns honest { ok: false } on single-tab REAPPLY_THEME failures while preserving healthy single-tab and broadcast reapply (Round 18 #2)', async () => {
    const extId = 'r18-reapply-ext';
    const ownSender: BrowserMessageSender = {
      id: extId,
      url: `chrome-extension://${extId}/ui/popup/popup.html`,
    };
    const settings = createDefaultSettings();
    const tabsById = new Map<number, BrowserTab>([
      [10, { id: 10, url: 'chrome://settings' }],
      [11, { id: 11, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' }],
      [12, { id: 12, url: 'https://github.com/catppuccin/userstyle' }],
      [13, { id: 13, url: 'https://github.com/catppuccin/userstyle' }],
    ]);
    const setTitleTabs: number[] = [];
    const sentTabMessages: Array<{ tabId: number; msg: Record<string, unknown> }> = [];
    const executeScriptTabs: number[] = [];
    const healthyDiag = {
      hostname: 'github.com',
      enabled: true,
      activeEngine: 'curated' as const,
      adapterId: 'github',
      adapterName: 'GitHub',
      flavor: 'mocha' as const,
      accent: 'mauve' as const,
      injectionMs: 0.9,
      styleBytes: 14000,
      adaptiveNodesStyled: 0,
    };

    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: settings }),
          set: async () => {},
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        get: async (tabId: number) => {
          const tab = tabsById.get(tabId);
          if (!tab) {
            throw new Error(`No tab with id: ${tabId}`);
          }
          return tab;
        },
        query: async () => Array.from(tabsById.values()),
        sendMessage: async (tabId: number, msg: Record<string, unknown>) => {
          sentTabMessages.push({ tabId, msg });
          if (tabId === 11) {
            throw new Error('Could not establish connection. Receiving end does not exist.');
          }
          if (tabId === 12) {
            return { ok: true, diagnostics: null };
          }
          if (tabId === 13) {
            return { ok: true, diagnostics: healthyDiag };
          }
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async (injection: { target: { tabId: number } }) => {
          executeScriptTabs.push(injection.target.tabId);
          if (injection.target.tabId === 11) {
            throw new Error('The extensions gallery cannot be scripted.');
          }
          return [];
        },
      },
      action: {
        setTitle: async (details: { tabId?: number }) => {
          if (typeof details.tabId === 'number') {
            setTitleTabs.push(details.tabId);
          }
        },
        setBadgeText: async () => {},
      },
    };

    try {
      const bg = createBackgroundState();

      // 1. Missing tab -> { ok: false, error } without calling setTitle
      const missingRes = await handleRuntimeMessageInState(
        bg,
        { type: 'REAPPLY_THEME', tabId: 999 },
        ownSender,
      );
      expect(missingRes).toEqual({
        ok: false,
        error: 'Unable to apply theme to this tab.',
      });
      expect(setTitleTabs).toEqual([]);

      // 2. Non-themeable chrome://settings -> updates title with null & returns { ok: false, error }
      const chromeUrlRes = await handleRuntimeMessageInState(
        bg,
        { type: 'REAPPLY_THEME', tabId: 10 },
        ownSender,
      );
      expect(chromeUrlRes).toEqual({
        ok: false,
        error: 'Unable to apply theme to this tab.',
      });
      expect(setTitleTabs).toContain(10);

      // 3. Restricted webstore host where sendMessage + executeScript retry both fail -> { ok: false, error }
      const failedInjectRes = await handleRuntimeMessageInState(
        bg,
        { type: 'REAPPLY_THEME', tabId: 11 },
        ownSender,
      );
      expect(failedInjectRes).toEqual({
        ok: false,
        error: 'Unable to apply theme to this tab.',
      });
      expect(executeScriptTabs).toContain(11);
      expect(setTitleTabs).toContain(11);

      // 4. Tab replying { ok: true, diagnostics: null } -> treated as failure ({ ok: false, error })
      const nullDiagRes = await handleRuntimeMessageInState(
        bg,
        { type: 'REAPPLY_THEME', tabId: 12 },
        ownSender,
      );
      expect(nullDiagRes).toEqual({
        ok: false,
        error: 'Unable to apply theme to this tab.',
      });
      expect(setTitleTabs).toContain(12);

      // 5. Healthy tab -> { ok: true, diagnostics } with live diagnostics
      const okRes = await handleRuntimeMessageInState(
        bg,
        { type: 'REAPPLY_THEME', tabId: 13 },
        ownSender,
      );
      expect(okRes.ok).toBe(true);
      expect('diagnostics' in okRes && okRes.diagnostics?.hostname).toBe('github.com');
      expect('diagnostics' in okRes && okRes.diagnostics?.activeEngine).toBe('curated');

      // 6. Broadcast REAPPLY_THEME (no tabId) continues working across themeable open tabs
      const sentBeforeBroadcast = sentTabMessages.length;
      const broadcastRes = await handleRuntimeMessageInState(
        bg,
        { type: 'REAPPLY_THEME' },
        ownSender,
      );
      expect(broadcastRes).toEqual({ ok: true });
      const broadcastTargets = sentTabMessages
        .slice(sentBeforeBroadcast)
        .map((entry) => entry.tabId);
      expect(broadcastTargets).toContain(13);
      expect(broadcastTargets).not.toContain(10);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('signals previousCssUnknown: true after same-worker-session clearFallbackCssForTab() and removes only the orphaned backdrop on follow-up REMOVE_CSS_FALLBACK (Round 22 #1)', async () => {
    const extId = 'r22-csp-clear-ext';
    const tabSender: BrowserMessageSender = {
      id: extId,
      frameId: 0,
      documentId: 'doc-live-42',
      url: 'https://strict-csp.example/app',
      tab: { id: 42, url: 'https://strict-csp.example/app' },
    };
    const ops: Array<{ op: 'insert' | 'remove'; css: string }> = [];
    const prevChrome = (globalThis as Record<string, unknown>).chrome;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: extId, lastError: undefined },
      scripting: {
        insertCSS: async (inj: ScriptingCssInjection) => {
          ops.push({ op: 'insert', css: inj.css ?? '' });
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          ops.push({ op: 'remove', css: inj.css ?? '' });
        },
      },
    };

    try {
      const bg = createBackgroundState();
      const backdrop = '.ctp-backdrop{background:#1e1e2e}';
      const fullTheme = '.ctp-full{background:#1e1e2e;color:#cdd6f4}';
      const nextTheme = '.ctp-next{background:#eff1f5;color:#4c4f69}';

      // 1. Initial document_start instant backdrop insert
      const r1 = await handleInsertCssFallback(bg, { css: backdrop }, tabSender);
      expect(r1.ok).toBe(true);
      expect('workerSessionId' in r1 && r1.workerSessionId).toBe(bg.workerSessionId);
      expect('previousCssUnknown' in r1 ? r1.previousCssUnknown : undefined).toBeUndefined();

      // 2. Simulate tabs.onUpdated(status: 'loading') clearing fallbackCssByFrame within the SAME worker session
      clearFallbackCssForTab(bg, 42);
      expect(bg.fallbackCssByFrame.size).toBe(0);

      // 3. Steady-state hot-swap omits previousCss & sends same workerSessionId -> MUST signal previousCssUnknown: true!
      const r2 = await handleInsertCssFallback(
        bg,
        { css: fullTheme, expectedWorkerSessionId: bg.workerSessionId },
        tabSender,
      );
      expect(r2.ok).toBe(true);
      expect('workerSessionId' in r2 && r2.workerSessionId).toBe(bg.workerSessionId);
      expect('previousCssUnknown' in r2 && r2.previousCssUnknown).toBe(true);

      // 4. Content script follows up with REMOVE_CSS_FALLBACK(previousCss: backdrop) -> removes ONLY backdrop & preserves fullTheme tracking!
      const remRes = await handleRemoveCssFallback(bg, { previousCss: backdrop }, tabSender);
      expect(remRes).toEqual({ ok: true, removed: true });
      expect(ops).toEqual([
        { op: 'insert', css: backdrop },
        { op: 'insert', css: fullTheme },
        { op: 'remove', css: backdrop },
      ]);
      expect(bg.fallbackCssByFrame.get('42:0')?.css).toBe(fullTheme);

      // 5. Next steady-state hot-swap removes fullTheme inline cleanly with previousCssUnknown omitted
      const r3 = await handleInsertCssFallback(
        bg,
        { css: nextTheme, expectedWorkerSessionId: bg.workerSessionId },
        tabSender,
      );
      expect(r3.ok).toBe(true);
      expect('previousCssUnknown' in r3 ? r3.previousCssUnknown : undefined).toBeUndefined();
      expect(ops.slice(3)).toEqual([
        { op: 'insert', css: nextTheme },
        { op: 'remove', css: fullTheme },
      ]);
      expect(bg.fallbackCssByFrame.get('42:0')?.css).toBe(nextTheme);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('prevents warm-cache subframe fallback to top-frame sender.tab.url and keeps tab titles accurate across adaptiveFallback/disabledAdapters toggles (Round 23 #2 & #3)', async () => {
    const extId = 'r23-iso-title-ext';
    let storedSettings: ExtensionSettings = createDefaultSettings();
    const sessionStore = new Map<string, unknown>();
    const titleHistory: Array<{ tabId: number; title: string }> = [];
    const registeredScripts = new Map<string, Record<string, unknown>>();
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    const openTabs: BrowserTab[] = [
      { id: 1, url: 'https://example.com/article' },
      { id: 2, url: 'https://github.com/catppuccin/userstyle' },
    ];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: storedSettings }),
          set: async (items: Record<string, unknown>) => {
            if (STORAGE_KEY in items) {
              storedSettings = items[STORAGE_KEY] as ExtensionSettings;
            }
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => openTabs,
      },
      action: {
        setBadgeText: async () => {},
        setTitle: async (details: { tabId?: number; title: string }) => {
          if (typeof details.tabId === 'number') {
            titleHistory.push({ tabId: details.tabId, title: details.title });
          }
        },
      },
      scripting: {
        getRegisteredContentScripts: async () => Array.from(registeredScripts.values()),
        registerContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) registeredScripts.set(String(s.id), s);
        },
        updateContentScripts: async (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) registeredScripts.set(String(s.id), s);
        },
        unregisterContentScripts: async (filter?: { ids?: string[] }) => {
          for (const id of filter?.ids ?? []) registeredScripts.delete(id);
        },
      },
    };

    try {
      // --- Part 1 (Defect #2a): Subframe origin isolation (never fall back to top-frame sender.tab.url) ---
      const bg = createBackgroundState();
      bg.syncKeysHydrated = true;
      const topSender: BrowserMessageSender = {
        id: extId,
        frameId: 0,
        url: 'https://site-a.example/dashboard',
        tab: { id: 1, url: 'https://site-a.example/dashboard' },
      };
      const topEntry = {
        v: 2 as const,
        extVersion: '1.2.0',
        hostname: 'site-a.example',
        enabled: true,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        oledCrust: false,
        isDark: true,
        baseBg: '#1e1e2e',
        engine: 'adaptive' as const,
        styleIds: [],
        urlBucket: 'default',
        customCssHash: '',
        css: '.top-secret{color:#cdd6f4}',
        savedAt: Date.now(),
      };
      expect(await handleSetWarmCache(bg, { urlBucket: 'default', entry: topEntry }, topSender)).toEqual({
        ok: true,
        stored: true,
      });

      const opaqueSubframeUrls: ReadonlyArray<string | undefined> = [
        undefined,
        'about:blank',
        'blob:https://site-a.example/00000000-0000-0000-0000-000000000000',
        'data:text/html,<h1>sandboxed</h1>',
      ];
      for (const frameUrl of opaqueSubframeUrls) {
        const subSender: BrowserMessageSender = {
          id: extId,
          frameId: 5,
          ...(frameUrl !== undefined ? { url: frameUrl } : {}),
          tab: { id: 1, url: 'https://site-a.example/dashboard' },
        };

        // GET_WARM_CACHE from opaque subframe MUST NOT read top-frame entry!
        expect(
          await handleGetWarmCache(bg, { urlBucket: 'default', expectedExtVersion: '1.2.0' }, subSender),
          `GET from subframe url=${String(frameUrl)}`,
        ).toEqual({ ok: true, entry: null });

        // SET_WARM_CACHE from opaque subframe MUST fail closed without writing to top-frame origin!
        expect(
          await handleSetWarmCache(bg, { urlBucket: 'default', entry: topEntry }, subSender),
          `SET from subframe url=${String(frameUrl)}`,
        ).toEqual({ ok: false, error: 'Warm cache requires an http(s) page origin.' });

        // CLEAR_WARM_CACHE from opaque subframe MUST NOT evict top-frame entry!
        await handleClearWarmCache(bg, { urlBucket: 'default' }, subSender);
      }

      // Top-frame warm cache entry MUST still be intact after all opaque subframe attempts!
      const topReadBack = await handleGetWarmCache(
        bg,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        topSender,
      );
      expect(topReadBack.ok && 'entry' in topReadBack && topReadBack.entry?.css).toBe(
        '.top-secret{color:#cdd6f4}',
      );

      // --- Part 2 (Defect #3): computeTabTitle() + buildTitleSettingsKey() ---
      const curatedOnlySettings: ExtensionSettings = {
        ...createDefaultSettings(),
        adaptiveFallback: false,
      };
      expect(
        computeTabTitle(curatedOnlySettings, 'https://example.com/article', null),
      ).toBe('Catppuccin Web Theme — Inactive on example.com');

      const curatedRuleSettings: ExtensionSettings = {
        ...createDefaultSettings(),
        siteRules: {
          'example.com': createDefaultSiteRule('example.com', { enabled: true, mode: 'curated' }),
        },
      };
      expect(
        computeTabTitle(curatedRuleSettings, 'https://example.com/article', null),
      ).toBe('Catppuccin Web Theme — Inactive on example.com');

      const disabledGithubSettings: ExtensionSettings = {
        ...createDefaultSettings(),
        adaptiveFallback: false,
        disabledAdapters: ['github'],
      };
      expect(
        computeTabTitle(disabledGithubSettings, 'https://github.com/catppuccin/userstyle', null),
      ).toBe('Catppuccin Web Theme — Inactive on github.com');

      // Enabled curated site under adaptiveFallback: false still shows active flavor title
      expect(
        computeTabTitle(curatedOnlySettings, 'https://github.com/catppuccin/userstyle', null),
      ).toContain('Catppuccin Mocha (Mauve) — github.com');

      // Toggling adaptiveFallback & disabledAdapters via syncSettingsSideEffects() MUST refresh open tab titles!
      await syncSettingsSideEffects(bg, storedSettings);
      const countAfterInit = titleHistory.length;
      expect(countAfterInit).toBeGreaterThanOrEqual(2);

      // Toggle adaptiveFallback: true -> false -> refreshes example.com to Inactive!
      storedSettings = curatedOnlySettings;
      resetSettingsCache();
      await syncSettingsSideEffects(bg, curatedOnlySettings);
      const afterAdaptiveOff = titleHistory.slice(countAfterInit);
      expect(afterAdaptiveOff).toContainEqual({
        tabId: 1,
        title: 'Catppuccin Web Theme — Inactive on example.com',
      });

      // Toggle disabledAdapters: [] -> ['github'] -> refreshes github.com to Inactive!
      const countBeforeDisableGh = titleHistory.length;
      storedSettings = disabledGithubSettings;
      resetSettingsCache();
      await syncSettingsSideEffects(bg, disabledGithubSettings);
      const afterDisableGh = titleHistory.slice(countBeforeDisableGh);
      expect(afterDisableGh).toContainEqual({
        tabId: 2,
        title: 'Catppuccin Web Theme — Inactive on github.com',
      });
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('rejects oversize previousCss (> 2 MiB ASCII and multi-byte UTF-8) in BOTH handleInsertCssFallback() and handleRemoveCssFallback() before sanitization or scripting calls (Round 24 #4)', async () => {
    const extId = 'r24-prev-css-cap-ext';
    const tabSender: BrowserMessageSender = {
      id: extId,
      frameId: 0,
      documentId: 'doc-cap-99',
      url: 'https://csp.example/',
      tab: { id: 99, url: 'https://csp.example/' },
    };
    const insertSpy = vi.fn(async () => {});
    const removeSpy = vi.fn(async () => {});
    const prevChrome = (globalThis as Record<string, unknown>).chrome;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: extId, lastError: undefined },
      scripting: {
        insertCSS: insertSpy,
        removeCSS: removeSpy,
      },
    };

    try {
      const bg = createBackgroundState();
      const oversizeAsciiPrev = 'a'.repeat(MAX_FALLBACK_CSS_BYTES + 1);
      // Multi-byte UTF-8 string whose UTF-16 length is < 2 MiB (~700k chars) but UTF-8 byte length is > 2 MiB (3 bytes/char)!
      const oversizeUtf8Prev = '€'.repeat(Math.floor(MAX_FALLBACK_CSS_BYTES / 3) + 100);
      expect(oversizeUtf8Prev.length).toBeLessThan(MAX_FALLBACK_CSS_BYTES);
      expect(new TextEncoder().encode(oversizeUtf8Prev).byteLength).toBeGreaterThan(
        MAX_FALLBACK_CSS_BYTES,
      );

      for (const [label, payload] of [
        ['ASCII > 2 MiB', oversizeAsciiPrev],
        ['UTF-8 > 2 MiB', oversizeUtf8Prev],
      ] as const) {
        const insRes = await handleInsertCssFallback(
          bg,
          { css: '.ok{color:#cdd6f4}', previousCss: payload },
          tabSender,
        );
        expect(insRes.ok, `handleInsertCssFallback rejects ${label}`).toBe(false);
        expect('error' in insRes && insRes.error).toMatch(/maximum allowed size/i);

        const remRes = await handleRemoveCssFallback(bg, { previousCss: payload }, tabSender);
        expect(remRes.ok, `handleRemoveCssFallback rejects ${label}`).toBe(false);
        expect('error' in remRes && remRes.error).toMatch(/maximum allowed size/i);
      }

      expect(insertSpy).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(bg.fallbackCssByFrame.size).toBe(0);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('keeps computeTabTitle() as Inactive (never Disabled) after receiving activeEngine=off diagnostics on enabled-but-unadapted tabs (Round 25 #2)', () => {
    const offExampleDiag = {
      hostname: 'example.com',
      enabled: false,
      activeEngine: 'off' as const,
      adapterId: null,
      adapterName: null,
      flavor: 'mocha' as const,
      accent: 'mauve' as const,
      injectionMs: 0.2,
      styleBytes: 0,
      adaptiveNodesStyled: 0,
    };

    // 1. Site enabled + adaptiveFallback: false -> Inactive both before AND after diagnostics
    const adaptiveOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: false,
    };
    expect(computeTabTitle(adaptiveOffSettings, 'https://example.com/page', null)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );
    expect(computeTabTitle(adaptiveOffSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );

    // 2. Site enabled + mode: 'curated' on unadapted site -> Inactive both before AND after diagnostics
    const curatedOnlySiteSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'example.com': createDefaultSiteRule('example.com', { enabled: true, mode: 'curated' }),
      },
    };
    expect(computeTabTitle(curatedOnlySiteSettings, 'https://example.com/page', null)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );
    expect(computeTabTitle(curatedOnlySiteSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );

    // 3. Disabled curated adapter + adaptiveFallback: false -> Inactive both before AND after diagnostics
    const disabledGhSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: false,
      disabledAdapters: ['github'],
    };
    const offGhDiag = { ...offExampleDiag, hostname: 'github.com' };
    expect(computeTabTitle(disabledGhSettings, 'https://github.com/org/repo', null)).toBe(
      'Catppuccin Web Theme — Inactive on github.com',
    );
    expect(computeTabTitle(disabledGhSettings, 'https://github.com/org/repo', offGhDiag)).toBe(
      'Catppuccin Web Theme — Inactive on github.com',
    );

    // 4. Actually disabled site rule -> Disabled; globally paused -> Paused
    const disabledSiteSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'example.com': createDefaultSiteRule('example.com', { enabled: false, mode: 'off' }),
      },
    };
    expect(computeTabTitle(disabledSiteSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Disabled on example.com',
    );
    const globalOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: false,
    };
    expect(computeTabTitle(globalOffSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Disabled globally',
    );
  });

  it('caches diagnostics-derived toolbar tooltips across tabs.onActivated/onUpdated and clears cleanly on navigation or tab removal (Round 27 #4)', async () => {
    const titleCalls: Array<{ tabId: number; title: string }> = [];
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'r27-title-cache-ext', lastError: undefined },
      action: {
        setTitle: async (details: { tabId?: number; title: string }) => {
          if (typeof details.tabId === 'number') {
            titleCalls.push({ tabId: details.tabId, title: details.title });
          }
        },
        setBadgeText: async () => {},
      },
    };

    try {
      const bg = createBackgroundState();
      const autoSettings: ExtensionSettings = {
        ...createDefaultSettings(),
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'mocha',
        accent: 'mauve',
      };
      const ghTab: BrowserTab = { id: 7, url: 'https://github.com/catppuccin/userstyle' };
      const ghLatteDiag = {
        hostname: 'github.com',
        enabled: true,
        activeEngine: 'curated' as const,
        adapterId: 'github',
        adapterName: 'GitHub',
        flavor: 'latte' as const,
        accent: 'mauve' as const,
        injectionMs: 0.8,
        styleBytes: 15000,
        adaptiveNodesStyled: 0,
      };

      // 1. Explicit diagnostics from GET_TAB_DIAGNOSTICS / REAPPLY_THEME sets resolved Latte • GitHub title & caches it
      await updateTitleForTabInState(bg, ghTab, autoSettings, ghLatteDiag);
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 7,
        title: 'Catppuccin Latte (Mauve) • GitHub — github.com',
      });

      // 2. Subsequent tabs.onActivated / tabs.onUpdated (diagnostics omitted) preserves exact title with 0 redundant IPC!
      const callsBeforeActivate = titleCalls.length;
      await updateTitleForTabInState(bg, ghTab, autoSettings);
      expect(titleCalls).toHaveLength(callsBeforeActivate);
      expect(bg.lastTitleByTab.get(7)).toBe('Catppuccin Latte (Mauve) • GitHub — github.com');

      // 3. Settings change (accent -> blue) invalidates non-nonThemeable cached diagnostics cleanly
      const blueAutoSettings: ExtensionSettings = { ...autoSettings, accent: 'blue' };
      await updateTitleForTabInState(bg, ghTab, blueAutoSettings);
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 7,
        title: 'Catppuccin Auto (System) (Blue) — github.com',
      });
      expect(bg.tabDiagnosticsCache.has(7)).toBe(false);

      // 4. nonThemeableDocument PDF tab preserves 'Inactive on example.com' across tabs.onActivated AND flavor changes
      const pdfTab: BrowserTab = { id: 8, url: 'https://example.com/report.pdf' };
      const pdfDiag = {
        hostname: 'example.com',
        enabled: false,
        activeEngine: 'off' as const,
        adapterId: null,
        adapterName: null,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        injectionMs: 0,
        styleBytes: 0,
        adaptiveNodesStyled: 0,
        nonThemeableDocument: true,
      };
      const mochaSettings = createDefaultSettings();
      const latteSettings: ExtensionSettings = { ...mochaSettings, flavor: 'latte' };

      await updateTitleForTabInState(bg, pdfTab, mochaSettings, pdfDiag);
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 8,
        title: 'Catppuccin Web Theme — Inactive on example.com',
      });

      // Preserved across tabs.onActivated AND flavor change (mocha -> latte)
      const callsBeforePdfChecks = titleCalls.length;
      await updateTitleForTabInState(bg, pdfTab, mochaSettings);
      await updateTitleForTabInState(bg, pdfTab, latteSettings);
      expect(titleCalls).toHaveLength(callsBeforePdfChecks);
      expect(bg.lastTitleByTab.get(8)).toBe('Catppuccin Web Theme — Inactive on example.com');

      // 5. Navigation to HTML URL OR clearTabDiagnosticsCacheForTab clears cache -> active theme tooltip restores!
      clearTabDiagnosticsCacheForTab(bg, 8);
      expect(bg.tabDiagnosticsCache.has(8)).toBe(false);
      await updateTitleForTabInState(
        bg,
        { id: 8, url: 'https://example.com/index.html' },
        latteSettings,
      );
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 8,
        title: 'Catppuccin Latte (Mauve) — example.com',
      });
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('rejects curated subframe enabled:false warm-cache tombstone when origin allows adaptive mode, preserving top-frame adaptive warm cache (Round 28 #4)', async () => {
    const extId = 'r28-subframe-tombstone-ext';
    const discordAdaptiveSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'discord.com': createDefaultSiteRule('discord.com', { enabled: true, mode: 'adaptive' }),
      },
    };
    const sessionStore = new Map<string, unknown>();
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: extId, lastError: undefined },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: discordAdaptiveSettings }),
          set: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    };

    try {
      const bg = createBackgroundState();
      const topDiscordSender: BrowserMessageSender = {
        id: extId,
        frameId: 0,
        url: 'https://discord.com/channels/@me',
        tab: { id: 1, url: 'https://discord.com/channels/@me' },
      };
      const adaptiveEntry = {
        v: 2 as const,
        extVersion: '1.2.0',
        hostname: 'discord.com',
        enabled: true,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        oledCrust: false,
        isDark: true,
        baseBg: '#1e1e2e',
        engine: 'adaptive' as const,
        styleIds: [],
        urlBucket: 'default',
        customCssHash: '',
        css: 'html[data-ctp-engine="adaptive"]{background:#1e1e2e}',
        savedAt: Date.now(),
      };

      // 1. Top-frame discord.com stores its Adaptive warm cache entry in bucket 'default'
      expect(
        await handleSetWarmCache(bg, { urlBucket: 'default', entry: adaptiveEntry }, topDiscordSender),
      ).toEqual({ ok: true, stored: true });

      // 2. Embedded discord.com/widget subframe attempts to write an enabled:false tombstone -> MUST be rejected (stored: false)!
      const widgetSubframeSender: BrowserMessageSender = {
        id: extId,
        frameId: 1,
        url: 'https://discord.com/widget?id=12345',
        tab: { id: 2, url: 'https://community.example/home' },
      };
      const tombstoneRes = await handleSetWarmCache(
        bg,
        {
          urlBucket: 'default',
          entry: {
            ...adaptiveEntry,
            enabled: false,
            engine: 'off',
            css: '',
          },
        },
        widgetSubframeSender,
      );
      expect(tombstoneRes).toEqual({ ok: true, stored: false });

      // 3. Top-frame discord.com adaptive warm-cache entry MUST remain intact!
      const readBack = await handleGetWarmCache(
        bg,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        topDiscordSender,
      );
      expect(readBack.ok && 'entry' in readBack && readBack.entry?.enabled).toBe(true);
      expect(readBack.ok && 'entry' in readBack && readBack.entry?.engine).toBe('adaptive');
      expect(readBack.ok && 'entry' in readBack && readBack.entry?.css).toBe(adaptiveEntry.css);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('treats disabled primary with overlayOnly style (twitch disabled, seventv-twitch enabled) as non-curated across tabNeedsAdaptiveRuntime, ENSURE_ADAPTIVE_RUNTIME, injectRuntimeIntoTab, and computeTabTitle (Round 29 #1/#2/#6)', async () => {
    const extId = 'r29-overlay-only-ext';
    const twitchUrl = 'https://www.twitch.tv/shroud';
    const twitchHost = 'www.twitch.tv';

    const adaptiveOnSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      disabledAdapters: ['twitch'],
    };
    const adaptiveOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: false,
      disabledAdapters: ['twitch'],
    };
    const curatedOnlySettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      disabledAdapters: ['twitch'],
      siteRules: {
        'twitch.tv': createDefaultSiteRule('twitch.tv', {
          enabled: true,
          mode: 'curated',
        }),
      },
    };
    const enabledTwitchSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      disabledAdapters: [],
    };

    // 1. tabNeedsAdaptiveRuntime checks primaryId === null (NOT styleIds.length === 0)
    expect(tabNeedsAdaptiveRuntime(adaptiveOnSettings, twitchUrl, twitchHost)).toBe(true);
    expect(tabNeedsAdaptiveRuntime(enabledTwitchSettings, twitchUrl, twitchHost)).toBe(false);
    expect(tabNeedsAdaptiveRuntime(adaptiveOffSettings, twitchUrl, twitchHost)).toBe(false);
    expect(tabNeedsAdaptiveRuntime(curatedOnlySettings, twitchUrl, twitchHost)).toBe(false);

    // 2. computeTabTitle reports Inactive when primary twitch is disabled and adaptive is off or curated-only
    expect(computeTabTitle(adaptiveOffSettings, twitchUrl, null)).toBe(
      'Catppuccin Web Theme — Inactive on www.twitch.tv',
    );
    expect(computeTabTitle(curatedOnlySettings, twitchUrl, null)).toBe(
      'Catppuccin Web Theme — Inactive on www.twitch.tv',
    );
    expect(computeTabTitle(enabledTwitchSettings, twitchUrl, null)).toContain('www.twitch.tv');
    expect(computeTabTitle(enabledTwitchSettings, twitchUrl, null)).not.toContain('Inactive');

    // 3. ENSURE_ADAPTIVE_RUNTIME & injectRuntimeIntoTab both inject adaptive.js cleanly
    const executeCalls: Array<{
      target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
      files?: string[];
    }> = [];
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: extId, lastError: undefined },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: adaptiveOnSettings }),
          set: async () => {},
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        executeScript: async (details: {
          target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
          files?: string[];
        }) => {
          executeCalls.push(details);
          return [];
        },
      },
    };

    try {
      const bg = createBackgroundState();
      const sender: BrowserMessageSender = {
        id: extId,
        frameId: 0,
        url: twitchUrl,
        tab: { id: 42, url: twitchUrl },
      };

      const ensureRes = await handleRuntimeMessageInState(
        bg,
        { type: 'ENSURE_ADAPTIVE_RUNTIME' },
        sender,
      );
      expect(ensureRes).toEqual({ ok: true, injected: true });
      expect(executeCalls).toEqual([
        {
          target: { tabId: 42, frameIds: [0] },
          files: ['adaptive.js'],
        },
      ]);

      // injectRuntimeIntoTab injects adaptive.js strictly BEFORE content.js
      executeCalls.length = 0;
      const injected = await injectRuntimeIntoTab(42, twitchUrl, adaptiveOnSettings);
      expect(injected).toBe(true);
      expect(executeCalls.map((c) => c.files)).toEqual([['adaptive.js'], ['content.js']]);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('respects hostPermissionsGranted and browser-scoped restricted store hosts in computeTabTitle, toggle-site shortcut, and onPermissionsRemoved (Round 30 #1)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevBrowser = (globalThis as Record<string, unknown>).browser;
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'mocha',
      accent: 'mauve',
      autoSystemTheme: false,
    };
    const makeAdaptiveDiag = (hostname: string): PageDiagnostics => ({
      hostname,
      enabled: true,
      activeEngine: 'adaptive',
      adapterId: null,
      adapterName: null,
      flavor: 'mocha',
      accent: 'mauve',
      injectionMs: 1.0,
      styleBytes: 1200,
      adaptiveNodesStyled: 10,
    });

    try {
      // 1. Direct computeTabTitle checks on Chrome vs Firefox
      delete (globalThis as Record<string, unknown>).browser;
      (globalThis as Record<string, unknown>).chrome = { runtime: { id: 'r30-chrome-ext' } };

      // Ungranted host permissions (!diagnostics && !hostPermissionsGranted) -> 'Site access needed'
      expect(computeTabTitle(settings, 'https://example.com/', null, false)).toBe(
        'Catppuccin Web Theme — Site access needed',
      );
      // Active diagnostics take precedence cleanly
      expect(
        computeTabTitle(settings, 'https://example.com/', makeAdaptiveDiag('example.com'), false),
      ).toBe('Catppuccin Mocha (Mauve) • Adaptive — example.com');

      // Chrome: chromewebstore.google.com restricted when !diagnostics; active if diagnostics !== null; AMO unrestricted
      expect(
        computeTabTitle(
          settings,
          'https://chromewebstore.google.com/detail/catppuccin/abc',
          null,
          true,
        ),
      ).toBe('Catppuccin Web Theme — Inactive on chromewebstore.google.com');
      expect(
        computeTabTitle(
          settings,
          'https://chromewebstore.google.com/detail/catppuccin/abc',
          makeAdaptiveDiag('chromewebstore.google.com'),
          true,
        ),
      ).toBe('Catppuccin Mocha (Mauve) • Adaptive — chromewebstore.google.com');
      expect(
        computeTabTitle(settings, 'https://addons.mozilla.org/en-US/firefox/', null, true),
      ).toBe('Catppuccin Mocha (Mauve) — addons.mozilla.org');

      // Firefox: addons.mozilla.org restricted when !diagnostics; active if diagnostics !== null; CWS unrestricted
      (globalThis as Record<string, unknown>).browser = {
        runtime: {
          id: 'r30-firefox-ext',
          getBrowserInfo: async () => ({ name: 'Firefox' }),
        },
      };
      expect(
        computeTabTitle(settings, 'https://addons.mozilla.org/en-US/firefox/', null, true),
      ).toBe('Catppuccin Web Theme — Inactive on addons.mozilla.org');
      expect(
        computeTabTitle(
          settings,
          'https://addons.mozilla.org/en-US/firefox/',
          makeAdaptiveDiag('addons.mozilla.org'),
          true,
        ),
      ).toBe('Catppuccin Mocha (Mauve) • Adaptive — addons.mozilla.org');
      expect(
        computeTabTitle(
          settings,
          'https://chromewebstore.google.com/detail/catppuccin/abc',
          null,
          true,
        ),
      ).toBe('Catppuccin Mocha (Mauve) — chromewebstore.google.com');

      // 2. Chrome initBackground(): toggle-site shortcut ignores chromewebstore.google.com (0 siteRules persisted)
      //    while still toggling ordinary web hosts
      delete (globalThis as Record<string, unknown>).browser;
      resetSettingsCache();
      const chromeLocalStore: Record<string, unknown> = { [STORAGE_KEY]: settings };
      let chromeStorageSetCalls = 0;
      const chromeCommandListeners: Array<(command: string, tab?: BrowserTab) => void> = [];
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          id: 'r30-chrome-cmd-ext',
          getURL: (p: string) => `chrome-extension://r30-chrome-cmd-ext/${p}`,
          onInstalled: { addListener: () => {} },
          onStartup: { addListener: () => {} },
          onMessage: { addListener: () => {} },
        },
        storage: {
          local: {
            get: async () => ({ ...chromeLocalStore }),
            set: async (items: Record<string, unknown>) => {
              chromeStorageSetCalls++;
              Object.assign(chromeLocalStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        permissions: {
          contains: async () => true,
          onAdded: { addListener: () => {}, removeListener: () => {} },
          onRemoved: { addListener: () => {}, removeListener: () => {} },
        },
        tabs: {
          query: async () => [],
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
        },
        action: { setBadgeText: async () => {}, setTitle: async () => {} },
        commands: {
          onCommand: {
            addListener: (fn: (command: string, tab?: BrowserTab) => void) => {
              chromeCommandListeners.push(fn);
            },
          },
        },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };

      vi.resetModules();
      const freshChromeBg = await import('../src/background/testing');
      freshChromeBg.initBackground();
      expect(chromeCommandListeners.length).toBeGreaterThan(0);

      chromeCommandListeners[chromeCommandListeners.length - 1]!(
        'toggle-site',
        { id: 10, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(chromeStorageSetCalls).toBe(0);
      expect((chromeLocalStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});

      // Control: ordinary host toggles cleanly
      chromeCommandListeners[chromeCommandListeners.length - 1]!(
        'toggle-site',
        { id: 11, url: 'https://example.com/docs' },
      );
      await vi.waitFor(
        () => {
          expect(
            (chromeLocalStore[STORAGE_KEY] as ExtensionSettings).siteRules['example.com']?.enabled,
          ).toBe(false);
        },
        { timeout: 2000, interval: 5 },
      );

      // 3. Firefox initBackground(): toggle-site shortcut ignores addons.mozilla.org (0 siteRules persisted)
      //    AND onPermissionsRemoved clears tabDiagnosticsCache + refreshes open tab titles to 'Site access needed'!
      const ffLocalStore: Record<string, unknown> = { [STORAGE_KEY]: settings };
      let ffStorageSetCalls = 0;
      let ffHostPermsGranted = true;
      const ffOpenTabs: BrowserTab[] = [
        { id: 21, url: 'https://github.com/catppuccin/userstyle' },
      ];
      const ffTitleCalls: Array<{ tabId?: number; title: string }> = [];
      const ffCommandListeners: Array<(command: string, tab?: BrowserTab) => void> = [];
      const ffPermsRemovedListeners: Array<(perms: { origins?: string[] }) => void> = [];
      const ffApi = {
        runtime: {
          id: 'r30-firefox-cmd-ext',
          getURL: (p: string) => `moz-extension://r30-firefox-cmd-ext/${p}`,
          getBrowserInfo: async () => ({ name: 'Firefox' }),
          onInstalled: { addListener: () => {} },
          onStartup: { addListener: () => {} },
          onMessage: { addListener: () => {} },
        },
        storage: {
          local: {
            get: async () => ({ ...ffLocalStore }),
            set: async (items: Record<string, unknown>) => {
              ffStorageSetCalls++;
              Object.assign(ffLocalStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        permissions: {
          contains: async () => ffHostPermsGranted,
          onAdded: { addListener: () => {}, removeListener: () => {} },
          onRemoved: {
            addListener: (fn: (perms: { origins?: string[] }) => void) => {
              ffPermsRemovedListeners.push(fn);
            },
            removeListener: () => {},
          },
        },
        tabs: {
          query: async () => ffOpenTabs,
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
        },
        action: {
          setBadgeText: async () => {},
          setTitle: async (details: { tabId?: number; title: string }) => {
            ffTitleCalls.push(details);
          },
        },
        commands: {
          onCommand: {
            addListener: (fn: (command: string, tab?: BrowserTab) => void) => {
              ffCommandListeners.push(fn);
            },
          },
        },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };
      (globalThis as Record<string, unknown>).chrome = ffApi;
      (globalThis as Record<string, unknown>).browser = ffApi;

      vi.resetModules();
      const freshFfBg = await import('../src/background/testing');
      const freshFfScriptSync = await import('../src/background/script-sync');
      freshFfBg.initBackground();
      expect(ffCommandListeners.length).toBeGreaterThan(0);
      expect(ffPermsRemovedListeners.length).toBeGreaterThan(0);

      // toggle-site on addons.mozilla.org -> ignored (0 storage writes, 0 siteRules persisted)
      ffCommandListeners[ffCommandListeners.length - 1]!(
        'toggle-site',
        { id: 20, url: 'https://addons.mozilla.org/en-US/firefox/addon/catppuccin/' },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(ffStorageSetCalls).toBe(0);
      expect((ffLocalStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});

      // Seed active diagnostics cache for tab 21, then revoke host permissions via onPermissionsRemoved
      await freshFfScriptSync.updateTitleForTabInState(
        freshFfBg.backgroundState,
        ffOpenTabs[0]!,
        settings,
        {
          hostname: 'github.com',
          enabled: true,
          activeEngine: 'curated',
          adapterId: 'github',
          adapterName: 'GitHub',
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 0.9,
          styleBytes: 12000,
          adaptiveNodesStyled: 0,
        },
      );
      expect(freshFfBg.backgroundState.tabDiagnosticsCache.has(21)).toBe(true);
      expect(ffTitleCalls[ffTitleCalls.length - 1]).toEqual({
        tabId: 21,
        title: 'Catppuccin Mocha (Mauve) • GitHub — github.com',
      });

      ffHostPermsGranted = false;
      ffPermsRemovedListeners[ffPermsRemovedListeners.length - 1]!({
        origins: ['http://*/*', 'https://*/*'],
      });

      await vi.waitFor(
        () => {
          expect(freshFfBg.backgroundState.tabDiagnosticsCache.size).toBe(0);
          expect(ffTitleCalls[ffTitleCalls.length - 1]).toEqual({
            tabId: 21,
            title: 'Catppuccin Web Theme — Site access needed',
          });
        },
        { timeout: 2000, interval: 5 },
      );
    } finally {
      resetSettingsCache();
      vi.resetModules();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      if (prevBrowser === undefined) {
        delete (globalThis as Record<string, unknown>).browser;
      } else {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    }
  });

  it('rejects TOGGLE_SITE on browser-restricted store hosts via explicit hostname or tabId with 0 storage writes (Round 32 #1)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevBrowser = (globalThis as Record<string, unknown>).browser;
    const baseSettings = createDefaultSettings();

    try {
      // 1. Chrome: explicit hostname & tabId pointing to chromewebstore.google.com rejected with 0 writes
      delete (globalThis as Record<string, unknown>).browser;
      resetSettingsCache();
      const chromeStore: Record<string, unknown> = { [STORAGE_KEY]: baseSettings };
      let chromeSetCalls = 0;
      const chromeExtId = 'r32-chrome-toggle-ext';
      const chromePopupSender: BrowserMessageSender = {
        id: chromeExtId,
        url: `chrome-extension://${chromeExtId}/ui/popup/popup.html`,
      };
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          id: chromeExtId,
          getURL: (p: string) => `chrome-extension://${chromeExtId}/${p}`,
          lastError: undefined,
        },
        storage: {
          local: {
            get: async () => ({ ...chromeStore }),
            set: async (items: Record<string, unknown>) => {
              chromeSetCalls++;
              Object.assign(chromeStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        tabs: {
          get: async (tabId: number) =>
            tabId === 81
              ? { id: 81, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' }
              : undefined,
          query: async () => [],
        },
        action: { setBadgeText: async () => {}, setTitle: async () => {} },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };

      const chromeBg = createBackgroundState();
      expect(
        await handleRuntimeMessageInState(
          chromeBg,
          { type: 'TOGGLE_SITE', hostname: 'chromewebstore.google.com', enabled: false },
          chromePopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(
        await handleRuntimeMessageInState(
          chromeBg,
          { type: 'TOGGLE_SITE', tabId: 81, enabled: false },
          chromePopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(chromeSetCalls).toBe(0);
      expect((chromeStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});

      // 2. Firefox: explicit hostname & tabId pointing to addons.mozilla.org rejected with 0 writes
      resetSettingsCache();
      const ffStore: Record<string, unknown> = { [STORAGE_KEY]: baseSettings };
      let ffSetCalls = 0;
      const ffExtId = 'r32-firefox-toggle-ext';
      const ffPopupSender: BrowserMessageSender = {
        id: ffExtId,
        url: `moz-extension://${ffExtId}/ui/popup/popup.html`,
      };
      const ffApi = {
        runtime: {
          id: ffExtId,
          getURL: (p: string) => `moz-extension://${ffExtId}/${p}`,
          lastError: undefined,
          getBrowserInfo: async () => ({ name: 'Firefox' }),
        },
        storage: {
          local: {
            get: async () => ({ ...ffStore }),
            set: async (items: Record<string, unknown>) => {
              ffSetCalls++;
              Object.assign(ffStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        tabs: {
          get: async (tabId: number) =>
            tabId === 82
              ? { id: 82, url: 'https://addons.mozilla.org/en-US/firefox/addon/catppuccin/' }
              : undefined,
          query: async () => [],
        },
        action: { setBadgeText: async () => {}, setTitle: async () => {} },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };
      (globalThis as Record<string, unknown>).chrome = ffApi;
      (globalThis as Record<string, unknown>).browser = ffApi;

      const ffBg = createBackgroundState();
      expect(
        await handleRuntimeMessageInState(
          ffBg,
          { type: 'TOGGLE_SITE', hostname: 'addons.mozilla.org', enabled: false },
          ffPopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(
        await handleRuntimeMessageInState(
          ffBg,
          { type: 'TOGGLE_SITE', tabId: 82, enabled: false },
          ffPopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(ffSetCalls).toBe(0);
      expect((ffStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      if (prevBrowser === undefined) {
        delete (globalThis as Record<string, unknown>).browser;
      } else {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    }
  });
});
