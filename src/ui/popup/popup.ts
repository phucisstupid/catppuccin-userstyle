/**
 * Catppuccin Web Theme — Popup Controller
 *
 * Ultra-lean, instant-reacting popover matching the calm Settings UI.
 * Delegates state sequencing to `state.ts` and dev preview fixtures to
 * `preview-mock.ts`, with ZERO static adapter catalog imports.
 */

import {
  getCommandShortcut,
  hasHostPermissions,
  isExtensionContext,
  requestHostPermissions,
  runtimeApi,
  tabsApi,
} from '../../shared/browser-api';
import { createDefaultSettings } from '../../shared/defaults';
import { requestSettings } from '../../shared/messaging';
import { ACCENT_IDS, FLAVOR_IDS, PALETTES } from '../../shared/palette';
import {
  coerceContentSettings,
  extractHostnameFromUrl,
  findMatchingSiteRule,
  isRestrictedWebHost,
  loadContentSettings,
  normalizeHostname,
  subscribeContentSettings,
} from '../../shared/storage-light';
import type {
  AccentId,
  EngineMode,
  FlavorId,
  FlavorPalette,
  PageDiagnostics,
} from '../../shared/types';
import {
  createCheckmarkSvg,
  resolveRovingIndex,
  startFastPaintFromStorage,
} from '../shared/dom-helpers';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  computeAccessibleAccentFg,
  resolveUiFlavor,
  watchSystemColorScheme,
} from '../shared/ui-theme';
import { computeMockDiagnostics } from './preview-mock';
import {
  createPopupStore,
  type PopupState,
  type ReapplyOutcome,
} from './state';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Popup missing required element #${id}`);
  }
  return el as T;
}

function shortOverlayLabel(name: string): string {
  return name.replace(/\s*\([^)]*Overlay[^)]*\)\s*$/i, '').trim() || name;
}

function formatBuiltInStatus(diagnostics: PageDiagnostics): string {
  const names = diagnostics.matchedStyleNames;
  if (names && names.length > 1) {
    const labels = names.map((name, idx) =>
      idx === 0 ? name : shortOverlayLabel(name),
    );
    return `Built-in · ${labels.join(' + ')}`;
  }
  return 'Built-in theme';
}

interface SiteStatusDisplay {
  readonly text: string;
  readonly title: string;
}

function resolveSiteStatusDisplay(
  state: Readonly<PopupState>,
  inExtension: boolean,
  siteRuleEnabled: boolean,
  restrictedHost: boolean,
  isNonThemeableDoc: boolean,
  diagnostics: PageDiagnostics | null,
  rawMode: EngineMode,
): SiteStatusDisplay {
  const { globalEnabled, adaptiveFallback } = state.settings;
  const { hostPermissionsGranted, diagnosticsPending } = state;

  if (isNonThemeableDoc) {
    return {
      text: 'Not themeable',
      title: 'Browser media, PDF, and XML documents cannot be themed',
    };
  }
  if (!globalEnabled) {
    return { text: 'Paused globally', title: '' };
  }
  if (!siteRuleEnabled) {
    return { text: 'Disabled', title: '' };
  }
  if (inExtension && !hostPermissionsGranted) {
    return {
      text: 'Site access needed',
      title: 'Grant site access to theme pages automatically',
    };
  }
  if (restrictedHost) {
    return {
      text: 'Not active on this page',
      title: 'Browser policy prevents extensions from theming this page',
    };
  }
  if (diagnosticsPending && !diagnostics) {
    return {
      text:
        rawMode === 'curated'
          ? 'Built-in theme'
          : rawMode === 'adaptive'
            ? 'Auto-theme'
            : 'Checking…',
      title: '',
    };
  }
  if (inExtension && !diagnostics) {
    return {
      text: 'Reload tab to activate',
      title: 'Click Reapply or reload the tab to apply Catppuccin',
    };
  }
  if (!diagnostics || !diagnostics.enabled || diagnostics.activeEngine === 'off') {
    if (rawMode === 'curated') {
      return {
        text: 'No built-in theme',
        title: 'Switch to Auto-theme to style this website',
      };
    }
    if (rawMode === 'auto' && !adaptiveFallback) {
      return {
        text: 'Auto-theme off',
        title: 'Enable Auto-theme in Settings or select Auto-theme below',
      };
    }
    return { text: 'Disabled', title: '' };
  }
  if (diagnostics.activeEngine === 'curated') {
    return {
      text: formatBuiltInStatus(diagnostics),
      title: diagnostics.adapterUpstreamRef
        ? `${diagnostics.adapterName ?? 'Built-in'} (${diagnostics.adapterUpstreamRef})`
        : diagnostics.adapterName ?? '',
    };
  }
  return { text: 'Auto-theme', title: '' };
}

