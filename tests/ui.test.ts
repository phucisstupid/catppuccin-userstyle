// @vitest-environment happy-dom

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import {
  createDefaultSettings,
  MAX_CUSTOM_CSS_BYTES,
  MAX_CUSTOM_ICON_DOMAINS,
  MAX_IMPORT_JSON_BYTES,
} from '../src/shared/defaults';
import {
  ACCENT_IDS,
  contrastRatio,
  FLAVOR_IDS,
  getFlavorPalette,
  getPaletteCssVariables,
  hexToRgb,
  PALETTES,
} from '../src/shared/palette';
import { cloneSettings, exportSettingsJson } from '../src/shared/storage';
import type { ExtensionSettings, FileIconsPack, PageDiagnostics } from '../src/shared/types';
import { createOptionsStore } from '../src/ui/options/state';
import {
  computeAccessibleAccentFg,
  computeAccessibleLinkColor,
} from '../src/ui/shared/ui-theme';

const POPUP_HTML = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/popup/popup.html'),
  'utf8',
);
const OPTIONS_HTML = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/options/options.html'),
  'utf8',
);
const POPUP_CSS = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/popup/popup.css'),
  'utf8',
);
const OPTIONS_CSS = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/options/options.css'),
  'utf8',
);
const THEME_CSS = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/shared/theme.css'),
  'utf8',
);

function mountHtmlDocument(rawHtml: string): void {
  const bodyMatch = rawHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const headHtml = rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<link[^>]*>/gi, '');
  const titleMatch = headHtml.match(/<title>([\s\S]*?)<\/title>/i);
  document.title = titleMatch?.[1]?.trim() ?? '';
  document.head.innerHTML = '';
  document.body.innerHTML = bodyMatch ? bodyMatch[1]! : '';
}

async function flushUi(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 10));
}

interface PendingUpdate {
  patch: Partial<ExtensionSettings>;
  resolve: () => void;
  resolveStale?: () => void;
  fail: (error?: string) => void;
}

