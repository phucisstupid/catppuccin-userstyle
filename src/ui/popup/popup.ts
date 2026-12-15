/**
 * Catppuccin Web Theme — Popup Controller
 *
 * Compact, instant-reacting extension popover with live flavor/accent theming,
 * per-site controls, real-time performance telemetry, and standalone preview
 * resilience for headless browser testing.
 */

import { ADAPTER_METADATA } from '../../adapters/metadata';
import {
  isExtensionContext,
  runtimeApi,
  tabsApi,
} from '../../shared/browser-api';
import { createDefaultSettings, createDefaultSiteRule } from '../../shared/defaults';
import { matchFileExplorerProvider } from '../../shared/file-icons';
import {
  requestAdapters,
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
import { matchesSectionRules } from '../../shared/style-template';
import type {
  AccentId,
  ActiveEngine,
  EngineMode,
  ExtensionSettings,
  FlavorId,
  PageDiagnostics,
  SiteAdapterMetadata,
} from '../../shared/types';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  detectSystemPrefersDark,
  formatTelemetryKb,
  formatTelemetryMs,
  getFlavorPreviewColors,
  resolveUiFlavor,
  watchSystemColorScheme,
  type PreviewQueryOverrides,
} from '../shared/ui-theme';

interface PopupState {
  settings: ExtensionSettings;
  prefersDark: boolean;
  activeTabId: number | undefined;
  activeUrl: string;
  hostname: string;
  diagnostics: PageDiagnostics | null;
  adapters: readonly SiteAdapterMetadata[];
  adaptersById: ReadonlyMap<string, SiteAdapterMetadata>;
  standaloneQuery: PreviewQueryOverrides;
}

interface MatchedMetadataGroup {
  readonly primary: SiteAdapterMetadata | null;
  readonly overlays: readonly SiteAdapterMetadata[];
  readonly all: readonly SiteAdapterMetadata[];
}

const CHECKMARK_SVG_NS = 'http://www.w3.org/2000/svg';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Popup missing required element #${id}`);
  }
  return el as T;
}

function buildAdapterLookup(
  adapters: readonly SiteAdapterMetadata[],
): ReadonlyMap<string, SiteAdapterMetadata> {
  return new Map(adapters.map((entry) => [entry.id, entry]));
}

function shortOverlayLabel(name: string): string {
  return name.replace(/\s*\([^)]*Overlay[^)]*\)\s*$/i, '').trim() || name;
}

