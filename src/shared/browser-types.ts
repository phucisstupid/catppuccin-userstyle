/**
 * Cross-browser WebExtension MV3 API interfaces and minimal internal raw
 * namespace shapes (eliminating any runtime dependency on `@types/chrome` or
 * `webextension-polyfill`).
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
  documentId?: string;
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
    readonly documentIds?: string[];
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
    readonly documentIds?: string[];
    readonly allFrames?: boolean;
  };
  readonly files: string[];
}

export interface StorageSessionClient {
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    keys?: string | string[] | Record<string, unknown> | null,
  ): Promise<T>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  setAccessLevel(options: {
    accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
  }): Promise<void>;
}

export interface PermissionsDetails {
  readonly origins?: string[];
  readonly permissions?: string[];
}

export interface BrowserCommand {
  readonly name?: string;
  readonly description?: string;
  readonly shortcut?: string;
}

export interface RawStorageArea {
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

export interface RawStorageSessionArea extends RawStorageArea {
  setAccessLevel?(
    options: {
      accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
    },
    cb?: () => void,
  ): Promise<void> | void;
}

export interface RawEvent<T extends (...args: never[]) => unknown> {
  addListener(listener: T): void;
  removeListener(listener: T): void;
}

export interface RawPermissionsApi {
  contains?(
    permissions: PermissionsDetails,
    cb?: (granted: boolean) => void,
  ): Promise<boolean> | void;
  request?(
    permissions: PermissionsDetails,
    cb?: (granted: boolean) => void,
  ): Promise<boolean> | void;
  onAdded?: RawEvent<(permissions: PermissionsDetails) => void>;
  onRemoved?: RawEvent<(permissions: PermissionsDetails) => void>;
}

export interface RawActionApi {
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

export interface RawExtensionNamespace {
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
    session?: RawStorageSessionArea;
    onChanged?: RawEvent<
      (changes: StorageChangesMap, areaName: string) => void
    >;
  };
  permissions?: RawPermissionsApi;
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
    updateContentScripts?(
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
    getAll?(
      cb?: (commands: BrowserCommand[]) => void,
    ): Promise<BrowserCommand[]> | void;
  };
}