interface MockChromeConfig {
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

interface MockChromeHandle {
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

function installMockChrome(cfg: MockChromeConfig = {}): MockChromeHandle {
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
                      // Return stale save snapshot WITHOUT overwriting newer authoritative currentSettings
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

describe('Popup & Options UI — Comprehensive UX, Performance, MV3 Permissions & WAI-ARIA Suite', () => {
  const docCleanups: Array<() => void> = [];
  const winCleanups: Array<() => void> = [];
  let origDocAdd: typeof document.addEventListener;
  let origWinAdd: typeof window.addEventListener;

  beforeEach(() => {
    vi.resetModules();
    origDocAdd = document.addEventListener.bind(document);
    origWinAdd = window.addEventListener.bind(window);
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

  describe('Popup Controller', () => {
    it('renders neutral initial popup.html markup, opens File icons once without noopener, and exposes full WAI-ARIA + Arrow keyboard nav', async () => {
      // Raw HTML before JS must NOT hardcode "github.com" or "Built-in theme"
      mountHtmlDocument(POPUP_HTML);
      expect(document.getElementById('site-hostname')?.textContent?.trim()).toBe('');
      expect(document.getElementById('site-status-text')?.textContent?.trim()).toBe('Checking…');
      expect(document.getElementById('host-permission-banner')?.hidden).toBe(true);

      const mock = installMockChrome({
        activeTab: { id: 42, url: 'https://github.com/catppuccin/userstyles' },
        diagnosticsDelayMs: 500,
        diagnostics: {
          hostname: 'github.com',
          enabled: true,
          activeEngine: 'curated',
          adapterId: 'github',
          adapterName: 'GitHub',
          matchedStyleIds: ['github'],
          matchedStyleNames: ['GitHub'],
          fileIconsProvider: 'github',
          fileIconsCount: 38,
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 1.1,
          styleBytes: 18000,
          adaptiveNodesStyled: 0,
        },
      });

      const openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window);

      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // While diagnostics are in flight, status shows neutral "Checking…" (never misleading "Auto-theme")
      const statusText = document.getElementById('site-status-text')!;
      expect(statusText.textContent).toBe('Checking…');
      expect(statusText.getAttribute('aria-live')).toBe('polite');

      // Resolve diagnostics -> shows Built-in theme + File icons link
      mock.resolveDiagnosticsNow?.();
      await flushUi();
      expect(statusText.textContent).toBe('Built-in theme');

      const iconsLink = document.getElementById('site-icons-link') as HTMLButtonElement;
      expect(iconsLink.hidden).toBe(false);
      iconsLink.click();

      // Single-tab open WITHOUT 'noopener' and WITHOUT double-opening openOptionsPage()
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith(
        'chrome-extension://catppuccin-ui-test-ext/ui/options/options.html#icons',
        '_blank',
      );
      expect(mock.openOptionsPageSpy).not.toHaveBeenCalled();

      // WAI-ARIA roles: switches + radiogroups + radios + ArrowRight navigation
      expect(document.getElementById('global-enabled-toggle')?.getAttribute('role')).toBe('switch');
      expect(document.getElementById('site-enabled-toggle')?.getAttribute('role')).toBe('switch');
      expect(document.getElementById('auto-system-toggle')?.getAttribute('role')).toBe('switch');
      expect(document.getElementById('engine-mode-group')?.getAttribute('role')).toBe('radiogroup');
      expect(document.getElementById('flavor-grid')?.getAttribute('role')).toBe('radiogroup');
      expect(document.getElementById('accent-grid')?.getAttribute('role')).toBe('radiogroup');

      const flavorButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>('#flavor-grid [role="radio"]'),
      );
      expect(flavorButtons).toHaveLength(4);
      const mochaBtn = flavorButtons.find((b) => b.dataset.flavor === 'mocha')!;
      expect(mochaBtn.getAttribute('aria-checked')).toBe('true');
      expect(mochaBtn.tabIndex).toBe(0);

      // ArrowRight wraps mocha -> latte
      mochaBtn.focus();
      mochaBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await flushUi();
      const latteBtn = flavorButtons.find((b) => b.dataset.flavor === 'latte')!;
      expect(latteBtn.getAttribute('aria-checked')).toBe('true');
      expect(latteBtn.tabIndex).toBe(0);
      expect(mochaBtn.tabIndex).toBe(-1);

      // Accent grid 7x2 ArrowDown moves +7 slots cleanly
      const accentButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>('#accent-grid [role="radio"]'),
      );
      expect(accentButtons).toHaveLength(14);
      const activeAccentIdx = accentButtons.findIndex(
        (b) => b.getAttribute('aria-checked') === 'true',
      );
      accentButtons[activeAccentIdx]!.focus();
      accentButtons[activeAccentIdx]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
      await flushUi();
      const expectedDownIdx = (activeAccentIdx + 7) % 14;
      expect(accentButtons[expectedDownIdx]!.getAttribute('aria-checked')).toBe('true');
    });

    it('disables Reapply on chrome:// and when paused, prevents double-click re-entry, preserves parent rules on subdomains, and rolls back failed saves', async () => {
      // 1. Non-themeable chrome:// page disables Reapply
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        activeTab: { id: 7, url: 'chrome://extensions' },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const reapplyBtn1 = document.getElementById('reapply-btn') as HTMLButtonElement;
      expect(reapplyBtn1.disabled).toBe(true);
      expect(document.getElementById('site-hostname')?.textContent).toBe('Browser page');

      // Reset for test 2: double-click lock + parent-rule preservation
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);

      const seededSettings = createDefaultSettings();
      seededSettings.siteRules['github.com'] = {
        hostname: 'github.com',
        enabled: true,
        mode: 'auto',
        flavor: 'frappe',
        accent: 'peach',
        customCss: 'body { letter-spacing: 0.01em; }',
      };

      const mock = installMockChrome({
        settings: seededSettings,
        activeTab: { id: 9, url: 'https://gist.github.com/octocat' },
        reapplyDelayMs: 500,
        diagnostics: {
          hostname: 'gist.github.com',
          enabled: true,
          activeEngine: 'curated',
          adapterId: 'github',
          adapterName: 'GitHub',
          flavor: 'frappe',
          accent: 'peach',
          injectionMs: 1.0,
          styleBytes: 12000,
          adaptiveNodesStyled: 0,
        },
      });

      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // Reapply double-click lock: clicking twice while in flight sends only 1 REAPPLY_THEME IPC
      const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;
      expect(reapplyBtn.disabled).toBe(false);
      reapplyBtn.click();
      expect(reapplyBtn.disabled).toBe(true);
      reapplyBtn.click();
      await flushUi();
      expect(mock.sentMessages.filter((m) => m.type === 'REAPPLY_THEME')).toHaveLength(1);
      mock.resolveReapplyNow?.();
      await flushUi();
      expect(reapplyBtn.disabled).toBe(false);

      // Subdomain mode selection preserves parent rule flavor/accent/customCss from github.com
      const adaptiveModeBtn = document.querySelector<HTMLButtonElement>(
        '#engine-mode-group [data-mode="adaptive"]',
      )!;
      adaptiveModeBtn.click();
      await flushUi();
      const createdSubRule = mock.getCurrentSettings().siteRules['gist.github.com'];
      expect(createdSubRule).toBeDefined();
      expect(createdSubRule?.mode).toBe('adaptive');
      expect(createdSubRule?.flavor).toBe('frappe');
      expect(createdSubRule?.accent).toBe('peach');
      expect(createdSubRule?.customCss).toBe('body { letter-spacing: 0.01em; }');

      // Pausing globally disables Reapply
      const globalToggle = document.getElementById('global-enabled-toggle') as HTMLInputElement;
      globalToggle.checked = false;
      globalToggle.dispatchEvent(new Event('change'));
      await flushUi();
      expect(reapplyBtn.disabled).toBe(true);

      // Rollback on UPDATE_SETTINGS failure
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(), // mocha
        activeTab: { id: 10, url: 'https://github.com/' },
        updateShouldFail: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const latteBtn = document.querySelector<HTMLButtonElement>(
        '#flavor-grid [data-flavor="latte"]',
      )!;
      const mochaBtn = document.querySelector<HTMLButtonElement>(
        '#flavor-grid [data-flavor="mocha"]',
      )!;
      latteBtn.click();
      await flushUi();
      expect(mochaBtn.getAttribute('aria-checked')).toBe('true');
      expect(latteBtn.getAttribute('aria-checked')).toBe('false');
    });

    it('guards out-of-order saves via monotonic saveSeq and displays Firefox MV3 host-permissions banner when missing', async () => {
      mountHtmlDocument(POPUP_HTML);
      const mock = installMockChrome({
        activeTab: { id: 12, url: 'https://github.com/' },
        manualUpdateQueue: true,
        hasHostPermissions: false,
        grantHostPermissionsResult: true,
      });

      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // 1. Firefox MV3 host-permissions banner appears when site access is missing
      const banner = document.getElementById('host-permission-banner')!;
      const grantBtn = document.getElementById('grant-host-permission-btn') as HTMLButtonElement;
      expect(banner.hidden).toBe(false);
      grantBtn.click();
      expect(mock.permissionsRequestSpy).toHaveBeenCalledTimes(1);
      await flushUi();
      expect(banner.hidden).toBe(true);

      // 2. Out-of-order saveSeq protection: click Latte (#1), then Macchiato (#2);
      // resolve #2 BEFORE #1 — stale response #1 MUST NOT overwrite Macchiato!
      const latteBtn = document.querySelector<HTMLButtonElement>(
        '#flavor-grid [data-flavor="latte"]',
      )!;
      const macchiatoBtn = document.querySelector<HTMLButtonElement>(
        '#flavor-grid [data-flavor="macchiato"]',
      )!;
      latteBtn.click();
      macchiatoBtn.click();
      await flushUi();
      expect(mock.pendingUpdates).toHaveLength(2);

      // Resolve #2 (macchiato) first, then #1 (latte) second
      mock.pendingUpdates[1]!.resolve();
      await flushUi();
      expect(macchiatoBtn.getAttribute('aria-checked')).toBe('true');

      mock.pendingUpdates[0]!.resolve();
      await flushUi();
      expect(macchiatoBtn.getAttribute('aria-checked')).toBe('true');
      expect(latteBtn.getAttribute('aria-checked')).toBe('false');
    });
  });

  describe('Options Controller (All 4 Modular Views)', () => {
    it('Theme view: updates live preview, toggles system matching/OLED/scrollbars/selection, and protects out-of-order saveSeq', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        manualUpdateQueue: true,
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // Zero redundant GET_ADAPTERS IPC and zero eager GET_FILE_ICONS_PACK on Theme view!
      expect(mock.sentMessages.some((m) => m.type === 'GET_ADAPTERS')).toBe(false);
      expect(mock.sentMessages.some((m) => m.type === 'GET_FILE_ICONS_PACK')).toBe(false);

      // Out-of-order saveSeq in Options: click Latte (#1), then Frappé (#2); resolve #2 before #1
      const latteBtn = document.querySelector<HTMLButtonElement>(
        '#opt-flavor-grid [data-flavor="latte"]',
      )!;
      const frappeBtn = document.querySelector<HTMLButtonElement>(
        '#opt-flavor-grid [data-flavor="frappe"]',
      )!;
      latteBtn.click();
      frappeBtn.click();
      await flushUi();
      expect(mock.pendingUpdates).toHaveLength(2);

      mock.pendingUpdates[1]!.resolve();
      await flushUi();
      expect(document.getElementById('preview-code-flavor')?.textContent).toBe("'frappe'");

      mock.pendingUpdates[0]!.resolve();
      await flushUi();
      // Stale Latte response MUST NOT overwrite Frappé!
      expect(document.getElementById('preview-code-flavor')?.textContent).toBe("'frappe'");
      expect(frappeBtn.getAttribute('aria-checked')).toBe('true');

      // Match system appearance reveals Light/Dark flavor selects
      const autoSys = document.getElementById('opt-auto-system') as HTMLInputElement;
      expect(document.getElementById('row-light-flavor')!.hidden).toBe(true);
      autoSys.checked = true;
      autoSys.dispatchEvent(new Event('change'));
      mock.pendingUpdates.pop()?.resolve();
      await flushUi();
      expect(document.getElementById('row-light-flavor')!.hidden).toBe(false);
      expect(document.getElementById('row-dark-flavor')!.hidden).toBe(false);

      // Cycle accent button advances accent & updates live preview code
      const initialAccent = document.getElementById('preview-code-accent')?.textContent;
      document.getElementById('preview-secondary-btn')!.click();
      mock.pendingUpdates.pop()?.resolve();
      await flushUi();
      expect(document.getElementById('preview-code-accent')?.textContent).not.toBe(initialAccent);
    });

    it('Websites view: maintains 129 denominator, filters in-place, and enforces Rule Editor validation + Off/Enabled sync', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({ settings: createDefaultSettings() });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-websites')!.click();
      expect(mock.sentMessages.some((m) => m.type === 'GET_ADAPTERS')).toBe(false);
      expect(mock.sentMessages.some((m) => m.type === 'GET_FILE_ICONS_PACK')).toBe(false);

      // Consistent 129 primary-site denominator when disabling 1 site
      const countMeta = document.getElementById('websites-count-meta')!;
      const primaryCount = ADAPTER_METADATA.filter((a) => !a.overlayOnly).length;
      expect(countMeta.textContent).toBe(`${primaryCount} sites`);

      const githubSwitch = document.querySelector<HTMLInputElement>(
        '#adapters-grid input[data-adapter-id="github"]',
      )!;
      expect(githubSwitch.getAttribute('role')).toBe('switch');
      githubSwitch.checked = false;
      githubSwitch.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();
      expect(countMeta.textContent).toBe(`${primaryCount - 1} of ${primaryCount} enabled`);

      // In-place search filter hides non-matching rows and shows empty state for gibberish
      const searchInput = document.getElementById('adapter-search') as HTMLInputElement;
      searchInput.value = 'zzznonexistentdomainzzz';
      searchInput.dispatchEvent(new Event('input'));
      expect(document.getElementById('adapters-empty')!.hidden).toBe(false);
      document.getElementById('clear-adapter-filter-btn')!.click();
      expect(document.getElementById('adapters-empty')!.hidden).toBe(true);

      // Rule Editor: novalidate, Behavior: Off <-> Enabled sync, >64 KB inline error, Save & Remove
      const ruleForm = document.getElementById('rule-editor-form') as HTMLFormElement;
      expect(ruleForm.hasAttribute('novalidate')).toBe(true);
      document.getElementById('add-rule-btn')!.click();
      expect(ruleForm.hidden).toBe(false);

      const ruleMode = document.getElementById('rule-mode') as HTMLSelectElement;
      const ruleEnabled = document.getElementById('rule-enabled') as HTMLInputElement;
      const ruleHost = document.getElementById('rule-hostname') as HTMLInputElement;
      const ruleCss = document.getElementById('rule-custom-css') as HTMLTextAreaElement;
      const ruleCssError = document.getElementById('rule-css-error')!;

      ruleMode.value = 'off';
      ruleMode.dispatchEvent(new Event('change'));
      expect(ruleEnabled.checked).toBe(false);
      ruleEnabled.checked = true;
      ruleEnabled.dispatchEvent(new Event('change'));
      expect(ruleMode.value).toBe('auto');

      ruleHost.value = 'example.com';
      ruleCss.value = 'a'.repeat(MAX_CUSTOM_CSS_BYTES + 16);
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(ruleCssError.hidden).toBe(false);
      expect(ruleCss.getAttribute('aria-invalid')).toBe('true');
      expect(mock.getCurrentSettings().siteRules['example.com']).toBeUndefined();

      ruleCss.value = 'body { outline: none; }';
      ruleCss.dispatchEvent(new Event('input'));
      expect(ruleCssError.hidden).toBe(true);
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(mock.getCurrentSettings().siteRules['example.com']?.enabled).toBe(true);

      // Remove saved rule cleanly
      const removeBtn = document.querySelector<HTMLButtonElement>(
        '#rules-list button[aria-label="Remove rule for example.com"]',
      )!;
      removeBtn.click();
      await flushUi();
      expect(mock.getCurrentSettings().siteRules['example.com']).toBeUndefined();
    });

    it('File Icons view: lazy-loads GET_FILE_ICONS_PACK on visit, retries after transient failure, caches after success, dims on master-OFF, and manages self-hosted domains', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mockPack: FileIconsPack = {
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
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        fileIconsPackResponses: [
          { ok: false, error: 'transient-sw-wake-failure' },
          { ok: true, pack: mockPack },
        ],
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // NOT requested before visiting File Icons tab
      expect(mock.sentMessages.filter((m) => m.type === 'GET_FILE_ICONS_PACK')).toHaveLength(0);

      // 1st visit triggers lazy load (transient failure -> packLoadStarted resets cleanly!)
      document.getElementById('tab-icons')!.click();
      await flushUi();
      expect(mock.sentMessages.filter((m) => m.type === 'GET_FILE_ICONS_PACK')).toHaveLength(1);

      // Switching away and back RETRIES after transient failure and succeeds
      document.getElementById('tab-theme')!.click();
      document.getElementById('tab-icons')!.click();
      await flushUi();
      expect(mock.sentMessages.filter((m) => m.type === 'GET_FILE_ICONS_PACK')).toHaveLength(2);

      // Once loaded successfully, switching away and back does NOT re-fetch
      document.getElementById('tab-theme')!.click();
      document.getElementById('tab-icons')!.click();
      await flushUi();
      expect(mock.sentMessages.filter((m) => m.type === 'GET_FILE_ICONS_PACK')).toHaveLength(2);

      // Master-OFF dims view while preserving per-platform toggles
      const viewIcons = document.getElementById('view-icons')!;
      const masterToggle = document.getElementById('opt-icons-enabled') as HTMLInputElement;
      expect(viewIcons.classList.contains('is-icons-disabled')).toBe(false);
      masterToggle.checked = false;
      masterToggle.dispatchEvent(new Event('change'));
      await flushUi();
      expect(viewIcons.classList.contains('is-icons-disabled')).toBe(true);
      expect(mock.getCurrentSettings().fileExplorerIcons.enabled).toBe(false);
      expect(mock.getCurrentSettings().fileExplorerIcons.providers.github).toBe(true);

      // Self-hosted custom domain add + duplicate validation + remove
      const domainInput = document.getElementById('icons-custom-domain-input') as HTMLInputElement;
      const domainForm = document.getElementById('icons-custom-domain-form') as HTMLFormElement;
      const domainErr = document.getElementById('icons-custom-domain-error')!;
      domainInput.value = 'git.corp.internal';
      domainForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(mock.getCurrentSettings().fileExplorerIcons.customDomains).toContain('git.corp.internal');

      // Duplicate domain rejected with inline error
      domainInput.value = 'git.corp.internal';
      domainForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      expect(domainErr.hidden).toBe(false);

      // Remove chip
      document.querySelector<HTMLButtonElement>('#icons-custom-domains-list .domain-chip-remove')!.click();
      await flushUi();
      expect(mock.getCurrentSettings().fileExplorerIcons.customDomains).toEqual([]);

      // Submitting domain #129 at MAX_CUSTOM_ICON_DOMAINS (128) shows inline error, 0 IPC, and 0 false "Added" toast
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const maxDomains = Array.from(
        { length: MAX_CUSTOM_ICON_DOMAINS },
        (_, i) => `git-${i}.corp.internal`,
      );
      const capBase = createDefaultSettings();
      const capMock = installMockChrome({
        settings: {
          ...capBase,
          fileExplorerIcons: {
            ...capBase.fileExplorerIcons,
            customDomains: maxDomains,
          },
        },
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-icons')!.click();
      await flushUi();
      const updatesBefore = capMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length;
      const capInput = document.getElementById('icons-custom-domain-input') as HTMLInputElement;
      const capForm = document.getElementById('icons-custom-domain-form') as HTMLFormElement;
      const capErr = document.getElementById('icons-custom-domain-error')!;
      const capToast = document.getElementById('options-toast')!;
      capInput.value = 'git-overflow-129.corp.internal';
      capForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();

      expect(capErr.hidden).toBe(false);
      expect(capErr.textContent).toContain(String(MAX_CUSTOM_ICON_DOMAINS));
      expect(capInput.getAttribute('aria-invalid')).toBe('true');
      expect(capMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS')).toHaveLength(
        updatesBefore,
      );
      expect(capToast.classList.contains('ctp-toast--success')).toBe(false);
      expect(capMock.getCurrentSettings().fileExplorerIcons.customDomains).toHaveLength(
        MAX_CUSTOM_ICON_DOMAINS,
      );
    });

    it('Advanced view: real <button> upload, isolated file import, inline 2-click reset + Escape disarm, and 2-line colophon', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'frappe' },
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-advanced')!.click();
      expect(mock.sentMessages.filter((m) => m.type === 'GET_FILE_ICONS_PACK')).toHaveLength(0);

      // Real <button> upload + 2-line colophon without trailing separator
      const importFileBtn = document.getElementById('import-file-btn')!;
      expect(importFileBtn.tagName).toBe('BUTTON');
      expect(importFileBtn.getAttribute('type')).toBe('button');
      const importFileInput = document.getElementById('import-file-input') as HTMLInputElement;
      expect(importFileInput.hidden).toBe(true);

      const colophonRows = Array.from(document.querySelectorAll('.colophon-row'));
      expect(colophonRows).toHaveLength(2);
      for (const row of colophonRows) {
        expect(row.textContent?.trim().endsWith('·')).toBe(false);
      }

      // Isolated file upload leaves closed paste panel hidden and feedback untouched
      const pastePanel = document.getElementById('import-paste-panel')!;
      const importFeedback = document.getElementById('import-feedback')!;
      expect(pastePanel.hidden).toBe(true);
      const validExport = exportSettingsJson({
        ...createDefaultSettings(),
        flavor: 'macchiato',
      });
      const fakeFile = new File([validExport], 'catppuccin-settings.json', {
        type: 'application/json',
      });
      Object.defineProperty(importFileInput, 'files', {
        configurable: true,
        value: [fakeFile],
      });
      importFileInput.dispatchEvent(new Event('change'));
      await flushUi();
      expect(mock.getCurrentSettings().flavor).toBe('macchiato');
      expect(pastePanel.hidden).toBe(true);
      expect(importFeedback.hidden).toBe(true);

      // Pre-read 512 KiB file size guard rejects oversized file BEFORE invoking file.text()
      const oversizedFile = new File(['{}'], 'huge.json', { type: 'application/json' });
      Object.defineProperty(oversizedFile, 'size', { value: MAX_IMPORT_JSON_BYTES + 1 });
      const fileTextSpy = vi.spyOn(oversizedFile, 'text');
      Object.defineProperty(importFileInput, 'files', {
        configurable: true,
        value: [oversizedFile],
      });
      importFileInput.dispatchEvent(new Event('change'));
      await flushUi();
      expect(fileTextSpy).not.toHaveBeenCalled();
      expect(mock.getCurrentSettings().flavor).toBe('macchiato');
      expect(document.getElementById('options-toast-text')?.textContent).toContain('512 KB');

      // Two-click Reset confirmation + Escape disarm + full reset
      const resetBtn = document.getElementById('reset-defaults-btn') as HTMLButtonElement;
      const resetCancel = document.getElementById('reset-cancel-btn') as HTMLButtonElement;
      resetBtn.click();
      expect(resetBtn.textContent).toBe('Confirm reset');
      expect(resetCancel.hidden).toBe(false);

      // Escape disarms without resetting
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(resetBtn.textContent).toBe('Reset');
      expect(resetCancel.hidden).toBe(true);
      expect(mock.getCurrentSettings().flavor).toBe('macchiato');

      // Double click confirms reset to defaults (mocha)
      resetBtn.click();
      resetBtn.click();
      await flushUi();
      expect(mock.getCurrentSettings().flavor).toBe('mocha');
    });

    it('Sidebar vertical tablist keyboard nav, hash routing, and Firefox MV3 host-permissions banner in Options', async () => {
      window.location.hash = '#advanced';
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        hasHostPermissions: false,
        grantHostPermissionsResult: true,
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // Hash routing opens #advanced directly
      expect(document.getElementById('view-advanced')!.hidden).toBe(false);
      expect(document.getElementById('view-theme')!.hidden).toBe(true);

      // Firefox MV3 host-permissions banner visible -> Grant access hides it
      const banner = document.getElementById('host-permission-banner')!;
      const grantBtn = document.getElementById('grant-host-permission-btn') as HTMLButtonElement;
      expect(banner.hidden).toBe(false);
      grantBtn.click();
      expect(mock.permissionsRequestSpy).toHaveBeenCalledTimes(1);
      await flushUi();
      expect(banner.hidden).toBe(true);

      // Vertical tablist WAI-ARIA + Home / ArrowDown / End navigation
      const sidebarNav = document.getElementById('sidebar-nav')!;
      expect(sidebarNav.getAttribute('role')).toBe('tablist');
      expect(sidebarNav.getAttribute('aria-orientation')).toBe('vertical');

      const tabAdvanced = document.getElementById('tab-advanced') as HTMLButtonElement;
      const tabTheme = document.getElementById('tab-theme') as HTMLButtonElement;
      const tabWebsites = document.getElementById('tab-websites') as HTMLButtonElement;

      tabAdvanced.focus();
      tabAdvanced.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      expect(tabTheme.getAttribute('aria-selected')).toBe('true');
      expect(document.getElementById('view-theme')!.hidden).toBe(false);

      tabTheme.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(tabWebsites.getAttribute('aria-selected')).toBe('true');
      expect(document.getElementById('view-websites')!.hidden).toBe(false);
    });

    it('enforces WCAG 2.1 AA (>= 4.5:1) contrast across all 4 flavors and all 112 normal/OLED accent pairs', () => {
      // Programmatic WCAG 2.1 AA (>= 4.5:1) check for ALL semantic UI text tokens across ALL 4 flavors
      for (const flavorId of FLAVOR_IDS) {
        const p = PALETTES[flavorId];
        const isDark = p.dark;
        const mutedRgb = isDark ? p.colors.subtext0.rgb : p.colors.subtext1.rgb;
        const caveatRgb = isDark ? p.colors.yellow.rgb : p.colors.red.rgb;
        const dangerRgb = flavorId === 'frappe' ? p.colors.maroon.rgb : p.colors.red.rgb;
        const successRgb = isDark ? p.colors.green.rgb : p.colors.subtext1.rgb;

        const groupBg: readonly [number, number, number] = isDark
          ? [
              Math.round(p.colors.surface0.rgb[0] * 0.38 + p.colors.base.rgb[0] * 0.62),
              Math.round(p.colors.surface0.rgb[1] * 0.38 + p.colors.base.rgb[1] * 0.62),
              Math.round(p.colors.surface0.rgb[2] * 0.38 + p.colors.base.rgb[2] * 0.62),
            ]
          : [
              Math.round(255 * 0.66 + p.colors.base.rgb[0] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[1] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[2] * 0.34),
            ];

        for (const [surfaceName, bgRgb] of [
          ['base', p.colors.base.rgb],
          ['mantle', p.colors.mantle.rgb],
        ] as const) {
          expect(
            contrastRatio(p.colors.text.rgb, bgRgb),
            `${flavorId} text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(p.colors.subtext1.rgb, bgRgb),
            `${flavorId} subtext1 on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(mutedRgb, bgRgb),
            `${flavorId} --ui-text-muted on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(successRgb, bgRgb),
            `${flavorId} --ui-success-text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        for (const [surfaceName, bgRgb] of [
          ['base', p.colors.base.rgb],
          ['group-card', groupBg],
        ] as const) {
          expect(
            contrastRatio(caveatRgb, bgRgb),
            `${flavorId} --ui-caveat-text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(dangerRgb, bgRgb),
            `${flavorId} --ui-danger-text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(POPUP_CSS).not.toMatch(/(?<![a-z-])color:\s*var\(--ctp-overlay1\)/);
      expect(OPTIONS_CSS).not.toMatch(/(?<![a-z-])color:\s*var\(--ctp-overlay1\)/);
      expect(POPUP_CSS).toContain('color: var(--ui-caveat-text)');
      expect(OPTIONS_CSS).toContain('color: var(--ui-caveat-text)');

      // All 56 normal + 56 OLED pairs for --ui-accent-fg and --ui-link-text
      const blend = (
        fg: readonly [number, number, number],
        bg: readonly [number, number, number],
        alpha: number,
      ): readonly [number, number, number] => [
        Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
        Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
        Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
      ];
      for (const oledCrust of [false, true] as const) {
        for (const flavorId of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavorId, oledCrust);
          const groupBg: readonly [number, number, number] = palette.dark
            ? [
                Math.round(palette.colors.surface0.rgb[0] * 0.38 + palette.colors.base.rgb[0] * 0.62),
                Math.round(palette.colors.surface0.rgb[1] * 0.38 + palette.colors.base.rgb[1] * 0.62),
                Math.round(palette.colors.surface0.rgb[2] * 0.38 + palette.colors.base.rgb[2] * 0.62),
              ]
            : [
                Math.round(255 * 0.68 + palette.colors.base.rgb[0] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[1] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[2] * 0.32),
              ];

          const softAlpha = palette.dark ? 0.16 : 0.13;

          for (const accent of ACCENT_IDS) {
            const label = `${flavorId}/${accent}${oledCrust ? ' (oled)' : ''}`;
            const accentDef = palette.colors[accent];
            const accentFgHex = computeAccessibleAccentFg(palette, accent);
            const linkHex = computeAccessibleLinkColor(palette, accent);
            const linkRgb = hexToRgb(linkHex);
            const hoverBaseBg = blend(accentDef.rgb, palette.colors.base.rgb, softAlpha);
            const hoverGroupBg = blend(accentDef.rgb, groupBg, softAlpha);

            expect(
              contrastRatio(hexToRgb(accentFgHex), accentDef.rgb),
              `${label} --ui-accent-fg on --ctp-accent`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, palette.colors.base.rgb),
              `${label} --ui-link-text on --ctp-base`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, groupBg),
              `${label} --ui-link-text on --ui-card`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, hoverBaseBg),
              `${label} --ui-link-text on .link-btn:hover (--ctp-base + --ui-accent-soft)`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, hoverGroupBg),
              `${label} --ui-link-text on .link-btn:hover (--ui-card + --ui-accent-soft)`,
            ).toBeGreaterThanOrEqual(4.5);
          }

          // Enforce >= 4.5:1 WCAG AA contrast on .domain-chip-remove:hover across all 4 flavors (normal + OLED)
          const dangerRgb =
            flavorId === 'frappe' ? palette.colors.maroon.rgb : palette.colors.red.rgb;
          const inputBg = palette.dark
            ? palette.colors.crust.rgb
            : blend([255, 255, 255], groupBg, 0.85);
          const chipHoverOnInput = blend(palette.colors.red.rgb, inputBg, 0.08);
          const chipHoverOnGroup = blend(palette.colors.red.rgb, groupBg, 0.08);
          expect(
            contrastRatio(dangerRgb, chipHoverOnInput),
            `${flavorId}${oledCrust ? ' (oled)' : ''} .domain-chip-remove:hover on --opt-input-bg`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(dangerRgb, chipHoverOnGroup),
            `${flavorId}${oledCrust ? ' (oled)' : ''} .domain-chip-remove:hover on --opt-group-bg`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(OPTIONS_CSS).toContain('color: var(--ui-accent-fg)');
      expect(POPUP_CSS).toContain('color: var(--ui-accent-fg)');
      expect(OPTIONS_CSS).toContain('color: var(--ui-link-text)');
      expect(POPUP_CSS).toContain('color: var(--ui-link-text)');
      expect(OPTIONS_CSS).toMatch(/\.domain-chip-remove:hover\s*\{[^}]*rgba\(var\(--ctp-red-rgb\),\s*0\.08\)/);
    });

    it('renders dynamic commands.getAll() shortcuts in Popup and hides unbound shortcuts in Options colophon', async () => {
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        activeTab: { id: 1, url: 'https://github.com/' },
        commandShortcut: '⌥⇧C',
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      expect(document.getElementById('footer-shortcut')?.textContent).toBe('⌥⇧C');
      expect(document.getElementById('footer-shortcut')?.hidden).toBe(false);

      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        commandShortcut: '',
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      expect(document.getElementById('colophon-shortcut-wrap')?.hidden).toBe(true);
      expect(document.getElementById('colophon-shortcut-sep')?.hidden).toBe(true);
    });

    it('caches Theme swatch colors within the same flavor and gates success toasts on save settlement', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      installMockChrome({ settings: createDefaultSettings() });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const firstSwatch = document.querySelector<HTMLButtonElement>('#opt-accent-grid .accent-dot')!;
      const setPropSpy = vi.spyOn(firstSwatch.style, 'setProperty');
      const blueSwatch = document.querySelector<HTMLButtonElement>(
        '#opt-accent-grid [data-accent="blue"]',
      )!;
      blueSwatch.click();
      await flushUi();
      expect(setPropSpy).not.toHaveBeenCalledWith('--swatch-color', expect.anything());
      setPropSpy.mockRestore();

      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        updateShouldFail: true,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-advanced')!.click();
      const resetBtn = document.getElementById('reset-defaults-btn') as HTMLButtonElement;
      resetBtn.click();
      resetBtn.click();
      await flushUi();
      const toastEl = document.getElementById('options-toast')!;
      expect(toastEl.classList.contains('ctp-toast--success')).toBe(false);
      expect(toastEl.classList.contains('ctp-toast--error')).toBe(true);
    });

    it('renders WCAG 2.1 SC 1.4.11 (>= 3.0:1, in fact >= 4.5:1) accent swatch checkmarks across all 56 pairs in BOTH Popup #accent-grid and Options #opt-accent-grid', async () => {
      const parseColorToRgb = (raw: string): readonly [number, number, number] => {
        const trimmed = raw.trim();
        if (trimmed.startsWith('#')) {
          return hexToRgb(trimmed);
        }
        const m = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        if (!m) {
          throw new Error(`Unable to parse rendered swatch color "${raw}"`);
        }
        return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
      };

      const checkRenderedSwatches = (
        gridSelector: string,
        flavorId: (typeof FLAVOR_IDS)[number],
        surfaceLabel: string,
      ): void => {
        const buttons = Array.from(
          document.querySelectorAll<HTMLButtonElement>(`${gridSelector} [data-accent]`),
        );
        expect(buttons, `${surfaceLabel} ${flavorId} swatch count`).toHaveLength(ACCENT_IDS.length);
        for (const btn of buttons) {
          const accentId = btn.dataset.accent!;
          const fgRaw = btn.style.color;
          const bgRaw = btn.style.getPropertyValue('--swatch-color');
          expect(fgRaw, `${surfaceLabel} ${flavorId}/${accentId} inline color`).toBeTruthy();
          expect(bgRaw, `${surfaceLabel} ${flavorId}/${accentId} --swatch-color`).toBeTruthy();
          const ratio = contrastRatio(parseColorToRgb(fgRaw), parseColorToRgb(bgRaw));
          expect(
            ratio,
            `${surfaceLabel} ${flavorId}/${accentId} rendered checkmark contrast (${fgRaw} on ${bgRaw})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      };

      // 1. Rendered Popup #accent-grid across all 4 flavors × 14 accents = 56 rendered DOM buttons
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
        activeTab: { id: 1, url: 'https://github.com/' },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      for (const flavorId of FLAVOR_IDS) {
        document.querySelector<HTMLButtonElement>(`#flavor-grid [data-flavor="${flavorId}"]`)!.click();
        await flushUi();
        checkRenderedSwatches('#accent-grid', flavorId, 'Popup');
      }

      // 2. Rendered Options #opt-accent-grid across all 4 flavors × 14 accents = 56 rendered DOM buttons
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      for (const flavorId of FLAVOR_IDS) {
        document.querySelector<HTMLButtonElement>(`#opt-flavor-grid [data-flavor="${flavorId}"]`)!.click();
        await flushUi();
        checkRenderedSwatches('#opt-accent-grid', flavorId, 'Options');
      }
    });

    it('guards lastConfirmedSettings with monotonic lastConfirmedSeq across out-of-order saves & IMPORT_SETTINGS in both Popup and Options', async () => {
      // 1. Popup: save #2 (frappe) confirms before stale save #1 (latte), then save #3 (macchiato) fails -> rolls back to frappe (#2)!
      mountHtmlDocument(POPUP_HTML);
      const popMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
        activeTab: { id: 1, url: 'https://github.com/' },
        manualUpdateQueue: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="latte"]')!.click();
      document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="frappe"]')!.click();
      await flushUi();
      expect(popMock.pendingUpdates).toHaveLength(2);

      // Settle #2 (frappe) FIRST, then stale #1 (latte)
      popMock.pendingUpdates[1]!.resolve();
      await flushUi();
      popMock.pendingUpdates[0]!.resolve();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');

      // Now trigger #3 (macchiato) and fail it -> MUST roll back to confirmed #2 (frappe), NOT stale #1 (latte)!
      document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="macchiato"]')!.click();
      await flushUi();
      expect(popMock.pendingUpdates).toHaveLength(3);
      popMock.pendingUpdates[2]!.fail('Simulated failure');
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');

      // 2. Options: save #2 (frappe) confirms before stale #1 (latte), then #3 (macchiato) fails -> rolls back to frappe (#2)!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const optMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
        manualUpdateQueue: true,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="latte"]')!.click();
      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="frappe"]')!.click();
      await flushUi();
      expect(optMock.pendingUpdates).toHaveLength(2);

      optMock.pendingUpdates[1]!.resolve();
      await flushUi();
      optMock.pendingUpdates[0]!.resolve();
      await flushUi();

      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="macchiato"]')!.click();
      await flushUi();
      expect(optMock.pendingUpdates).toHaveLength(3);
      optMock.pendingUpdates[2]!.fail('Simulated failure');
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');

      // 3. Options IMPORT_SETTINGS advances saveSeq & lastConfirmedSeq so a stale in-flight save cannot regress rollback state!
      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="latte"]')!.click();
      await flushUi();
      const staleSave = optMock.pendingUpdates[3]!;

