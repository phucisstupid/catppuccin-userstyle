// @vitest-environment happy-dom

import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createDefaultSettings } from '../src/shared/defaults';

import type { ExtensionSettings, PageDiagnostics } from '../src/shared/types';

import {
  OPTIONS_HTML,
  POPUP_HTML,
  THEME_CSS,
  flushUi,
  installMockChrome,
  mountHtmlDocument,
  registerUiDomLifecycleHooks,
} from './helpers/ui-harness';

describe('Popup UI Controller — State, Diagnostics, Shortcuts & Permissions', () => {
  const { docCleanups, winCleanups } = registerUiDomLifecycleHooks();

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

  it('subscribes Popup to external settings before refreshDiagnostics settles, debounces arrow-key commits with pagehide flush, links OLED hint, and provides prefers-color-scheme light Latte tokens', async () => {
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

  it('moves Reapply live region to sibling #reapply-status outside #reapply-btn and debounces Options Theme arrow-key commits with pagehide flush', async () => {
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

  it('debounces Popup #engine-mode-group Arrow-key commits by 150ms, flushes on pagehide, and cancels cleanly on direct click', async () => {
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

  it('renders truthful Popup status when GET_TAB_DIAGNOSTICS returns null (Site access needed, Not active on restricted stores, Reload tab to activate — never fabricating Auto-theme)', async () => {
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

  it('reports Failed on errored or null-diagnostics REAPPLY_THEME and disables #reapply-btn on restricted/ungranted tabs', async () => {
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

  it('renders truthful Popup status (No built-in theme / Auto-theme off / Disabled) when activeEngine is off on uncurated sites', async () => {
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

  it('renders truthful Not themeable Popup UI, hides #site-mode-row, and disables #reapply-btn on nonThemeableDocument tabs', async () => {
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

  it('disables #reapply-btn while diagnosticsPending and keeps Reapply label + announces Document cannot be themed when REAPPLY_THEME returns nonThemeableDocument', async () => {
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

  it('scopes restricted web store hosts per browser and keeps #reapply-btn enabled on actively themed cross-browser store tabs', async () => {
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

  it('disables and unchecks Popup #site-enabled-toggle, hides #site-mode-row, and blocks synthetic TOGGLE_SITE on restricted store hosts', async () => {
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

  it('renders restricted store host disabled/collapsed immediately on first paint while GET_TAB_DIAGNOSTICS is pending, blocks toggle/mode IPC, and unlocks if non-null diagnostics arrive', async () => {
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
});