function adapterMatchesTarget(
  adapter: SiteAdapterMetadata,
  url: string,
  hostname: string,
): boolean {
  if (adapter.matchRules && adapter.matchRules.length > 0 && url) {
    return matchesSectionRules(adapter.matchRules, url, hostname);
  }
  const host = normalizeHostname(hostname).replace(/^www\./, '');
  if (!host) return false;
  for (const pattern of adapter.hosts) {
    const normalizedPattern = pattern.toLowerCase().replace(/^www\./, '');
    if (host === normalizedPattern || host.endsWith(`.${normalizedPattern}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Lightweight metadata-only matcher used for standalone previews and fallback
 * status rendering before a content script responds to diagnostics.
 */
function findMatchingAdaptersMetadata(
  adapters: readonly SiteAdapterMetadata[],
  url: string,
  hostname: string,
  disabledAdapters: readonly string[],
): MatchedMetadataGroup {
  const host = normalizeHostname(hostname);
  if (!host) {
    return { primary: null, overlays: [], all: [] };
  }
  const effectiveUrl = url || `https://${host}/`;
  const disabled = new Set(disabledAdapters.map((id) => id.toLowerCase()));

  let primary: SiteAdapterMetadata | null = null;
  const overlays: SiteAdapterMetadata[] = [];

  for (const adapter of adapters) {
    if (disabled.has(adapter.id.toLowerCase())) continue;
    if (!adapterMatchesTarget(adapter, effectiveUrl, host)) continue;

    if (adapter.overlayOnly) {
      overlays.push(adapter);
    } else if (!primary) {
      primary = adapter;
    }
  }

  const all: SiteAdapterMetadata[] = [];
  if (primary) all.push(primary);
  all.push(...overlays);
  return { primary, overlays, all };
}

function resolveActiveSiteAdapters(
  state: PopupState,
  diagnostics: PageDiagnostics | null,
): readonly SiteAdapterMetadata[] {
  if (!diagnostics || diagnostics.activeEngine !== 'curated' || !diagnostics.enabled) {
    return [];
  }
  const ids =
    diagnostics.matchedStyleIds && diagnostics.matchedStyleIds.length > 0
      ? diagnostics.matchedStyleIds
      : diagnostics.adapterId
        ? [diagnostics.adapterId]
        : [];

  const resolved: SiteAdapterMetadata[] = [];
  for (const id of ids) {
    const meta = state.adaptersById.get(id);
    if (meta) resolved.push(meta);
  }
  return resolved;
}

function formatCuratedStatusText(
  diagnostics: PageDiagnostics,
  matchedMetas: readonly SiteAdapterMetadata[],
): string {
  if (matchedMetas.length > 1) {
    const labels = matchedMetas.map((meta, idx) =>
      idx === 0 && !meta.overlayOnly ? meta.name : shortOverlayLabel(meta.name),
    );
    return `Curated: ${labels.join(' + ')}`;
  }
  if (matchedMetas.length === 1) {
    return `Curated: ${matchedMetas[0]!.name}`;
  }
  return diagnostics.adapterName ? `Curated: ${diagnostics.adapterName}` : 'Curated';
}

function createCheckmarkSvg(): SVGSVGElement {
  const svg = document.createElementNS(CHECKMARK_SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'ctp-accent-swatch-check');

  const path = document.createElementNS(CHECKMARK_SVG_NS, 'path');
  path.setAttribute('d', 'M3.4 8.4 L6.5 11.4 L12.6 4.8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.3');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

function computeMockDiagnostics(state: PopupState): PageDiagnostics | null {
  if (!state.hostname) {
    return null;
  }
  const effective = resolveEffectiveConfig(
    state.settings,
    state.hostname,
    state.prefersDark,
  );
  const matched = findMatchingAdaptersMetadata(
    state.adapters,
    state.activeUrl,
    state.hostname,
    effective.disabledAdapters,
  );

  let activeEngine: ActiveEngine = 'off';
  let adapterId: string | null = null;
  let adapterName: string | null = null;
  let matchedStyleIds: string[] = [];
  let injectionMs = 0;
  let styleBytes = 0;
  let adaptiveNodesStyled = 0;

  if (effective.enabled) {
    const forcedPreviewEngine =
      state.standaloneQuery.engine && effective.mode === 'auto'
        ? state.standaloneQuery.engine
        : null;

    if (
      forcedPreviewEngine === 'off' ||
      effective.mode === 'off'
    ) {
      activeEngine = 'off';
    } else if (
      (forcedPreviewEngine === 'curated' ||
        effective.mode === 'curated' ||
        effective.mode === 'auto') &&
      matched.all.length > 0 &&
      forcedPreviewEngine !== 'adaptive'
    ) {
      const lead = matched.primary ?? matched.all[0]!;
      activeEngine = 'curated';
      adapterId = lead.id;
      adapterName = lead.name;
      matchedStyleIds = matched.all.map((m) => m.id);
      injectionMs = matched.all.length > 1 ? 1.8 : 1.4;
      styleBytes = matched.all.length > 1 ? 38400 : 19200;
    } else if (
      forcedPreviewEngine === 'adaptive' ||
      effective.mode === 'adaptive' ||
      (effective.mode === 'auto' && effective.adaptiveFallback)
    ) {
      activeEngine = 'adaptive';
      injectionMs = 2.1;
      styleBytes = 4915;
      adaptiveNodesStyled = 138;
    }
  }

  const matchedIconProvider = matchFileExplorerProvider(
    state.hostname,
    state.settings.fileExplorerIcons,
  );

  return {
    hostname: state.hostname,
    enabled: effective.enabled && activeEngine !== 'off',
    activeEngine,
    adapterId,
    adapterName,
    matchedStyleIds,
    fileIconsProvider: matchedIconProvider,
    fileIconsCount: matchedIconProvider ? 42 : 0,
    flavor: effective.flavor,
    accent: effective.accent,
    injectionMs,
    styleBytes,
    adaptiveNodesStyled,
  };
}

function deriveFallbackDiagnostics(state: PopupState): PageDiagnostics | null {
  if (!state.hostname) return null;
  const effective = resolveEffectiveConfig(
    state.settings,
    state.hostname,
    state.prefersDark,
  );
  const matched = findMatchingAdaptersMetadata(
    state.adapters,
    state.activeUrl,
    state.hostname,
    effective.disabledAdapters,
  );

  let activeEngine: ActiveEngine = 'off';
  let adapterId: string | null = null;
  let adapterName: string | null = null;
  let matchedStyleIds: string[] = [];

  if (effective.enabled) {
    if (
      (effective.mode === 'auto' || effective.mode === 'curated') &&
      matched.all.length > 0
    ) {
      const lead = matched.primary ?? matched.all[0]!;
      activeEngine = 'curated';
      adapterId = lead.id;
      adapterName = lead.name;
      matchedStyleIds = matched.all.map((m) => m.id);
    } else if (
      effective.mode === 'adaptive' ||
      (effective.mode === 'auto' && effective.adaptiveFallback)
    ) {
      activeEngine = 'adaptive';
    }
  }

  return {
    hostname: state.hostname,
    enabled: effective.enabled && activeEngine !== 'off',
    activeEngine,
    adapterId,
    adapterName,
    matchedStyleIds,
    flavor: effective.flavor,
    accent: effective.accent,
    injectionMs: 0,
    styleBytes: 0,
    adaptiveNodesStyled: 0,
  };
}

async function initPopup(): Promise<void> {
  const inExtension = isExtensionContext();
  const prefersDark = detectSystemPrefersDark();

  const state: PopupState = {
    settings: createDefaultSettings(),
    prefersDark,
    activeTabId: undefined,
    activeUrl: '',
    hostname: '',
    diagnostics: null,
    adapters: ADAPTER_METADATA,
    adaptersById: buildAdapterLookup(ADAPTER_METADATA),
    standaloneQuery: {},
  };

  // DOM References
  const popupBody = byId<HTMLDivElement>('popup-body');
  const activeThemeSummary = byId<HTMLParagraphElement>('active-theme-summary');
  const globalToggle = byId<HTMLInputElement>('global-enabled-toggle');
  const globalPausedBanner = byId<HTMLDivElement>('global-paused-banner');

  const siteHostnameEl = byId<HTMLSpanElement>('site-hostname');
  const siteRefBadge = byId<HTMLSpanElement>('site-ref-badge');
  const siteOverrideBadge = byId<HTMLSpanElement>('site-override-badge');
  const siteToggle = byId<HTMLInputElement>('site-enabled-toggle');
  const siteToggleLabel = byId<HTMLLabelElement>('site-toggle-label');
  const engineStatusPill = byId<HTMLSpanElement>('engine-status-pill');
  const engineStatusText = byId<HTMLSpanElement>('engine-status-text');
  const siteIconsPill = byId<HTMLButtonElement>('site-icons-pill');
  const siteIconsText = byId<HTMLSpanElement>('site-icons-text');
  const siteCaveatNote = byId<HTMLDivElement>('site-caveat-note');
  const siteCaveatText = byId<HTMLSpanElement>('site-caveat-text');
  const telemetryChip = byId<HTMLSpanElement>('telemetry-chip');
  const telemetryMs = byId<HTMLSpanElement>('telemetry-ms');
  const telemetryKb = byId<HTMLSpanElement>('telemetry-kb');
  const modeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#engine-mode-group .ctp-seg-btn'),
  );

  const autoSystemToggle = byId<HTMLInputElement>('auto-system-toggle');
  const flavorGrid = byId<HTMLDivElement>('flavor-grid');
  const accentReadout = byId<HTMLSpanElement>('accent-readout');
  const accentGrid = byId<HTMLDivElement>('accent-grid');

  const openOptionsBtn = byId<HTMLButtonElement>('open-options-btn');
  const reapplyBtn = byId<HTMLButtonElement>('reapply-btn');
  const reapplyLabel = byId<HTMLSpanElement>('reapply-label');

  // Build Flavor Pills (4 Catppuccin flavors)
  const flavorButtons = new Map<
    FlavorId,
    { button: HTMLButtonElement; dots: HTMLSpanElement[]; dotWrap: HTMLSpanElement }
  >();

  for (const flavorId of FLAVOR_IDS) {
    const palette = PALETTES[flavorId];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctp-flavor-pill';
    btn.dataset.flavor = flavorId;
    btn.setAttribute('aria-pressed', 'false');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'ctp-flavor-pill-name';
    nameSpan.textContent = palette.name;

    const dotWrap = document.createElement('span');
    dotWrap.className = 'ctp-flavor-dots';
    dotWrap.setAttribute('aria-hidden', 'true');

    const dots: HTMLSpanElement[] = [];
    for (let i = 0; i < 4; i++) {
      const dot = document.createElement('span');
      dot.className = 'ctp-flavor-dot';
      dotWrap.appendChild(dot);
      dots.push(dot);
    }

    btn.appendChild(nameSpan);
    btn.appendChild(dotWrap);
    flavorGrid.appendChild(btn);
    flavorButtons.set(flavorId, { button: btn, dots, dotWrap });
  }

  // Build 14 Accent Swatches
  const accentButtons = new Map<AccentId, HTMLButtonElement>();
  for (const accentId of ACCENT_IDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctp-accent-swatch';
    btn.dataset.accent = accentId;
    btn.setAttribute('aria-pressed', 'false');
    btn.appendChild(createCheckmarkSvg());
    accentGrid.appendChild(btn);
    accentButtons.set(accentId, btn);
  }

  // Render function
  function render(): void {
    const themeState = applySettingsTheme(state.settings, state.prefersDark);
    const activeFlavor = themeState.flavor;
    const activePalette = themeState.palette;
    const activeAccentDef = activePalette.colors[state.settings.accent];

    // Header
    const autoSuffix = state.settings.autoSystemTheme ? ' · Auto' : '';
    activeThemeSummary.textContent = `${activePalette.name} · ${activeAccentDef.name}${autoSuffix}`;
    globalToggle.checked = state.settings.globalEnabled;
    globalPausedBanner.hidden = state.settings.globalEnabled;
    popupBody.classList.toggle('is-global-disabled', !state.settings.globalEnabled);

    // Current Site Card
    const hasSite = Boolean(state.hostname);
    const ruleMatch = hasSite
      ? findMatchingSiteRule(state.settings.siteRules, state.hostname)
      : null;
    const effective = hasSite
      ? resolveEffectiveConfig(state.settings, state.hostname, state.prefersDark)
      : null;
    const diagnostics =
      state.diagnostics ??
      (inExtension ? deriveFallbackDiagnostics(state) : computeMockDiagnostics(state));

    if (!hasSite) {
      siteHostnameEl.textContent = 'Browser page';
      siteHostnameEl.title = 'Browser internal pages cannot be themed';
      siteHostnameEl.classList.add('is-non-themeable');
      siteOverrideBadge.hidden = true;
      siteToggle.checked = false;
      siteToggle.disabled = true;
      siteToggleLabel.title = 'Unavailable on internal browser pages';
    } else {
      siteHostnameEl.textContent = state.hostname;
      siteHostnameEl.title =
        ruleMatch && ruleMatch.host !== state.hostname
          ? `${state.hostname} (inherits rule from ${ruleMatch.host})`
          : state.hostname;
      siteHostnameEl.classList.remove('is-non-themeable');

      const hasSiteOverride = Boolean(
        ruleMatch?.rule.flavor || ruleMatch?.rule.accent || ruleMatch?.rule.customCss,
      );
      siteOverrideBadge.hidden = !hasSiteOverride;

      const siteEnabled = Boolean(
        effective && (ruleMatch ? ruleMatch.rule.enabled && ruleMatch.rule.mode !== 'off' : true),
      );
      siteToggle.checked = state.settings.globalEnabled && siteEnabled;
      siteToggle.disabled = !state.settings.globalEnabled;
      siteToggleLabel.title = siteEnabled
        ? `Disable theme on ${state.hostname}`
        : `Enable theme on ${state.hostname}`;
    }

    // Engine Status Pill, Multi-Style Label, Upstream Ref & Caveat + Telemetry
    engineStatusPill.classList.remove(
      'ctp-pill--curated',
      'ctp-pill--adaptive',
      'ctp-pill--off',
    );

    const activeMetas = resolveActiveSiteAdapters(state, diagnostics);
    const activeUpstreamRef =
      activeMetas.find((m) => m.upstreamRef)?.upstreamRef ?? null;
    const activeCaveat = activeMetas.find((m) => m.caveat)?.caveat ?? null;

    if (!hasSite) {
      engineStatusPill.classList.add('ctp-pill--off');
      engineStatusText.textContent = 'Off';
      engineStatusPill.title = 'Inactive on internal browser pages';
      siteRefBadge.hidden = true;
      siteCaveatNote.hidden = true;
      telemetryMs.textContent = '—';
      telemetryKb.textContent = '—';
      telemetryChip.classList.add('is-muted');
    } else if (!state.settings.globalEnabled || !diagnostics || diagnostics.activeEngine === 'off' || !diagnostics.enabled) {
      engineStatusPill.classList.add('ctp-pill--off');
      engineStatusText.textContent = 'Off';
      engineStatusPill.title = 'Theming is disabled on this site';
      siteRefBadge.hidden = true;
      siteCaveatNote.hidden = true;
      telemetryMs.textContent = '0.0 ms';
      telemetryKb.textContent = '0.0 KB';
      telemetryChip.classList.add('is-muted');
    } else if (diagnostics.activeEngine === 'curated') {
      engineStatusPill.classList.add('ctp-pill--curated');
      const statusText = formatCuratedStatusText(diagnostics, activeMetas);
      engineStatusText.textContent = statusText;
      engineStatusPill.title = activeUpstreamRef
        ? `${statusText} (${activeUpstreamRef})`
        : statusText;

      if (activeUpstreamRef) {
        siteRefBadge.textContent = activeUpstreamRef;
        siteRefBadge.title = `Official Catppuccin Userstyle (${activeUpstreamRef})`;
        siteRefBadge.hidden = false;
      } else {
        siteRefBadge.hidden = true;
      }

      if (activeCaveat) {
        siteCaveatText.textContent = activeCaveat;
        siteCaveatNote.title = activeCaveat;
        siteCaveatNote.hidden = false;
      } else {
        siteCaveatNote.hidden = true;
      }

      telemetryMs.textContent = formatTelemetryMs(diagnostics.injectionMs);
      telemetryKb.textContent = formatTelemetryKb(diagnostics.styleBytes);
      telemetryChip.classList.toggle('is-muted', diagnostics.styleBytes === 0 && diagnostics.injectionMs === 0);
    } else {
      engineStatusPill.classList.add('ctp-pill--adaptive');
      engineStatusText.textContent = 'Adaptive Universal';
      engineStatusPill.title = 'Smart Universal Adaptive Engine';
      siteRefBadge.hidden = true;
      siteCaveatNote.hidden = true;
      telemetryMs.textContent = formatTelemetryMs(diagnostics.injectionMs);
      telemetryKb.textContent = formatTelemetryKb(diagnostics.styleBytes);
      telemetryChip.classList.toggle('is-muted', diagnostics.styleBytes === 0 && diagnostics.injectionMs === 0);
    }

    // File Explorer Icons chip (shown when active on supported git platforms)
    const iconProvider = hasSite ? diagnostics?.fileIconsProvider ?? null : null;
    const iconCount = diagnostics?.fileIconsCount ?? 0;
    if (iconProvider && iconCount > 0) {
      siteIconsText.textContent = `Icons: ${iconCount}`;
      siteIconsPill.title = `Catppuccin File Explorer Icons (${iconCount} styled) — click to configure`;
      siteIconsPill.hidden = false;
    } else if (iconProvider) {
      siteIconsText.textContent = 'Icons';
      siteIconsPill.title = 'Catppuccin File Explorer Icons enabled on this site — click to configure';
      siteIconsPill.hidden = false;
    } else {
      siteIconsPill.hidden = true;
    }

    // Engine Mode Segmented Control
    const activeMode: EngineMode = !hasSite
      ? 'off'
      : ruleMatch
        ? ruleMatch.rule.enabled
          ? ruleMatch.rule.mode
          : 'off'
        : 'auto';

    for (const btn of modeButtons) {
      const btnMode = btn.dataset.mode as EngineMode;
      const isSelected = hasSite && btnMode === activeMode;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
      btn.disabled = !hasSite || !state.settings.globalEnabled;
    }

    // Flavor Selector
    autoSystemToggle.checked = state.settings.autoSystemTheme;
    const resolvedFlavor = resolveUiFlavor(state.settings, state.prefersDark);

    for (const flavorId of FLAVOR_IDS) {
      const entry = flavorButtons.get(flavorId);
      if (!entry) continue;
      const isActive = flavorId === resolvedFlavor;
      entry.button.classList.toggle('is-active', isActive);
      entry.button.setAttribute('aria-pressed', String(isActive));

      const previewHexes = getFlavorPreviewColors(
        flavorId,
        state.settings.accent,
        state.settings.oledCrust,
      );
      entry.dotWrap.style.backgroundColor = PALETTES[flavorId].colors.mantle.hex;
      for (let i = 0; i < 4; i++) {
        entry.dots[i]!.style.backgroundColor = previewHexes[i]!;
      }
    }

    // 14-Accent Swatch Grid
    accentReadout.textContent = `${activeAccentDef.name} · ${activeAccentDef.hex}`;

    for (const accentId of ACCENT_IDS) {
      const btn = accentButtons.get(accentId);
      if (!btn) continue;
      const colorDef = activePalette.colors[accentId];
      const fgDef = getAccentForeground(activePalette, accentId);
      const isActive = accentId === state.settings.accent;

      btn.style.setProperty('--swatch-color', colorDef.hex);
      btn.style.color = fgDef.hex;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
      btn.setAttribute('aria-label', `${colorDef.name} (${colorDef.hex})`);
      btn.title = `${colorDef.name} (${colorDef.hex})`;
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
    // Optimistically apply right away so popup feels instantaneous
    state.settings = {
      ...state.settings,
      ...patch,
      siteRules: patch.siteRules ?? state.settings.siteRules,
      disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
    };
    if (!inExtension) {
      state.diagnostics = computeMockDiagnostics(state);
    }
    render();

    if (!inExtension) {
      return;
    }

    const res = await requestUpdateSettings(patch);
    if (res.ok) {
      state.settings = res.settings;
      await refreshDiagnostics();
    }
  }

  // Event Listeners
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
        await refreshDiagnostics();
      }
    })();
  });

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      if (!state.hostname) return;
      const mode = btn.dataset.mode as EngineMode;
      const nextRules = { ...state.settings.siteRules };
      const existing =
        nextRules[state.hostname] ?? createDefaultSiteRule(state.hostname);
      nextRules[state.hostname] = {
        ...existing,
        mode,
        enabled: mode !== 'off',
      };
      void commitPatch({ siteRules: nextRules });
    });
  }

  autoSystemToggle.addEventListener('change', () => {
    void commitPatch({ autoSystemTheme: autoSystemToggle.checked });
  });

  for (const [flavorId, entry] of flavorButtons) {
    entry.button.addEventListener('click', () => {
      void commitPatch({
        flavor: flavorId,
        autoSystemTheme: false,
      });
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

  siteIconsPill.addEventListener('click', () => {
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
      }, 1100);
    })();
  });

  // Live system color-scheme tracking
  watchSystemColorScheme((nextPrefersDark) => {
    state.prefersDark = nextPrefersDark;
    if (!inExtension) {
      state.diagnostics = computeMockDiagnostics(state);
    }
    render();
  });

  // Initial Data Load
  if (inExtension) {
    const [settingsRes, activeTab, adaptersRes] = await Promise.all([
      requestSettings(),
      tabsApi.getActiveTab(),
      requestAdapters(),
    ]);

    if (settingsRes.ok) {
      state.settings = settingsRes.settings;
    } else {
      state.settings = await loadSettings();
    }

    if (adaptersRes.ok && adaptersRes.adapters.length > 0) {
      state.adapters = adaptersRes.adapters;
      state.adaptersById = buildAdapterLookup(state.adapters);
    }

    state.activeTabId = activeTab?.id;
    state.activeUrl = activeTab?.url ?? '';
    state.hostname = extractHostnameFromUrl(activeTab?.url);

    // Paint immediately before waiting on tab diagnostics
    render();

    if (state.hostname && state.activeTabId !== undefined) {
      await refreshDiagnostics();
    }

    // Keep popup in sync if settings change from Options or shortcut
    subscribeSettings((nextSettings) => {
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
    state.activeUrl = state.hostname ? `https://${state.hostname}/` : '';
    state.diagnostics = computeMockDiagnostics(state);
    render();
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void initPopup();
});