      document.getElementById('tab-advanced')!.click();
      document.getElementById('import-toggle-paste-btn')!.click();
      const importInput = document.getElementById('import-json-input') as HTMLTextAreaElement;
      importInput.value = exportSettingsJson({
        ...createDefaultSettings(),
        flavor: 'macchiato',
      });
      document.getElementById('import-apply-btn')!.click();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('macchiato');

      // Now settle stale pre-import save (latte), then fail a subsequent save (mocha) -> MUST roll back to imported macchiato!
      staleSave.resolve();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('macchiato');

      document.getElementById('tab-theme')!.click();
      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="mocha"]')!.click();
      await flushUi();
      optMock.pendingUpdates[4]!.fail('Post-import failure');
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('macchiato');
    });

    it('guards Popup refreshDiagnostics() with monotonic diagSeq so a slow earlier GET_TAB_DIAGNOSTICS never overwrites fresher Reapply diagnostics', async () => {
      mountHtmlDocument(POPUP_HTML);
      const staleDiagnostics: PageDiagnostics = {
        hostname: 'github.com',
        enabled: true,
        activeEngine: 'adaptive',
        flavor: 'mocha',
        accent: 'mauve',
        adapterId: null,
        adapterName: null,
        matchedStyleIds: [],
        matchedStyleNames: [],
        styleBytes: 1200,
        injectionMs: 1.1,
        adaptiveNodesStyled: 42,
        fileIconsProvider: null,
        fileIconsCount: 0,
      };
      const freshReapplyDiagnostics: PageDiagnostics = {
        ...staleDiagnostics,
        activeEngine: 'curated',
        adapterId: 'github',
        adapterName: 'GitHub',
        matchedStyleIds: ['github'],
        matchedStyleNames: ['GitHub'],
        styleBytes: 163_000,
        adaptiveNodesStyled: 0,
      };

      const mock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 1, url: 'https://github.com/catppuccin/userstyles' },
        diagnostics: staleDiagnostics,
        diagnosticsDelayMs: 500, // Slow initial GET_TAB_DIAGNOSTICS
        reapplyDiagnostics: freshReapplyDiagnostics,
      });

      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // While initial GET_TAB_DIAGNOSTICS is still pending, #reapply-btn is disabled ('Checking page status…')
      const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;
      const statusText = document.getElementById('site-status-text')!;
      expect(reapplyBtn.disabled).toBe(true);
      expect(reapplyBtn.title).toBe('Checking page status…');

      // Resolve initial diagnostics so diagnosticsPending clears and #reapply-btn becomes enabled
      mock.resolveDiagnosticsNow?.();
      await flushUi();
      expect(reapplyBtn.disabled).toBe(false);

      // Now trigger a slow background refreshDiagnostics() (external settings change),
      // then click Reapply to receive fresher curated diagnostics while the slower GET_TAB_DIAGNOSTICS is in flight!
      mock.fireExternalSettingsChange({ ...createDefaultSettings(), accent: 'blue' });
      await flushUi();
      reapplyBtn.click();
      await flushUi();
      expect(statusText.textContent).toMatch(/Built-in|GitHub/i);
      expect(statusText.textContent).not.toMatch(/Adaptive/i);

      // Now let the slower earlier GET_TAB_DIAGNOSTICS resolve -> monotonic diagSeq MUST discard it!
      mock.resolveDiagnosticsNow?.();
      await flushUi();
      expect(statusText.textContent).toMatch(/Built-in|GitHub/i);
      expect(statusText.textContent).not.toMatch(/Adaptive/i);
    });

    it('preserves keyboard focus across Custom Rules toggle/remove/submit and Self-Hosted Domain Chip removal (Round 8 P2 #4)', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const base = createDefaultSettings();
      installMockChrome({
        settings: {
          ...base,
          siteRules: {
            'a.example': { hostname: 'a.example', enabled: true, mode: 'auto' },
            'b.example': { hostname: 'b.example', enabled: true, mode: 'curated' },
          },
          fileExplorerIcons: {
            ...base.fileExplorerIcons,
            customDomains: ['git-a.corp', 'git-b.corp'],
          },
        },
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // 1. Websites Custom Rules: Space toggle keeps focus on exact switch
      document.getElementById('tab-websites')!.click();
      await flushUi();

      const switchA = document.querySelector<HTMLInputElement>(
        '#rules-list input[data-rule-host="a.example"][data-rule-control="switch"]',
      )!;
      switchA.focus();
      expect(document.activeElement).toBe(switchA);
      switchA.checked = false;
      switchA.dispatchEvent(new Event('change', { bubbles: true }));
      await flushUi();
      const switchAAfter = document.querySelector<HTMLInputElement>(
        '#rules-list input[data-rule-host="a.example"][data-rule-control="switch"]',
      )!;
      expect(document.activeElement).toBe(switchAAfter);
      expect(document.activeElement).not.toBe(document.body);

      // Remove rule A -> focus moves to neighbor rule B's remove button
      const removeA = document.querySelector<HTMLButtonElement>(
        '#rules-list button[data-rule-host="a.example"][data-rule-control="remove"]',
      )!;
      removeA.focus();
      removeA.click();
      await flushUi();
      const removeB = document.querySelector<HTMLButtonElement>(
        '#rules-list button[data-rule-host="b.example"][data-rule-control="remove"]',
      )!;
      expect(document.activeElement).toBe(removeB);

      // Remove last rule B -> focus moves to #add-rule-btn
      removeB.click();
      await flushUi();
      expect(document.activeElement).toBe(document.getElementById('add-rule-btn'));

      // Submit #rule-editor-form -> focus lands on saved rule's Edit button (NOT document.body)
      document.getElementById('add-rule-btn')!.click();
      const hostInput = document.getElementById('rule-hostname') as HTMLInputElement;
      const ruleForm = document.getElementById('rule-editor-form') as HTMLFormElement;
      hostInput.value = 'c.example';
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      const editC = document.querySelector<HTMLButtonElement>(
        '#rules-list button[data-rule-host="c.example"][data-rule-control="edit"]',
      )!;
      expect(document.activeElement).toBe(editC);

      // 2. File Icons Self-Hosted Domain Chips: Remove moves focus to neighbor chip, then #icons-custom-domain-input
      document.getElementById('tab-icons')!.click();
      await flushUi();

      const chipRemoveA = document.querySelector<HTMLButtonElement>(
        '#icons-custom-domains-list .domain-chip-remove[data-domain="git-a.corp"]',
      )!;
      chipRemoveA.focus();
      chipRemoveA.click();
      await flushUi();
      const chipRemoveB = document.querySelector<HTMLButtonElement>(
        '#icons-custom-domains-list .domain-chip-remove[data-domain="git-b.corp"]',
      )!;
      expect(document.activeElement).toBe(chipRemoveB);

      // Remove final chip -> focus lands on #icons-custom-domain-input
      chipRemoveB.click();
      await flushUi();
      expect(document.activeElement).toBe(document.getElementById('icons-custom-domain-input'));
    });

    it('reconciles UI to latest confirmed save on drain when save B fails before older save A succeeds (Popup + Options)', async () => {
      // 1. Popup: start at mocha -> save A (latte) in flight -> save B (frappe) fails & rolls back to mocha ->
      //    save A (latte) resolves & inFlightSaves drains to 0 -> UI MUST converge to latte (not stay stuck on mocha)!
      mountHtmlDocument(POPUP_HTML);
      const popMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
        activeTab: { id: 1, url: 'https://github.com/' },
        manualUpdateQueue: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="latte"]')!.click();
      document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="frappe"]')!.click();
      await flushUi();
      expect(popMock.pendingUpdates).toHaveLength(2);

      // Fail B (frappe) FIRST -> rolls back optimistically to mocha while A is still in flight
      popMock.pendingUpdates[1]!.fail('Transient failure');
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('mocha');

      // Now A (latte) succeeds and drains inFlightSaves -> UI MUST reconcile to confirmed A (latte)!
      popMock.pendingUpdates[0]!.resolve();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');

      // 2. Options: identical A-in-flight / B-fails / A-succeeds drain convergence
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const optMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
        manualUpdateQueue: true,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="latte"]')!.click();
      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="frappe"]')!.click();
      await flushUi();
      expect(optMock.pendingUpdates).toHaveLength(2);

      optMock.pendingUpdates[1]!.fail('Transient failure');
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('mocha');

      optMock.pendingUpdates[0]!.resolve();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');
    });

    it('rejects duplicate host in Add website editor without overwriting existing customCss/flavor/accent, enforces WCAG 1.4.11 OFF-switch contrast, sets inert during load, and satisfies Round 9 a11y contracts', async () => {
      // 1. WCAG 2.1 SC 1.4.11 (>= 3.0:1) OFF-state toggle switch contrast across ALL 4 flavors
      expect(OPTIONS_CSS).toContain('border: 1px solid var(--ctp-overlay1)');
      expect(OPTIONS_CSS).toContain(':root[data-ctp-dark="false"] .opt-switch-track');
      expect(OPTIONS_CSS).toContain('background: var(--ctp-overlay1)');
      expect(OPTIONS_CSS).toContain('border-color: var(--ctp-overlay2)');
      expect(POPUP_CSS).toContain('border: 1px solid var(--ctp-overlay1)');
      expect(POPUP_CSS).toContain(':root[data-ctp-dark="false"] .pop-switch-track');
      expect(POPUP_CSS).toContain('background: var(--ctp-overlay1)');
      expect(POPUP_CSS).toContain('border-color: var(--ctp-overlay2)');

      for (const flavorId of FLAVOR_IDS) {
        const p = PALETTES[flavorId];
        const cardBg: readonly [number, number, number] = p.dark
          ? [
              Math.round(p.colors.surface0.rgb[0] * 0.38 + p.colors.base.rgb[0] * 0.62),
              Math.round(p.colors.surface0.rgb[1] * 0.38 + p.colors.base.rgb[1] * 0.62),
              Math.round(p.colors.surface0.rgb[2] * 0.38 + p.colors.base.rgb[2] * 0.62),
            ]
          : [
              Math.round(255 * 0.66 + p.colors.base.rgb[0] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[1] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[2] * 0.34),
            ];

        if (p.dark) {
          expect(
            contrastRatio(p.colors.overlay1.rgb, cardBg),
            `${flavorId} OFF-switch border (--ctp-overlay1) vs card`,
          ).toBeGreaterThanOrEqual(3.0);
          expect(
            contrastRatio(p.colors.text.rgb, p.colors.surface1.rgb),
            `${flavorId} OFF-switch thumb (--ctp-text-primary) vs track (--ctp-surface-1)`,
          ).toBeGreaterThanOrEqual(3.0);
        } else {
          expect(
            contrastRatio(p.colors.overlay1.rgb, cardBg),
            `${flavorId} OFF-switch track (--ctp-overlay1) vs card`,
          ).toBeGreaterThanOrEqual(3.0);
          expect(
            contrastRatio(p.colors.overlay2.rgb, cardBg),
            `${flavorId} OFF-switch border (--ctp-overlay2) vs card`,
          ).toBeGreaterThanOrEqual(3.0);
          expect(
            contrastRatio([255, 255, 255], p.colors.overlay1.rgb),
            `${flavorId} OFF-switch thumb (#ffffff) vs track (--ctp-overlay1)`,
          ).toBeGreaterThanOrEqual(3.0);
        }
      }

      // 2. Popup #popup-root stays `inert` while initial GET_SETTINGS is pending, then unlocks
      mountHtmlDocument(POPUP_HTML);
      const slowPopMock = installMockChrome({
        settings: createDefaultSettings(),
        settingsDelayMs: 500,
        activeTab: { id: 1, url: 'https://github.com/' },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      const popupRoot = document.getElementById('popup-root')!;
      expect(popupRoot.inert).toBe(true);
      slowPopMock.resolveSettingsNow?.();
      await flushUi();
      expect(popupRoot.inert).toBe(false);

      // 3. Options #options-root `inert` during load + duplicate-host guard + a11y + focus restoration
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const existingRule = {
        hostname: 'github.com',
        enabled: true,
        mode: 'curated' as const,
        flavor: 'frappe' as const,
        accent: 'peach' as const,
        customCss: '.keep-me { color: #ef9f76; }',
      };
      const optMock = installMockChrome({
        settings: {
          ...createDefaultSettings(),
          siteRules: { 'github.com': existingRule },
        },
        settingsDelayMs: 500,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const optionsRoot = document.getElementById('options-root')!;
      expect(optionsRoot.inert).toBe(true);
      optMock.resolveSettingsNow?.();
      await flushUi();
      expect(optionsRoot.inert).toBe(false);

      // Semantic ARIA hooks on Theme preview, Icons preview, Add Website button, and Rule Editor form
      expect(document.querySelector('.theme-preview')?.getAttribute('role')).toBe('group');
      expect(document.getElementById('icons-preview-grid')?.getAttribute('role')).toBe('group');
      const addRuleBtn = document.getElementById('add-rule-btn') as HTMLButtonElement;
      const ruleForm = document.getElementById('rule-editor-form') as HTMLFormElement;
      expect(addRuleBtn.getAttribute('aria-controls')).toBe('rule-editor-form');
      expect(addRuleBtn.getAttribute('aria-expanded')).toBe('false');
      expect(ruleForm.getAttribute('aria-labelledby')).toBe('rule-editor-heading');

      // Open Add Website editor -> aria-expanded="true", try duplicate host github.com -> inline error & NO overwrite!
      document.getElementById('tab-websites')!.click();
      addRuleBtn.click();
      expect(ruleForm.hidden).toBe(false);
      expect(addRuleBtn.getAttribute('aria-expanded')).toBe('true');

      const hostInput = document.getElementById('rule-hostname') as HTMLInputElement;
      const hostErr = document.getElementById('rule-hostname-error')!;
      hostInput.value = 'https://GitHub.com/catppuccin';
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();

      expect(hostErr.hidden).toBe(false);
      expect(hostErr.textContent).toBe('github.com already has a rule — edit it instead.');
      expect(ruleForm.hidden).toBe(false);
      expect(document.activeElement).toBe(hostInput);
      // Existing rule MUST be 100% untouched (zero UPSERT_SITE_RULE sent)
      expect(
        optMock.sentMessages.filter((m) => m.type === 'UPSERT_SITE_RULE'),
      ).toHaveLength(0);
      expect(optMock.getCurrentSettings().siteRules['github.com']).toEqual(existingRule);

      // Switching away from Websites via setActiveView() closes #rule-editor-form & syncs aria-expanded="false"
      document.getElementById('tab-advanced')!.click();
      expect(ruleForm.hidden).toBe(true);
      expect(addRuleBtn.getAttribute('aria-expanded')).toBe('false');

      // disarmReset() returns focus to #reset-defaults-btn when #reset-cancel-btn is clicked while focused
      const resetBtn = document.getElementById('reset-defaults-btn') as HTMLButtonElement;
      const resetCancelBtn = document.getElementById('reset-cancel-btn') as HTMLButtonElement;
      resetBtn.click();
      expect(resetCancelBtn.hidden).toBe(false);
      resetCancelBtn.focus();
      expect(document.activeElement).toBe(resetCancelBtn);
      resetCancelBtn.click();
      expect(resetCancelBtn.hidden).toBe(true);
      expect(document.activeElement).toBe(resetBtn);
    });

    it('subscribes Popup to external settings before refreshDiagnostics settles, debounces arrow-key commits with pagehide flush, links OLED hint, and provides prefers-color-scheme light Latte tokens (Round 10)', async () => {
      // 1. Static zero-flash Latte tokens in theme.css + zero hardcoded Mocha attr on HTML + linked #oled-hint
      expect(THEME_CSS).toContain('@media (prefers-color-scheme: light)');
      expect(THEME_CSS).toContain(':root:not([data-ctp-flavor])');
      expect(THEME_CSS).toContain('#eff1f5');
      expect(POPUP_HTML).not.toContain('data-ctp-flavor="mocha"');
      expect(OPTIONS_HTML).not.toContain('data-ctp-flavor="mocha"');

      mountHtmlDocument(OPTIONS_HTML);
      const oledSwitch = document.getElementById('opt-oled-crust')!;
      const oledHint = document.getElementById('oled-hint')!;
      expect(oledSwitch.getAttribute('aria-describedby')).toBe('oled-hint');
      expect(oledHint).not.toBeNull();

      // 2. Popup subscribes BEFORE await refreshDiagnostics(), so external changes arriving while
      //    GET_TAB_DIAGNOSTICS is slow are applied immediately!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      const popMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
        activeTab: { id: 1, url: 'https://github.com/' },
        diagnosticsDelayMs: 500,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // GET_TAB_DIAGNOSTICS is STILL pending; fire external Alt+Shift+C / Options change -> flavor: latte
      expect(document.documentElement.dataset.ctpFlavor).toBe('mocha');
      popMock.fireExternalSettingsChange({
        ...popMock.getCurrentSettings(),
        flavor: 'latte',
        accent: 'blue',
      });
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');
      expect(document.documentElement.dataset.ctpAccent).toBe('blue');
      popMock.resolveDiagnosticsNow?.();
      await flushUi();

      // 3. Debounced Popup arrow-key commits: 3 rapid flavor ArrowRight presses update UI immediately
      //    and merge into a SINGLE UPDATE_SETTINGS IPC after 150ms (and flush immediately on pagehide!)
      const updatesBefore = popMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length;
      const latteBtn = document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="latte"]')!;
      latteBtn.focus();
      // latte -> frappe -> macchiato -> mocha in rapid succession
      latteBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      document
        .querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="frappe"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      document
        .querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="macchiato"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));

      // UI reflects mocha instantaneously, while 0 UPDATE_SETTINGS IPCs have fired yet!
      expect(document.documentElement.dataset.ctpFlavor).toBe('mocha');
      expect(
        popMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length,
      ).toBe(updatesBefore);

      // Wait > 150ms debounce window -> exactly 1 merged UPDATE_SETTINGS IPC sent with flavor: 'mocha'!
      await new Promise((r) => setTimeout(r, 180));
      const updatesAfterDebounce = popMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS');
      expect(updatesAfterDebounce.length).toBe(updatesBefore + 1);
      expect(
        (updatesAfterDebounce[updatesAfterDebounce.length - 1]?.patch as Partial<ExtensionSettings>)
          ?.flavor,
      ).toBe('mocha');

      // Rapid accent ArrowRight followed immediately by `pagehide` MUST flush before 150ms!
      const updatesBeforePagehide = updatesAfterDebounce.length;
      const blueBtn = document.querySelector<HTMLButtonElement>('#accent-grid [data-accent="blue"]')!;
      blueBtn.focus();
      blueBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(
        popMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length,
      ).toBe(updatesBeforePagehide);
      window.dispatchEvent(new Event('pagehide'));
      await flushUi();
      expect(
        popMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length,
      ).toBe(updatesBeforePagehide + 1);
    });

    it('moves Reapply live region to sibling #reapply-status outside #reapply-btn and debounces Options Theme arrow-key commits with pagehide flush (Round 11)', async () => {
      // 1. Popup #reapply-btn contains ZERO aria-live attributes; sibling #reapply-status announces cleanly
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 1, url: 'https://github.com/' },
        diagnostics: {
          hostname: 'github.com',
          enabled: true,
          activeEngine: 'curated',
          adapterId: 'github',
          adapterName: 'GitHub',
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 1.2,
          styleBytes: 16000,
          adaptiveNodesStyled: 0,
        },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;
      const reapplyLabel = document.getElementById('reapply-label')!;
      const reapplyStatus = document.getElementById('reapply-status')!;
      expect(reapplyLabel.hasAttribute('aria-live')).toBe(false);
      expect(reapplyBtn.querySelector('[aria-live]')).toBeNull();
      expect(reapplyBtn.contains(reapplyStatus)).toBe(false);
      expect(reapplyStatus.getAttribute('role')).toBe('status');
      expect(reapplyStatus.getAttribute('aria-live')).toBe('polite');
      expect(reapplyStatus.classList.contains('sr-only')).toBe(true);

      reapplyBtn.click();
      await flushUi();
      expect(reapplyLabel.textContent).toBe('Applied');
      expect(reapplyStatus.textContent).toMatch(/Theme reapplied/i);

      // 2. Options Theme arrow-key navigation updates live preview instantaneously, debounces IPC by 150ms,
      //    merges rapid flavor + accent presses into 1 UPDATE_SETTINGS IPC, and flushes immediately on pagehide!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const optMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'latte', accent: 'blue' },
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const updatesBefore = optMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length;
      const optLatteBtn = document.querySelector<HTMLButtonElement>(
        '#opt-flavor-grid [data-flavor="latte"]',
      )!;
      optLatteBtn.focus();
      optLatteBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      document
        .querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="frappe"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      document
        .querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="macchiato"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));

      expect(document.documentElement.dataset.ctpFlavor).toBe('mocha');
      expect(
        optMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length,
      ).toBe(updatesBefore);

      await new Promise((r) => setTimeout(r, 180));
      const updatesAfterDebounce = optMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS');
      expect(updatesAfterDebounce.length).toBe(updatesBefore + 1);
      expect(
        (updatesAfterDebounce[updatesAfterDebounce.length - 1]?.patch as Partial<ExtensionSettings>)
          ?.flavor,
      ).toBe('mocha');

      // Rapid accent ArrowRight followed by pagehide flushes immediately before 150ms
      const updatesBeforePagehide = updatesAfterDebounce.length;
      const optBlueBtn = document.querySelector<HTMLButtonElement>(
        '#opt-accent-grid [data-accent="blue"]',
      )!;
      optBlueBtn.focus();
      optBlueBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(
        optMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length,
      ).toBe(updatesBeforePagehide);
      window.dispatchEvent(new Event('pagehide'));
      await flushUi();
      expect(
        optMock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS').length,
      ).toBe(updatesBeforePagehide + 1);
    });

    it('debounces Popup #engine-mode-group Arrow-key commits by 150ms, flushes on pagehide, and cancels cleanly on direct click (Round 12 U1)', async () => {
      mountHtmlDocument(POPUP_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 1, url: 'https://github.com/' },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const getUpsertMsgs = () =>
        mock.sentMessages.filter((m) => m.type === 'UPSERT_SITE_RULE');

      const autoBtn = document.querySelector<HTMLButtonElement>(
        '#engine-mode-group [data-mode="auto"]',
      )!;
      const curatedBtn = document.querySelector<HTMLButtonElement>(
        '#engine-mode-group [data-mode="curated"]',
      )!;
      const adaptiveBtn = document.querySelector<HTMLButtonElement>(
        '#engine-mode-group [data-mode="adaptive"]',
      )!;

      // 1. Rapid ArrowRight twice (auto -> curated -> adaptive): UI updates immediately, 0 IPC before 150ms, 1 IPC after 180ms
      const before = getUpsertMsgs().length;
      autoBtn.focus();
      autoBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      curatedBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(adaptiveBtn.getAttribute('aria-checked')).toBe('true');
      expect(getUpsertMsgs().length).toBe(before);

      await new Promise((r) => setTimeout(r, 180));
      expect(getUpsertMsgs().length).toBe(before + 1);
      expect(
        (getUpsertMsgs()[getUpsertMsgs().length - 1]?.rule as { mode?: string })?.mode,
      ).toBe('adaptive');

      // 2. ArrowRight (adaptive -> auto wrap) + pagehide flushes immediately without waiting 150ms
      const beforePagehide = getUpsertMsgs().length;
      adaptiveBtn.focus();
      adaptiveBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(autoBtn.getAttribute('aria-checked')).toBe('true');
      expect(getUpsertMsgs().length).toBe(beforePagehide);

      window.dispatchEvent(new Event('pagehide'));
      await flushUi();
      expect(getUpsertMsgs().length).toBe(beforePagehide + 1);
      expect(
        (getUpsertMsgs()[getUpsertMsgs().length - 1]?.rule as { mode?: string })?.mode,
      ).toBe('auto');

      // 3. ArrowRight (auto -> curated) canceled cleanly by immediate direct click on adaptive (no stale curated commit after 180ms)
      const beforeCancel = getUpsertMsgs().length;
      autoBtn.focus();
      autoBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(getUpsertMsgs().length).toBe(beforeCancel);
      adaptiveBtn.click();
      await flushUi();
      expect(getUpsertMsgs().length).toBe(beforeCancel + 1);
      expect(
        (getUpsertMsgs()[getUpsertMsgs().length - 1]?.rule as { mode?: string })?.mode,
      ).toBe('adaptive');

      await new Promise((r) => setTimeout(r, 180));
      expect(getUpsertMsgs().length).toBe(beforeCancel + 1);
      expect(adaptiveBtn.getAttribute('aria-checked')).toBe('true');
    });

    it('enforces WCAG 2.1 SC 1.4.11 (>= 3.0:1) keyboard focus indicators via --ui-link-text across all 112 pairs and ships @media (forced-colors: active) support across all UI stylesheets (Round 13)', () => {
      // 1. All 112 normal+OLED pairs achieve >= 3.0:1 (in fact >= 4.5:1) for --ui-link-text focus rings
      for (const oledCrust of [false, true] as const) {
        for (const flavorId of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavorId, oledCrust);
          const groupBg: readonly [number, number, number] = palette.dark
            ? [
                Math.round(palette.colors.surface0.rgb[0] * 0.38 + palette.colors.base.rgb[0] * 0.62),
                Math.round(palette.colors.surface0.rgb[1] * 0.38 + palette.colors.base.rgb[1] * 0.62),
                Math.round(palette.colors.surface0.rgb[2] * 0.38 + palette.colors.base.rgb[2] * 0.62),
              ]
            : [
                Math.round(255 * 0.68 + palette.colors.base.rgb[0] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[1] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[2] * 0.32),
              ];
          for (const accent of ACCENT_IDS) {
            const linkRgb = hexToRgb(computeAccessibleLinkColor(palette, accent));
            const label = `${flavorId}/${accent}${oledCrust ? ' (oled)' : ''}`;
            expect(
              contrastRatio(linkRgb, palette.colors.base.rgb),
              `${label} focus ring on --ctp-base`,
            ).toBeGreaterThanOrEqual(3.0);
            expect(
              contrastRatio(linkRgb, groupBg),
              `${label} focus ring on --ui-card`,
            ).toBeGreaterThanOrEqual(3.0);
          }
        }
      }

      // 2. ZERO :focus or :focus-visible rule blocks in theme.css, popup.css, or options.css may use raw var(--ctp-accent)
      const focusRuleRegex = /([^{}]*:focus(?:-visible)?[^{}]*)\{([^}]*)\}/g;
      for (const [name, css] of [
        ['theme.css', THEME_CSS],
        ['popup.css', POPUP_CSS],
        ['options.css', OPTIONS_CSS],
      ] as const) {
        const focusBlocks: Array<{ selector: string; body: string }> = [];
        for (const m of css.matchAll(focusRuleRegex)) {
          focusBlocks.push({ selector: m[1]!.trim(), body: m[2]! });
        }
        expect(focusBlocks.length, `${name} defines focus indicators`).toBeGreaterThan(0);
        for (const block of focusBlocks) {
          expect(
            block.body,
            `${name} focus rule "${block.selector}" must use var(--ui-link-text), not raw var(--ctp-accent)`,
          ).not.toContain('var(--ctp-accent)');
        }
      }
      expect(THEME_CSS).toMatch(/:focus-visible\s*\{[^}]*var\(--ui-link-text\)/);
      expect(POPUP_CSS).toMatch(
        /\.pop-switch\s+input:focus-visible\s*\+\s*\.pop-switch-track\s*\{[^}]*var\(--ui-link-text\)/,
      );
      expect(OPTIONS_CSS).toMatch(
        /\.opt-switch\s+input:focus-visible\s*\+\s*\.opt-switch-track\s*\{[^}]*var\(--ui-link-text\)/,
      );

      // 3. Windows High Contrast Mode: @media (forced-colors: active) present in all 3 stylesheets
      //    covering switches (Canvas/CanvasText/Highlight/HighlightText) and .accent-dot (forced-color-adjust: none)
      for (const [name, css] of [
        ['theme.css', THEME_CSS],
        ['popup.css', POPUP_CSS],
        ['options.css', OPTIONS_CSS],
      ] as const) {
        expect(css, `${name} includes @media (forced-colors: active)`).toMatch(
          /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/,
        );
      }
      for (const [name, css] of [
        ['popup.css', POPUP_CSS],
        ['options.css', OPTIONS_CSS],
      ] as const) {
        const fcIdx = css.search(/@media\s*\(\s*forced-colors\s*:\s*active\s*\)/);
        const fcSection = css.slice(fcIdx);
        expect(fcSection, `${name} forced-colors switch track uses Highlight`).toContain('Highlight');
        expect(fcSection, `${name} forced-colors switch thumb uses CanvasText`).toContain('CanvasText');
        expect(fcSection, `${name} forced-colors checked thumb uses HighlightText`).toContain(
          'HighlightText',
        );
        expect(fcSection, `${name} forced-colors preserves .accent-dot swatch colors`).toMatch(
          /\.accent-dot[^{]*\{[^}]*forced-color-adjust\s*:\s*none/,
        );
      }
    });

    it('renders truthful Popup status when GET_TAB_DIAGNOSTICS returns null (Site access needed, Not active on restricted stores, Reload tab to activate — never fabricating Auto-theme, Round 14 #5)', async () => {
      const mountPopupCase = async (opts: {
        url: string;
        hasHostPermissions: boolean;
        simulateFirefox?: boolean;
      }): Promise<string> => {
        vi.resetModules();
        while (docCleanups.length > 0) docCleanups.pop()?.();
        while (winCleanups.length > 0) winCleanups.pop()?.();
        mountHtmlDocument(POPUP_HTML);
        installMockChrome({
          settings: createDefaultSettings(),
          activeTab: { id: 1, url: opts.url },
          diagnostics: null,
          hasHostPermissions: opts.hasHostPermissions,
          ...(opts.simulateFirefox ? { simulateFirefox: true } : {}),
        });
        await import('../src/ui/popup/popup');
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushUi();
        return document.getElementById('site-status-text')?.textContent?.trim() ?? '';
      };

      // 1. Firefox MV3 before granting host permissions -> "Site access needed" (NEVER "Auto-theme")
      const ungrantedStatus = await mountPopupCase({
        url: 'https://github.com/catppuccin/userstyle',
        hasHostPermissions: false,
      });
      expect(ungrantedStatus).toBe('Site access needed');
      expect(ungrantedStatus).not.toContain('Auto-theme');

      // 2. Browser-restricted extension stores (browser-scoped!) -> "Not active on this page"
      expect(
        await mountPopupCase({
          url: 'https://chromewebstore.google.com/detail/catppuccin',
          hasHostPermissions: true,
        }),
      ).toBe('Not active on this page');
      expect(
        await mountPopupCase({
          url: 'https://addons.mozilla.org/en-US/firefox/',
          hasHostPermissions: true,
          simulateFirefox: true,
        }),
      ).toBe('Not active on this page');

      // 3. Normal uninjected web tab with permissions granted -> "Reload tab to activate"
      const uninjectedStatus = await mountPopupCase({
        url: 'https://github.com/catppuccin/userstyle',
        hasHostPermissions: true,
      });
      expect(uninjectedStatus).toBe('Reload tab to activate');
      expect(uninjectedStatus).not.toContain('Auto-theme');
    });

    it('reconciles Popup and Options stores to authoritative storage when external storage.onChanged fires during an in-flight UI save (Round 16 P1 #2)', async () => {
      const authoritative: ExtensionSettings = {
        ...createDefaultSettings(),
        flavor: 'frappe',
        accent: 'teal',
      };

      // 1. Popup: start save #1 (latte) -> external storage.onChanged fires frappe/teal while #1 is in flight ->
      //    save #1 returns stale latte response -> Popup MUST reconcile to authoritative frappe/teal once drained!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      const popMock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 1, url: 'https://github.com/' },
        manualUpdateQueue: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.querySelector<HTMLButtonElement>('#flavor-grid [data-flavor="latte"]')!.click();
      await flushUi();
      expect(popMock.pendingUpdates).toHaveLength(1);
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');

      // External context writes authoritative frappe/teal while Popup save #1 is still in flight
      popMock.fireExternalSettingsChange(authoritative);
      await flushUi();
      // Still optimistic while busy
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');

      // Save #1 finishes with stale pre-external-write snapshot -> drain reconciles via GET_SETTINGS!
      popMock.pendingUpdates[0]!.resolveStale!();
      await flushUi();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');
      expect(document.documentElement.dataset.ctpAccent).toBe('teal');

      // 2. Options: identical in-flight save + external storage.onChanged interleaving -> reconciles cleanly!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const optMock = installMockChrome({
        settings: createDefaultSettings(),
        manualUpdateQueue: true,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="latte"]')!.click();
      await flushUi();
      expect(optMock.pendingUpdates).toHaveLength(1);
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');

      optMock.fireExternalSettingsChange(authoritative);
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('latte');

      optMock.pendingUpdates[0]!.resolveStale!();
      await flushUi();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');
      expect(document.documentElement.dataset.ctpAccent).toBe('teal');
    });

    it('enforces WCAG 2.1 AA (>= 4.5:1) contrast on #host-permission-banner hint text over --ui-accent-soft across all 112 normal/OLED pairs in Options and Popup (Round 17 #2)', () => {
      const blend = (
        fg: readonly [number, number, number],
        bg: readonly [number, number, number],
        alpha: number,
      ): readonly [number, number, number] => [
        Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
        Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
        Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
      ];

      expect(OPTIONS_CSS).toMatch(/\.perm-banner\s+\.row-hint\s*\{[^}]*color:\s*var\(--ctp-text-primary\)/);
      expect(POPUP_CSS).toMatch(/\.perm-banner-hint\s*\{[^}]*color:\s*var\(--ctp-text-primary\)/);

      for (const oledCrust of [false, true] as const) {
        for (const flavorId of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavorId, oledCrust);
          const softAlpha = palette.dark ? 0.16 : 0.13;
          const primaryTextRgb = palette.colors.text.rgb;
          const baseRgb = palette.colors.base.rgb;

          for (const accent of ACCENT_IDS) {
            const bannerBg = blend(palette.colors[accent].rgb, baseRgb, softAlpha);
            const ratio = contrastRatio(primaryTextRgb, bannerBg);
            expect(
              ratio,
              `${flavorId}/${accent}${oledCrust ? ' (oled)' : ''} .perm-banner hint contrast (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    });

    it('reports Failed on errored or null-diagnostics REAPPLY_THEME and disables #reapply-btn on restricted/ungranted tabs (Round 18 #2/#3)', async () => {
      const validDiag: PageDiagnostics = {
        hostname: 'github.com',
        enabled: true,
        activeEngine: 'curated',
        adapterId: 'github',
        adapterName: 'GitHub',
        flavor: 'mocha',
        accent: 'mauve',
        injectionMs: 1.1,
        styleBytes: 15000,
        adaptiveNodesStyled: 0,
      };

      // 1. REAPPLY_THEME returning { ok: false, error } -> Failed / Reapply failed / Reload tab to activate
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 11, url: 'https://github.com/catppuccin/userstyle' },
        diagnostics: validDiag,
        reapplyShouldFail: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const reapplyBtn1 = document.getElementById('reapply-btn') as HTMLButtonElement;
      const reapplyLabel1 = document.getElementById('reapply-label')!;
      const reapplyStatus1 = document.getElementById('reapply-status')!;
      const siteStatus1 = document.getElementById('site-status-text')!;
      expect(reapplyBtn1.disabled).toBe(false);
      reapplyBtn1.click();
      await flushUi();
      expect(reapplyLabel1.textContent).toBe('Failed');
      expect(reapplyStatus1.textContent).toBe('Reapply failed');
      expect(siteStatus1.textContent).toBe('Reload tab to activate');

      // 2. REAPPLY_THEME returning { ok: true, diagnostics: null } -> ALSO treated as Failed (never "Applied"!)
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 12, url: 'https://github.com/catppuccin/userstyle' },
        diagnostics: validDiag,
        reapplyDiagnostics: null,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const reapplyBtn2 = document.getElementById('reapply-btn') as HTMLButtonElement;
      const reapplyLabel2 = document.getElementById('reapply-label')!;
      const reapplyStatus2 = document.getElementById('reapply-status')!;
      const siteStatus2 = document.getElementById('site-status-text')!;
      expect(reapplyBtn2.disabled).toBe(false);
      reapplyBtn2.click();
      await flushUi();
      expect(reapplyLabel2.textContent).toBe('Failed');
      expect(reapplyStatus2.textContent).toBe('Reapply failed');
      expect(siteStatus2.textContent).toBe('Reload tab to activate');

      // 3. Restricted browser store hosts (Chrome on CWS, Firefox on AMO) -> disabled + exact tooltip + 0 REAPPLY_THEME IPC
      for (const storeCase of [
        {
          url: 'https://chromewebstore.google.com/detail/catppuccin/abc',
          simulateFirefox: false,
        },
        {
          url: 'https://addons.mozilla.org/en-US/firefox/addon/catppuccin/',
          simulateFirefox: true,
        },
      ]) {
        vi.resetModules();
        while (docCleanups.length > 0) docCleanups.pop()?.();
        while (winCleanups.length > 0) winCleanups.pop()?.();
        mountHtmlDocument(POPUP_HTML);
        const restrictedMock = installMockChrome({
          settings: createDefaultSettings(),
          activeTab: { id: 13, url: storeCase.url },
          simulateFirefox: storeCase.simulateFirefox,
        });
        await import('../src/ui/popup/popup');
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushUi();

        const btn = document.getElementById('reapply-btn') as HTMLButtonElement;
        expect(btn.disabled).toBe(true);
        expect(btn.title).toBe('Browser policy prevents theming this page');

        // Verify click-handler guard rejects even a forced synthetic click
        btn.disabled = false;
        btn.click();
        await flushUi();
        expect(restrictedMock.sentMessages.filter((m) => m.type === 'REAPPLY_THEME')).toHaveLength(
          0,
        );
      }

      // 4. Ungranted Firefox MV3 host permissions -> disabled + exact tooltip + 0 REAPPLY_THEME IPC
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      const ungrantedMock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 14, url: 'https://github.com/catppuccin/userstyle' },
        hasHostPermissions: false,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const ungrantedBtn = document.getElementById('reapply-btn') as HTMLButtonElement;
      expect(ungrantedBtn.disabled).toBe(true);
      expect(ungrantedBtn.title).toBe('Grant site access first');

      ungrantedBtn.disabled = false;
      ungrantedBtn.click();
      await flushUi();
      expect(ungrantedMock.sentMessages.filter((m) => m.type === 'REAPPLY_THEME')).toHaveLength(0);
    });

    it('enforces WCAG 2.1 AA (>= 4.5:1) contrast on theme.css fallback selection, Options .preview-selection (112 pairs), and all 7 .preview-code .tok-* classes across all 4 flavors normal/OLED (Round 20 #2/#3/#4)', () => {
      const blend = (
        fg: readonly [number, number, number],
        bg: readonly [number, number, number],
        alpha: number,
      ): readonly [number, number, number] => [
        fg[0] * alpha + bg[0] * (1 - alpha),
        fg[1] * alpha + bg[1] * (1 - alpha),
        fg[2] * alpha + bg[2] * (1 - alpha),
      ];

      // 1. theme.css fallback --ctp-selection-bg alpha must be 0.22
      const fallbackMatch = THEME_CSS.match(
        /--ctp-selection-bg:\s*rgba\(\s*203\s*,\s*166\s*,\s*247\s*,\s*([0-9.]+)\s*\)/,
      );
      expect(fallbackMatch).not.toBeNull();
      expect(Number(fallbackMatch![1])).toBeCloseTo(0.22, 5);

      // 2. Options .preview-selection over .theme-preview across all 112 normal/OLED pairs >= 4.5:1
      for (const oledCrust of [false, true] as const) {
        for (const flavor of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavor, oledCrust);
          const previewCardBg: readonly [number, number, number] = !palette.dark
            ? blend([255, 255, 255], palette.colors.base.rgb, 0.66)
            : oledCrust
              ? palette.colors.mantle.rgb
              : blend(palette.colors.mantle.rgb, palette.colors.base.rgb, 0.65);

          for (const accent of ACCENT_IDS) {
            const vars = getPaletteCssVariables(flavor, accent, oledCrust);
            const selMatch = (vars['--ctp-selection-bg'] ?? '').match(
              /rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/i,
            );
            expect(selMatch).not.toBeNull();
            const selRgb: readonly [number, number, number] = [
              Number(selMatch![1]),
              Number(selMatch![2]),
              Number(selMatch![3]),
            ];
            const selAlpha = Number(selMatch![4]);
            const composited = blend(selRgb, previewCardBg, selAlpha);
            const ratio = contrastRatio(palette.colors.text.rgb, composited);
            expect(
              ratio,
              `.preview-selection ${flavor}/${accent}${oledCrust ? ' (oled)' : ''} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }

      // 3. Options .preview-code background + all 7 .tok-* syntax classes >= 4.5:1 across all 4 flavors (normal + OLED)
      const TOKENS = ['tok-kw', 'tok-id', 'tok-op', 'tok-pn', 'tok-prop', 'tok-str', 'tok-num'] as const;

      const extractCssDecl = (pattern: RegExp, label: string): string => {
        const m = OPTIONS_CSS.match(pattern);
        expect(m, `Missing CSS rule for ${label}`).not.toBeNull();
        return m![1]!.trim();
      };

      const resolveTokenRgb = (
        expr: string,
        palette: ReturnType<typeof getFlavorPalette>,
      ): readonly [number, number, number] => {
        if (expr.startsWith('#')) {
          return hexToRgb(expr);
        }
        const varMatch = expr.match(/^var\(--ctp-([a-z0-9-]+)\)$/);
        if (!varMatch) {
          throw new Error(`Unsupported token color expression: ${expr}`);
        }
        const tokenName = varMatch[1]!;
        if (tokenName === 'bg-crust') return palette.colors.crust.rgb;
        if (tokenName === 'bg-mantle') return palette.colors.mantle.rgb;
        if (tokenName === 'bg') return palette.colors.base.rgb;
        const color = palette.colors[tokenName as keyof typeof palette.colors];
        if (!color) {
          throw new Error(`Unknown Catppuccin palette token: --ctp-${tokenName}`);
        }
        return color.rgb;
      };

      const darkCodeBgExpr = extractCssDecl(/\.preview-code\s*\{[^}]*background:\s*([^;]+);/, '.preview-code');
      const lightCodeBgExpr = extractCssDecl(
        /:root\[data-ctp-dark="false"\]\s+\.preview-code\s*\{[^}]*background:\s*([^;]+);/,
        'light .preview-code',
      );
      expect(lightCodeBgExpr.toLowerCase()).toBe('#ffffff');

      const darkTokenExprs = new Map<string, string>();
      const lightTokenExprs = new Map<string, string>();
      for (const tok of TOKENS) {
        const darkM = OPTIONS_CSS.match(new RegExp(`(?:^|\\n)\\.${tok}\\s*\\{\\s*color:\\s*([^;]+);`));
        expect(darkM, `dark .${tok}`).not.toBeNull();
        darkTokenExprs.set(tok, darkM![1]!.trim());

        const lightM = OPTIONS_CSS.match(
          new RegExp(`:root\\[data-ctp-dark="false"\\]\\s+\\.${tok}\\s*\\{\\s*color:\\s*([^;]+);`),
        );
        expect(lightM, `light .${tok}`).not.toBeNull();
        lightTokenExprs.set(tok, lightM![1]!.trim());
      }

      for (const oledCrust of [false, true] as const) {
        for (const flavor of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavor, oledCrust);
          const bgRgb = resolveTokenRgb(palette.dark ? darkCodeBgExpr : lightCodeBgExpr, palette);
          const tokenMap = palette.dark ? darkTokenExprs : lightTokenExprs;

          for (const tok of TOKENS) {
            const fgRgb = resolveTokenRgb(tokenMap.get(tok)!, palette);
            const ratio = contrastRatio(fgRgb, bgRgb);
            expect(
              ratio,
              `.preview-code .${tok} in ${flavor}${oledCrust ? ' (oled)' : ''} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    });

    it('renders truthful Popup status (No built-in theme / Auto-theme off / Disabled) when activeEngine is off on uncurated sites (Round 23 #4)', async () => {
      const offDiag: PageDiagnostics = {
        hostname: 'example.com',
        enabled: false,
        activeEngine: 'off',
        adapterId: null,
        adapterName: null,
        flavor: 'mocha',
        accent: 'mauve',
        injectionMs: 0.2,
        styleBytes: 0,
        adaptiveNodesStyled: 0,
      };

      // 1. Toggle ON + mode: 'curated' on uncurated host -> 'No built-in theme'
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: {
          ...createDefaultSettings(),
          siteRules: {
            'example.com': {
              hostname: 'example.com',
              enabled: true,
              mode: 'curated',
            },
          },
        },
        activeTab: { id: 21, url: 'https://example.com/' },
        diagnostics: offDiag,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const toggle1 = document.getElementById('site-enabled-toggle') as HTMLInputElement;
      const status1 = document.getElementById('site-status-text')!;
      expect(toggle1.checked).toBe(true);
      expect(status1.textContent).toBe('No built-in theme');
      expect(status1.title).toBe('Switch to Auto-theme to style this website');

      // 2. Toggle ON + mode: 'auto' + adaptiveFallback: false on uncurated host -> 'Auto-theme off'
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: {
          ...createDefaultSettings(),
          adaptiveFallback: false,
        },
        activeTab: { id: 22, url: 'https://example.com/' },
        diagnostics: offDiag,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const toggle2 = document.getElementById('site-enabled-toggle') as HTMLInputElement;
      const status2 = document.getElementById('site-status-text')!;
      expect(toggle2.checked).toBe(true);
      expect(status2.textContent).toBe('Auto-theme off');
      expect(status2.title).toBe('Enable Auto-theme in Settings or select Auto-theme below');

      // 3. Site rule disabled (toggle OFF) -> 'Disabled'
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: {
          ...createDefaultSettings(),
          siteRules: {
            'example.com': {
              hostname: 'example.com',
              enabled: false,
              mode: 'off',
            },
          },
        },
        activeTab: { id: 23, url: 'https://example.com/' },
        diagnostics: offDiag,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const toggle3 = document.getElementById('site-enabled-toggle') as HTMLInputElement;
      const status3 = document.getElementById('site-status-text')!;
      expect(toggle3.checked).toBe(false);
      expect(status3.textContent).toBe('Disabled');
      expect(status3.title).toBe('');
    });

    it('synchronizes Options #host-permission-banner live on external permissions.onAdded/onRemoved and visibilitychange, and unsubscribes on pagehide (Round 25 #3)', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        hasHostPermissions: false,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const banner = document.getElementById('host-permission-banner') as HTMLElement;
      expect(banner.hidden).toBe(false);
      expect(mock.getPermissionListenerCounts()).toEqual({ added: 1, removed: 1 });

      // 1. External grant via Popup or about:addons -> permissions.onAdded hides banner
      mock.setHostPermissionsGranted(true);
      mock.firePermissionsAdded();
      await flushUi();
      expect(banner.hidden).toBe(true);

      // 2. External revocation via about:addons -> permissions.onRemoved re-shows banner
      mock.setHostPermissionsGranted(false);
      mock.firePermissionsRemoved();
      await flushUi();
      expect(banner.hidden).toBe(false);

      // 3. Tab returns to visible after external grant -> visibilitychange re-syncs banner hidden
      mock.setHostPermissionsGranted(true);
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
      await flushUi();
      expect(banner.hidden).toBe(true);

      // 4. Non-persisted pagehide unsubscribes both permission listeners cleanly
      const pagehideEvt = new Event('pagehide');
      Object.defineProperty(pagehideEvt, 'persisted', { configurable: true, value: false });
      window.dispatchEvent(pagehideEvt);
      expect(mock.getPermissionListenerCounts()).toEqual({ added: 0, removed: 0 });
    });

    it('renders truthful Not themeable Popup UI, hides #site-mode-row, and disables #reapply-btn on nonThemeableDocument tabs (Round 26 #1)', async () => {
      mountHtmlDocument(POPUP_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 31, url: 'https://example.com/report.pdf' },
        diagnostics: {
          hostname: 'example.com',
          enabled: false,
          activeEngine: 'off',
          adapterId: null,
          adapterName: null,
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 0,
          styleBytes: 0,
          adaptiveNodesStyled: 0,
          nonThemeableDocument: true,
        },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const statusText = document.getElementById('site-status-text')!;
      const modeRow = document.getElementById('site-mode-row') as HTMLElement;
      const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;

      expect(statusText.textContent).toBe('Not themeable');
      expect(statusText.title).toBe('Browser media, PDF, and XML documents cannot be themed');
      expect(modeRow.hidden).toBe(true);
      expect(reapplyBtn.disabled).toBe(true);
      expect(reapplyBtn.title).toBe('Unavailable on non-HTML documents');

      // Even a forced synthetic click MUST be rejected by the click-handler guard (0 REAPPLY_THEME IPC)
      reapplyBtn.disabled = false;
      reapplyBtn.click();
      await flushUi();
      expect(mock.sentMessages.filter((m) => m.type === 'REAPPLY_THEME')).toHaveLength(0);
    });

    it('disables #reapply-btn while diagnosticsPending and keeps Reapply label + announces Document cannot be themed when REAPPLY_THEME returns nonThemeableDocument (Round 27 #3)', async () => {
      // 1. While initial GET_TAB_DIAGNOSTICS is pending, #reapply-btn is disabled ('Checking page status…')
      //    and rejects forced synthetic clicks with 0 REAPPLY_THEME IPC!
      mountHtmlDocument(POPUP_HTML);
      const pendingMock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 41, url: 'https://example.com/doc.pdf' },
        diagnosticsDelayMs: 500,
        diagnostics: {
          hostname: 'example.com',
          enabled: true,
          activeEngine: 'adaptive',
          adapterId: null,
          adapterName: null,
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 1.0,
          styleBytes: 1200,
          adaptiveNodesStyled: 5,
        },
        reapplyDiagnostics: {
          hostname: 'example.com',
          enabled: false,
          activeEngine: 'off',
          adapterId: null,
          adapterName: null,
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 0,
          styleBytes: 0,
          adaptiveNodesStyled: 0,
          nonThemeableDocument: true,
        },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;
      const reapplyLabel = document.getElementById('reapply-label')!;
      const reapplyStatus = document.getElementById('reapply-status')!;
      const siteStatus = document.getElementById('site-status-text')!;
      const modeRow = document.getElementById('site-mode-row') as HTMLElement;

      expect(reapplyBtn.disabled).toBe(true);
      expect(reapplyBtn.title).toBe('Checking page status…');
      reapplyBtn.disabled = false;
      reapplyBtn.click();
      await flushUi();
      expect(pendingMock.sentMessages.filter((m) => m.type === 'REAPPLY_THEME')).toHaveLength(0);

      // 2. Once initial diagnostics settle, clicking Reapply when tab now replies nonThemeableDocument: true
      //    MUST keep 'Reapply' label (never 'Applied'/'Failed'), announce 'Document cannot be themed',
      //    render 'Not themeable', hide #site-mode-row, and disable #reapply-btn!
      pendingMock.resolveDiagnosticsNow?.();
      await flushUi();
      expect(reapplyBtn.disabled).toBe(false);

      reapplyBtn.click();
      await flushUi();
      expect(reapplyLabel.textContent).toBe('Reapply');
      expect(reapplyStatus.textContent).toBe('Document cannot be themed');
      expect(siteStatus.textContent).toBe('Not themeable');
      expect(modeRow.hidden).toBe(true);
      expect(reapplyBtn.disabled).toBe(true);
    });

    it('scopes restricted web store hosts per browser and keeps #reapply-btn enabled on actively themed cross-browser store tabs (Round 28 #2)', async () => {
      const amoThemedDiag: PageDiagnostics = {
        hostname: 'addons.mozilla.org',
        enabled: true,
        activeEngine: 'adaptive',
        adapterId: null,
        adapterName: null,
        flavor: 'mocha',
        accent: 'mauve',
        injectionMs: 1.0,
        styleBytes: 1800,
        adaptiveNodesStyled: 14,
      };
      const cwsThemedDiag: PageDiagnostics = {
        ...amoThemedDiag,
        hostname: 'chromewebstore.google.com',
      };

      // (a) Chrome visiting actively themed addons.mozilla.org -> #reapply-btn stays ENABLED (never false policy tooltip!)
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 51, url: 'https://addons.mozilla.org/en-US/firefox/' },
        diagnostics: amoThemedDiag,
        simulateFirefox: false,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      const btnA = document.getElementById('reapply-btn') as HTMLButtonElement;
      expect(btnA.disabled).toBe(false);
      expect(btnA.title).toBe('Reapply theme to current tab');

      // (b) Chrome visiting uninjected addons.mozilla.org (diagnostics === null) -> 'Reload tab to activate' + enabled!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 52, url: 'https://addons.mozilla.org/en-US/firefox/' },
        diagnostics: null,
        simulateFirefox: false,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      expect(document.getElementById('site-status-text')!.textContent).toBe(
        'Reload tab to activate',
      );
      expect((document.getElementById('reapply-btn') as HTMLButtonElement).disabled).toBe(false);

      // (c) Firefox visiting actively themed chromewebstore.google.com -> #reapply-btn stays ENABLED!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 53, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' },
        diagnostics: cwsThemedDiag,
        simulateFirefox: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      const btnC = document.getElementById('reapply-btn') as HTMLButtonElement;
      expect(btnC.disabled).toBe(false);
      expect(btnC.title).toBe('Reapply theme to current tab');

      // (d) Firefox visiting uninjected addons.mozilla.org -> 'Not active on this page' + disabled!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 54, url: 'https://addons.mozilla.org/en-US/firefox/' },
        diagnostics: null,
        simulateFirefox: true,
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();
      expect(document.getElementById('site-status-text')!.textContent).toBe(
        'Not active on this page',
      );
      const btnD = document.getElementById('reapply-btn') as HTMLButtonElement;
      expect(btnD.disabled).toBe(true);
      expect(btnD.title).toBe('Browser policy prevents theming this page');
    });

    it('routes Options JSON import through OptionsStore.commitImportSettings (cancels pending debounce & prevents late import from clobbering concurrent newer commitPatch) (Round 29 #3)', async () => {
      // 1. Direct OptionsStore unit verification: pending debounce cancelled (0 UPDATE_SETTINGS)
      //    and late-resolving IMPORT_SETTINGS never clobbers a concurrent newer commitPatch!
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
        manualImportQueue: true,
        manualUpdateQueue: true,
      });

      const store = createOptionsStore(true);
      store.syncSettingsAndRender(
        { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
        true,
      );

      // Schedule a debounced patch, then immediately trigger commitImportSettings() before timer fires
      store.commitPatchDebounced({ accent: 'blue' }, 25);
      const importJson = exportSettingsJson({
        ...createDefaultSettings(),
        flavor: 'latte',
        accent: 'rosewater',
      });
      const importPromise = store.commitImportSettings(importJson);
      await flushUi();
      expect(mock.pendingImports).toHaveLength(1);

      // Wait past the 25 ms debounce window — cancelled timer MUST emit 0 UPDATE_SETTINGS!
      await new Promise((r) => setTimeout(r, 40));
      expect(mock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS')).toHaveLength(0);

      // Trigger a newer concurrent commitPatch({ flavor: 'frappe' }) while IMPORT_SETTINGS is still in flight
      const newerPatchPromise = store.commitPatch({ flavor: 'frappe' });
      await flushUi();
      expect(mock.pendingUpdates).toHaveLength(1);

      // Newer commitPatch resolves FIRST -> state transitions to frappe
      mock.pendingUpdates[0]!.resolve();
      expect(await newerPatchPromise).toBe(true);
      expect(store.state.settings.flavor).toBe('frappe');

      // Late earlier IMPORT_SETTINGS (latte) now resolves -> monotonic saveSeq MUST NOT clobber frappe!
      mock.pendingImports[0]!.resolveStale();
      const importOutcome = await importPromise;
      expect(importOutcome.ok).toBe(true);
      expect(store.state.settings.flavor).toBe('frappe');
      expect(mock.sentMessages.filter((m) => m.type === 'UPDATE_SETTINGS')).toHaveLength(1);

      // 2. End-to-end Options DOM wiring: paste-import in view-advanced uses store.commitImportSettings
      //    so a concurrent flavor button click during in-flight import wins cleanly!
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      const uiMock = installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
        manualImportQueue: true,
        manualUpdateQueue: true,
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-advanced')!.click();
      document.getElementById('import-toggle-paste-btn')!.click();
      const pasteInput = document.getElementById('import-json-input') as HTMLTextAreaElement;
      pasteInput.value = importJson;
      document.getElementById('import-apply-btn')!.click();
      await flushUi();
      expect(uiMock.pendingImports).toHaveLength(1);

      // Click Frappe on Theme tab while import is still in flight
      document.getElementById('tab-theme')!.click();
      document.querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="frappe"]')!.click();
      await flushUi();
      expect(uiMock.pendingUpdates).toHaveLength(1);

      uiMock.pendingUpdates[0]!.resolve();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');

      // Late import settles -> DOM MUST remain frappe!
      uiMock.pendingImports[0]!.resolveStale();
      await flushUi();
      expect(document.documentElement.dataset.ctpFlavor).toBe('frappe');
      expect(
        document
          .querySelector<HTMLButtonElement>('#opt-flavor-grid [data-flavor="frappe"]')!
          .getAttribute('aria-checked'),
      ).toBe('true');
    });

    it('disables and unchecks Popup #site-enabled-toggle, hides #site-mode-row, and blocks synthetic TOGGLE_SITE on restricted store hosts (Round 29 #4)', async () => {
      const cases = [
        {
          label: 'Chrome on Chrome Web Store',
          url: 'https://chromewebstore.google.com/detail/catppuccin/abc',
          host: 'chromewebstore.google.com',
          simulateFirefox: false,
        },
        {
          label: 'Firefox on AMO',
          url: 'https://addons.mozilla.org/en-US/firefox/addon/catppuccin/',
          host: 'addons.mozilla.org',
          simulateFirefox: true,
        },
      ] as const;

      for (const tc of cases) {
        vi.resetModules();
        while (docCleanups.length > 0) docCleanups.pop()?.();
        while (winCleanups.length > 0) winCleanups.pop()?.();
        mountHtmlDocument(POPUP_HTML);
        const mock = installMockChrome({
          settings: createDefaultSettings(),
          activeTab: { id: 60, url: tc.url },
          diagnostics: null,
          simulateFirefox: tc.simulateFirefox,
        });
        await import('../src/ui/popup/popup');
        document.dispatchEvent(new Event('DOMContentLoaded'));
        await flushUi();

        const siteToggle = document.getElementById('site-enabled-toggle') as HTMLInputElement;
        const siteToggleLabel = document.getElementById('site-toggle-label') as HTMLElement;
        const siteModeRow = document.getElementById('site-mode-row') as HTMLElement;
        const siteStatusText = document.getElementById('site-status-text') as HTMLElement;
        const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;

        expect(siteStatusText.textContent, tc.label).toBe('Not active on this page');
        expect(siteToggle.checked, tc.label).toBe(false);
        expect(siteToggle.disabled, tc.label).toBe(true);
        expect(siteToggle.getAttribute('aria-label'), tc.label).toBe(`Unavailable on ${tc.host}`);
        expect(siteToggleLabel.title, tc.label).toBe(
          'Browser policy prevents theming this page',
        );
        expect(siteModeRow.hidden, tc.label).toBe(true);
        expect(reapplyBtn.disabled, tc.label).toBe(true);

        // Even a forced synthetic change MUST emit 0 TOGGLE_SITE IPC and keep toggle unchecked/disabled!
        siteToggle.disabled = false;
        siteToggle.checked = true;
        siteToggle.dispatchEvent(new Event('change', { bubbles: true }));
        await flushUi();
        expect(
          mock.sentMessages.filter((m) => m.type === 'TOGGLE_SITE'),
          tc.label,
        ).toHaveLength(0);
        expect(siteToggle.checked, tc.label).toBe(false);
        expect(siteToggle.disabled, tc.label).toBe(true);
      }
    });

    it('keeps interactive controls inside #view-icons.is-icons-disabled .section-block at full opacity (>= 4.5:1 WCAG 2.1 AA) while dimming only decorative .icon-preview-img glyphs (Round 30 #3)', () => {
      // Never dim interactive controls/text inside `.section-block` when File Icons master toggle is OFF
      expect(OPTIONS_CSS).not.toMatch(/#view-icons\.is-icons-disabled[^{]*\.section-block\b/);
      // Subtle paused indicator applies ONLY to purely decorative `.icon-preview-img` glyphs
      expect(OPTIONS_CSS).toMatch(/#view-icons\.is-icons-disabled\s+\.icon-preview-img\s*\{/);

      // Verify full-opacity primary text & muted text keep >= 4.5:1 WCAG 2.1 AA contrast across all 4 flavors (normal + OLED)
      for (const flavorId of FLAVOR_IDS) {
        for (const oled of [false, true]) {
          const p = getFlavorPalette(flavorId, oled);
          expect(
            contrastRatio(p.colors.text.rgb, p.colors.base.rgb),
            `${flavorId} (oled=${oled}) primary text on base`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(p.colors.subtext1.rgb, p.colors.base.rgb),
            `${flavorId} (oled=${oled}) muted text (subtext1) on base`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it('uses muted text color instead of .site-group opacity when globally paused, preserving >= 4.5:1 WCAG 2.1 AA contrast across all 4 flavors (Round 31 #1)', () => {
      // Never dim `.site-group` via `opacity` when globally paused (drops hostname/status below AA & double-dims switches)
      expect(POPUP_CSS).not.toMatch(/\.pop-body\.is-global-disabled[^{]*\.site-group\b/);
      expect(POPUP_CSS).toMatch(
        /\.pop-body\.is-global-disabled\s+\.site-hostname\s*\{\s*color:\s*var\(--ui-text-muted\);/,
      );

      for (const flavorId of FLAVOR_IDS) {
        const p = PALETTES[flavorId];
        const cardBg: readonly [number, number, number] = p.dark
          ? [
              Math.round(p.colors.surface0.rgb[0] * 0.38 + p.colors.base.rgb[0] * 0.62),
              Math.round(p.colors.surface0.rgb[1] * 0.38 + p.colors.base.rgb[1] * 0.62),
              Math.round(p.colors.surface0.rgb[2] * 0.38 + p.colors.base.rgb[2] * 0.62),
            ]
          : [
              Math.round(255 * 0.66 + p.colors.base.rgb[0] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[1] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[2] * 0.34),
            ];
        expect(
          contrastRatio(p.colors.subtext1.rgb, cardBg),
          `${flavorId} paused .site-hostname / .site-status-text (--ui-text-muted) on card`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('keeps website rule editor open with unsaved edits intact on failed UPSERT_SITE_RULE, blocks duplicate submits while in flight, and closes + focuses Edit button on retry success (Round 31 #2)', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        manualUpdateQueue: true,
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-websites')!.click();
      document.getElementById('add-rule-btn')!.click();
      await flushUi();

      const ruleForm = document.getElementById('rule-editor-form') as HTMLFormElement;
      const hostInput = document.getElementById('rule-hostname') as HTMLInputElement;
      const cssInput = document.getElementById('rule-custom-css') as HTMLTextAreaElement;
      const saveBtn = document.getElementById('rule-save-btn') as HTMLButtonElement;

      expect(ruleForm.hidden).toBe(false);
      hostInput.value = 'retry.example';
      cssInput.value = 'main { border-radius: 0; }';

      // 1. Submit -> #rule-save-btn disables immediately, form stays open, duplicate submits are ignored
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(saveBtn.disabled).toBe(true);
      expect(ruleForm.hidden).toBe(false);
      expect(mock.pendingUpdates).toHaveLength(1);

      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(mock.pendingUpdates).toHaveLength(1);

      // 2. Fail UPSERT_SITE_RULE -> form MUST stay open with unsaved edits intact and save button re-enabled!
      mock.pendingUpdates[0]!.fail('Settings exceed 512 KB storage limit');
      await flushUi();
      expect(ruleForm.hidden).toBe(false);
      expect(hostInput.value).toBe('retry.example');
      expect(cssInput.value).toBe('main { border-radius: 0; }');
      expect(saveBtn.disabled).toBe(false);
      expect(mock.getCurrentSettings().siteRules['retry.example']).toBeUndefined();

      // 3. Retry submit -> succeeds -> editor closes cleanly and focuses the saved rule's Edit button!
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(saveBtn.disabled).toBe(true);
      expect(mock.pendingUpdates).toHaveLength(2);

      mock.pendingUpdates[1]!.resolve();
      await flushUi();
      expect(ruleForm.hidden).toBe(true);
      expect(saveBtn.disabled).toBe(false);
      const editBtn = document.querySelector<HTMLButtonElement>(
        '#rules-list button[data-rule-host="retry.example"][data-rule-control="edit"]',
      );
      expect(editBtn).not.toBeNull();
      expect(document.activeElement).toBe(editBtn);
      expect(mock.getCurrentSettings().siteRules['retry.example']?.customCss).toBe(
        'main { border-radius: 0; }',
      );
    });

    it('renders restricted store host disabled/collapsed immediately on first paint while GET_TAB_DIAGNOSTICS is pending, blocks toggle/mode IPC, and unlocks if non-null diagnostics arrive (Round 32 #1)', async () => {
      const cwsDiag: PageDiagnostics = {
        hostname: 'chromewebstore.google.com',
        enabled: true,
        activeEngine: 'adaptive',
        adapterId: null,
        adapterName: null,
        flavor: 'mocha',
        accent: 'mauve',
        injectionMs: 1.0,
        styleBytes: 1400,
        adaptiveNodesStyled: 12,
      };
      mountHtmlDocument(POPUP_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        activeTab: { id: 70, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' },
        diagnosticsDelayMs: 500,
        diagnostics: cwsDiag,
        simulateFirefox: false,
      });

      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      const siteToggle = document.getElementById('site-enabled-toggle') as HTMLInputElement;
      const siteToggleLabel = document.getElementById('site-toggle-label') as HTMLElement;
      const siteModeRow = document.getElementById('site-mode-row') as HTMLElement;
      const siteStatusText = document.getElementById('site-status-text') as HTMLElement;
      const reapplyBtn = document.getElementById('reapply-btn') as HTMLButtonElement;
      const engineModeGroup = document.getElementById('engine-mode-group') as HTMLElement;
      const modeAdaptiveBtn = engineModeGroup.querySelector<HTMLButtonElement>(
        '[data-mode="adaptive"]',
      )!;
      const modeAutoBtn = engineModeGroup.querySelector<HTMLButtonElement>('[data-mode="auto"]')!;

      // 1. First paint BEFORE GET_TAB_DIAGNOSTICS settles: locked/collapsed immediately (zero flicker/jump!)
      expect(siteToggle.checked).toBe(false);
      expect(siteToggle.disabled).toBe(true);
      expect(siteToggleLabel.title).toBe('Browser policy prevents theming this page');
      expect(siteStatusText.textContent).toBe('Not active on this page');
      expect(siteModeRow.hidden).toBe(true);
      expect(reapplyBtn.disabled).toBe(true);
      expect(reapplyBtn.title).toBe('Browser policy prevents theming this page');

      // 2. Forced toggle, mode click, and ArrowRight keydown during pending window emit 0 IPC!
      siteToggle.disabled = false;
      siteToggle.checked = true;
      siteToggle.dispatchEvent(new Event('change', { bubbles: true }));
      modeAdaptiveBtn.click();
      modeAutoBtn.focus();
      modeAutoBtn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
      await flushUi();
      expect(mock.sentMessages.filter((m) => m.type === 'TOGGLE_SITE')).toHaveLength(0);
      expect(mock.sentMessages.filter((m) => m.type === 'UPSERT_SITE_RULE')).toHaveLength(0);
      expect(siteToggle.checked).toBe(false);
      expect(siteToggle.disabled).toBe(true);

      // 3. If non-null diagnostics DO arrive (e.g. policy allows injection), controls unlock automatically!
      mock.resolveDiagnosticsNow?.();
      await flushUi();
      expect(siteToggle.checked).toBe(true);
      expect(siteToggle.disabled).toBe(false);
      expect(siteModeRow.hidden).toBe(false);
      expect(reapplyBtn.disabled).toBe(false);
      expect(siteStatusText.textContent).toBe('Auto-theme');
    });

    it('guards #icons-custom-domain-form against duplicate in-flight submits, preserves in-progress typing on save resolution, and clears unchanged input on success (Round 33 #1)', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
        manualUpdateQueue: true,
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      document.getElementById('tab-icons')!.click();
      await flushUi();

      const form = document.getElementById('icons-custom-domain-form') as HTMLFormElement;
      const input = document.getElementById('icons-custom-domain-input') as HTMLInputElement;
      const addBtn = document.getElementById('icons-add-domain-btn') as HTMLButtonElement;
      const errEl = document.getElementById('icons-custom-domain-error') as HTMLElement;

      // 1. Submit first domain -> #icons-add-domain-btn disables, duplicate submit is ignored with NO false "already added" error
      input.value = 'git-one.corp';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(addBtn.disabled).toBe(true);
      expect(mock.pendingUpdates).toHaveLength(1);

      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(mock.pendingUpdates).toHaveLength(1);
      expect(errEl.hidden).toBe(true);
      expect(errEl.textContent).toBe('');

      // 2. User begins typing a second domain while first save is still in flight -> MUST NOT be wiped when first save resolves!
      input.value = 'git-two.corp';
      mock.pendingUpdates[0]!.resolve();
      await flushUi();
      expect(addBtn.disabled).toBe(false);
      expect(input.value).toBe('git-two.corp');
      expect(mock.getCurrentSettings().fileExplorerIcons.customDomains).toContain('git-one.corp');

      // 3. Submit unchanged second domain -> clears cleanly on success
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(addBtn.disabled).toBe(true);
      expect(mock.pendingUpdates).toHaveLength(2);

      mock.pendingUpdates[1]!.resolve();
      await flushUi();
      expect(addBtn.disabled).toBe(false);
      expect(input.value).toBe('');
      expect(mock.getCurrentSettings().fileExplorerIcons.customDomains).toEqual([
        'git-one.corp',
        'git-two.corp',
      ]);
    });
  });
});
