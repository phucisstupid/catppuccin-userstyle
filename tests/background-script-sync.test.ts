import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  backgroundState,
  clearFallbackCssCache,
  computeTabTitle,
  createBackgroundState,
  handleRuntimeMessage,
  initBackground,
  syncAdaptiveContentScript,
} from '../src/background/testing';
import { handleInsertCssFallback } from '../src/background/csp-fallback';
import { handleRuntimeMessageInState } from '../src/background/message-router';
import {
  SYNC_KEYS_SESSION_KEY,
  clearPersistedSyncKeys,
  hydrateSyncKeysFromSession,
  injectRuntimeIntoTab,
  syncSettingsSideEffects,
  tabNeedsAdaptiveRuntime,
} from '../src/background/script-sync';

import {
  WARM_CACHE_SETTINGS_KEY,
  handleClearWarmCache,
  handleGetWarmCache,
  handleSetWarmCache,
  purgeAllWarmCacheInState,
} from '../src/background/warm-cache';
import { ADAPTIVE_SCRIPT_ID } from '../src/shared/prepaint';

import {
  type BrowserMessageSender,
  type BrowserTab,
  type ScriptingCssInjection,
} from '../src/shared/browser-api';
import {
  STORAGE_KEY,
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';

import { resetSettingsCache } from '../src/shared/storage';
import type { ExtensionSettings } from '../src/shared/types';
import {
  DEFAULT_BACKGROUND_TEST_TABS,
  OWN_EXT_SENDER,
  installMockChromeEnv,
  resetBackgroundTestState,
  type MockChromeEnv,
} from './helpers/background-harness';

describe('background script sync, lifecycle & tab injection', () => {
  let env: MockChromeEnv;

  beforeEach(() => {
    resetBackgroundTestState();
    env = installMockChromeEnv(DEFAULT_BACKGROUND_TEST_TABS);
  });

  afterEach(() => {
    resetBackgroundTestState();
    env.cleanup();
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
          get: async () => ({
            [STORAGE_KEY]: { ...createDefaultSettings(), adaptiveFallback: true },
          }),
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

  it('supports UPSERT_SITE_RULE/REMOVE_SITE_RULE deltas, subframe topFrameHostname, per-origin CLEAR_WARM_CACHE epochs, and deferred lastSyncedKey retries', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const initial: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    };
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

  it('syncs ctp-adaptive registration, handles ENSURE_ADAPTIVE_RUNTIME, dispatches SPA URL_CHANGED on tabs.onUpdated, and prunes warmCacheOriginEpochs on purge', async () => {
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
          get: async () => ({
            [STORAGE_KEY]: { ...createDefaultSettings(), adaptiveFallback: true },
          }),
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
      // By default (adaptiveFallback: false, no adaptive siteRules), ctp-adaptive is unregistered!
      await syncAdaptiveContentScript(defaults);
      expect(registeredScripts.has(ADAPTIVE_SCRIPT_ID)).toBe(false);

      // 1. When adaptiveFallback=true, registers adaptive.js excluding curated hosts unless overridden to mode='adaptive'
      await syncAdaptiveContentScript({ ...defaults, adaptiveFallback: true });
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

  it('supports ENSURE_ADAPTIVE_RUNTIME { fallback: true }, Chrome documentIds CSP targeting with navigated-doc propagation, and SYNC_KEYS_SESSION_KEY persistence across SW restarts', async () => {
    const extId = 'r13-ext-id';
    let storedSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    };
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

  it('serializes overlapping A->B->A syncSettingsSideEffects() cleanly with coalesced hydration and suppresses curated subframe warm-cache on disabled top-frame sites', async () => {
    const extId = 'r16-ext-id';
    let storedSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    };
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

  it('serializes runtimeApi.onStartup strictly FIFO through backgroundState.sideEffectsQueue against concurrent UPDATE_SETTINGS', async () => {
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

  it('returns honest { ok: false } on single-tab REAPPLY_THEME failures while preserving healthy single-tab and broadcast reapply', async () => {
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

  it('treats disabled primary with overlayOnly style (twitch disabled, seventv-twitch enabled) as non-curated across tabNeedsAdaptiveRuntime, ENSURE_ADAPTIVE_RUNTIME, injectRuntimeIntoTab, and computeTabTitle', async () => {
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
});
