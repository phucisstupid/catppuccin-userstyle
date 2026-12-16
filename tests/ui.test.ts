// @vitest-environment happy-dom

import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import { createDefaultSettings, MAX_CUSTOM_CSS_BYTES } from '../src/shared/defaults';
import { cloneSettings, exportSettingsJson } from '../src/shared/storage';
import type { ExtensionSettings, PageDiagnostics } from '../src/shared/types';

const POPUP_HTML = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/popup/popup.html'),
  'utf8',
);
const OPTIONS_HTML = fs.readFileSync(
  path.resolve(__dirname, '../src/ui/options/options.html'),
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

interface MockChromeConfig {
  settings?: ExtensionSettings;
  activeTab?: { id?: number; url?: string };
  diagnostics?: PageDiagnostics | null;
  diagnosticsDelayMs?: number;
  updateShouldFail?: boolean;
  reapplyDelayMs?: number;
}

interface MockChromeHandle {
  sentMessages: Array<Record<string, unknown>>;
  openOptionsPageSpy: ReturnType<typeof vi.fn>;
  getCurrentSettings: () => ExtensionSettings;
  resolveDiagnosticsNow?: () => void;
  resolveReapplyNow?: () => void;
}

function installMockChrome(cfg: MockChromeConfig = {}): MockChromeHandle {
  let currentSettings = cloneSettings(cfg.settings ?? createDefaultSettings());
  const sentMessages: Array<Record<string, unknown>> = [];
  const openOptionsPageSpy = vi.fn(async () => {});

  const handle: MockChromeHandle = {
    sentMessages,
    openOptionsPageSpy,
    getCurrentSettings: () => currentSettings,
  };

  const mockChrome = {
    runtime: {
      id: 'catppuccin-ui-test-ext',
      getURL: (rel: string) => `chrome-extension://catppuccin-ui-test-ext/${rel}`,
      openOptionsPage: openOptionsPageSpy,
      getManifest: () => ({ version: '1.1.0' }),
      sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        switch (msg.type) {
          case 'GET_SETTINGS':
            return { ok: true, settings: cloneSettings(currentSettings) };
          case 'GET_ADAPTERS':
            return { ok: true, adapters: ADAPTER_METADATA };
          case 'GET_FILE_ICONS_PACK':
            return { ok: false, error: 'no-pack-in-unit-test' };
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
          case 'REAPPLY_THEME': {
            if (cfg.reapplyDelayMs) {
              await new Promise<void>((resolve) => {
                handle.resolveReapplyNow = resolve;
                setTimeout(resolve, cfg.reapplyDelayMs);
              });
            }
            return { ok: true, diagnostics: cfg.diagnostics ?? null };
          }
          case 'IMPORT_SETTINGS': {
            const parsed = JSON.parse(String(msg.json ?? '')) as {
              settings?: Partial<ExtensionSettings>;
            };
            const merged = cloneSettings({
              ...createDefaultSettings(),
              ...(parsed.settings ?? parsed),
            });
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
    tabs: {
      query: vi.fn(async () => (cfg.activeTab ? [cfg.activeTab] : [])),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  };

  (globalThis as unknown as { chrome?: unknown }).chrome = mockChrome;
  return handle;
}

describe('Popup & Options UI — Round 2 UX, Correctness & WAI-ARIA Regression Suite', () => {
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
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    window.location.hash = '';
  });

  describe('Popup Controller', () => {
    it('opens File icons link once without noopener, shows Checking… before diagnostics, and exposes full WAI-ARIA roles + Arrow keyboard navigation', async () => {
      mountHtmlDocument(POPUP_HTML);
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

    it('disables Reapply on chrome:// pages and when globally paused, prevents double-click re-entry, preserves parent rules on subdomains, and rolls back failed saves', async () => {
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

      // Reset for test 2: double-click lock + parent-rule preservation + rollback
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
      // Failed save must roll back cleanly to mocha
      expect(mochaBtn.getAttribute('aria-checked')).toBe('true');
      expect(latteBtn.getAttribute('aria-checked')).toBe('false');
    });
  });

  describe('Options Controller', () => {
    it('enforces WAI-ARIA tablist keyboard nav, real <button> upload, consistent 129 site count, Rule Editor validation + Off/Enabled sync, File Icons master-OFF dimming, isolated file import, and 2-line colophon', async () => {
      mountHtmlDocument(OPTIONS_HTML);
      const mock = installMockChrome({
        settings: createDefaultSettings(),
      });

      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      // 1. Vertical tablist WAI-ARIA + ArrowDown / End / Home keyboard navigation
      const sidebarNav = document.getElementById('sidebar-nav')!;
      expect(sidebarNav.getAttribute('role')).toBe('tablist');
      expect(sidebarNav.getAttribute('aria-orientation')).toBe('vertical');
      const tabTheme = document.getElementById('tab-theme') as HTMLButtonElement;
      const tabWebsites = document.getElementById('tab-websites') as HTMLButtonElement;
      const tabAdvanced = document.getElementById('tab-advanced') as HTMLButtonElement;
      expect(tabTheme.getAttribute('aria-selected')).toBe('true');
      expect(tabTheme.tabIndex).toBe(0);
      expect(tabWebsites.tabIndex).toBe(-1);

      tabTheme.focus();
      tabTheme.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(tabWebsites.getAttribute('aria-selected')).toBe('true');
      expect(document.getElementById('view-websites')!.hidden).toBe(false);
      expect(document.getElementById('view-theme')!.hidden).toBe(true);

      tabWebsites.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      expect(tabAdvanced.getAttribute('aria-selected')).toBe('true');
      expect(document.getElementById('view-advanced')!.hidden).toBe(false);

      // 2. Real <button id="import-file-btn"> + hidden <input type="file"> + 2-line colophon with no dangling separator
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

      // 3. Isolated file import leaves closed paste panel hidden and feedback untouched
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

      // 4. Websites count stays on consistent 129 primary-site denominator when disabling 1 site (never 130!)
      tabWebsites.click();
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

      // 5. Rule Editor: novalidate, Behavior: Off <-> Enabled bidirectional sync, >64 KB inline error
      const ruleForm = document.getElementById('rule-editor-form') as HTMLFormElement;
      expect(ruleForm.hasAttribute('novalidate')).toBe(true);
      document.getElementById('add-rule-btn')!.click();
      expect(ruleForm.hidden).toBe(false);

      const ruleMode = document.getElementById('rule-mode') as HTMLSelectElement;
      const ruleEnabled = document.getElementById('rule-enabled') as HTMLInputElement;
      const ruleHost = document.getElementById('rule-hostname') as HTMLInputElement;
      const ruleCss = document.getElementById('rule-custom-css') as HTMLTextAreaElement;
      const ruleCssError = document.getElementById('rule-css-error')!;

      // Behavior: Off unchecks Enabled; re-checking Enabled promotes Behavior back to 'auto'
      ruleMode.value = 'off';
      ruleMode.dispatchEvent(new Event('change'));
      expect(ruleEnabled.checked).toBe(false);
      ruleEnabled.checked = true;
      ruleEnabled.dispatchEvent(new Event('change'));
      expect(ruleMode.value).toBe('auto');

      // >64 KB CSS triggers inline #rule-css-error + aria-invalid without saving
      ruleHost.value = 'example.com';
      ruleCss.value = 'a'.repeat(MAX_CUSTOM_CSS_BYTES + 16);
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(ruleCssError.hidden).toBe(false);
      expect(ruleCss.getAttribute('aria-invalid')).toBe('true');
      expect(mock.getCurrentSettings().siteRules['example.com']).toBeUndefined();

      // Valid CSS saves cleanly
      ruleCss.value = 'body { outline: none; }';
      ruleCss.dispatchEvent(new Event('input'));
      expect(ruleCssError.hidden).toBe(true);
      ruleForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushUi();
      expect(mock.getCurrentSettings().siteRules['example.com']?.enabled).toBe(true);

      // 6. File Icons master-OFF adds .is-icons-disabled class on #view-icons while preserving platform toggles
      document.getElementById('tab-icons')!.click();
      const viewIcons = document.getElementById('view-icons')!;
      const masterToggle = document.getElementById('opt-icons-enabled') as HTMLInputElement;
      expect(viewIcons.classList.contains('is-icons-disabled')).toBe(false);
      masterToggle.checked = false;
      masterToggle.dispatchEvent(new Event('change'));
      await flushUi();
      expect(viewIcons.classList.contains('is-icons-disabled')).toBe(true);
      expect(mock.getCurrentSettings().fileExplorerIcons.enabled).toBe(false);
      expect(mock.getCurrentSettings().fileExplorerIcons.providers.github).toBe(true);
    });
  });
});
