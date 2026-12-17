import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { ADAPTER_METADATA } from '../../src/adapters/metadata';
import { createDefaultSettings } from '../../src/shared/defaults';
import { cloneSettings, exportSettingsJson } from '../../src/shared/storage';
import type {
  ExtensionSettings,
  FileIconsPack,
  PageDiagnostics,
} from '../../src/shared/types';

export const POPUP_HTML = fs.readFileSync(
  path.resolve(__dirname, '../../src/ui/popup/popup.html'),
  'utf8',
);
export const OPTIONS_HTML = fs.readFileSync(
  path.resolve(__dirname, '../../src/ui/options/options.html'),
  'utf8',
);
export const POPUP_CSS = fs.readFileSync(
  path.resolve(__dirname, '../../src/ui/popup/popup.css'),
  'utf8',
);
export const OPTIONS_CSS = fs.readFileSync(
  path.resolve(__dirname, '../../src/ui/options/options.css'),
  'utf8',
);
export const THEME_CSS = fs.readFileSync(
  path.resolve(__dirname, '../../src/ui/shared/theme.css'),
  'utf8',
);

export function mountHtmlDocument(rawHtml: string): void {
  const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const headHtml = rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<link[^>]*>/gi, '');
  const titleMatch = headHtml.match(/<title>([\s\S]*?)<\/title>/i);
  document.title = titleMatch?.[1]?.trim() ?? '';
  document.head.innerHTML = '';
  document.body.innerHTML = bodyMatch ? bodyMatch[1]! : '';
}

export async function flushUi(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 10));
}

export interface PendingUpdate {
  patch: Partial<ExtensionSettings>;
  resolve: () => void;
  resolveStale?: () => void;
  fail: (error?: string) => void;
}

export interface MockChromeConfig {
  settings?: ExtensionSettings;
  settingsDelayMs?: number;
  activeTab?: { id?: number; url?: string };
  diagnostics?: PageDiagnostics | null;
  diagnosticsDelayMs?: number;
  reapplyDiagnostics?: PageDiagnostics | null;
  reapplyShouldFail?: boolean;
  reapplyFailError?: string;
  updateShouldFail?: boolean;
  manualUpdateQueue?: boolean;
  manualImportQueue?: boolean;
  reapplyDelayMs?: number;
  hasHostPermissions?: boolean;
  grantHostPermissionsResult?: boolean;
  simulateFirefox?: boolean;
  commandShortcut?: string | null;
  fileIconsPackResponses?: ReadonlyArray<
    { ok: true; pack: FileIconsPack } | { ok: false; error: string }
  >;
}

export interface MockChromeHandle {
  sentMessages: Array<Record<string, unknown>>;
  openOptionsPageSpy: ReturnType<typeof vi.fn>;
  permissionsRequestSpy: ReturnType<typeof vi.fn>;
  pendingUpdates: PendingUpdate[];
  pendingImports: Array<{
    resolve: () => void;
    resolveStale: () => void;
    fail: (error?: string) => void;
  }>;
  getCurrentSettings: () => ExtensionSettings;
  fireExternalSettingsChange: (next: ExtensionSettings) => void;
  setHostPermissionsGranted: (granted: boolean) => void;
  firePermissionsAdded: () => void;
  firePermissionsRemoved: () => void;
  getPermissionListenerCounts: () => { added: number; removed: number };
  resolveSettingsNow?: () => void;
  resolveDiagnosticsNow?: () => void;
  resolveReapplyNow?: () => void;
}

