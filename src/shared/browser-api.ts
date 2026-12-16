/**
 * Thin, zero-dependency cross-browser WebExtension Promise API wrapper.
 * Works seamlessly in Chrome MV3 (`chrome.*`), Firefox MV3 (`browser.*`),
 * and degrades gracefully in non-extension environments (e.g. Vitest).
 */

export interface BrowserTab {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  windowId?: number;
  status?: string;
}

export interface BrowserMessageSender {
  id?: string;
  url?: string;
  tab?: BrowserTab;
  frameId?: number;
}

export interface StorageChangeEntry<T = unknown> {
  oldValue?: T;
  newValue?: T;
}

export type StorageChangesMap = Record<string, StorageChangeEntry>;

export interface TabQueryInfo {
  active?: boolean;
  currentWindow?: boolean;
  url?: string | string[];
}

export interface InstalledDetails {
  reason: string;
  previousVersion?: string;
}

export interface BadgeDetails {
  text?: string;
  color?: string | [number, number, number, number];
  title?: string;
  tabId?: number;
}

export interface ScriptingCssInjection {
  readonly target: {
    readonly tabId: number;
    readonly frameIds?: number[];
    readonly allFrames?: boolean;
  };
  readonly css: string;
  readonly origin?: 'AUTHOR' | 'USER';
}

export interface RegisteredContentScript {
  readonly id: string;
  readonly matches?: string[];
  readonly excludeMatches?: string[];
  readonly css?: string[];
  readonly js?: string[];
  readonly runAt?: 'document_start' | 'document_end' | 'document_idle';
  readonly allFrames?: boolean;
  readonly persistAcrossSessions?: boolean;
}

export interface ContentScriptFilter {
  readonly ids?: string[];
}

export interface ScriptingScriptExecution {
  readonly target: {
    readonly tabId: number;
    readonly frameIds?: number[];
    readonly allFrames?: boolean;
  };
  readonly files: string[];
}

