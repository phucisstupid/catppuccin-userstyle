/**
 * Catppuccin Web Theme — Options Dashboard Controller
 *
 * Full-tab responsive control center covering:
 * - Appearance & Live Interactive Preview
 * - Curated Site Adapters Catalog & Per-Site Rules Manager
 * - Adaptive Engine Architecture & Controls
 * - JSON Backup/Import, Two-Click Reset & About
 */

import { ADAPTER_METADATA } from '../../adapters/metadata';
import { isExtensionContext, runtimeApi } from '../../shared/browser-api';
import {
  createDefaultSettings,
  createDefaultSiteRule,
  MAX_CUSTOM_CSS_BYTES,
} from '../../shared/defaults';
import {
  requestAdapters,
  requestExportSettings,
  requestImportSettings,
  requestSettings,
  requestUpdateSettings,
} from '../../shared/messaging';
import {
  ACCENT_IDS,
  contrastRatio,
  FLAVOR_IDS,
  getAccentForeground,
  PALETTES,
} from '../../shared/palette';
import {
  cloneSettings,
  exportSettingsJson,
  importSettingsJson,
  loadSettings,
  normalizeHostname,
  subscribeSettings,
} from '../../shared/storage';
import type {
  AccentId,
  AdapterCategory,
  EngineMode,
  ExtensionSettings,
  FlavorId,
  SiteAdapterMetadata,
  SiteRule,
} from '../../shared/types';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  detectSystemPrefersDark,
  getFlavorPreviewColors,
  resolveUiFlavor,
  watchSystemColorScheme,
} from '../shared/ui-theme';

type ViewId = 'appearance' | 'sites' | 'adaptive' | 'backup';
type SourceFilter = 'all' | 'upstream' | 'custom' | 'caveat' | 'disabled';

const MAX_VISIBLE_HOST_CHIPS = 4;

const VALID_VIEWS: ReadonlySet<ViewId> = new Set([
  'appearance',
  'sites',
  'adaptive',
  'backup',
]);

const CATEGORY_LABELS: Readonly<Record<AdapterCategory | 'all', string>> = {
  all: 'All',
  code: 'Code',
  social: 'Social',
  media: 'Media',
  search: 'Search',
  knowledge: 'Knowledge',
  ai: 'AI',
  productivity: 'Productivity',
  other: 'Other',
};

const MODE_LABELS: Readonly<Record<EngineMode, string>> = {
  auto: 'Auto',
  curated: 'Curated',
  adaptive: 'Adaptive',
  off: 'Off',
};

const SVG_NS = 'http://www.w3.org/2000/svg';

interface OptionsState {
  settings: ExtensionSettings;
  prefersDark: boolean;
  activeView: ViewId;
  adapters: readonly SiteAdapterMetadata[];
  searchIndex: ReadonlyMap<string, string>;
  adapterQuery: string;
  adapterCategory: AdapterCategory | 'all';
  adapterSource: SourceFilter;
  editingRuleHost: string | null;
  resetArmed: boolean;
}

function buildSearchIndex(
  adapters: readonly SiteAdapterMetadata[],
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const a of adapters) {
    const parts = [
      a.name,
      a.id,
      a.category,
      a.description,
      a.source ?? '',
      a.upstreamRef ?? '',
      a.caveat ?? '',
      a.overlayOnly ? 'overlay' : '',
      ...a.hosts,
    ];
    index.set(a.id, parts.join(' ').toLowerCase());
  }
  return index;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Options page missing required element #${id}`);
  }
  return el as T;
}

function createCheckmarkSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'ctp-accent-swatch-check');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M3.4 8.4 L6.5 11.4 L12.6 4.8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.3');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

function formatByteCounter(text: string): string {
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes < 1024) {
    return `${bytes} B / 64 KB`;
  }
  return `${(bytes / 1024).toFixed(1)} KB / 64 KB`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy fallback
  }

  try {
    const temp = document.createElement('textarea');
    temp.value = text;
    temp.setAttribute('readonly', 'true');
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();
    const ok = document.execCommand('copy');
    temp.remove();
    return ok;
  } catch {
    return false;
  }
}

