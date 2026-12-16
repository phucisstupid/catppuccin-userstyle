/**
 * Catppuccin Web Theme — Popup Controller
 *
 * Ultra-lean, instant-reacting popover matching the calm Settings UI.
 * Consumes enriched PageDiagnostics from background.js with ZERO static
 * adapter catalog imports.
 */

import {
  isExtensionContext,
  runtimeApi,
  tabsApi,
} from '../../shared/browser-api';
import { createDefaultSettings, createDefaultSiteRule } from '../../shared/defaults';
import { matchFileExplorerProvider } from '../../shared/file-icons';
import {
  requestReapplyTheme,
  requestSettings,
  requestTabDiagnostics,
  requestToggleSite,
  requestUpdateSettings,
} from '../../shared/messaging';
import {
  ACCENT_IDS,
  FLAVOR_IDS,
  getAccentForeground,
  PALETTES,
} from '../../shared/palette';
import {
  cloneSettings,
  extractHostnameFromUrl,
  findMatchingSiteRule,
  loadSettings,
  normalizeHostname,
  resolveEffectiveConfig,
  subscribeSettings,
} from '../../shared/storage';
import type {
  AccentId,
  ActiveEngine,
  EngineMode,
  ExtensionSettings,
  FlavorId,
  PageDiagnostics,
} from '../../shared/types';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  detectSystemPrefersDark,
  resolveUiFlavor,
  watchSystemColorScheme,
  type PreviewQueryOverrides,
} from '../shared/ui-theme';

interface PopupState {
  settings: ExtensionSettings;
  prefersDark: boolean;
  activeTabId: number | undefined;
  hostname: string;
  diagnostics: PageDiagnostics | null;
  standaloneQuery: PreviewQueryOverrides;
}

interface StandaloneSiteFixture {
  readonly id: string;
  readonly name: string;
  readonly matchedNames?: readonly string[];
  readonly upstreamRef?: string;
  readonly caveat?: string;
}

const STANDALONE_PREVIEW_SITES: Readonly<Record<string, StandaloneSiteFixture>> = {
  'github.com': { id: 'github', name: 'GitHub' },
  'gist.github.com': { id: 'github', name: 'GitHub' },
  'youtube.com': {
    id: 'youtube',
    name: 'YouTube',
    upstreamRef: 'PR #2341 + 2026 v2_0 Fix',
  },
  'm.youtube.com': {
    id: 'youtube',
    name: 'YouTube',
    upstreamRef: 'PR #2341 + 2026 v2_0 Fix',
  },
  'twitch.tv': {
    id: 'twitch',
    name: 'Twitch',
    matchedNames: ['Twitch', '7TV (Twitch Overlay)'],
  },
  'open.spotify.com': {
    id: 'spotify-web',
    name: 'Spotify Web',
    caveat:
      'Core Encore tokens themed cleanly; upstream tracks top/bottom bar polish on Latte (#2169 / PR #2315).',
  },
  'mail.google.com': {
    id: 'gmail',
    name: 'Gmail',
    caveat: 'Works best with Gmail set to its default light or dark theme.',
  },
  'reddit.com': { id: 'reddit', name: 'Reddit' },
  'google.com': { id: 'google', name: 'Google Search' },
  'discord.com': { id: 'discord', name: 'Discord' },
  'gitlab.com': { id: 'gitlab', name: 'GitLab' },
  'chatgpt.com': { id: 'chatgpt', name: 'ChatGPT' },
  'x.com': { id: 'twitter', name: 'X / Twitter' },
  'twitter.com': { id: 'twitter', name: 'X / Twitter' },
  'wikipedia.org': { id: 'wikipedia', name: 'Wikipedia' },
};

const SVG_NS = 'http://www.w3.org/2000/svg';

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