async function initPopup(): Promise<void> {
  const inExtension = isExtensionContext();
  const popupRoot = byId<HTMLElement>('popup-root');
  const store = createPopupStore(inExtension, () => popupRoot.isConnected);
  const { state } = store;

  // DOM References
  const popupBody = byId<HTMLDivElement>('popup-body');
  const globalToggle = byId<HTMLInputElement>('global-enabled-toggle');
  const permissionBanner = document.getElementById('host-permission-banner');
  const grantPermissionBtn = document.getElementById(
    'grant-host-permission-btn',
  ) as HTMLButtonElement | null;

  const siteHostnameEl = byId<HTMLSpanElement>('site-hostname');
  const siteStatusText = byId<HTMLSpanElement>('site-status-text');
  const siteIconsSep = byId<HTMLSpanElement>('site-icons-sep');
  const siteIconsLink = byId<HTMLButtonElement>('site-icons-link');
  const siteCaveatNote = byId<HTMLParagraphElement>('site-caveat-note');
  const siteToggle = byId<HTMLInputElement>('site-enabled-toggle');
  const siteToggleLabel = byId<HTMLLabelElement>('site-toggle-label');
  const siteModeRow = byId<HTMLDivElement>('site-mode-row');
  const engineModeGroup = byId<HTMLDivElement>('engine-mode-group');
  const modeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#engine-mode-group .pop-seg-btn'),
  );

  const flavorAutoMeta = byId<HTMLSpanElement>('flavor-auto-meta');
  const flavorGrid = byId<HTMLDivElement>('flavor-grid');
  const autoSystemToggle = byId<HTMLInputElement>('auto-system-toggle');
  const accentNameEl = byId<HTMLSpanElement>('accent-name');
  const accentGrid = byId<HTMLDivElement>('accent-grid');

  const openOptionsBtn = byId<HTMLButtonElement>('open-options-btn');
  const reapplyBtn = byId<HTMLButtonElement>('reapply-btn');
  const reapplyLabel = byId<HTMLSpanElement>('reapply-label');
  const reapplyStatus = document.getElementById('reapply-status');
  const footerSep = document.getElementById('footer-sep');
  const footerShortcut = document.getElementById('footer-shortcut');

  // Build 4-Way Single-Row Flavor Segmented Control
  const flavorButtons = new Map<FlavorId, HTMLButtonElement>();
  const flavorButtonList: HTMLButtonElement[] = [];

  for (const flavorId of FLAVOR_IDS) {
    const palette = PALETTES[flavorId];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pop-seg-btn';
    btn.setAttribute('role', 'radio');
    btn.dataset.flavor = flavorId;
    btn.setAttribute('aria-checked', 'false');
    btn.tabIndex = -1;

    const dot = document.createElement('span');
    dot.className = 'flavor-dot';
    dot.style.backgroundColor = palette.colors.base.hex;
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.textContent = palette.name;

    btn.appendChild(dot);
    btn.appendChild(label);
    flavorGrid.appendChild(btn);
    flavorButtons.set(flavorId, btn);
    flavorButtonList.push(btn);
  }

  // Build 14 Accent Dots (7x2)
  const accentButtons = new Map<AccentId, HTMLButtonElement>();
  const accentButtonList: HTMLButtonElement[] = [];
  for (const accentId of ACCENT_IDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'accent-dot';
    btn.setAttribute('role', 'radio');
    btn.dataset.accent = accentId;
    btn.setAttribute('aria-checked', 'false');
    btn.tabIndex = -1;
    btn.appendChild(createCheckmarkSvg());
    accentGrid.appendChild(btn);
    accentButtons.set(accentId, btn);
    accentButtonList.push(btn);
  }

  let lastAccentPaletteFlavor: FlavorId | null = null;
  let reapplyInFlight = false;

  function renderCurrentSite(
    hasSite: boolean,
    diagnostics: PageDiagnostics | null,
    isNonThemeableDoc: boolean,
    restrictedHost: boolean,
  ): void {
    if (!hasSite) {
      siteHostnameEl.textContent = 'Browser page';
      siteHostnameEl.title = 'Internal browser pages cannot be themed';
      siteHostnameEl.classList.add('is-non-themeable');
      siteToggle.checked = false;
      siteToggle.disabled = true;
      siteToggle.setAttribute('aria-label', 'Unavailable on browser pages');
      siteToggleLabel.title = 'Unavailable on browser pages';
      siteStatusText.textContent = 'Not themeable';
      siteStatusText.title = '';
      siteIconsSep.hidden = true;
      siteIconsLink.hidden = true;
      siteCaveatNote.hidden = true;
      siteModeRow.hidden = true;
      return;
    }

    const ruleMatch = findMatchingSiteRule(state.settings.siteRules, state.hostname);
    const siteRuleEnabled = ruleMatch
      ? ruleMatch.rule.enabled && ruleMatch.rule.mode !== 'off'
      : true;
    const siteActive = state.settings.globalEnabled && siteRuleEnabled;
    const rawMode: EngineMode = ruleMatch ? ruleMatch.rule.mode : 'auto';

    siteHostnameEl.textContent = state.hostname;
    siteHostnameEl.title =
      ruleMatch && ruleMatch.host !== state.hostname
        ? `${state.hostname} (rule from ${ruleMatch.host})`
        : state.hostname;
    siteHostnameEl.classList.remove('is-non-themeable');

    siteToggle.checked = siteActive && !restrictedHost;
    siteToggle.disabled = !state.settings.globalEnabled || restrictedHost;
    // Static aria-label avoids double state announcement ("Disable…, on");
    // the switch's `checked` property conveys ON/OFF state to screen readers.
    siteToggle.setAttribute(
      'aria-label',
      restrictedHost
        ? `Unavailable on ${state.hostname}`
        : `Theme on ${state.hostname}`,
    );
    siteToggleLabel.title = restrictedHost
      ? 'Browser policy prevents theming this page'
      : !state.settings.globalEnabled
        ? 'Catppuccin is paused globally'
        : `Toggle theme on ${state.hostname}`;

    const status = resolveSiteStatusDisplay(
      state,
      inExtension,
      siteRuleEnabled,
      restrictedHost,
      isNonThemeableDoc,
      diagnostics,
      rawMode,
    );
    siteStatusText.textContent = status.text;
    siteStatusText.title = status.title;

    const iconProvider = siteActive ? diagnostics?.fileIconsProvider ?? null : null;
    const iconCount = diagnostics?.fileIconsCount ?? 0;
    siteIconsSep.hidden = !iconProvider;
    siteIconsLink.hidden = !iconProvider;
    if (iconProvider) {
      siteIconsLink.title =
        iconCount > 0
          ? `${iconCount} file explorer icons active — open File Icons settings`
          : 'File explorer icons enabled — open File Icons settings';
    }

    const activeCaveat = diagnostics?.adapterCaveat ?? null;
    if (siteActive && diagnostics?.activeEngine === 'curated' && activeCaveat) {
      siteCaveatNote.textContent = activeCaveat;
      siteCaveatNote.title = activeCaveat;
      siteCaveatNote.hidden = false;
    } else {
      siteCaveatNote.hidden = true;
    }

    // Show 3-way mode selector only when site theming is active on a themeable, non-restricted document
    siteModeRow.hidden = !siteActive || isNonThemeableDoc || restrictedHost;
    const activeMode: Exclude<EngineMode, 'off'> =
      rawMode === 'curated' || rawMode === 'adaptive' ? rawMode : 'auto';
    for (const btn of modeButtons) {
      const btnMode = btn.dataset.mode as Exclude<EngineMode, 'off'>;
      const isSelected = btnMode === activeMode;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }
  }

  function renderFooterReapply(
    hasSite: boolean,
    isNonThemeableDoc: boolean,
    missingPermissions: boolean,
    pendingDiagnostics: boolean,
    restrictedHost: boolean,
  ): void {
    const canReapply =
      hasSite &&
      !isNonThemeableDoc &&
      state.settings.globalEnabled &&
      !missingPermissions &&
      !pendingDiagnostics &&
      !restrictedHost;
    reapplyBtn.disabled = !canReapply || reapplyInFlight;
    reapplyBtn.title = !hasSite
      ? 'Unavailable on browser pages'
      : isNonThemeableDoc
        ? 'Unavailable on non-HTML documents'
        : !state.settings.globalEnabled
          ? 'Catppuccin is paused globally'
          : missingPermissions
            ? 'Grant site access first'
            : restrictedHost
              ? 'Browser policy prevents theming this page'
              : pendingDiagnostics
                ? 'Checking page status…'
                : 'Reapply theme to current tab';
  }

  function renderThemeControls(activePalette: FlavorPalette): void {
    const activeAccentDef = activePalette.colors[state.settings.accent];
    autoSystemToggle.checked = state.settings.autoSystemTheme;
    flavorAutoMeta.hidden = !state.settings.autoSystemTheme;
    const resolvedFlavor = resolveUiFlavor(state.settings, state.prefersDark);
    for (const flavorId of FLAVOR_IDS) {
      const btn = flavorButtons.get(flavorId);
      if (!btn) continue;
      const isSelected = flavorId === resolvedFlavor;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
      btn.title = state.settings.autoSystemTheme
        ? `${PALETTES[flavorId].name} (click to switch off system matching)`
        : PALETTES[flavorId].name;
    }

    accentNameEl.textContent = activeAccentDef.name;
    const flavorChanged = lastAccentPaletteFlavor !== resolvedFlavor;
    lastAccentPaletteFlavor = resolvedFlavor;
    for (const accentId of ACCENT_IDS) {
      const btn = accentButtons.get(accentId);
      if (!btn) continue;
      const isSelected = accentId === state.settings.accent;
      if (flavorChanged) {
        const colorDef = activePalette.colors[accentId];
        btn.style.setProperty('--swatch-color', colorDef.hex);
        btn.style.color = computeAccessibleAccentFg(activePalette, accentId);
        btn.setAttribute('aria-label', colorDef.name);
        btn.title = colorDef.name;
      }
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }
  }

  function render(): void {
    const themeState = applySettingsTheme(state.settings, state.prefersDark);

    globalToggle.checked = state.settings.globalEnabled;
    popupBody.classList.toggle('is-global-disabled', !state.settings.globalEnabled);

    const hasSite = Boolean(state.hostname);
    const diagnostics = inExtension
      ? state.diagnostics
      : (state.diagnostics ?? computeMockDiagnostics(state));
    const isNonThemeableDoc = Boolean(diagnostics?.nonThemeableDocument);
    const missingPermissions = inExtension && !state.hostPermissionsGranted;
    const pendingDiagnostics = inExtension && state.diagnosticsPending;
    const restrictedHost =
      inExtension &&
      hasSite &&
      !diagnostics &&
      isRestrictedWebHost(state.hostname);

    renderCurrentSite(hasSite, diagnostics, isNonThemeableDoc, restrictedHost);
    renderFooterReapply(
      hasSite,
      isNonThemeableDoc,
      missingPermissions,
      pendingDiagnostics,
      restrictedHost,
    );
    renderThemeControls(themeState.palette);
  }

  store.setRenderHandler(render);

  // Event Wiring
  globalToggle.addEventListener('change', () => {
    void store.commitPatch({ globalEnabled: globalToggle.checked });
  });

  function isActiveRestrictedHost(): boolean {
    return (
      inExtension &&
      !state.diagnostics &&
      isRestrictedWebHost(state.hostname)
    );
  }

  siteToggle.addEventListener('change', () => {
    if (isActiveRestrictedHost()) {
      render();
      return;
    }
    void store.commitSiteToggle(siteToggle.checked);
  });

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      if (isActiveRestrictedHost()) {
        return;
      }
      void store.commitModeSelection(btn.dataset.mode as Exclude<EngineMode, 'off'>);
    });
  }

  engineModeGroup.addEventListener('keydown', (e) => {
    if (isActiveRestrictedHost()) {
      return;
    }
    const idx = modeButtons.indexOf(e.target as HTMLButtonElement);
    const nextIdx = resolveRovingIndex(e.key, idx, modeButtons.length);
    if (nextIdx === -1) return;
    e.preventDefault();
    const target = modeButtons[nextIdx]!;
    target.focus();
    store.commitModeSelectionDebounced(
      target.dataset.mode as Exclude<EngineMode, 'off'>,
    );
  });

  autoSystemToggle.addEventListener('change', () => {
    void store.commitPatch({ autoSystemTheme: autoSystemToggle.checked });
  });

  for (const [flavorId, btn] of flavorButtons) {
    btn.addEventListener('click', () => {
      void store.commitPatch({ flavor: flavorId, autoSystemTheme: false });
    });
  }

  flavorGrid.addEventListener('keydown', (e) => {
    const idx = flavorButtonList.indexOf(e.target as HTMLButtonElement);
    const nextIdx = resolveRovingIndex(e.key, idx, flavorButtonList.length);
    if (nextIdx === -1) return;
    e.preventDefault();
    const target = flavorButtonList[nextIdx]!;
    const flavorId = target.dataset.flavor as FlavorId;
    target.focus();
    store.commitPatchDebounced({ flavor: flavorId, autoSystemTheme: false });
  });

  for (const [accentId, btn] of accentButtons) {
    btn.addEventListener('click', () => {
      void store.commitPatch({ accent: accentId });
    });
  }

  accentGrid.addEventListener('keydown', (e) => {
    const idx = accentButtonList.indexOf(e.target as HTMLButtonElement);
    const nextIdx = resolveRovingIndex(e.key, idx, accentButtonList.length, 7);
    if (nextIdx === -1) return;
    e.preventDefault();
    const target = accentButtonList[nextIdx]!;
    const accentId = target.dataset.accent as AccentId;
    target.focus();
    store.commitPatchDebounced({ accent: accentId });
  });

  // Flush any pending keyboard-navigation commit immediately if the popup closes
  window.addEventListener('pagehide', () => {
    store.flushPendingPatch();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      store.flushPendingPatch();
    }
  });

  openOptionsBtn.addEventListener('click', () => {
    if (inExtension) {
      void runtimeApi.openOptionsPage();
      return;
    }
    const params = new URLSearchParams();
    params.set('flavor', resolveUiFlavor(state.settings, state.prefersDark));
    params.set('accent', state.settings.accent);
    if (state.settings.oledCrust) params.set('oled', '1');
    window.location.href = `../options/options.html?${params.toString()}`;
  });

  siteIconsLink.addEventListener('click', () => {
    if (inExtension) {
      const url = runtimeApi.getURL('ui/options/options.html#icons');
      const opened = window.open(url, '_blank');
      if (!opened) {
        void runtimeApi.openOptionsPage();
      }
      return;
    }
    const params = new URLSearchParams();
    params.set('flavor', resolveUiFlavor(state.settings, state.prefersDark));
    params.set('accent', state.settings.accent);
    params.set('tab', 'icons');
    params.set('icons', state.settings.fileExplorerIcons.enabled ? '1' : '0');
    window.location.href = `../options/options.html?${params.toString()}`;
  });

  let reapplyTimer: number | undefined;
  reapplyBtn.addEventListener('click', () => {
    if (
      reapplyInFlight ||
      !state.hostname ||
      !state.settings.globalEnabled ||
      state.diagnostics?.nonThemeableDocument ||
      (inExtension &&
        (state.diagnosticsPending ||
          !state.hostPermissionsGranted ||
          (!state.diagnostics && isRestrictedWebHost(state.hostname))))
    ) {
      return;
    }
    reapplyInFlight = true;
    reapplyBtn.disabled = true;
    reapplyBtn.classList.add('is-spinning');
    reapplyLabel.textContent = 'Applying…';
    if (reapplyStatus) {
      reapplyStatus.textContent = '';
    }
    if (reapplyTimer !== undefined) {
      window.clearTimeout(reapplyTimer);
      reapplyTimer = undefined;
    }

    void (async () => {
      let outcome: ReapplyOutcome = 'failed';
      try {
        outcome = await store.reapplyActiveTab(false);
      } catch {
        outcome = 'failed';
      } finally {
        reapplyInFlight = false;
        reapplyBtn.classList.remove('is-spinning');
        render();
        if (outcome === 'non-themeable') {
          reapplyLabel.textContent = 'Reapply';
          if (reapplyStatus) {
            reapplyStatus.textContent = 'Document cannot be themed';
          }
          reapplyTimer = window.setTimeout(() => {
            reapplyTimer = undefined;
            if (reapplyStatus) {
              reapplyStatus.textContent = '';
            }
          }, 1500);
        } else {
          const appliedOk = outcome === 'applied';
          reapplyLabel.textContent = appliedOk ? 'Applied' : 'Failed';
          if (reapplyStatus) {
            reapplyStatus.textContent = appliedOk
              ? 'Theme reapplied'
              : 'Reapply failed';
          }
          reapplyTimer = window.setTimeout(
            () => {
              reapplyTimer = undefined;
              reapplyLabel.textContent = 'Reapply';
              if (reapplyStatus) {
                reapplyStatus.textContent = '';
              }
            },
            appliedOk ? 1000 : 1500,
          );
        }
      }
    })();
  });

  if (permissionBanner && grantPermissionBtn) {
    grantPermissionBtn.addEventListener('click', () => {
      // Call requestHostPermissions() synchronously inside the user gesture handler.
      const requestPromise = requestHostPermissions();
      grantPermissionBtn.disabled = true;
      void requestPromise
        .then(async (granted) => {
          state.hostPermissionsGranted = granted;
          permissionBanner.hidden = granted;
          if (granted && state.hostname && state.activeTabId !== undefined) {
            state.diagnosticsPending = true;
            render();
            await store.reapplyActiveTab(true);
          } else {
            render();
          }
        })
        .finally(() => {
          grantPermissionBtn.disabled = false;
        });
    });
  }

  watchSystemColorScheme((nextPrefersDark) => {
    store.handleSystemColorSchemeChange(nextPrefersDark);
  });

  // Initial Load (zero adapter-catalog IPC overhead; root stays inert until settings settle)
  if (inExtension) {
    popupRoot.inert = true;
    let initialSettingsSettled = false;

    // Fast-paint persisted flavor/accent straight from storage.local (~1 ms,
    // zero Service Worker wake-up wait) to eliminate Mocha flash for Latte users.
    const fastPaintPromise = startFastPaintFromStorage({
      coerce: coerceContentSettings,
      getPrefersDark: () => state.prefersDark,
      isSettled: () => initialSettingsSettled,
    });

    try {
      const [settingsRes, activeTab, permissionsGranted, commandShortcut] =
        await Promise.all([
          requestSettings(),
          tabsApi.getActiveTab(),
          hasHostPermissions(),
          getCommandShortcut('toggle-site'),
        ]);
      initialSettingsSettled = true;
      void fastPaintPromise;

      if (commandShortcut !== null && footerShortcut) {
        if (commandShortcut.length > 0) {
          footerShortcut.textContent = commandShortcut;
          footerShortcut.hidden = false;
          if (footerSep) footerSep.hidden = false;
        } else {
          footerShortcut.hidden = true;
          if (footerSep) footerSep.hidden = true;
        }
      }

      const initialSettings = settingsRes.ok
        ? settingsRes.settings
        : await loadContentSettings();
      store.initializeSettings(initialSettings);

      state.hostPermissionsGranted = permissionsGranted;
      if (permissionBanner) {
        permissionBanner.hidden = permissionsGranted;
      }

      state.activeTabId = activeTab?.id;
      state.hostname = extractHostnameFromUrl(activeTab?.url);
      state.diagnosticsPending = Boolean(
        state.hostname && state.activeTabId !== undefined,
      );

      render();
    } finally {
      initialSettingsSettled = true;
      popupRoot.inert = false;
    }

    // Subscribe immediately before slow GET_TAB_DIAGNOSTICS so concurrent
    // Alt+Shift+C toggles or Options edits arriving mid-load are never missed.
    subscribeContentSettings((nextSettings) => {
      store.applyExternalSettings(nextSettings);
    });

    if (state.diagnosticsPending) {
      await store.refreshDiagnostics();
    }
  } else {
    const { settings, query } = applyStandaloneQueryOverrides(
      createDefaultSettings(),
    );
    store.initializeSettings(settings);
    state.standaloneQuery = query;
    state.hostname =
      query.host === 'none' || query.host === 'browser'
        ? ''
        : normalizeHostname(query.host ?? 'github.com');
    state.diagnostics = computeMockDiagnostics(state);
    render();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void initPopup();
  });
} else {
  void initPopup();
}
