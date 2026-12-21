// @vitest-environment happy-dom

import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import {
  createDefaultSettings,
  MAX_CUSTOM_CSS_BYTES,
  MAX_CUSTOM_ICON_DOMAINS,
  MAX_IMPORT_JSON_BYTES,
} from '../src/shared/defaults';
import {
  contrastRatio,
  FLAVOR_IDS,
  PALETTES,
} from '../src/shared/palette';
import { exportSettingsJson } from '../src/shared/storage';
import type { ExtensionSettings, FileIconsPack } from '../src/shared/types';
import { createOptionsStore } from '../src/ui/options/state';

import {
  OPTIONS_CSS,
  OPTIONS_HTML,
  POPUP_CSS,
  POPUP_HTML,
  flushUi,
  installMockChrome,
  mountHtmlDocument,
  registerUiDomLifecycleHooks,
} from './helpers/ui-harness';

describe('Options UI Controller — Modular Views, Rules, Import & Optimistic Store', () => {
  const { docCleanups, winCleanups } = registerUiDomLifecycleHooks();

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

      // All-websites toggle lives in Websites view and defaults to OFF (list-only theming)
      const allSitesToggle = document.getElementById('opt-adaptive-fallback') as HTMLInputElement;
      expect(document.getElementById('view-websites')!.contains(allSitesToggle)).toBe(true);
      expect(allSitesToggle.checked).toBe(false);
      expect(mock.getCurrentSettings().adaptiveFallback).toBe(false);
      allSitesToggle.checked = true;
      allSitesToggle.dispatchEvent(new Event('change'));
      await flushUi();
      expect(mock.getCurrentSettings().adaptiveFallback).toBe(true);
      allSitesToggle.checked = false;
      allSitesToggle.dispatchEvent(new Event('change'));
      await flushUi();
      expect(mock.getCurrentSettings().adaptiveFallback).toBe(false);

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

  it('preserves keyboard focus across Custom Rules toggle/remove/submit and Self-Hosted Domain Chip removal', async () => {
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

  it('rejects duplicate host in Add website editor without overwriting existing customCss/flavor/accent, enforces WCAG 1.4.11 OFF-switch contrast, sets inert during load, and satisfies a11y contracts', async () => {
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

  it('reconciles Popup and Options stores to authoritative storage when external storage.onChanged fires during an in-flight UI save', async () => {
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

  it('synchronizes Options #host-permission-banner live on external permissions.onAdded/onRemoved and visibilitychange, and unsubscribes on pagehide', async () => {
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

  it('routes Options JSON import through OptionsStore.commitImportSettings (cancels pending debounce & prevents late import from clobbering concurrent newer commitPatch)', async () => {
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

  it('keeps website rule editor open with unsaved edits intact on failed UPSERT_SITE_RULE, blocks duplicate submits while in flight, and closes + focuses Edit button on retry success', async () => {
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

  it('guards #icons-custom-domain-form against duplicate in-flight submits, preserves in-progress typing on save resolution, and clears unchanged input on success', async () => {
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