function lookupStandaloneSite(hostname: string): StandaloneSiteFixture | null {
  const host = normalizeHostname(hostname).replace(/^www\./, '');
  if (!host) return null;
  if (Object.prototype.hasOwnProperty.call(STANDALONE_PREVIEW_SITES, host)) {
    return STANDALONE_PREVIEW_SITES[host] ?? null;
  }
  const parts = host.split('.');
  for (let i = 1; i <= parts.length - 2; i++) {
    const parent = parts.slice(i).join('.');
    if (Object.prototype.hasOwnProperty.call(STANDALONE_PREVIEW_SITES, parent)) {
      return STANDALONE_PREVIEW_SITES[parent] ?? null;
    }
  }
  return null;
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

function computeMockDiagnostics(state: PopupState): PageDiagnostics | null {
  if (!state.hostname) return null;

  const effective = resolveEffectiveConfig(
    state.settings,
    state.hostname,
    state.prefersDark,
  );
  const fixture = lookupStandaloneSite(state.hostname);
  const disabled = new Set(effective.disabledAdapters.map((id) => id.toLowerCase()));
  const matched = fixture && !disabled.has(fixture.id) ? fixture : null;

  let activeEngine: ActiveEngine = 'off';
  let adapterId: string | null = null;
  let adapterName: string | null = null;
  let matchedStyleIds: string[] = [];
  let matchedStyleNames: string[] | undefined;
  let adapterUpstreamRef: string | undefined;
  let adapterCaveat: string | undefined;

  if (effective.enabled) {
    const forced =
      state.standaloneQuery.engine && effective.mode === 'auto'
        ? state.standaloneQuery.engine
        : null;

    if (forced === 'off' || effective.mode === 'off') {
      activeEngine = 'off';
    } else if (
      (forced === 'curated' || effective.mode === 'curated' || effective.mode === 'auto') &&
      matched &&
      forced !== 'adaptive'
    ) {
      activeEngine = 'curated';
      adapterId = matched.id;
      adapterName = matched.name;
      matchedStyleIds =
        matched.id === 'twitch' ? ['twitch', 'seventv-twitch'] : [matched.id];
      matchedStyleNames = matched.matchedNames
        ? [...matched.matchedNames]
        : [matched.name];
      adapterUpstreamRef = matched.upstreamRef;
      adapterCaveat = matched.caveat;
    } else if (
      forced === 'adaptive' ||
      effective.mode === 'adaptive' ||
      (effective.mode === 'auto' && effective.adaptiveFallback)
    ) {
      activeEngine = 'adaptive';
    }
  }

  const matchedIconProvider = effective.enabled
    ? matchFileExplorerProvider(state.hostname, state.settings.fileExplorerIcons)
    : null;

  return {
    hostname: state.hostname,
    enabled: effective.enabled && activeEngine !== 'off',
    activeEngine,
    adapterId,
    adapterName,
    matchedStyleIds,
    matchedStyleNames,
    adapterUpstreamRef,
    adapterCaveat,
    fileIconsProvider: matchedIconProvider,
    fileIconsCount: matchedIconProvider ? 42 : 0,
    flavor: effective.flavor,
    accent: effective.accent,
    injectionMs: 1.4,
    styleBytes: 19200,
    adaptiveNodesStyled: 0,
  };
}

function deriveExtensionFallbackDiagnostics(state: PopupState): PageDiagnostics | null {
  if (!state.hostname) return null;
  const effective = resolveEffectiveConfig(
    state.settings,
    state.hostname,
    state.prefersDark,
  );
  const activeEngine: ActiveEngine = !effective.enabled
    ? 'off'
    : effective.mode === 'adaptive'
      ? 'adaptive'
      : effective.mode === 'curated'
        ? 'curated'
        : effective.adaptiveFallback
          ? 'adaptive'
          : 'off';

  return {
    hostname: state.hostname,
    enabled: effective.enabled && activeEngine !== 'off',
    activeEngine,
    adapterId: null,
    adapterName: null,
    flavor: effective.flavor,
    accent: effective.accent,
    injectionMs: 0,
    styleBytes: 0,
    adaptiveNodesStyled: 0,
  };
}

async function initPopup(): Promise<void> {
  const inExtension = isExtensionContext();

  const state: PopupState = {
    settings: createDefaultSettings(),
    prefersDark: detectSystemPrefersDark(),
    activeTabId: undefined,
    hostname: '',
    diagnostics: null,
    standaloneQuery: {},
  };

  // DOM References
  const popupBody = byId<HTMLDivElement>('popup-body');
  const globalToggle = byId<HTMLInputElement>('global-enabled-toggle');

  const siteHostnameEl = byId<HTMLSpanElement>('site-hostname');
  const siteStatusText = byId<HTMLSpanElement>('site-status-text');
  const siteIconsSep = byId<HTMLSpanElement>('site-icons-sep');
  const siteIconsLink = byId<HTMLButtonElement>('site-icons-link');
  const siteCaveatNote = byId<HTMLParagraphElement>('site-caveat-note');
  const siteToggle = byId<HTMLInputElement>('site-enabled-toggle');
  const siteToggleLabel = byId<HTMLLabelElement>('site-toggle-label');
  const siteModeRow = byId<HTMLDivElement>('site-mode-row');
  const modeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#engine-mode-group .pop-seg-btn'),
  );

  const flavorGrid = byId<HTMLDivElement>('flavor-grid');
  const autoSystemToggle = byId<HTMLInputElement>('auto-system-toggle');
  const accentNameEl = byId<HTMLSpanElement>('accent-name');
  const accentGrid = byId<HTMLDivElement>('accent-grid');

  const openOptionsBtn = byId<HTMLButtonElement>('open-options-btn');
  const reapplyBtn = byId<HTMLButtonElement>('reapply-btn');
  const reapplyLabel = byId<HTMLSpanElement>('reapply-label');

  // Build 4-Way Single-Row Flavor Segmented Control
  const flavorButtons = new Map<
    FlavorId,
    { button: HTMLButtonElement; dot: HTMLSpanElement }
  >();

  for (const flavorId of FLAVOR_IDS) {
    const palette = PALETTES[flavorId];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pop-seg-btn';
    btn.dataset.flavor = flavorId;
    btn.setAttribute('aria-pressed', 'false');

    const dot = document.createElement('span');
    dot.className = 'flavor-dot';
    dot.style.backgroundColor = palette.colors.base.hex;
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.textContent = palette.name;

    btn.appendChild(dot);
    btn.appendChild(label);
    flavorGrid.appendChild(btn);
    flavorButtons.set(flavorId, { button: btn, dot });
  }

  // Build 14 Accent Dots (7x2)
  const accentButtons = new Map<AccentId, HTMLButtonElement>();
  for (const accentId of ACCENT_IDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'accent-dot';
    btn.dataset.accent = accentId;
    btn.setAttribute('aria-pressed', 'false');
    btn.appendChild(createCheckmarkSvg());
    accentGrid.appendChild(btn);
    accentButtons.set(accentId, btn);
  }

  let lastAccentPaletteFlavor: FlavorId | null = null;
  let lastRenderedSettingsJson = '';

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
    const diagnostics =
      state.diagnostics ??
      (inExtension
        ? deriveExtensionFallbackDiagnostics(state)
        : computeMockDiagnostics(state));

    const siteRuleEnabled = ruleMatch
      ? ruleMatch.rule.enabled && ruleMatch.rule.mode !== 'off'
      : true;
    const siteActive = hasSite && state.settings.globalEnabled && siteRuleEnabled;

    if (!hasSite) {
      siteHostnameEl.textContent = 'Browser page';
      siteHostnameEl.title = 'Internal browser pages cannot be themed';
      siteHostnameEl.classList.add('is-non-themeable');
      siteToggle.checked = false;
      siteToggle.disabled = true;
      siteToggleLabel.title = 'Unavailable on browser pages';
      siteStatusText.textContent = 'Not themeable';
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

      siteToggle.checked = siteActive;
      siteToggle.disabled = !state.settings.globalEnabled;
      siteToggleLabel.title = siteActive
        ? `Disable on ${state.hostname}`
        : `Enable on ${state.hostname}`;

      // Quiet single status line from enriched PageDiagnostics
      const activeCaveat = diagnostics?.adapterCaveat ?? null;
      const iconProvider = siteActive ? diagnostics?.fileIconsProvider ?? null : null;
      const iconCount = diagnostics?.fileIconsCount ?? 0;

      if (!state.settings.globalEnabled) {
        siteStatusText.textContent = 'Paused globally';
        siteStatusText.title = '';
      } else if (
        !siteRuleEnabled ||
        !diagnostics ||
        !diagnostics.enabled ||
        diagnostics.activeEngine === 'off'
      ) {
        siteStatusText.textContent = 'Disabled';
        siteStatusText.title = '';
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

      // Show 3-way mode selector only when site theming is active
      siteModeRow.hidden = !siteActive;
      const rawMode: EngineMode = ruleMatch ? ruleMatch.rule.mode : 'auto';
      const activeMode: Exclude<EngineMode, 'off'> =
        rawMode === 'curated' || rawMode === 'adaptive' ? rawMode : 'auto';

      for (const btn of modeButtons) {
        const btnMode = btn.dataset.mode as Exclude<EngineMode, 'off'>;
        const isSelected = btnMode === activeMode;
        btn.classList.toggle('is-active', isSelected);
        btn.setAttribute('aria-pressed', String(isSelected));
      }
    }

    // Flavor 4-way segmented control
    autoSystemToggle.checked = state.settings.autoSystemTheme;
    const resolvedFlavor = resolveUiFlavor(state.settings, state.prefersDark);
    for (const flavorId of FLAVOR_IDS) {
      const entry = flavorButtons.get(flavorId);
      if (!entry) continue;
      const isSelected = flavorId === resolvedFlavor;
      entry.button.classList.toggle('is-active', isSelected);
      entry.button.setAttribute('aria-pressed', String(isSelected));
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
        const fgDef = getAccentForeground(activePalette, accentId);
        btn.style.setProperty('--swatch-color', colorDef.hex);
        btn.style.color = fgDef.hex;
        btn.setAttribute('aria-label', colorDef.name);
        btn.title = colorDef.name;
      }
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }
  }

  async function refreshDiagnostics(): Promise<void> {
    if (!inExtension) {
      state.diagnostics = computeMockDiagnostics(state);
      render();
      return;
    }
    if (!state.hostname || state.activeTabId === undefined) {
      state.diagnostics = null;
      render();
      return;
    }
    const res = await requestTabDiagnostics(state.activeTabId);
    if (res.ok) {
      state.diagnostics = res.diagnostics;
    }
    render();
  }

  async function commitPatch(patch: Partial<ExtensionSettings>): Promise<void> {
    state.settings = {
      ...state.settings,
      ...patch,
      siteRules: patch.siteRules ?? state.settings.siteRules,
      disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
    };
    lastRenderedSettingsJson = JSON.stringify(state.settings);
    if (!inExtension) {
      state.diagnostics = computeMockDiagnostics(state);
    }
    render();

    if (!inExtension) return;

    const res = await requestUpdateSettings(patch);
    if (res.ok) {
      state.settings = res.settings;
      lastRenderedSettingsJson = JSON.stringify(res.settings);
      await refreshDiagnostics();
    }
  }

  // Event Wiring
  globalToggle.addEventListener('change', () => {
    void commitPatch({ globalEnabled: globalToggle.checked });
  });

  siteToggle.addEventListener('change', () => {
    if (!state.hostname) return;
    const nextEnabled = siteToggle.checked;

    if (!inExtension) {
      const nextRules = { ...state.settings.siteRules };
      const existing =
        nextRules[state.hostname] ?? createDefaultSiteRule(state.hostname);
      nextRules[state.hostname] = {
        ...existing,
        enabled: nextEnabled,
        mode: nextEnabled && existing.mode === 'off' ? 'auto' : existing.mode,
      };
      void commitPatch({ siteRules: nextRules });
      return;
    }

    void (async () => {
      const res = await requestToggleSite({
        hostname: state.hostname,
        tabId: state.activeTabId,
        enabled: nextEnabled,
      });
      if (res.ok) {
        state.settings = res.settings;
        lastRenderedSettingsJson = JSON.stringify(res.settings);
        await refreshDiagnostics();
      }
    })();
  });

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      if (!state.hostname) return;
      const mode = btn.dataset.mode as Exclude<EngineMode, 'off'>;
      const nextRules = { ...state.settings.siteRules };
      const existing =
        nextRules[state.hostname] ?? createDefaultSiteRule(state.hostname);
      nextRules[state.hostname] = {
        ...existing,
        mode,
        enabled: true,
      };
      void commitPatch({ siteRules: nextRules });
    });
  }

  autoSystemToggle.addEventListener('change', () => {
    void commitPatch({ autoSystemTheme: autoSystemToggle.checked });
  });

  for (const [flavorId, entry] of flavorButtons) {
    entry.button.addEventListener('click', () => {
      void commitPatch({ flavor: flavorId, autoSystemTheme: false });
    });
  }

  for (const [accentId, btn] of accentButtons) {
    btn.addEventListener('click', () => {
      void commitPatch({ accent: accentId });
    });
  }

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
      const opened = window.open(url, '_blank', 'noopener');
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
    reapplyBtn.classList.add('is-spinning');
    reapplyLabel.textContent = 'Applying…';
    if (reapplyTimer !== undefined) {
      window.clearTimeout(reapplyTimer);
    }

    void (async () => {
      if (inExtension) {
        const res = await requestReapplyTheme({ tabId: state.activeTabId });
        if (res.ok && res.diagnostics !== undefined) {
          state.diagnostics = res.diagnostics;
        } else {
          await refreshDiagnostics();
        }
      } else {
        state.diagnostics = computeMockDiagnostics(state);
      }

      render();
      reapplyBtn.classList.remove('is-spinning');
      reapplyLabel.textContent = 'Applied';
      reapplyTimer = window.setTimeout(() => {
        reapplyLabel.textContent = 'Reapply';
      }, 1000);
    })();
  });

  watchSystemColorScheme((nextPrefersDark) => {
    state.prefersDark = nextPrefersDark;
    if (!inExtension) {
      state.diagnostics = computeMockDiagnostics(state);
    }
    render();
  });

  // Initial Load (zero adapter-catalog IPC overhead)
  if (inExtension) {
    const [settingsRes, activeTab] = await Promise.all([
      requestSettings(),
      tabsApi.getActiveTab(),
    ]);

    state.settings = settingsRes.ok
      ? settingsRes.settings
      : await loadSettings();
    lastRenderedSettingsJson = JSON.stringify(state.settings);

    state.activeTabId = activeTab?.id;
    state.hostname = extractHostnameFromUrl(activeTab?.url);

    render();

    if (state.hostname && state.activeTabId !== undefined) {
      await refreshDiagnostics();
    }

    subscribeSettings((nextSettings) => {
      const nextJson = JSON.stringify(nextSettings);
      if (nextJson === lastRenderedSettingsJson) return;
      lastRenderedSettingsJson = nextJson;
      state.settings = cloneSettings(nextSettings);
      render();
    });
  } else {
    const { settings, query } = applyStandaloneQueryOverrides(
      createDefaultSettings(),
    );
    state.settings = settings;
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