async function initOptions(): Promise<void> {
  const inExtension = isExtensionContext();

  const state: OptionsState = {
    settings: createDefaultSettings(),
    prefersDark: detectSystemPrefersDark(),
    activeView: 'appearance',
    adapters: ADAPTER_METADATA,
    searchIndex: buildSearchIndex(ADAPTER_METADATA),
    adapterQuery: '',
    adapterCategory: 'all',
    adapterSource: 'all',
    editingRuleHost: null,
    resetArmed: false,
  };

  // Sidebar & Navigation Elements
  const sidebarVersion = byId<HTMLSpanElement>('sidebar-version');
  const sidebarThemeLabel = byId<HTMLSpanElement>('sidebar-theme-label');
  const sidebarGlobalToggle = byId<HTMLInputElement>('sidebar-global-toggle');
  const sidebarGlobalState = byId<HTMLSpanElement>('sidebar-global-state');
  const navAdapterCount = byId<HTMLSpanElement>('nav-adapter-count');
  const navButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.sidebar-nav .nav-item'),
  );
  const viewPanels = new Map<ViewId, HTMLElement>([
    ['appearance', byId<HTMLElement>('view-appearance')],
    ['sites', byId<HTMLElement>('view-sites')],
    ['adaptive', byId<HTMLElement>('view-adaptive')],
    ['backup', byId<HTMLElement>('view-backup')],
  ]);

  // Appearance Elements
  const appearanceStatusText = byId<HTMLSpanElement>('appearance-status-text');
  const optGlobalEnabled = byId<HTMLInputElement>('opt-global-enabled');
  const systemPrefNote = byId<HTMLSpanElement>('system-pref-note');
  const optFlavorGrid = byId<HTMLDivElement>('opt-flavor-grid');
  const optAutoSystem = byId<HTMLInputElement>('opt-auto-system');
  const flavorPairingGrid = byId<HTMLDivElement>('flavor-pairing-grid');
  const optLightFlavor = byId<HTMLSelectElement>('opt-light-flavor');
  const optDarkFlavor = byId<HTMLSelectElement>('opt-dark-flavor');
  const optAccentName = byId<HTMLSpanElement>('opt-accent-name');
  const optAccentHex = byId<HTMLSpanElement>('opt-accent-hex');
  const optAccentContrast = byId<HTMLSpanElement>('opt-accent-contrast');
  const optAccentGrid = byId<HTMLDivElement>('opt-accent-grid');
  const optOledCrust = byId<HTMLInputElement>('opt-oled-crust');
  const oledNotePill = byId<HTMLSpanElement>('oled-note-pill');
  const optCustomScrollbars = byId<HTMLInputElement>('opt-custom-scrollbars');
  const optCustomSelection = byId<HTMLInputElement>('opt-custom-selection');

  // Preview Elements
  const previewBadge = byId<HTMLSpanElement>('preview-badge');
  const previewSelectionSample = byId<HTMLSpanElement>('preview-selection-sample');
  const previewDemoLink = byId<HTMLAnchorElement>('preview-demo-link');
  const previewPrimaryBtn = byId<HTMLButtonElement>('preview-primary-btn');
  const previewSecondaryBtn = byId<HTMLButtonElement>('preview-secondary-btn');
  const previewAccentPill = byId<HTMLSpanElement>('preview-accent-pill');
  const previewCodeFlavor = byId<HTMLSpanElement>('preview-code-flavor');
  const previewCodeAccent = byId<HTMLSpanElement>('preview-code-accent');
  const previewCodeOled = byId<HTMLSpanElement>('preview-code-oled');

  // Sites & Adapters Elements
  const sitesCatalogSummary = byId<HTMLSpanElement>('sites-catalog-summary');
  const adaptiveTier1Count = byId<HTMLSpanElement>('adaptive-tier1-count');
  const enableAllAdaptersBtn = byId<HTMLButtonElement>('enable-all-adapters-btn');
  const adaptersEnabledText = byId<HTMLSpanElement>('adapters-enabled-text');
  const adapterSearchInput = byId<HTMLInputElement>('adapter-search');
  const adapterCategoryPills = byId<HTMLDivElement>('adapter-category-pills');
  const adapterSourcePills = byId<HTMLDivElement>('adapter-source-pills');
  const adapterResultsMeta = byId<HTMLSpanElement>('adapter-results-meta');
  const adaptersGrid = byId<HTMLDivElement>('adapters-grid');
  const adaptersEmpty = byId<HTMLDivElement>('adapters-empty');
  const clearAdapterFilterBtn = byId<HTMLButtonElement>('clear-adapter-filter-btn');

  // Per-Site Rules Elements
  const addRuleBtn = byId<HTMLButtonElement>('add-rule-btn');
  const ruleEditorForm = byId<HTMLFormElement>('rule-editor-form');
  const ruleEditorHeading = byId<HTMLHeadingElement>('rule-editor-heading');
  const ruleCancelBtn = byId<HTMLButtonElement>('rule-cancel-btn');
  const ruleHostnameInput = byId<HTMLInputElement>('rule-hostname');
  const ruleHostnameError = byId<HTMLSpanElement>('rule-hostname-error');
  const ruleModeSelect = byId<HTMLSelectElement>('rule-mode');
  const ruleFlavorSelect = byId<HTMLSelectElement>('rule-flavor');
  const ruleAccentSelect = byId<HTMLSelectElement>('rule-accent');
  const ruleEnabledInput = byId<HTMLInputElement>('rule-enabled');
  const ruleCustomCssInput = byId<HTMLTextAreaElement>('rule-custom-css');
  const ruleCssBytes = byId<HTMLSpanElement>('rule-css-bytes');
  const rulesList = byId<HTMLDivElement>('rules-list');
  const rulesEmpty = byId<HTMLDivElement>('rules-empty');

  // Adaptive Engine Elements
  const optAdaptiveFallback = byId<HTMLInputElement>('opt-adaptive-fallback');
  const optContrastBoost = byId<HTMLInputElement>('opt-contrast-boost');
  const optPreserveMedia = byId<HTMLInputElement>('opt-preserve-media');

  // Backup & Reset Elements
  const exportCopyBtn = byId<HTMLButtonElement>('export-copy-btn');
  const exportDownloadBtn = byId<HTMLButtonElement>('export-download-btn');
  const exportJsonPreview = byId<HTMLTextAreaElement>('export-json-preview');
  const importFileInput = byId<HTMLInputElement>('import-file-input');
  const importApplyBtn = byId<HTMLButtonElement>('import-apply-btn');
  const importJsonInput = byId<HTMLTextAreaElement>('import-json-input');
  const importFeedback = byId<HTMLParagraphElement>('import-feedback');
  const resetDefaultsBtn = byId<HTMLButtonElement>('reset-defaults-btn');
  const resetCancelBtn = byId<HTMLButtonElement>('reset-cancel-btn');

  // Toast
  const toastEl = byId<HTMLDivElement>('options-toast');
  const toastTextEl = byId<HTMLSpanElement>('options-toast-text');
  let toastTimer: number | undefined;
  let resetTimer: number | undefined;

  function showToast(
    message: string,
    variant: 'success' | 'error' | 'info' = 'info',
  ): void {
    toastEl.classList.remove(
      'ctp-toast--success',
      'ctp-toast--error',
      'ctp-toast--info',
      'is-visible',
    );
    toastEl.classList.add(`ctp-toast--${variant}`, 'is-visible');
    toastTextEl.textContent = message;

    if (toastTimer !== undefined) {
      window.clearTimeout(toastTimer);
    }
    toastTimer = window.setTimeout(() => {
      toastEl.classList.remove('is-visible');
    }, 3200);
  }

  // Manifest version label
  if (inExtension) {
    const manifest = runtimeApi.getManifest();
    if (typeof manifest.version === 'string' && manifest.version) {
      sidebarVersion.textContent = `v${manifest.version}`;
    }
  }

  // Populate Flavor & Accent Select Dropdowns once
  function populateFlavorSelect(
    select: HTMLSelectElement,
    includeInherit: boolean,
  ): void {
    select.textContent = '';
    if (includeInherit) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Inherit global flavor';
      select.appendChild(opt);
    }
    for (const flavorId of FLAVOR_IDS) {
      const palette = PALETTES[flavorId];
      const opt = document.createElement('option');
      opt.value = flavorId;
      opt.textContent = `${palette.name} (${palette.dark ? 'Dark' : 'Light'})`;
      select.appendChild(opt);
    }
  }

  function populateAccentSelect(select: HTMLSelectElement): void {
    select.textContent = '';
    const inheritOpt = document.createElement('option');
    inheritOpt.value = '';
    inheritOpt.textContent = 'Inherit global accent';
    select.appendChild(inheritOpt);

    for (const accentId of ACCENT_IDS) {
      const color = PALETTES.mocha.colors[accentId];
      const opt = document.createElement('option');
      opt.value = accentId;
      opt.textContent = color.name;
      select.appendChild(opt);
    }
  }

  populateFlavorSelect(optLightFlavor, false);
  populateFlavorSelect(optDarkFlavor, false);
  populateFlavorSelect(ruleFlavorSelect, true);
  populateAccentSelect(ruleAccentSelect);

  // Build Flavor Pills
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
    optFlavorGrid.appendChild(btn);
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
    optAccentGrid.appendChild(btn);
    accentButtons.set(accentId, btn);
  }

  // Persistence helper
  async function commitPatch(
    patch: Partial<ExtensionSettings>,
    replace = false,
  ): Promise<void> {
    if (replace) {
      state.settings = {
        ...createDefaultSettings(),
        ...patch,
        disabledAdapters: patch.disabledAdapters ?? [],
        siteRules: patch.siteRules ?? {},
      };
    } else {
      state.settings = {
        ...state.settings,
        ...patch,
        disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
        siteRules: patch.siteRules ?? state.settings.siteRules,
      };
    }

    renderAll();

    if (!inExtension) {
      return;
    }

    const res = await requestUpdateSettings(patch, replace);
    if (res.ok) {
      state.settings = res.settings;
      renderAll();
    } else {
      showToast(res.error || 'Could not save settings.', 'error');
    }
  }

  function setActiveView(view: ViewId): void {
    state.activeView = view;
    for (const btn of navButtons) {
      const btnView = btn.dataset.view as ViewId;
      const isSelected = btnView === view;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    }
    for (const [id, panel] of viewPanels) {
      panel.hidden = id !== view;
    }
  }

  function renderThemeAndAppearance(): void {
    const themeState = applySettingsTheme(state.settings, state.prefersDark);
    const activeFlavor = themeState.flavor;
    const palette = themeState.palette;
    const accentDef = palette.colors[state.settings.accent];
    const accentFg = getAccentForeground(palette, state.settings.accent);
    const ratio = contrastRatio(accentDef.rgb, accentFg.rgb);

    // Sidebar status
    sidebarThemeLabel.textContent = `${palette.name} · ${accentDef.name}`;
    sidebarGlobalToggle.checked = state.settings.globalEnabled;
    sidebarGlobalState.textContent = state.settings.globalEnabled ? 'Active' : 'Paused';

    // Appearance header & global switch
    optGlobalEnabled.checked = state.settings.globalEnabled;
    appearanceStatusText.textContent = state.settings.globalEnabled
      ? `Active · ${palette.name}`
      : 'Paused Globally';

    // Flavor pills & auto-system pairing
    systemPrefNote.textContent = `System: ${state.prefersDark ? 'Dark' : 'Light'}`;
    optAutoSystem.checked = state.settings.autoSystemTheme;
    optLightFlavor.value = state.settings.lightFlavor;
    optDarkFlavor.value = state.settings.darkFlavor;
    optLightFlavor.disabled = !state.settings.autoSystemTheme;
    optDarkFlavor.disabled = !state.settings.autoSystemTheme;
    flavorPairingGrid.classList.toggle('is-dimmed', !state.settings.autoSystemTheme);

    for (const flavorId of FLAVOR_IDS) {
      const entry = flavorButtons.get(flavorId);
      if (!entry) continue;
      const isSelected = flavorId === activeFlavor;
      entry.button.classList.toggle('is-active', isSelected);
      entry.button.setAttribute('aria-pressed', String(isSelected));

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

    // Accent swatches
    optAccentName.textContent = accentDef.name;
    optAccentHex.textContent = accentDef.hex;
    optAccentContrast.textContent = `${ratio.toFixed(1)}:1`;

    for (const accentId of ACCENT_IDS) {
      const btn = accentButtons.get(accentId);
      if (!btn) continue;
      const colorDef = palette.colors[accentId];
      const fgDef = getAccentForeground(palette, accentId);
      const isActive = accentId === state.settings.accent;

      btn.style.setProperty('--swatch-color', colorDef.hex);
      btn.style.color = fgDef.hex;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
      btn.setAttribute('aria-label', `${colorDef.name} (${colorDef.hex})`);
      btn.title = `${colorDef.name} (${colorDef.hex})`;
    }

    // Display switches
    optOledCrust.checked = state.settings.oledCrust;
    oledNotePill.hidden = palette.dark;
    optCustomScrollbars.checked = state.settings.customScrollbars;
    optCustomSelection.checked = state.settings.customSelection;

    // Live Interactive Preview Card
    const oledTag = themeState.oledCrust ? ' · OLED' : '';
    previewBadge.textContent = `${palette.name} · ${accentDef.name}${oledTag}`;
    previewAccentPill.textContent = accentDef.name;
    previewSelectionSample.classList.toggle(
      'is-plain',
      !state.settings.customSelection,
    );
    previewCodeFlavor.textContent = `'${activeFlavor}'`;
    previewCodeAccent.textContent = `'${state.settings.accent}'`;
    previewCodeOled.textContent = String(themeState.oledCrust);
  }

  function renderCategoryPills(): void {
    const counts = new Map<AdapterCategory | 'all', number>();
    counts.set('all', state.adapters.length);
    for (const adapter of state.adapters) {
      counts.set(adapter.category, (counts.get(adapter.category) ?? 0) + 1);
    }

    const orderedCategories: (AdapterCategory | 'all')[] = [
      'all',
      'code',
      'social',
      'media',
      'search',
      'knowledge',
      'ai',
      'productivity',
      'other',
    ];

    const frag = document.createDocumentFragment();
    for (const cat of orderedCategories) {
      const count = counts.get(cat) ?? 0;
      if (cat !== 'all' && count === 0) continue;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cat-pill';
      btn.classList.toggle('is-active', state.adapterCategory === cat);
      btn.setAttribute('aria-pressed', String(state.adapterCategory === cat));
      btn.textContent = `${CATEGORY_LABELS[cat]} (${count})`;
      btn.addEventListener('click', () => {
        state.adapterCategory = cat;
        renderAdapters();
      });
      frag.appendChild(btn);
    }
    adapterCategoryPills.replaceChildren(frag);
  }

  function renderSourcePills(disabledSet: ReadonlySet<string>): void {
    let upstreamCount = 0;
    let customCount = 0;
    let caveatCount = 0;
    let disabledCount = 0;

    for (const adapter of state.adapters) {
      if (adapter.source === 'custom') {
        customCount += 1;
      } else {
        upstreamCount += 1;
      }
      if (adapter.caveat) caveatCount += 1;
      if (disabledSet.has(adapter.id)) disabledCount += 1;
    }

    const defs: readonly { id: SourceFilter; label: string; show: boolean }[] = [
      { id: 'all', label: 'All Sources', show: true },
      { id: 'upstream', label: `Upstream (${upstreamCount})`, show: upstreamCount > 0 },
      { id: 'custom', label: `Custom (${customCount})`, show: customCount > 0 },
      { id: 'caveat', label: `With Caveats (${caveatCount})`, show: caveatCount > 0 },
      { id: 'disabled', label: `Disabled (${disabledCount})`, show: disabledCount > 0 },
    ];

    if (state.adapterSource === 'disabled' && disabledCount === 0) {
      state.adapterSource = 'all';
    }

    const frag = document.createDocumentFragment();
    for (const item of defs) {
      if (!item.show) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cat-pill cat-pill--subtle';
      btn.classList.toggle('is-active', state.adapterSource === item.id);
      btn.setAttribute('aria-pressed', String(state.adapterSource === item.id));
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        state.adapterSource = item.id;
        renderAdapters();
      });
      frag.appendChild(btn);
    }
    adapterSourcePills.replaceChildren(frag);
  }

  function renderAdapters(): void {
    const disabledSet = new Set(state.settings.disabledAdapters);
    renderCategoryPills();
    renderSourcePills(disabledSet);

    const totalCount = state.adapters.length;
    const overlayCount = state.adapters.filter((a) => a.overlayOnly).length;
    const primaryCount = totalCount - overlayCount;
    const enabledCount = state.adapters.filter((a) => !disabledSet.has(a.id)).length;
    const disabledCount = totalCount - enabledCount;

    navAdapterCount.textContent = String(totalCount);
    adaptersEnabledText.textContent = `${enabledCount} / ${totalCount} enabled`;
    enableAllAdaptersBtn.hidden = disabledCount === 0;
    sitesCatalogSummary.textContent =
      overlayCount > 0
        ? `${primaryCount} curated sites (+ ${overlayCount} overlay)`
        : `${primaryCount} curated sites`;
    adaptiveTier1Count.textContent = `${primaryCount} curated sites`;

    const query = state.adapterQuery.trim().toLowerCase();
    const filtered = state.adapters.filter((adapter) => {
      if (
        state.adapterCategory !== 'all' &&
        adapter.category !== state.adapterCategory
      ) {
        return false;
      }

      if (state.adapterSource === 'upstream' && adapter.source === 'custom') {
        return false;
      }
      if (state.adapterSource === 'custom' && adapter.source !== 'custom') {
        return false;
      }
      if (state.adapterSource === 'caveat' && !adapter.caveat) {
        return false;
      }
      if (state.adapterSource === 'disabled' && !disabledSet.has(adapter.id)) {
        return false;
      }

      if (!query) return true;
      const haystack = state.searchIndex.get(adapter.id) ?? '';
      return haystack.includes(query);
    });

    adapterResultsMeta.textContent =
      filtered.length === totalCount
        ? `${primaryCount} sites${overlayCount > 0 ? ` + ${overlayCount} overlay` : ''}`
        : `Showing ${filtered.length} of ${totalCount}`;

    adaptersEmpty.hidden = filtered.length > 0;

    const frag = document.createDocumentFragment();
    for (const adapter of filtered) {
      const isEnabled = !disabledSet.has(adapter.id);

      const card = document.createElement('article');
      card.className = 'adapter-card';
      card.classList.toggle('is-disabled', !isEnabled);

      const head = document.createElement('div');
      head.className = 'adapter-card-head';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'adapter-title-group';

      const nameRow = document.createElement('div');
      nameRow.className = 'adapter-name-row';

      const nameEl = document.createElement('h4');
      nameEl.className = 'adapter-name';
      nameEl.textContent = adapter.name;
      nameRow.appendChild(nameEl);

      const catPill = document.createElement('span');
      catPill.className = 'ctp-pill';
      catPill.textContent = CATEGORY_LABELS[adapter.category];
      nameRow.appendChild(catPill);

      if (adapter.upstreamRef) {
        const refPill = document.createElement('span');
        refPill.className = 'ctp-pill ctp-pill--accent';
        refPill.title = `Official Catppuccin Userstyle (${adapter.upstreamRef})`;
        refPill.textContent = adapter.upstreamRef;
        nameRow.appendChild(refPill);
      } else if (adapter.source === 'custom') {
        const customPill = document.createElement('span');
        customPill.className = 'ctp-pill ctp-pill--custom';
        customPill.title = 'Built-in custom Catppuccin adapter';
        customPill.textContent = 'Custom';
        nameRow.appendChild(customPill);
      } else {
        const upstreamPill = document.createElement('span');
        upstreamPill.className = 'ctp-pill ctp-pill--upstream';
        upstreamPill.title = 'Compiled byte-for-byte from catppuccin/userstyles';
        upstreamPill.textContent = 'Upstream';
        nameRow.appendChild(upstreamPill);
      }

      if (adapter.overlayOnly) {
        const overlayPill = document.createElement('span');
        overlayPill.className = 'ctp-pill ctp-pill--overlay';
        overlayPill.title = 'Layers on top of the primary site theme';
        overlayPill.textContent = 'Overlay';
        nameRow.appendChild(overlayPill);
      }

      if (adapter.supportsLight) {
        const lattePill = document.createElement('span');
        lattePill.className = 'ctp-pill ctp-pill--latte';
        lattePill.title = 'Verified light-mode styling in Catppuccin Latte';
        lattePill.textContent = 'Latte';
        nameRow.appendChild(lattePill);
      }

      titleGroup.appendChild(nameRow);

      // Enable/disable switch
      const switchLabel = document.createElement('label');
      switchLabel.className = 'ctp-switch ctp-switch--sm';
      switchLabel.setAttribute('aria-label', `Enable ${adapter.name} adapter`);

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = isEnabled;
      checkbox.addEventListener('change', () => {
        const nextDisabled = new Set(state.settings.disabledAdapters);
        if (checkbox.checked) {
          nextDisabled.delete(adapter.id);
        } else {
          nextDisabled.add(adapter.id);
        }
        void commitPatch({ disabledAdapters: Array.from(nextDisabled) });
      });

      const track = document.createElement('span');
      track.className = 'ctp-switch-track';
      switchLabel.appendChild(checkbox);
      switchLabel.appendChild(track);

      head.appendChild(titleGroup);
      head.appendChild(switchLabel);
      card.appendChild(head);

      const desc = document.createElement('p');
      desc.className = 'adapter-desc';
      desc.textContent = adapter.description;
      card.appendChild(desc);

      if (adapter.caveat) {
        const caveatBox = document.createElement('div');
        caveatBox.className = 'adapter-caveat';
        const caveatTag = document.createElement('span');
        caveatTag.className = 'adapter-caveat-tag';
        caveatTag.textContent = 'Caveat:';
        const caveatText = document.createElement('span');
        caveatText.textContent = adapter.caveat;
        caveatBox.appendChild(caveatTag);
        caveatBox.appendChild(caveatText);
        card.appendChild(caveatBox);
      }

      const hostsWrap = document.createElement('div');
      hostsWrap.className = 'adapter-hosts';
      const visibleHosts = adapter.hosts.slice(0, MAX_VISIBLE_HOST_CHIPS);
      for (const host of visibleHosts) {
        const chip = document.createElement('span');
        chip.className = 'host-chip';
        chip.textContent = host;
        hostsWrap.appendChild(chip);
      }
      if (adapter.hosts.length > MAX_VISIBLE_HOST_CHIPS) {
        const remaining = adapter.hosts.slice(MAX_VISIBLE_HOST_CHIPS);
        const moreChip = document.createElement('span');
        moreChip.className = 'host-chip host-chip--more';
        moreChip.textContent = `+${remaining.length} more`;
        moreChip.title = remaining.join(', ');
        hostsWrap.appendChild(moreChip);
      }
      card.appendChild(hostsWrap);

      frag.appendChild(card);
    }

    adaptersGrid.replaceChildren(frag);
  }

  function openRuleEditor(existingRule?: SiteRule): void {
    ruleHostnameError.hidden = true;
    ruleHostnameError.textContent = '';

    if (existingRule) {
      state.editingRuleHost = existingRule.hostname;
      ruleEditorHeading.textContent = `Edit Rule · ${existingRule.hostname}`;
      ruleHostnameInput.value = existingRule.hostname;
      ruleHostnameInput.disabled = true;
      ruleModeSelect.value = existingRule.mode;
      ruleFlavorSelect.value = existingRule.flavor ?? '';
      ruleAccentSelect.value = existingRule.accent ?? '';
      ruleEnabledInput.checked = existingRule.enabled;
      ruleCustomCssInput.value = existingRule.customCss ?? '';
    } else {
      state.editingRuleHost = null;
      ruleEditorHeading.textContent = 'Add Per-Site Rule';
      ruleHostnameInput.value = '';
      ruleHostnameInput.disabled = false;
      ruleModeSelect.value = 'auto';
      ruleFlavorSelect.value = '';
      ruleAccentSelect.value = '';
      ruleEnabledInput.checked = true;
      ruleCustomCssInput.value = '';
    }

    ruleCssBytes.textContent = formatByteCounter(ruleCustomCssInput.value);
    ruleEditorForm.hidden = false;
    if (existingRule) {
      ruleModeSelect.focus();
    } else {
      ruleHostnameInput.focus();
    }
  }

  function closeRuleEditor(): void {
    state.editingRuleHost = null;
    ruleEditorForm.hidden = true;
    ruleHostnameError.hidden = true;
  }

  function renderSiteRules(): void {
    const rules = Object.values(state.settings.siteRules).sort((a, b) =>
      a.hostname.localeCompare(b.hostname),
    );

    rulesList.textContent = '';
    rulesEmpty.hidden = rules.length > 0;

    for (const rule of rules) {
      const item = document.createElement('div');
      item.className = 'rule-item';
      item.classList.toggle('is-disabled', !rule.enabled || rule.mode === 'off');

      const main = document.createElement('div');
      main.className = 'rule-item-main';

      const hostEl = document.createElement('span');
      hostEl.className = 'rule-item-host';
      hostEl.textContent = rule.hostname;
      main.appendChild(hostEl);

      const badges = document.createElement('div');
      badges.className = 'rule-item-badges';

      const modePill = document.createElement('span');
      modePill.className =
        rule.mode === 'curated'
          ? 'ctp-pill ctp-pill--curated'
          : rule.mode === 'adaptive'
            ? 'ctp-pill ctp-pill--adaptive'
            : rule.mode === 'off'
              ? 'ctp-pill ctp-pill--off'
              : 'ctp-pill ctp-pill--accent';
      modePill.textContent = `Mode: ${MODE_LABELS[rule.mode]}`;
      badges.appendChild(modePill);

      if (rule.flavor) {
        const flavorPill = document.createElement('span');
        flavorPill.className = 'ctp-pill';
        flavorPill.textContent = `Flavor: ${PALETTES[rule.flavor].name}`;
        badges.appendChild(flavorPill);
      }

      if (rule.accent) {
        const accentPill = document.createElement('span');
        accentPill.className = 'ctp-pill';
        accentPill.textContent = `Accent: ${PALETTES.mocha.colors[rule.accent].name}`;
        badges.appendChild(accentPill);
      }

      if (rule.customCss) {
        const bytes = new TextEncoder().encode(rule.customCss).byteLength;
        const cssPill = document.createElement('span');
        cssPill.className = 'ctp-pill mono';
        cssPill.textContent = `CSS · ${bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`}`;
        badges.appendChild(cssPill);
      }

      main.appendChild(badges);

      const actions = document.createElement('div');
      actions.className = 'rule-item-actions';

      const toggleLabel = document.createElement('label');
      toggleLabel.className = 'ctp-switch ctp-switch--sm';
      toggleLabel.setAttribute('aria-label', `Enable rule for ${rule.hostname}`);

      const toggleInput = document.createElement('input');
      toggleInput.type = 'checkbox';
      toggleInput.checked = rule.enabled;
      toggleInput.addEventListener('change', () => {
        const nextRules = { ...state.settings.siteRules };
        nextRules[rule.hostname] = {
          ...rule,
          enabled: toggleInput.checked,
          mode: toggleInput.checked && rule.mode === 'off' ? 'auto' : rule.mode,
        };
        void commitPatch({ siteRules: nextRules });
      });

      const track = document.createElement('span');
      track.className = 'ctp-switch-track';
      toggleLabel.appendChild(toggleInput);
      toggleLabel.appendChild(track);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'ctp-btn ctp-btn-secondary';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('click', () => {
        openRuleEditor(rule);
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'ctp-btn ctp-btn-danger';
      deleteBtn.textContent = 'Remove';
      deleteBtn.addEventListener('click', () => {
        const nextRules = { ...state.settings.siteRules };
        delete nextRules[rule.hostname];
        if (state.editingRuleHost === rule.hostname) {
          closeRuleEditor();
        }
        void commitPatch({ siteRules: nextRules });
        showToast(`Removed rule for ${rule.hostname}`, 'info');
      });

      actions.appendChild(toggleLabel);
      actions.appendChild(editBtn);
      actions.appendChild(deleteBtn);

      item.appendChild(main);
      item.appendChild(actions);
      rulesList.appendChild(item);
    }
  }

  function renderAdaptive(): void {
    optAdaptiveFallback.checked = state.settings.adaptiveFallback;
    optContrastBoost.checked = state.settings.adaptiveContrastBoost;
    optPreserveMedia.checked = state.settings.preserveMedia;
  }

  function renderBackup(): void {
    exportJsonPreview.value = exportSettingsJson(state.settings);
  }

  function renderAll(): void {
    renderThemeAndAppearance();
    renderAdapters();
    renderSiteRules();
    renderAdaptive();
    renderBackup();
  }

  // -------------------------------------------------------------------------
  // Event Wiring
  // -------------------------------------------------------------------------

  // Navigation tabs
  for (const btn of navButtons) {
    btn.addEventListener('click', () => {
      const view = btn.dataset.view as ViewId;
      if (VALID_VIEWS.has(view)) {
        setActiveView(view);
      }
    });
  }

  // Global toggles
  const onGlobalChange = (checked: boolean): void => {
    void commitPatch({ globalEnabled: checked });
  };
  sidebarGlobalToggle.addEventListener('change', () => {
    onGlobalChange(sidebarGlobalToggle.checked);
  });
  optGlobalEnabled.addEventListener('change', () => {
    onGlobalChange(optGlobalEnabled.checked);
  });

  // Flavors & System Auto
  for (const [flavorId, entry] of flavorButtons) {
    entry.button.addEventListener('click', () => {
      void commitPatch({ flavor: flavorId, autoSystemTheme: false });
    });
  }

  optAutoSystem.addEventListener('change', () => {
    void commitPatch({ autoSystemTheme: optAutoSystem.checked });
  });

  optLightFlavor.addEventListener('change', () => {
    void commitPatch({ lightFlavor: optLightFlavor.value as FlavorId });
  });

  optDarkFlavor.addEventListener('change', () => {
    void commitPatch({ darkFlavor: optDarkFlavor.value as FlavorId });
  });

  // Accents
  for (const [accentId, btn] of accentButtons) {
    btn.addEventListener('click', () => {
      void commitPatch({ accent: accentId });
    });
  }

  // Display switches
  optOledCrust.addEventListener('change', () => {
    void commitPatch({ oledCrust: optOledCrust.checked });
  });

  optCustomScrollbars.addEventListener('change', () => {
    void commitPatch({ customScrollbars: optCustomScrollbars.checked });
  });

  optCustomSelection.addEventListener('change', () => {
    void commitPatch({ customSelection: optCustomSelection.checked });
  });

  // Interactive Preview buttons
  previewDemoLink.addEventListener('click', (e) => {
    e.preventDefault();
    showToast('Links adapt live to your chosen Catppuccin accent.', 'info');
  });

  previewPrimaryBtn.addEventListener('click', () => {
    const flavorName =
      PALETTES[resolveUiFlavor(state.settings, state.prefersDark)].name;
    const accentName = PALETTES.mocha.colors[state.settings.accent].name;
    showToast(`Preview active: ${flavorName} · ${accentName}`, 'success');
  });

  previewSecondaryBtn.addEventListener('click', () => {
    const nextIdx = (ACCENT_IDS.indexOf(state.settings.accent) + 1) % ACCENT_IDS.length;
    const nextAccent = ACCENT_IDS[nextIdx]!;
    void commitPatch({ accent: nextAccent });
  });

  // Adapter Search, Enable All & Clear Filter
  adapterSearchInput.addEventListener('input', () => {
    state.adapterQuery = adapterSearchInput.value;
    renderAdapters();
  });

  enableAllAdaptersBtn.addEventListener('click', () => {
    if (state.settings.disabledAdapters.length === 0) return;
    if (state.adapterSource === 'disabled') {
      state.adapterSource = 'all';
    }
    void commitPatch({ disabledAdapters: [] });
    showToast('Re-enabled all curated styles.', 'success');
  });

  clearAdapterFilterBtn.addEventListener('click', () => {
    state.adapterQuery = '';
    state.adapterCategory = 'all';
    state.adapterSource = 'all';
    adapterSearchInput.value = '';
    renderAdapters();
  });

  // Per-Site Rules Editor
  addRuleBtn.addEventListener('click', () => {
    openRuleEditor();
  });

  ruleCancelBtn.addEventListener('click', () => {
    closeRuleEditor();
  });

  ruleCustomCssInput.addEventListener('input', () => {
    ruleCssBytes.textContent = formatByteCounter(ruleCustomCssInput.value);
  });

  ruleEditorForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const rawHost = state.editingRuleHost ?? ruleHostnameInput.value;
    const normalizedHost = normalizeHostname(rawHost);

    if (!normalizedHost) {
      ruleHostnameError.textContent =
        'Enter a valid domain name such as github.com or docs.example.org.';
      ruleHostnameError.hidden = false;
      ruleHostnameInput.focus();
      return;
    }

    const rawCss = ruleCustomCssInput.value;
    const cssBytes = new TextEncoder().encode(rawCss).byteLength;
    if (cssBytes > MAX_CUSTOM_CSS_BYTES) {
      ruleHostnameError.textContent = `Custom CSS exceeds the 64 KB per-site limit.`;
      ruleHostnameError.hidden = false;
      return;
    }

    const mode = ruleModeSelect.value as EngineMode;
    const flavor = (ruleFlavorSelect.value || undefined) as FlavorId | undefined;
    const accent = (ruleAccentSelect.value || undefined) as AccentId | undefined;
    const customCss = rawCss.trim() ? rawCss : undefined;

    const rule = createDefaultSiteRule(normalizedHost, {
      enabled: ruleEnabledInput.checked && mode !== 'off',
      mode,
      flavor,
      accent,
      customCss,
    });

    const nextRules: Record<string, SiteRule> = {
      ...state.settings.siteRules,
      [normalizedHost]: rule,
    };

    closeRuleEditor();
    void commitPatch({ siteRules: nextRules });
    showToast(`Saved rule for ${normalizedHost}`, 'success');
  });

  // Adaptive Engine switches
  optAdaptiveFallback.addEventListener('change', () => {
    void commitPatch({ adaptiveFallback: optAdaptiveFallback.checked });
  });

  optContrastBoost.addEventListener('change', () => {
    void commitPatch({ adaptiveContrastBoost: optContrastBoost.checked });
  });

  optPreserveMedia.addEventListener('change', () => {
    void commitPatch({ preserveMedia: optPreserveMedia.checked });
  });

  // Export JSON
  async function getLatestExportJson(): Promise<string> {
    if (inExtension) {
      const res = await requestExportSettings();
      if (res.ok) {
        return res.json;
      }
    }
    return exportSettingsJson(state.settings);
  }

  exportCopyBtn.addEventListener('click', () => {
    void (async () => {
      const json = await getLatestExportJson();
      exportJsonPreview.value = json;
      const copied = await copyToClipboard(json);
      showToast(
        copied ? 'Settings JSON copied to clipboard.' : 'Copy failed — select from the box below.',
        copied ? 'success' : 'error',
      );
    })();
  });

  exportDownloadBtn.addEventListener('click', () => {
    void (async () => {
      const json = await getLatestExportJson();
      exportJsonPreview.value = json;
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'catppuccin-web-theme-settings.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Downloaded catppuccin-web-theme-settings.json', 'success');
    })();
  });

  // Import JSON (file + paste)
  async function applyImportedJson(rawJson: string): Promise<void> {
    importFeedback.hidden = true;
    importFeedback.classList.remove('is-success', 'is-error');

    if (inExtension) {
      const res = await requestImportSettings(rawJson);
      if (!res.ok) {
        importFeedback.textContent = res.error;
        importFeedback.classList.add('is-error');
        importFeedback.hidden = false;
        showToast(res.error, 'error');
        return;
      }
      state.settings = res.settings;
    } else {
      const parsed = importSettingsJson(rawJson);
      if (!parsed.ok) {
        importFeedback.textContent = parsed.error;
        importFeedback.classList.add('is-error');
        importFeedback.hidden = false;
        showToast(parsed.error, 'error');
        return;
      }
      state.settings = parsed.settings;
    }

    renderAll();
    importFeedback.textContent = 'Settings imported and applied successfully.';
    importFeedback.classList.add('is-success');
    importFeedback.hidden = false;
    showToast('Settings imported successfully.', 'success');
  }

  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    void (async () => {
      try {
        const text = await file.text();
        importJsonInput.value = text;
        await applyImportedJson(text);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unable to read selected file.';
        showToast(message, 'error');
      } finally {
        importFileInput.value = '';
      }
    })();
  });

  importApplyBtn.addEventListener('click', () => {
    void applyImportedJson(importJsonInput.value);
  });

  // Two-Click Inline Reset Confirmation
  function disarmReset(): void {
    state.resetArmed = false;
    resetDefaultsBtn.textContent = 'Reset Defaults';
    resetDefaultsBtn.classList.remove('ctp-btn-danger-solid');
    resetDefaultsBtn.classList.add('ctp-btn-danger');
    resetCancelBtn.hidden = true;
    if (resetTimer !== undefined) {
      window.clearTimeout(resetTimer);
      resetTimer = undefined;
    }
  }

  resetDefaultsBtn.addEventListener('click', () => {
    if (!state.resetArmed) {
      state.resetArmed = true;
      resetDefaultsBtn.textContent = 'Click Again to Confirm Reset';
      resetDefaultsBtn.classList.remove('ctp-btn-danger');
      resetDefaultsBtn.classList.add('ctp-btn-danger-solid');
      resetCancelBtn.hidden = false;
      resetTimer = window.setTimeout(disarmReset, 6000);
      return;
    }

    disarmReset();
    closeRuleEditor();
    void commitPatch(createDefaultSettings(), true);
    showToast('All settings restored to Catppuccin defaults.', 'success');
  });

  resetCancelBtn.addEventListener('click', () => {
    disarmReset();
  });

  // Watch live OS color scheme
  watchSystemColorScheme((nextPrefersDark) => {
    state.prefersDark = nextPrefersDark;
    renderThemeAndAppearance();
  });

  // Initial Load
  if (inExtension) {
    const [settingsRes, adaptersRes] = await Promise.all([
      requestSettings(),
      requestAdapters(),
    ]);

    if (settingsRes.ok) {
      state.settings = settingsRes.settings;
    } else {
      state.settings = await loadSettings();
    }

    if (adaptersRes.ok && adaptersRes.adapters.length > 0) {
      state.adapters = adaptersRes.adapters;
      state.searchIndex = buildSearchIndex(state.adapters);
    }

    subscribeSettings((nextSettings) => {
      state.settings = cloneSettings(nextSettings);
      renderAll();
    });
  } else {
    const { settings, query } = applyStandaloneQueryOverrides(
      createDefaultSettings(),
    );
    state.settings = settings;
    if (query.tab && VALID_VIEWS.has(query.tab as ViewId)) {
      setActiveView(query.tab as ViewId);
    }
  }

  renderAll();
}

document.addEventListener('DOMContentLoaded', () => {
  void initOptions();
});
