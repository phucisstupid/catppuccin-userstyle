import { vi } from 'vitest';
import { ADAPTER_METADATA } from '../../src/adapters/metadata';
import {
  clearFallbackCssCache,
  clearStyleBundleCache,
  clearTabTitleCache,
  registerBackgroundAdapters,
  setStyleBundleLoader,
} from '../../src/background/testing';
import type {
  BrowserMessageSender,
  BrowserTab,
  ScriptingCssInjection,
} from '../../src/shared/browser-api';
import { resetSettingsCache } from '../../src/shared/storage';

export interface MockChromeEnv {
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

export const OWN_EXT_SENDER: BrowserMessageSender = {
  id: 'catppuccin-test-id',
  url: 'chrome-extension://catppuccin-test-id/ui/popup/popup.html',
};

export const DEFAULT_BACKGROUND_TEST_TABS: readonly BrowserTab[] = [
  { id: 1, url: 'https://github.com/catppuccin', active: true },
  { id: 2, url: 'https://gist.github.com/demo', active: false },
  { id: 3, url: 'https://example.com/', active: false },
  { id: 4, url: 'chrome://extensions', active: false },
];

export function resetBackgroundTestState(): void {
  resetSettingsCache();
  clearFallbackCssCache();
  clearStyleBundleCache();
  clearTabTitleCache();
  setStyleBundleLoader(null);
  registerBackgroundAdapters(ADAPTER_METADATA);
}

export function installMockChromeEnv(
  initialTabs: readonly BrowserTab[] = [],
): MockChromeEnv {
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

  return {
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
}