export function installMockChrome(cfg: MockChromeConfig = {}): MockChromeHandle {
  let currentSettings = cloneSettings(cfg.settings ?? createDefaultSettings());
  let hostPermsGranted = cfg.hasHostPermissions ?? true;
  let packCallIdx = 0;
  const defaultPack: FileIconsPack = {
    version: 2,
    iconCount: 1,
    icons: { _file: '<svg viewBox="0 0 16 16"></svg>' },
    associations: {
      fileNames: {},
      fileExtensions: {},
      folderNames: {},
      languageIds: {},
    },
  };
  const sentMessages: Array<Record<string, unknown>> = [];
  const pendingUpdates: PendingUpdate[] = [];
  const pendingImports: Array<{
    resolve: () => void;
    resolveStale: () => void;
    fail: (error?: string) => void;
  }> = [];
  const storageChangeListeners: Array<
    (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
  > = [];
  const permissionsAddedListeners = new Set<(perms: { origins?: string[] }) => void>();
  const permissionsRemovedListeners = new Set<(perms: { origins?: string[] }) => void>();
  const openOptionsPageSpy = vi.fn(async () => {});
  const permissionsRequestSpy = vi.fn(async () => {
    const granted = cfg.grantHostPermissionsResult ?? true;
    if (granted) hostPermsGranted = true;
    return granted;
  });

  const handle: MockChromeHandle = {
    sentMessages,
    openOptionsPageSpy,
    permissionsRequestSpy,
    pendingUpdates,
    pendingImports,
    getCurrentSettings: () => currentSettings,
    fireExternalSettingsChange: (next: ExtensionSettings) => {
      const oldValue = cloneSettings(currentSettings);
      currentSettings = cloneSettings(next);
      for (const fn of storageChangeListeners) {
        fn({ catppuccin_settings: { oldValue, newValue: cloneSettings(currentSettings) } }, 'local');
      }
    },
    setHostPermissionsGranted: (granted: boolean) => {
      hostPermsGranted = granted;
    },
    firePermissionsAdded: () => {
      for (const fn of permissionsAddedListeners) {
        fn({ origins: ['http://*/*', 'https://*/*'] });
      }
    },
    firePermissionsRemoved: () => {
      for (const fn of permissionsRemovedListeners) {
        fn({ origins: ['http://*/*', 'https://*/*'] });
      }
    },
    getPermissionListenerCounts: () => ({
      added: permissionsAddedListeners.size,
      removed: permissionsRemovedListeners.size,
    }),
  };

  const mockChrome = {
    runtime: {
      id: 'catppuccin-ui-test-ext',
      getURL: (rel: string) => `chrome-extension://catppuccin-ui-test-ext/${rel}`,
      openOptionsPage: openOptionsPageSpy,
      getManifest: () => ({ version: '1.2.0' }),
      ...(cfg.simulateFirefox
        ? { getBrowserInfo: vi.fn(async () => ({ name: 'Firefox' })) }
        : {}),
      sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        switch (msg.type) {
          case 'GET_SETTINGS':
            if (cfg.settingsDelayMs) {
              await new Promise<void>((resolve) => {
                handle.resolveSettingsNow = resolve;
                setTimeout(resolve, cfg.settingsDelayMs);
              });
            }
            return { ok: true, settings: cloneSettings(currentSettings) };
          case 'GET_ADAPTERS':
            return { ok: true, adapters: ADAPTER_METADATA };
          case 'GET_FILE_ICONS_PACK': {
            const list = cfg.fileIconsPackResponses;
            if (list && list.length > 0) {
              const resp = list[Math.min(packCallIdx, list.length - 1)]!;
              packCallIdx++;
              return resp;
            }
            return { ok: true, pack: defaultPack };
          }
          case 'GET_TAB_DIAGNOSTICS':
            if (cfg.diagnosticsDelayMs) {
              await new Promise<void>((resolve) => {
                handle.resolveDiagnosticsNow = resolve;
                setTimeout(resolve, cfg.diagnosticsDelayMs);
              });
            }
            return { ok: true, diagnostics: cfg.diagnostics ?? null };
          case 'UPDATE_SETTINGS': {
            if (cfg.updateShouldFail) {
              return { ok: false, error: 'Storage quota exceeded' };
            }
            const patch = (msg.patch ?? {}) as Partial<ExtensionSettings>;
            if (cfg.manualUpdateQueue) {
              const snapshot = msg.replace
                ? cloneSettings({ ...createDefaultSettings(), ...patch })
                : cloneSettings({ ...currentSettings, ...patch });
              const outcome = await new Promise<{ ok: true } | { ok: false; error: string }>(
                (done) => {
                  pendingUpdates.push({
                    patch,
                    resolve: () => {
                      currentSettings = snapshot;
                      done({ ok: true });
                    },
                    resolveStale: () => {
                      done({ ok: true });
                    },
                    fail: (error = 'Storage quota exceeded') => {
                      done({ ok: false, error });
                    },
                  });
                },
              );
              if (!outcome.ok) {
                return outcome;
              }
              return { ok: true, settings: cloneSettings(snapshot) };
            }
            currentSettings = msg.replace
              ? cloneSettings({ ...createDefaultSettings(), ...patch })
              : cloneSettings({ ...currentSettings, ...patch });
            return { ok: true, settings: cloneSettings(currentSettings) };
          }
          case 'TOGGLE_SITE': {
            if (cfg.updateShouldFail) {
              return { ok: false, error: 'Toggle rejected' };
            }
            const host = String(msg.hostname ?? '');
            const enabled = Boolean(msg.enabled);
            currentSettings = cloneSettings({
              ...currentSettings,
              siteRules: {
                ...currentSettings.siteRules,
                [host]: {
                  hostname: host,
                  enabled,
                  mode: enabled ? 'auto' : 'off',
                },
              },
            });
            return { ok: true, settings: cloneSettings(currentSettings) };
          }
          case 'UPSERT_SITE_RULE': {
            if (cfg.updateShouldFail) {
              return { ok: false, error: 'Rule save rejected' };
            }
            const host = String(msg.hostname ?? '');
            const previousHost =
              typeof msg.previousHostname === 'string'
                ? msg.previousHostname
                : undefined;
            const rule = msg.rule as ExtensionSettings['siteRules'][string];
            const nextRules = { ...currentSettings.siteRules };
            if (previousHost && previousHost !== host) {
              delete nextRules[previousHost];
            }
            nextRules[host] = { ...rule, hostname: host };
            if (cfg.manualUpdateQueue) {
              const snapshot = cloneSettings({
                ...currentSettings,
                siteRules: nextRules,
              });
              const outcome = await new Promise<
                { ok: true } | { ok: false; error: string }
              >((done) => {
                pendingUpdates.push({
                  patch: { siteRules: nextRules },
                  resolve: () => {
                    currentSettings = snapshot;
                    done({ ok: true });
                  },
                  fail: (error = 'Rule save rejected') => {
                    done({ ok: false, error });
                  },
                });
              });
              if (!outcome.ok) {
                return outcome;
              }
              return { ok: true, hostname: host, settings: cloneSettings(snapshot) };
            }
            currentSettings = cloneSettings({
              ...currentSettings,
              siteRules: nextRules,
            });
            return {
              ok: true,
              hostname: host,
              settings: cloneSettings(currentSettings),
            };
          }
          case 'REMOVE_SITE_RULE': {
            if (cfg.updateShouldFail) {
              return { ok: false, error: 'Rule remove rejected' };
            }
            const host = String(msg.hostname ?? '');
            const nextRules = { ...currentSettings.siteRules };
            delete nextRules[host];
            if (cfg.manualUpdateQueue) {
              const snapshot = cloneSettings({
                ...currentSettings,
                siteRules: nextRules,
              });
              const outcome = await new Promise<
                { ok: true } | { ok: false; error: string }
              >((done) => {
                pendingUpdates.push({
                  patch: { siteRules: nextRules },
                  resolve: () => {
                    currentSettings = snapshot;
                    done({ ok: true });
                  },
                  fail: (error = 'Rule remove rejected') => {
                    done({ ok: false, error });
                  },
                });
              });
              if (!outcome.ok) {
                return outcome;
              }
              return { ok: true, hostname: host, settings: cloneSettings(snapshot) };
            }
            currentSettings = cloneSettings({
              ...currentSettings,
              siteRules: nextRules,
            });
            return {
              ok: true,
              hostname: host,
              settings: cloneSettings(currentSettings),
            };
          }
          case 'REAPPLY_THEME': {
            if (cfg.reapplyDelayMs) {
              await new Promise<void>((resolve) => {
                handle.resolveReapplyNow = resolve;
                setTimeout(resolve, cfg.reapplyDelayMs);
              });
            }
            if (cfg.reapplyShouldFail) {
              return {
                ok: false,
                error: cfg.reapplyFailError ?? 'Unable to apply theme to this tab.',
              };
            }
            return {
              ok: true,
              diagnostics:
                'reapplyDiagnostics' in cfg
                  ? (cfg.reapplyDiagnostics ?? null)
                  : (cfg.diagnostics ?? null),
            };
          }
          case 'IMPORT_SETTINGS': {
            const parsed = JSON.parse(String(msg.json ?? '')) as {
              settings?: Partial<ExtensionSettings>;
            };
            const merged = cloneSettings({
              ...createDefaultSettings(),
              ...(parsed.settings ?? parsed),
            });
            if (cfg.manualImportQueue) {
              const outcome = await new Promise<{ ok: true } | { ok: false; error: string }>(
                (done) => {
                  pendingImports.push({
                    resolve: () => {
                      currentSettings = merged;
                      done({ ok: true });
                    },
                    resolveStale: () => {
                      done({ ok: true });
                    },
                    fail: (error = 'Import rejected') => {
                      done({ ok: false, error });
                    },
                  });
                },
              );
              if (!outcome.ok) {
                return outcome;
              }
              return { ok: true, settings: cloneSettings(merged) };
            }
            currentSettings = merged;
            return { ok: true, settings: cloneSettings(currentSettings) };
          }
          case 'EXPORT_SETTINGS':
            return { ok: true, json: exportSettingsJson(currentSettings) };
          default:
            return { ok: true };
        }
      }),
    },
    permissions: {
      contains: vi.fn(async () => hostPermsGranted),
      request: permissionsRequestSpy,
      onAdded: {
        addListener: vi.fn((fn: (perms: { origins?: string[] }) => void) => {
          permissionsAddedListeners.add(fn);
        }),
        removeListener: vi.fn((fn: (perms: { origins?: string[] }) => void) => {
          permissionsAddedListeners.delete(fn);
        }),
      },
      onRemoved: {
        addListener: vi.fn((fn: (perms: { origins?: string[] }) => void) => {
          permissionsRemovedListeners.add(fn);
        }),
        removeListener: vi.fn((fn: (perms: { origins?: string[] }) => void) => {
          permissionsRemovedListeners.delete(fn);
        }),
      },
    },
    ...(cfg.commandShortcut !== undefined
      ? {
          commands: {
            getAll: vi.fn(async () =>
              cfg.commandShortcut === null
                ? []
                : [{ name: 'toggle-site', shortcut: cfg.commandShortcut }],
            ),
          },
        }
      : {}),
    tabs: {
      query: vi.fn(async () => (cfg.activeTab ? [cfg.activeTab] : [])),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({ catppuccin_settings: cloneSettings(currentSettings) })),
        set: vi.fn(async () => {}),
      },
      onChanged: {
        addListener: vi.fn(
          (
            fn: (
              changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
              area: string,
            ) => void,
          ) => {
            storageChangeListeners.push(fn);
          },
        ),
        removeListener: vi.fn(
          (
            fn: (
              changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
              area: string,
            ) => void,
          ) => {
            const idx = storageChangeListeners.indexOf(fn);
            if (idx >= 0) storageChangeListeners.splice(idx, 1);
          },
        ),
      },
    },
  };

  const g = globalThis as unknown as { chrome?: unknown; browser?: unknown };
  g.chrome = mockChrome;
  if (cfg.simulateFirefox) {
    g.browser = mockChrome;
  } else {
    delete g.browser;
  }
  return handle;
}

export function registerUiDomLifecycleHooks(): {
  readonly docCleanups: Array<() => void>;
  readonly winCleanups: Array<() => void>;
} {
  const docCleanups: Array<() => void> = [];
  const winCleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.resetModules();
    const origDocAdd = document.addEventListener.bind(document);
    const origWinAdd = window.addEventListener.bind(window);
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      origDocAdd(type, listener, options);
      docCleanups.push(() => document.removeEventListener(type, listener, options));
    });
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      origWinAdd(type, listener, options);
      winCleanups.push(() => window.removeEventListener(type, listener, options));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (docCleanups.length > 0) docCleanups.pop()?.();
    while (winCleanups.length > 0) winCleanups.pop()?.();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
    delete (globalThis as unknown as { browser?: unknown }).browser;
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    window.location.hash = '';
  });

  return { docCleanups, winCleanups };
}
