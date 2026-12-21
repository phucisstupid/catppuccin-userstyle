import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import {
  backgroundState,
  computeTabTitle,
  createBackgroundState,
  handleRuntimeMessage,
} from '../src/background/testing';

import { syncSettingsSideEffects } from '../src/background/script-sync';

import {
  WARM_CACHE_PREFIX,
  WARM_CACHE_SETTINGS_KEY,
  handleClearWarmCache,
  handleGetWarmCache,
  handleSetWarmCache,
  purgeAllWarmCacheInState,
} from '../src/background/warm-cache';

import { type BrowserMessageSender, type BrowserTab } from '../src/shared/browser-api';
import {
  STORAGE_KEY,
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';

import { resetSettingsCache } from '../src/shared/storage';
import type { ExtensionSettings } from '../src/shared/types';
import {
  DEFAULT_BACKGROUND_TEST_TABS,
  installMockChromeEnv,
  resetBackgroundTestState,
  type MockChromeEnv,
} from './helpers/background-harness';

describe('background trusted warm cache', () => {
  let env: MockChromeEnv;

  beforeEach(() => {
    resetBackgroundTestState();
    env = installMockChromeEnv(DEFAULT_BACKGROUND_TEST_TABS);
  });

  afterEach(() => {
    resetBackgroundTestState();
    env.cleanup();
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
    const activeSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    }; // flavor: 'mocha', accent: 'mauve'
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
    const activeSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    };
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

  it('prevents warm-cache subframe fallback to top-frame sender.tab.url and keeps tab titles accurate across adaptiveFallback/disabledAdapters toggles', async () => {
    const extId = 'r23-iso-title-ext';
    let storedSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    };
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

  it('rejects curated subframe enabled:false warm-cache tombstone when origin allows adaptive mode, preserving top-frame adaptive warm cache', async () => {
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
});
