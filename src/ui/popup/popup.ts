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
  isFirefox,
  requestHostPermissions,
  runtimeApi,
  storageLocal,
  tabsApi,
} from '../../shared/browser-api';
import { createDefaultSettings, STORAGE_KEY } from '../../shared/defaults';
import { requestSettings } from '../../shared/messaging';
import { ACCENT_IDS, FLAVOR_IDS, PALETTES } from '../../shared/palette';
import {
  coerceContentSettings,
  extractHostnameFromUrl,
  findMatchingSiteRule,
  loadContentSettings,
  normalizeHostname,
  resolveEffectiveConfig,
  subscribeContentSettings,
} from '../../shared/storage-light';
import type {
  AccentId,
  EngineMode,
  FlavorId,
  PageDiagnostics,
} from '../../shared/types';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  computeAccessibleAccentFg,
  resolveUiFlavor,
  watchSystemColorScheme,
} from '../shared/ui-theme';
import { computeMockDiagnostics } from './preview-mock';
import { createPopupStore, type ReapplyOutcome } from './state';

declare const __TARGET_BROWSER__: 'chrome' | 'firefox' | undefined;

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Browser-restricted web store / account hosts where the active browser blocks
 * content script injection by policy regardless of granted host permissions.
 */
const CHROMIUM_RESTRICTED_WEB_HOSTS = /*#__PURE__*/ new Set<string>([
  'chromewebstore.google.com',
  'chrome.google.com',
  'microsoftedge.microsoft.com',
  'addons.opera.com',
]);

const FIREFOX_RESTRICTED_WEB_HOSTS = /*#__PURE__*/ new Set<string>([
  'addons.mozilla.org',
  'accounts.firefox.com',
]);

function isRestrictedWebHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized) {
    return false;
  }
  const restrictedHosts =
    typeof __TARGET_BROWSER__ === 'string'
      ? __TARGET_BROWSER__ === 'firefox'
        ? FIREFOX_RESTRICTED_WEB_HOSTS
        : CHROMIUM_RESTRICTED_WEB_HOSTS
      : isFirefox()
        ? FIREFOX_RESTRICTED_WEB_HOSTS
        : CHROMIUM_RESTRICTED_WEB_HOSTS;
  return restrictedHosts.has(normalized);
}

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

function createCheckmarkSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M3.4 8.4 L6.5 11.4 L12.6 4.8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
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

  function render(): void {
    const themeState = applySettingsTheme(state.settings, state.prefersDark);
    const activePalette = themeState.palette;
    const activeAccentDef = activePalette.colors[state.settings.accent];

    // Header
    globalToggle.checked = state.settings.globalEnabled;
    popupBody.classList.toggle('is-global-disabled', !state.settings.globalEnabled);

    // Current Site Group
    const hasSite = Boolean(state.hostname);
    const ruleMatch = hasSite
      ? findMatchingSiteRule(state.settings.siteRules, state.hostname)
      : null;
    const diagnostics = inExtension
      ? state.diagnostics
      : (state.diagnostics ?? computeMockDiagnostics(state));

    const siteRuleEnabled = ruleMatch
      ? ruleMatch.rule.enabled && ruleMatch.rule.mode !== 'off'
      : true;
    const isNonThemeableDoc = Boolean(diagnostics?.nonThemeableDocument);
    const missingPermissions = inExtension && !state.hostPermissionsGranted;
    const pendingDiagnostics = inExtension && state.diagnosticsPending;
    const restrictedHost =
      inExtension &&
      hasSite &&
      !pendingDiagnostics &&
      !diagnostics &&
      isRestrictedWebHost(state.hostname);
    const siteActive = hasSite && state.settings.globalEnabled && siteRuleEnabled;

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
    } else {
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

      // Quiet single status line from enriched PageDiagnostics
      const activeCaveat = diagnostics?.adapterCaveat ?? null;
      const iconProvider = siteActive ? diagnostics?.fileIconsProvider ?? null : null;
      const iconCount = diagnostics?.fileIconsCount ?? 0;
      const rawMode: EngineMode = ruleMatch ? ruleMatch.rule.mode : 'auto';

      if (isNonThemeableDoc) {
        siteStatusText.textContent = 'Not themeable';
        siteStatusText.title =
          'Browser media, PDF, and XML documents cannot be themed';
      } else if (!state.settings.globalEnabled) {
        siteStatusText.textContent = 'Paused globally';
        siteStatusText.title = '';
      } else if (!siteRuleEnabled) {
        siteStatusText.textContent = 'Disabled';
        siteStatusText.title = '';
      } else if (inExtension && !state.hostPermissionsGranted) {
        siteStatusText.textContent = 'Site access needed';
        siteStatusText.title = 'Grant site access to theme pages automatically';
      } else if (state.diagnosticsPending && !diagnostics) {
        siteStatusText.textContent =
          rawMode === 'curated'
            ? 'Built-in theme'
            : rawMode === 'adaptive'
              ? 'Auto-theme'
              : 'Checking…';
        siteStatusText.title = '';
      } else if (inExtension && !diagnostics) {
        const effective = resolveEffectiveConfig(
          state.settings,
          state.hostname,
          state.prefersDark,
        );
        if (!effective.enabled) {
          siteStatusText.textContent = 'Disabled';
          siteStatusText.title = '';
        } else if (isRestrictedWebHost(state.hostname)) {
          siteStatusText.textContent = 'Not active on this page';
          siteStatusText.title =
            'Browser policy prevents extensions from theming this page';
        } else {
          siteStatusText.textContent = 'Reload tab to activate';
          siteStatusText.title =
            'Click Reapply or reload the tab to apply Catppuccin';
        }
      } else if (
        !diagnostics ||
        !diagnostics.enabled ||
        diagnostics.activeEngine === 'off'
      ) {
        if (rawMode === 'curated') {
          siteStatusText.textContent = 'No built-in theme';
          siteStatusText.title = 'Switch to Auto-theme to style this website';
        } else if (rawMode === 'auto' && !state.settings.adaptiveFallback) {
          siteStatusText.textContent = 'Auto-theme off';
          siteStatusText.title =
            'Enable Auto-theme in Settings or select Auto-theme below';
        } else {
          siteStatusText.textContent = 'Disabled';
          siteStatusText.title = '';
        }
      } else if (diagnostics.activeEngine === 'curated') {
        siteStatusText.textContent = formatBuiltInStatus(diagnostics);
        siteStatusText.title = diagnostics.adapterUpstreamRef
          ? `${diagnostics.adapterName ?? 'Built-in'} (${diagnostics.adapterUpstreamRef})`
          : diagnostics.adapterName ?? '';
      } else {
        siteStatusText.textContent = 'Auto-theme';
        siteStatusText.title = '';
      }

      if (iconProvider) {
        siteIconsSep.hidden = false;
        siteIconsLink.hidden = false;
        siteIconsLink.title =
          iconCount > 0
            ? `${iconCount} file explorer icons active — open File Icons settings`
            : 'File explorer icons enabled — open File Icons settings';
      } else {
        siteIconsSep.hidden = true;
        siteIconsLink.hidden = true;
      }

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

    // Footer Reapply availability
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
            : pendingDiagnostics
              ? 'Checking page status…'
              : restrictedHost
                ? 'Browser policy prevents theming this page'
                : 'Reapply theme to current tab';

    // Flavor 4-way segmented control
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

    // Accent 7x2 dots + plain accent name (only repaint swatch colors when flavor changed)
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

  store.setRenderHandler(render);

  // Event Wiring
  globalToggle.addEventListener('change', () => {
    void store.commitPatch({ globalEnabled: globalToggle.checked });
  });

  siteToggle.addEventListener('change', () => {
    if (
      inExtension &&
      !state.diagnosticsPending &&
      !state.diagnostics &&
      isRestrictedWebHost(state.hostname)
    ) {
      render();
      return;
    }
    void store.commitSiteToggle(siteToggle.checked);
  });

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      void store.commitModeSelection(btn.dataset.mode as Exclude<EngineMode, 'off'>);
    });
  }

  engineModeGroup.addEventListener('keydown', (e) => {
    const idx = modeButtons.indexOf(e.target as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % modeButtons.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + modeButtons.length) % modeButtons.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = modeButtons.length - 1;
    }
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
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % flavorButtonList.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + flavorButtonList.length) % flavorButtonList.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = flavorButtonList.length - 1;
    }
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
    if (idx === -1) return;
    const total = accentButtonList.length;
    const cols = 7;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % total;
    } else if (e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + total) % total;
    } else if (e.key === 'ArrowDown') {
      nextIdx = (idx + cols) % total;
    } else if (e.key === 'ArrowUp') {
      nextIdx = (idx - cols + total) % total;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = total - 1;
    }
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
    const fastPaintPromise = storageLocal
      .get<Record<string, unknown>>(STORAGE_KEY)
      .then((rawMap) => {
        if (!initialSettingsSettled && rawMap[STORAGE_KEY] !== undefined) {
          applySettingsTheme(
            coerceContentSettings(rawMap[STORAGE_KEY]),
            state.prefersDark,
          );
        }
      })
      .catch(() => {
        // Ignore storage read errors; requestSettings() / loadSettings() handles fallback.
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

document.addEventListener('DOMContentLoaded', () => {
  void initPopup();
});