// Minimal internal runtime shape to avoid requiring @types/chrome or webextension-polyfill.
interface RawStorageArea {
  get(
    keys?: string | string[] | Record<string, unknown> | null,
    cb?: (items: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown>> | void;
  set(
    items: Record<string, unknown>,
    cb?: () => void,
  ): Promise<void> | void;
  remove(
    keys: string | string[],
    cb?: () => void,
  ): Promise<void> | void;
}

interface RawEvent<T extends (...args: never[]) => unknown> {
  addListener(listener: T): void;
  removeListener(listener: T): void;
}

interface RawActionApi {
  setBadgeText?(
    details: { text: string; tabId?: number },
    cb?: () => void,
  ): Promise<void> | void;
  setBadgeBackgroundColor?(
    details: { color: string | [number, number, number, number]; tabId?: number },
    cb?: () => void,
  ): Promise<void> | void;
  setBadgeTextColor?(
    details: { color: string | [number, number, number, number]; tabId?: number },
    cb?: () => void,
  ): Promise<void> | void;
  setTitle?(
    details: { title: string; tabId?: number },
    cb?: () => void,
  ): Promise<void> | void;
}

interface RawExtensionNamespace {
  runtime?: {
    id?: string;
    lastError?: { message?: string };
    sendMessage(
      message: unknown,
      cb?: (response: unknown) => void,
    ): Promise<unknown> | void;
    onMessage?: RawEvent<
      (
        message: unknown,
        sender: BrowserMessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | Promise<unknown> | void
    >;
    onInstalled?: RawEvent<(details: InstalledDetails) => void>;
    onStartup?: RawEvent<() => void>;
    getURL?(path: string): string;
    openOptionsPage?(cb?: () => void): Promise<void> | void;
    getManifest?(): Record<string, unknown>;
    getBrowserInfo?(): Promise<{ name: string; version: string }>;
  };
  storage?: {
    local?: RawStorageArea;
    onChanged?: RawEvent<
      (changes: StorageChangesMap, areaName: string) => void
    >;
  };
  tabs?: {
    query(
      info: TabQueryInfo,
      cb?: (tabs: BrowserTab[]) => void,
    ): Promise<BrowserTab[]> | void;
    get(
      tabId: number,
      cb?: (tab: BrowserTab) => void,
    ): Promise<BrowserTab> | void;
    sendMessage(
      tabId: number,
      message: unknown,
      cb?: (response: unknown) => void,
    ): Promise<unknown> | void;
    onActivated?: RawEvent<
      (activeInfo: { tabId: number; windowId: number }) => void
    >;
    onUpdated?: RawEvent<
      (
        tabId: number,
        changeInfo: { status?: string; url?: string },
        tab: BrowserTab,
      ) => void
    >;
    onRemoved?: RawEvent<(tabId: number) => void>;
  };
  scripting?: {
    insertCSS(
      injection: ScriptingCssInjection,
      cb?: () => void,
    ): Promise<void> | void;
    removeCSS(
      injection: ScriptingCssInjection,
      cb?: () => void,
    ): Promise<void> | void;
    registerContentScripts?(
      scripts: RegisteredContentScript[],
      cb?: () => void,
    ): Promise<void> | void;
    unregisterContentScripts?(
      filter?: ContentScriptFilter,
      cb?: () => void,
    ): Promise<void> | void;
    getRegisteredContentScripts?(
      filter?: ContentScriptFilter,
      cb?: (scripts: RegisteredContentScript[]) => void,
    ): Promise<RegisteredContentScript[]> | void;
    executeScript?(
      injection: ScriptingScriptExecution,
      cb?: (results: unknown[]) => void,
    ): Promise<unknown[]> | void;
  };
  action?: RawActionApi;
  browserAction?: RawActionApi;
  commands?: {
    onCommand?: RawEvent<(command: string, tab?: BrowserTab) => void>;
  };
}

interface GlobalWithExtension {
  browser?: RawExtensionNamespace;
  chrome?: RawExtensionNamespace;
}

function getGlobals(): GlobalWithExtension {
  return globalThis as unknown as GlobalWithExtension;
}

/**
 * Returns `true` when running under Firefox's native Promise-based `browser` API.
 */
export function hasNativeBrowserNamespace(): boolean {
  const g = getGlobals();
  return typeof g.browser !== 'undefined' && typeof g.browser?.runtime !== 'undefined';
}

/**
 * Returns the active extension namespace (`browser` preferred over `chrome`),
 * or `null` outside an extension context.
 */
export function getRawApi(): RawExtensionNamespace | null {
  const g = getGlobals();
  if (g.browser && g.browser.runtime) {
    return g.browser;
  }
  if (g.chrome && g.chrome.runtime) {
    return g.chrome;
  }
  return null;
}

export function isExtensionContext(): boolean {
  const api = getRawApi();
  return Boolean(api?.runtime?.id);
}

export function isFirefox(): boolean {
  const g = getGlobals();
  if (typeof g.browser?.runtime?.getBrowserInfo === 'function') {
    return true;
  }
  if (typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent)) {
    return true;
  }
  return false;
}

/**
 * Invoke a WebExtension API method that may either return a Promise (Firefox / MV3 Chrome)
 * or accept a trailing callback (legacy / polyfilled / mocked Chrome APIs).
 */
function callApi<T>(
  api: RawExtensionNamespace,
  invoke: (callback?: (result: T) => void) => Promise<T> | void,
): Promise<T> {
  if (hasNativeBrowserNamespace()) {
    try {
      const result = invoke(undefined);
      return Promise.resolve(result as T);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (value: T): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    try {
      const maybePromise = invoke((result: T) => {
        const lastError = api.runtime?.lastError;
        if (lastError) {
          fail(new Error(lastError.message ?? 'WebExtension API error'));
          return;
        }
        finish(result);
      });

      if (
        maybePromise &&
        typeof (maybePromise as Promise<T>).then === 'function'
      ) {
        (maybePromise as Promise<T>).then(finish, fail);
      }
    } catch (err) {
      fail(err);
    }
  });
}

// ---------------------------------------------------------------------------
// Storage (storage.local)
// ---------------------------------------------------------------------------

export const storageLocal = {
  async get<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<T> {
    const api = getRawApi();
    const local = api?.storage?.local;
    if (!api || !local) {
      return {} as T;
    }
    const result = await callApi<Record<string, unknown>>(api, (cb) =>
      cb ? local.get(keys ?? null, cb) : local.get(keys ?? null),
    );
    return (result ?? {}) as T;
  },

  async set(items: Record<string, unknown>): Promise<void> {
    const api = getRawApi();
    const local = api?.storage?.local;
    if (!api || !local) {
      return;
    }
    await callApi<void>(api, (cb) => (cb ? local.set(items, cb) : local.set(items)));
  },

  async remove(keys: string | string[]): Promise<void> {
    const api = getRawApi();
    const local = api?.storage?.local;
    if (!api || !local) {
      return;
    }
    await callApi<void>(api, (cb) =>
      cb ? local.remove(keys, cb) : local.remove(keys),
    );
  },

  onChanged(
    listener: (changes: StorageChangesMap, areaName: string) => void,
  ): () => void {
    const event = getRawApi()?.storage?.onChanged;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },
};

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export type RuntimeMessageHandler = (
  message: unknown,
  sender: BrowserMessageSender,
) => Promise<unknown> | unknown | void;

export const runtimeApi = {
  async sendMessage<TRes = unknown>(message: unknown): Promise<TRes> {
    const api = getRawApi();
    if (!api?.runtime) {
      throw new Error('Extension runtime API is unavailable');
    }
    return callApi<TRes>(api, (cb) => {
      const res = cb
        ? api.runtime!.sendMessage(message, cb as (res: unknown) => void)
        : api.runtime!.sendMessage(message);
      return res as Promise<TRes> | void;
    });
  },

  /**
   * Cross-browser `runtime.onMessage` registration.
   * Return `undefined` from `handler` to ignore a message and let other listeners handle it.
   * Return a value or Promise to respond cleanly in both Chrome MV3 and Firefox MV3.
   */
  onMessage(handler: RuntimeMessageHandler): () => void {
    const api = getRawApi();
    const event = api?.runtime?.onMessage;
    if (!api || !event) {
      return () => {};
    }

    const nativePromiseStyle = hasNativeBrowserNamespace();

    const wrapped = (
      message: unknown,
      sender: BrowserMessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | Promise<unknown> | void => {
      let outcome: unknown;
      try {
        outcome = handler(message, sender);
      } catch (err) {
        const errorPayload = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        if (nativePromiseStyle) {
          return Promise.resolve(errorPayload);
        }
        sendResponse(errorPayload);
        return false;
      }

      if (outcome === undefined) {
        return undefined;
      }

      const isPromise =
        outcome !== null &&
        typeof outcome === 'object' &&
        typeof (outcome as Promise<unknown>).then === 'function';

      if (nativePromiseStyle) {
        return isPromise
          ? (outcome as Promise<unknown>).catch((err) => ({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }))
          : Promise.resolve(outcome);
      }

      if (isPromise) {
        (outcome as Promise<unknown>).then(
          (res) => sendResponse(res),
          (err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
        );
        return true; // Keep Chrome message channel open for async response
      }

      sendResponse(outcome);
      return false;
    };

    event.addListener(wrapped);
    return () => {
      event.removeListener(wrapped);
    };
  },

  onInstalled(listener: (details: InstalledDetails) => void): () => void {
    const event = getRawApi()?.runtime?.onInstalled;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },

  onStartup(listener: () => void): () => void {
    const event = getRawApi()?.runtime?.onStartup;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },

  getURL(path: string): string {
    const fn = getRawApi()?.runtime?.getURL;
    return fn ? fn(path) : path;
  },

  async openOptionsPage(): Promise<void> {
    const api = getRawApi();
    const fn = api?.runtime?.openOptionsPage;
    if (!api || !fn) {
      return;
    }
    await callApi<void>(api, (cb) => (cb ? fn(cb) : fn()));
  },

  getManifest(): Record<string, unknown> {
    const fn = getRawApi()?.runtime?.getManifest;
    return fn ? fn() : {};
  },
};

/**
 * Return the active extension version string for cache invalidation.
 * Prefers the build-time esbuild `__EXT_VERSION__` constant (zero overhead at
 * `document_start`), falling back to `runtime.getManifest().version` and `'0'`
 * in non-extension test environments.
 */
export function getExtensionVersion(): string {
  if (typeof __EXT_VERSION__ === 'string' && __EXT_VERSION__) {
    return __EXT_VERSION__;
  }
  try {
    const manifest = runtimeApi.getManifest();
    if (typeof manifest.version === 'string' && manifest.version.trim()) {
      return manifest.version.trim();
    }
  } catch {
    // Non-extension environment or restricted runtime context.
  }
  return '0';
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

export const tabsApi = {
  async query(queryInfo: TabQueryInfo): Promise<BrowserTab[]> {
    const api = getRawApi();
    if (!api?.tabs) {
      return [];
    }
    const tabs = await callApi<BrowserTab[]>(api, (cb) =>
      cb ? api.tabs!.query(queryInfo, cb) : api.tabs!.query(queryInfo),
    );
    return Array.isArray(tabs) ? tabs : [];
  },

  async get(tabId: number): Promise<BrowserTab | null> {
    const api = getRawApi();
    if (!api?.tabs) {
      return null;
    }
    try {
      return await callApi<BrowserTab>(api, (cb) =>
        cb ? api.tabs!.get(tabId, cb) : api.tabs!.get(tabId),
      );
    } catch {
      return null;
    }
  },

  async getActiveTab(): Promise<BrowserTab | null> {
    const tabs = await this.query({ active: true, currentWindow: true });
    return tabs[0] ?? null;
  },

  async sendMessage<TRes = unknown>(
    tabId: number,
    message: unknown,
  ): Promise<TRes> {
    const api = getRawApi();
    if (!api?.tabs) {
      throw new Error('Extension tabs API is unavailable');
    }
    return callApi<TRes>(api, (cb) => {
      const res = cb
        ? api.tabs!.sendMessage(tabId, message, cb as (res: unknown) => void)
        : api.tabs!.sendMessage(tabId, message);
      return res as Promise<TRes> | void;
    });
  },

  onActivated(
    listener: (activeInfo: { tabId: number; windowId: number }) => void,
  ): () => void {
    const event = getRawApi()?.tabs?.onActivated;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },

  onUpdated(
    listener: (
      tabId: number,
      changeInfo: { status?: string; url?: string },
      tab: BrowserTab,
    ) => void,
  ): () => void {
    const event = getRawApi()?.tabs?.onUpdated;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },

  onRemoved(listener: (tabId: number) => void): () => void {
    const event = getRawApi()?.tabs?.onRemoved;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },
};

// ---------------------------------------------------------------------------
// Scripting (CSP-Bypass CSS Fallback Injection)
// ---------------------------------------------------------------------------

export const scriptingApi = {
  async insertCSS(injection: ScriptingCssInjection): Promise<void> {
    const api = getRawApi();
    const scripting = api?.scripting;
    if (!api || !scripting?.insertCSS) {
      throw new Error('Extension scripting.insertCSS API is unavailable');
    }
    await callApi<void>(api, (cb) =>
      cb ? scripting.insertCSS(injection, cb) : scripting.insertCSS(injection),
    );
  },

  async removeCSS(injection: ScriptingCssInjection): Promise<void> {
    const api = getRawApi();
    const scripting = api?.scripting;
    if (!api || !scripting?.removeCSS) {
      return;
    }
    await callApi<void>(api, (cb) =>
      cb ? scripting.removeCSS(injection, cb) : scripting.removeCSS(injection),
    );
  },

  async registerContentScripts(
    scripts: RegisteredContentScript[],
  ): Promise<void> {
    const api = getRawApi();
    const fn = api?.scripting?.registerContentScripts;
    if (!api || !fn) {
      return;
    }
    await callApi<void>(api, (cb) => (cb ? fn(scripts, cb) : fn(scripts)));
  },

  async unregisterContentScripts(filter?: ContentScriptFilter): Promise<void> {
    const api = getRawApi();
    const fn = api?.scripting?.unregisterContentScripts;
    if (!api || !fn) {
      return;
    }
    await callApi<void>(api, (cb) =>
      cb ? fn(filter, cb) : filter ? fn(filter) : fn(),
    );
  },

  async getRegisteredContentScripts(
    filter?: ContentScriptFilter,
  ): Promise<RegisteredContentScript[]> {
    const api = getRawApi();
    const fn = api?.scripting?.getRegisteredContentScripts;
    if (!api || !fn) {
      return [];
    }
    const result = await callApi<RegisteredContentScript[]>(api, (cb) =>
      cb ? fn(filter, cb) : filter ? fn(filter) : fn(),
    );
    return Array.isArray(result) ? result : [];
  },

  async executeScript(injection: ScriptingScriptExecution): Promise<void> {
    const api = getRawApi();
    const fn = api?.scripting?.executeScript;
    if (!api || !fn) {
      return;
    }
    await callApi<unknown[]>(api, (cb) =>
      cb ? fn(injection, cb) : fn(injection),
    );
  },
};

// ---------------------------------------------------------------------------
// Action (Toolbar Icon / Badge)
// ---------------------------------------------------------------------------

function getActionApi(api: RawExtensionNamespace | null): RawActionApi | null {
  return api?.action ?? api?.browserAction ?? null;
}

export const actionApi = {
  async setBadgeText(details: { text: string; tabId?: number }): Promise<void> {
    const api = getRawApi();
    const action = getActionApi(api);
    if (!api || !action?.setBadgeText) {
      return;
    }
    try {
      await callApi<void>(api, (cb) =>
        cb ? action.setBadgeText!(details, cb) : action.setBadgeText!(details),
      );
    } catch {
      // Ignore transient errors when a tab closes mid-update.
    }
  },

  async setBadgeBackgroundColor(details: {
    color: string | [number, number, number, number];
    tabId?: number;
  }): Promise<void> {
    const api = getRawApi();
    const action = getActionApi(api);
    if (!api || !action?.setBadgeBackgroundColor) {
      return;
    }
    try {
      await callApi<void>(api, (cb) =>
        cb
          ? action.setBadgeBackgroundColor!(details, cb)
          : action.setBadgeBackgroundColor!(details),
      );
    } catch {
      // Ignore closed-tab races.
    }
  },

  async setBadgeTextColor(details: {
    color: string | [number, number, number, number];
    tabId?: number;
  }): Promise<void> {
    const api = getRawApi();
    const action = getActionApi(api);
    if (!api || !action?.setBadgeTextColor) {
      return;
    }
    try {
      await callApi<void>(api, (cb) =>
        cb
          ? action.setBadgeTextColor!(details, cb)
          : action.setBadgeTextColor!(details),
      );
    } catch {
      // Supported in Firefox 63+ and Chrome 110+; safe no-op elsewhere.
    }
  },

  async setTitle(details: { title: string; tabId?: number }): Promise<void> {
    const api = getRawApi();
    const action = getActionApi(api);
    if (!api || !action?.setTitle) {
      return;
    }
    try {
      await callApi<void>(api, (cb) =>
        cb ? action.setTitle!(details, cb) : action.setTitle!(details),
      );
    } catch {
      // Ignore closed-tab races.
    }
  },
};

// ---------------------------------------------------------------------------
// Commands (Keyboard Shortcuts)
// ---------------------------------------------------------------------------

export const commandsApi = {
  onCommand(listener: (command: string, tab?: BrowserTab) => void): () => void {
    const event = getRawApi()?.commands?.onCommand;
    if (!event) {
      return () => {};
    }
    event.addListener(listener);
    return () => {
      event.removeListener(listener);
    };
  },
};
