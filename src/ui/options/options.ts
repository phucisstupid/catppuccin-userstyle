/**
 * Catppuccin Web Theme — Settings Controller
 *
 * Calm 4-section settings app with zero-allocation in-place DOM filtering
 * and diff-scoped rendering:
 * - Theme (flavor segmented control, system pairing, 14-accent row, display, live preview)
 * - Websites (custom per-site rules + scannable 129 built-in site themes)
 * - File Icons (Enable all / Disable all, live 10-icon preview, 7 platforms, options)
 * - Advanced (auto-theme other websites, export/import, inline reset, quiet colophon)
 */

import { ADAPTER_METADATA } from '../../adapters/metadata';
import { isExtensionContext, runtimeApi } from '../../shared/browser-api';
import {
  createDefaultSettings,
  createDefaultSiteRule,
  MAX_CUSTOM_CSS_BYTES,
} from '../../shared/defaults';
import {
  areAllFileExplorerProvidersEnabled,
  cloneFileExplorerIconsConfig,
  countEnabledFileExplorerProviders,
  disableAllFileExplorerIcons,
  enableAllFileExplorerIcons,
  FILE_EXPLORER_PROVIDER_IDS,
  FILE_EXPLORER_PROVIDERS,
  renderFileIconSvg,
  renderPackFileIconSvg,
  svgToDataUri,
} from '../../shared/file-icons';
import {
  requestAdapters,
  requestExportSettings,
  requestFileIconsPack,
  requestImportSettings,
  requestSettings,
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
  FileExplorerIconsConfig,
  FileExplorerProviderId,
  FileIconsPack,
  FlavorId,
  SiteAdapterMetadata,
  SiteRule,
} from '../../shared/types';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  detectSystemPrefersDark,
  resolveUiFlavor,
  watchSystemColorScheme,
} from '../shared/ui-theme';

type ViewId = 'theme' | 'websites' | 'icons' | 'advanced';

const TAB_ALIASES: Readonly<Record<string, ViewId>> = {
  theme: 'theme',
  appearance: 'theme',
  websites: 'websites',
  sites: 'websites',
  icons: 'icons',
  advanced: 'advanced',
  adaptive: 'advanced',
  backup: 'advanced',
};

const CATEGORY_LABELS: Readonly<Record<AdapterCategory | 'all', string>> = {
  all: 'All categories',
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
  auto: 'Automatic',
  curated: 'Built-in theme',
  adaptive: 'Auto-theme',
  off: 'Off',
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const TEXT_ENCODER = new TextEncoder();

interface IconPreviewRowSpec {
  readonly label: string;
  readonly iconId: string;
  readonly genericFallbackId?: string;
}

const LIVE_ICON_PREVIEW_SPECS: readonly IconPreviewRowSpec[] = [
  { label: 'src/', iconId: 'folder_src_open', genericFallbackId: '_folder_open' },
  { label: '.github/', iconId: 'folder_github', genericFallbackId: '_folder' },
  { label: 'index.ts', iconId: 'typescript' },
  { label: 'main.rs', iconId: 'rust' },
  { label: 'app.py', iconId: 'python' },
  { label: 'package.json', iconId: 'json' },
  { label: 'README.md', iconId: 'markdown' },
  { label: 'Dockerfile', iconId: 'docker' },
  { label: '.gitignore', iconId: 'git' },
  { label: 'ci.yml', iconId: 'yaml' },
];

const FALLBACK_PREVIEW_SVGS: Readonly<Record<string, string>> = {
  folder_src_open:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-text)" d="M1.87 8 2.56 5.26C2.67 4.81 3.07 4.5 3.53 4.5H14.47c.55 0 1 .45 1 1 0 .08-.01.16-.03.24L15.12 7M6 13.5H2a1.5 1.5 0 0 1-1.5-1.5V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v1"/><path stroke="var(--vscode-ctp-green)" d="M10.5 8.5 7.5 12l3 3.5m2-7 3 3.5-3 3.5"/></g></svg>',
  folder_github:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-text)" d="M4.5 4.5H12c.83 0 1.5.67 1.5 1.5v.5M6 13.5H2A1.5 1.5 0 0 1 .5 12V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v1"/><path stroke="var(--vscode-ctp-overlay1)" d="M10 14.9c-1.5.5-1.25-.65-2-.9m5 1.5v-1.06c0-.45-.24-.67-.5-.94 1.23-.13 2.5-.58 2.5-2.63 0-.54-.2-.97-.57-1.35.17-.46.16-.98-.04-1.43 0 0-.48-.13-1.53.58a5.4 5.4 0 0 0-2.71 0c-1.05-.71-1.53-.58-1.53-.58-.2.45-.21.97-.04 1.43-.37.38-.57.81-.57 1.35 0 2.05 1.27 2.5 2.5 2.63-.26.27-.54.58-.5.94V15.5"/></g></svg>',
  _folder_open:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-text)" stroke-linecap="round" stroke-linejoin="round" d="m1.87 8 .7-2.74a1 1 0 01.96-.76h10.94a1 1 0 01.97 1.24l-1.75 7a1 1 0 01-.97.76H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1h5a1 1 0 011 1v1"/></svg>',
  _folder:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-text)" stroke-linecap="round" stroke-linejoin="round" d="M4.5 4.5H12c.83 0 1.5.67 1.5 1.5v6c0 .83-.67 1.5-1.5 1.5H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1h5a1 1 0 011 1v1"/></svg>',
  typescript:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke="var(--vscode-ctp-blue)" stroke-linecap="round" stroke-linejoin="round"><path d="M4 1.5h8A2.5 2.5 0 0114.5 4v8a2.5 2.5 0 01-2.5 2.5H4A2.5 2.5 0 011.5 12V4A2.5 2.5 0 014 1.5"/><path d="M12.5 8.75c0-.69-.54-1.25-1.2-1.25h-.6c-.66 0-1.2.56-1.2 1.25S10.04 10 10.7 10h.6c.66 0 1.2.56 1.2 1.25s-.54 1.25-1.2 1.25h-.6c-.66 0-1.2-.56-1.2-1.25m-3-3.75v5M5 7.5h3"/></g></svg>',
  rust:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke="var(--vscode-ctp-peach)" stroke-linecap="round" stroke-linejoin="round"><path d="M15.5 9.5Q8 13.505.5 9.5l1-1-1-2 2-.5V4.5h2l.5-2 1.5 1 1.5-2 1.5 2 1.5-1 .5 2h2V6l2 .5-1 2z"/><path d="M6.5 7.5a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m5 0a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1M4 11.02c-.67.37-1.5.98-1.5 2.23s1.22 1.22 2 1.25v-2M12 11c.67.37 1.5 1 1.5 2.25s-1.22 1.22-2 1.25v-2"/></g></svg>',
  python:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-blue)" d="M8.5 5.5h-3m6 0V3c0-.8-.7-1.5-1.5-1.5H7c-.8 0-1.5.7-1.5 1.5v2.5H3c-.8 0-1.5.7-1.5 1.5v2c0 .8.7 1.5 1.48 1.5"/><path stroke="var(--vscode-ctp-yellow)" d="M10.5 10.5h-3m-3 0V13c0 .8.7 1.5 1.5 1.5h3c.8 0 1.5-.7 1.5-1.5v-2.5H13c.8 0 1.5-.7 1.5-1.5V7c0-.8-.7-1.5-1.48-1.5H11.5c0 1.5 0 2-1 2h-2"/><path stroke="var(--vscode-ctp-blue)" d="M2.98 10.5H4.5c0-1.5 0-2 1-2h2M7.5 3.5v0"/><path stroke="var(--vscode-ctp-yellow)" d="M8.5 12.5v0"/></g></svg>',
  json:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-yellow)" stroke-linecap="round" stroke-linejoin="round" d="M4.5 2.5H4c-.75 0-1.5.75-1.5 1.5v2c0 1.1-1 2-1.83 2 .83 0 1.83.9 1.83 2v2c0 .75.75 1.5 1.5 1.5h.5m7-11h.5c.75 0 1.5.75 1.5 1.5v2c0 1.1 1 2 1.83 2-.83 0-1.83.9-1.83 2v2c0 .74-.75 1.5-1.5 1.5h-.5m-6.5-3a.5.5 0 100-1 .5.5 0 000 1m3 0a.5.5 0 100-1 .5.5 0 000 1m3 0a.5.5 0 100-1 .5.5 0 000 1"/></svg>',
  markdown:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-sapphire)" stroke-linecap="round" stroke-linejoin="round" d="m9.25 8.25 2.25 2.25 2.25-2.25M3.5 11V5.5l2.04 3 1.96-3V11m4-.5V5M1.65 2.5h12.7c.59 0 1.15.49 1.15 1v9c0 .51-.56 1-1.15 1H1.65c-.59 0-1.15-.49-1.15-1V3.58c0-.5.56-1.08 1.15-1.08"/></svg>',
  docker:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-blue)" stroke-linecap="round" stroke-linejoin="round" d="M.5 8.5H11l.75-.5a5.35 5.35 0 010-3.5c1 .6 1 1.88 1.74 2 .77-.09 1.23.01 2 .52 0 0-.97 1.77-2.5 1.98-1.93 3.65-4.5 5.5-6.98 5.5C0 14.5.5 8.5.5 8.5m1 0v-2m0 0h8m-6 2v-4m0 0h4m-2-2h2m-2 6v-6m2 6v-6m2 6v-2"/></svg>',
  git:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-text)" d="M8.5 10.5a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m0-6a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m3 3a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m-4-2v4m-1-6-1-1m4 4-1-1"/><path stroke="var(--vscode-ctp-peach)" d="m9.06 1.06 5.88 5.88a1.5 1.5 0 010 2.12l-5.88 5.88a1.5 1.5 0 01-2.12 0L1.06 9.06a1.5 1.5 0 010-2.12l5.88-5.88a1.5 1.5 0 012.12 0"/></g></svg>',
  yaml:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-red)" stroke-linecap="round" stroke-linejoin="round" d="M2.5 1.5h3l3 4 3-4h3l-9 13h-3L7 8z"/></svg>',
};

interface WebsiteRowHandle {
  readonly id: string;
  readonly category: AdapterCategory;
  readonly isOverlay: boolean;
  readonly haystack: string;
  readonly row: HTMLDivElement;
  readonly checkbox: HTMLInputElement;
  visible: boolean;
  enabled: boolean;
}

interface IconPreviewItemHandle {
  readonly spec: IconPreviewRowSpec;
  readonly item: HTMLDivElement;
  readonly img: HTMLImageElement;
}

interface OptionsState {
  settings: ExtensionSettings;
  prefersDark: boolean;
  activeView: ViewId;
  adapters: readonly SiteAdapterMetadata[];
  adapterQuery: string;
  adapterCategory: AdapterCategory | 'all' | 'disabled';
  fileIconsPack: FileIconsPack | null;
  editingRuleHost: string | null;
  resetArmed: boolean;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Options page missing required element #${id}`);
  }
  return el as T;
}

function resolveView(raw: string | undefined): ViewId | null {
  if (!raw) return null;
  return TAB_ALIASES[raw.trim().toLowerCase()] ?? null;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function fileIconsEqual(
  a: FileExplorerIconsConfig,
  b: FileExplorerIconsConfig,
): boolean {
  if (a === b) return true;
  if (
    a.enabled !== b.enabled ||
    a.specificFolders !== b.specificFolders ||
    a.monochrome !== b.monochrome ||
    !stringArraysEqual(a.customDomains, b.customDomains)
  ) {
    return false;
  }
  for (const id of FILE_EXPLORER_PROVIDER_IDS) {
    if (a.providers[id] !== b.providers[id]) return false;
  }
  return true;
}

function siteRulesEqual(
  a: Readonly<Record<string, SiteRule>>,
  b: Readonly<Record<string, SiteRule>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const ra = a[key];
    const rb = b[key];
    if (
      !ra ||
      !rb ||
      ra.hostname !== rb.hostname ||
      ra.enabled !== rb.enabled ||
      ra.mode !== rb.mode ||
      ra.flavor !== rb.flavor ||
      ra.accent !== rb.accent ||
      ra.customCss !== rb.customCss
    ) {
      return false;
    }
  }
  return true;
}

function themeSettingsEqual(a: ExtensionSettings, b: ExtensionSettings): boolean {
  return (
    a.globalEnabled === b.globalEnabled &&
    a.flavor === b.flavor &&
    a.autoSystemTheme === b.autoSystemTheme &&
    a.lightFlavor === b.lightFlavor &&
    a.darkFlavor === b.darkFlavor &&
    a.accent === b.accent &&
    a.oledCrust === b.oledCrust &&
    a.customScrollbars === b.customScrollbars &&
    a.customSelection === b.customSelection
  );
}

function advancedSettingsEqual(a: ExtensionSettings, b: ExtensionSettings): boolean {
  return (
    a.adaptiveFallback === b.adaptiveFallback &&
    a.adaptiveContrastBoost === b.adaptiveContrastBoost &&
    a.preserveMedia === b.preserveMedia
  );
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

function formatByteCounter(text: string): string {
  const bytes = TEXT_ENCODER.encode(text).byteLength;
  return bytes < 1024 ? `${bytes} B / 64 KB` : `${(bytes / 1024).toFixed(1)} KB / 64 KB`;
}

function formatHostsSummary(hosts: readonly string[]): { text: string; title: string } {
  if (hosts.length <= 2) {
    const joined = hosts.join(', ');
    return { text: joined, title: joined };
  }
  return {
    text: `${hosts[0]}, ${hosts[1]} +${hosts.length - 2}`,
    title: hosts.join(', '),
  };
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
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
    activeView: 'theme',
    adapters: ADAPTER_METADATA,
    adapterQuery: '',
    adapterCategory: 'all',
    fileIconsPack: null,
    editingRuleHost: null,
    resetArmed: false,
  };

  // Navigation
  const sidebarNav = byId<HTMLElement>('sidebar-nav');
  const navButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.sidebar-nav .nav-item'),
  );
  const viewIcons = byId<HTMLElement>('view-icons');
  const viewPanels = new Map<ViewId, HTMLElement>([
    ['theme', byId<HTMLElement>('view-theme')],
    ['websites', byId<HTMLElement>('view-websites')],
    ['icons', viewIcons],
    ['advanced', byId<HTMLElement>('view-advanced')],
  ]);

  // View 1: Theme
  const optGlobalEnabled = byId<HTMLInputElement>('opt-global-enabled');
  const optFlavorAuto = byId<HTMLSpanElement>('opt-flavor-auto');
  const optFlavorGrid = byId<HTMLDivElement>('opt-flavor-grid');
  const optAutoSystem = byId<HTMLInputElement>('opt-auto-system');
  const rowLightFlavor = byId<HTMLDivElement>('row-light-flavor');
  const rowDarkFlavor = byId<HTMLDivElement>('row-dark-flavor');
  const optLightFlavor = byId<HTMLSelectElement>('opt-light-flavor');
  const optDarkFlavor = byId<HTMLSelectElement>('opt-dark-flavor');
  const optAccentName = byId<HTMLSpanElement>('opt-accent-name');
  const optAccentGrid = byId<HTMLDivElement>('opt-accent-grid');
  const optOledCrust = byId<HTMLInputElement>('opt-oled-crust');
  const oledHint = byId<HTMLSpanElement>('oled-hint');
  const optCustomScrollbars = byId<HTMLInputElement>('opt-custom-scrollbars');
  const optCustomSelection = byId<HTMLInputElement>('opt-custom-selection');

  // Theme Preview
  const previewDemoLink = byId<HTMLAnchorElement>('preview-demo-link');
  const previewSelectionSample = byId<HTMLSpanElement>('preview-selection-sample');
  const previewPrimaryBtn = byId<HTMLButtonElement>('preview-primary-btn');
  const previewSecondaryBtn = byId<HTMLButtonElement>('preview-secondary-btn');
  const previewCodeFlavor = byId<HTMLSpanElement>('preview-code-flavor');
  const previewCodeAccent = byId<HTMLSpanElement>('preview-code-accent');
  const previewCodeOled = byId<HTMLSpanElement>('preview-code-oled');

  // View 2: Websites
  const addRuleBtn = byId<HTMLButtonElement>('add-rule-btn');
  const ruleEditorForm = byId<HTMLFormElement>('rule-editor-form');
  const ruleEditorHeading = byId<HTMLSpanElement>('rule-editor-heading');
  const ruleCancelBtn = byId<HTMLButtonElement>('rule-cancel-btn');
  const ruleHostnameInput = byId<HTMLInputElement>('rule-hostname');
  const ruleHostnameError = byId<HTMLSpanElement>('rule-hostname-error');
  const ruleModeSelect = byId<HTMLSelectElement>('rule-mode');
  const ruleFlavorSelect = byId<HTMLSelectElement>('rule-flavor');
  const ruleAccentSelect = byId<HTMLSelectElement>('rule-accent');
  const ruleEnabledInput = byId<HTMLInputElement>('rule-enabled');
  const ruleCustomCssInput = byId<HTMLTextAreaElement>('rule-custom-css');
  const ruleCssBytes = byId<HTMLSpanElement>('rule-css-bytes');
  const ruleCssError = byId<HTMLSpanElement>('rule-css-error');
  const rulesList = byId<HTMLDivElement>('rules-list');
  const rulesEmpty = byId<HTMLDivElement>('rules-empty');

  const websitesCountMeta = byId<HTMLSpanElement>('websites-count-meta');
  const enableAllAdaptersBtn = byId<HTMLButtonElement>('enable-all-adapters-btn');
  const adapterSearchInput = byId<HTMLInputElement>('adapter-search');
  const adapterCategorySelect = byId<HTMLSelectElement>('adapter-category-select');
  const adaptersGrid = byId<HTMLDivElement>('adapters-grid');
  const adaptersEmpty = byId<HTMLDivElement>('adapters-empty');
  const clearAdapterFilterBtn = byId<HTMLButtonElement>('clear-adapter-filter-btn');

  // View 3: File Icons
  const enableAllIconsBtn = byId<HTMLButtonElement>('enable-all-icons-btn');
  const disableAllIconsBtn = byId<HTMLButtonElement>('disable-all-icons-btn');
  const optIconsEnabled = byId<HTMLInputElement>('opt-icons-enabled');
  const iconsPreviewGrid = byId<HTMLDivElement>('icons-preview-grid');
  const iconsProvidersGrid = byId<HTMLDivElement>('icons-providers-grid');
  const optIconsSpecificFolders = byId<HTMLInputElement>('opt-icons-specific-folders');
  const optIconsMonochrome = byId<HTMLInputElement>('opt-icons-monochrome');
  const iconsCustomDomainForm = byId<HTMLFormElement>('icons-custom-domain-form');
  const iconsCustomDomainInput = byId<HTMLInputElement>('icons-custom-domain-input');
  const iconsCustomDomainError = byId<HTMLSpanElement>('icons-custom-domain-error');
  const iconsCustomDomainsList = byId<HTMLDivElement>('icons-custom-domains-list');

  // View 4: Advanced
  const optAdaptiveFallback = byId<HTMLInputElement>('opt-adaptive-fallback');
  const optContrastBoost = byId<HTMLInputElement>('opt-contrast-boost');
  const optPreserveMedia = byId<HTMLInputElement>('opt-preserve-media');
  const exportCopyBtn = byId<HTMLButtonElement>('export-copy-btn');
  const exportDownloadBtn = byId<HTMLButtonElement>('export-download-btn');
  const importFileBtn = byId<HTMLButtonElement>('import-file-btn');
  const importFileInput = byId<HTMLInputElement>('import-file-input');
  const importTogglePasteBtn = byId<HTMLButtonElement>('import-toggle-paste-btn');
  const importPastePanel = byId<HTMLDivElement>('import-paste-panel');
  const importJsonInput = byId<HTMLTextAreaElement>('import-json-input');
  const importApplyBtn = byId<HTMLButtonElement>('import-apply-btn');
  const importFeedback = byId<HTMLSpanElement>('import-feedback');
  const resetDefaultsBtn = byId<HTMLButtonElement>('reset-defaults-btn');
  const resetCancelBtn = byId<HTMLButtonElement>('reset-cancel-btn');
  const colophonVersion = byId<HTMLSpanElement>('colophon-version');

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
    }, 3000);
  }

  if (inExtension) {
    const manifest = runtimeApi.getManifest();
    if (typeof manifest.version === 'string' && manifest.version) {
      colophonVersion.textContent = `v${manifest.version}`;
    }
  }

  // Populate Flavor & Accent Selects once
  function populateFlavorSelect(
    select: HTMLSelectElement,
    includeDefault: boolean,
  ): void {
    select.textContent = '';
    if (includeDefault) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Default';
      select.appendChild(opt);
    }
    for (const flavorId of FLAVOR_IDS) {
      const opt = document.createElement('option');
      opt.value = flavorId;
      opt.textContent = PALETTES[flavorId].name;
      select.appendChild(opt);
    }
  }

  function populateAccentSelect(select: HTMLSelectElement): void {
    select.textContent = '';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'Default';
    select.appendChild(defOpt);
    for (const accentId of ACCENT_IDS) {
      const opt = document.createElement('option');
      opt.value = accentId;
      opt.textContent = PALETTES.mocha.colors[accentId].name;
      select.appendChild(opt);
    }
  }

  populateFlavorSelect(optLightFlavor, false);
  populateFlavorSelect(optDarkFlavor, false);
  populateFlavorSelect(ruleFlavorSelect, true);
  populateAccentSelect(ruleAccentSelect);

  // Build 4-Option Flavor Segmented Control once
  const flavorButtons = new Map<
    FlavorId,
    { button: HTMLButtonElement; dot: HTMLSpanElement }
  >();
  const flavorButtonList: HTMLButtonElement[] = [];
  for (const flavorId of FLAVOR_IDS) {
    const palette = PALETTES[flavorId];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flavor-seg-btn';
    btn.setAttribute('role', 'radio');
    btn.dataset.flavor = flavorId;
    btn.setAttribute('aria-checked', 'false');
    btn.tabIndex = -1;

    const dot = document.createElement('span');
    dot.className = 'flavor-seg-dot';
    dot.style.backgroundColor = palette.colors.base.hex;
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.textContent = palette.name;

    btn.appendChild(dot);
    btn.appendChild(label);
    optFlavorGrid.appendChild(btn);
    flavorButtons.set(flavorId, { button: btn, dot });
    flavorButtonList.push(btn);
  }

  // Build 14 Accent Dots once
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
    optAccentGrid.appendChild(btn);
    accentButtons.set(accentId, btn);
    accentButtonList.push(btn);
  }

  // Build 10 Live Icon Preview Slots once (updated in place on flavor/monochrome/folder changes)
  const iconPreviewHandles: IconPreviewItemHandle[] = [];
  {
    const frag = document.createDocumentFragment();
    for (const spec of LIVE_ICON_PREVIEW_SPECS) {
      const item = document.createElement('div');
      item.className = 'icon-preview-item';
      item.title = spec.label;

      const img = document.createElement('img');
      img.className = 'icon-preview-img';
      img.width = 16;
      img.height = 16;
      img.alt = '';

      const nameEl = document.createElement('span');
      nameEl.className = 'icon-preview-name';
      nameEl.textContent = spec.label;

      item.appendChild(img);
      item.appendChild(nameEl);
      frag.appendChild(item);
      iconPreviewHandles.push({ spec, item, img });
    }
    iconsPreviewGrid.replaceChildren(frag);
  }

  // Build 7 File-Icon Platform Rows once with 1 delegated change listener
  const providerCheckboxes = new Map<FileExplorerProviderId, HTMLInputElement>();
  {
    const frag = document.createDocumentFragment();
    for (const provider of FILE_EXPLORER_PROVIDERS) {
      const row = document.createElement('div');
      row.className = 'platform-row';

      const copy = document.createElement('div');
      copy.className = 'platform-copy';

      const nameEl = document.createElement('span');
      nameEl.className = 'row-label';
      nameEl.textContent = provider.name;

      const hostsEl = document.createElement('span');
      hostsEl.className = 'platform-hosts';
      hostsEl.textContent = provider.hosts.join(', ');

      copy.appendChild(nameEl);
      copy.appendChild(hostsEl);

      const switchLabel = document.createElement('label');
      switchLabel.className = 'opt-switch';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('role', 'switch');
      checkbox.setAttribute('aria-label', `Enable file icons on ${provider.name}`);
      checkbox.dataset.provider = provider.id;
      providerCheckboxes.set(provider.id, checkbox);

      const track = document.createElement('span');
      track.className = 'opt-switch-track';
      switchLabel.appendChild(checkbox);
      switchLabel.appendChild(track);

      row.appendChild(copy);
      row.appendChild(switchLabel);
      frag.appendChild(row);
    }
    iconsProvidersGrid.replaceChildren(frag);
  }

  // Delegated listener for all 7 platform switches
  iconsProvidersGrid.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const providerId = target.dataset.provider as FileExplorerProviderId | undefined;
    if (!providerId) return;

    const nextConfig: FileExplorerIconsConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    nextConfig.providers[providerId] = target.checked;
    if (target.checked) {
      nextConfig.enabled = true;
    } else if (
      countEnabledFileExplorerProviders(nextConfig) === 0 &&
      nextConfig.customDomains.length === 0
    ) {
      nextConfig.enabled = false;
    }
    void commitPatch({ fileExplorerIcons: nextConfig });
  });

  // In-place mounted 130-website rows (mounted ONCE, 0 allocations on keystroke!)
  let mountedAdaptersRef: readonly SiteAdapterMetadata[] | null = null;
  let websiteRows: WebsiteRowHandle[] = [];
  let cachedPrimaryCount = 0;
  let lastSelectAdaptersRef: readonly SiteAdapterMetadata[] | null = null;
  let lastSelectDisabledCount = -1;
  let lastVisibleWebsiteRow: HTMLDivElement | null = null;

  function ensureWebsiteRowsMounted(): void {
    if (mountedAdaptersRef === state.adapters) {
      return;
    }
    mountedAdaptersRef = state.adapters;
    let overlayCount = 0;
    const handles: WebsiteRowHandle[] = [];
    const frag = document.createDocumentFragment();

    for (const adapter of state.adapters) {
      if (adapter.overlayOnly) overlayCount++;

      const row = document.createElement('div');
      row.className = 'website-row';

      const main = document.createElement('div');
      main.className = 'website-main';

      const headline = document.createElement('div');
      headline.className = 'website-headline';

      const nameEl = document.createElement('span');
      nameEl.className = 'website-name';
      nameEl.textContent = adapter.name;
      headline.appendChild(nameEl);

      if (adapter.hosts.length > 0) {
        const { text, title } = formatHostsSummary(adapter.hosts);
        const domainsEl = document.createElement('span');
        domainsEl.className = 'website-domains';
        domainsEl.textContent = text;
        domainsEl.title = title;
        headline.appendChild(domainsEl);
      }

      main.appendChild(headline);

      if (adapter.caveat) {
        const caveatEl = document.createElement('span');
        caveatEl.className = 'website-caveat';
        caveatEl.textContent = adapter.caveat;
        main.appendChild(caveatEl);
      }

      const switchLabel = document.createElement('label');
      switchLabel.className = 'opt-switch';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('role', 'switch');
      checkbox.setAttribute('aria-label', `Enable theme for ${adapter.name}`);
      checkbox.checked = true;
      checkbox.dataset.adapterId = adapter.id;

      const track = document.createElement('span');
      track.className = 'opt-switch-track';
      switchLabel.appendChild(checkbox);
      switchLabel.appendChild(track);

      row.appendChild(main);
      row.appendChild(switchLabel);
      frag.appendChild(row);

      handles.push({
        id: adapter.id,
        category: adapter.category,
        isOverlay: Boolean(adapter.overlayOnly),
        haystack: [adapter.name, adapter.id, adapter.category, adapter.caveat ?? '', ...adapter.hosts]
          .join(' ')
          .toLowerCase(),
        row,
        checkbox,
        visible: true,
        enabled: true,
      });
    }

    cachedPrimaryCount = state.adapters.length - overlayCount;
    websiteRows = handles;
    lastVisibleWebsiteRow = null;
    adapterSearchInput.placeholder = `Filter ${cachedPrimaryCount} websites…`;
    adaptersGrid.replaceChildren(frag);
  }

  // Single delegated listener for all 130 website switches
  adaptersGrid.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const adapterId = target.dataset.adapterId;
    if (!adapterId) return;

    const nextDisabled = new Set(state.settings.disabledAdapters);
    if (target.checked) {
      nextDisabled.delete(adapterId);
    } else {
      nextDisabled.add(adapterId);
    }
    void commitPatch({ disabledAdapters: Array.from(nextDisabled) });
  });

  // Diff-scoped render state tracking (prevents 3x redundant renderAll() on each click)
  let lastRenderedSettings: ExtensionSettings | null = null;
  let lastRenderedPrefersDark = state.prefersDark;
  let lastIconPreviewKey = '';
  let lastCustomDomainsKey = '';

  function syncSettingsAndRender(nextSettings: ExtensionSettings): void {
    const prev = lastRenderedSettings;
    const prevDark = lastRenderedPrefersDark;
    state.settings = nextSettings;

    if (
      prev !== null &&
      prevDark === state.prefersDark &&
      themeSettingsEqual(prev, nextSettings) &&
      stringArraysEqual(prev.disabledAdapters, nextSettings.disabledAdapters) &&
      siteRulesEqual(prev.siteRules, nextSettings.siteRules) &&
      fileIconsEqual(prev.fileExplorerIcons, nextSettings.fileExplorerIcons) &&
      advancedSettingsEqual(prev, nextSettings)
    ) {
      return;
    }

    const themeChanged =
      prev === null ||
      prevDark !== state.prefersDark ||
      !themeSettingsEqual(prev, nextSettings);
    const rulesChanged = prev === null || !siteRulesEqual(prev.siteRules, nextSettings.siteRules);
    const websitesChanged =
      prev === null || !stringArraysEqual(prev.disabledAdapters, nextSettings.disabledAdapters);
    const resolvedFlavorChanged =
      prev === null ||
      resolveUiFlavor(prev, prevDark) !== resolveUiFlavor(nextSettings, state.prefersDark);
    const iconsChanged =
      prev === null ||
      resolvedFlavorChanged ||
      !fileIconsEqual(prev.fileExplorerIcons, nextSettings.fileExplorerIcons);
    const advancedChanged =
      prev === null || !advancedSettingsEqual(prev, nextSettings);

    lastRenderedSettings = cloneSettings(nextSettings);
    lastRenderedPrefersDark = state.prefersDark;

    if (themeChanged) renderTheme();
    if (rulesChanged) renderSiteRules();
    if (websitesChanged) renderWebsites();
    if (iconsChanged) renderFileExplorerIcons();
    if (advancedChanged) renderAdvanced();
  }

  async function commitPatch(
    patch: Partial<ExtensionSettings>,
    replace = false,
  ): Promise<void> {
    const prevSettings = cloneSettings(state.settings);
    let optimistic: ExtensionSettings;
    if (replace) {
      const defaults = createDefaultSettings();
      optimistic = {
        ...defaults,
        ...patch,
        disabledAdapters: patch.disabledAdapters ?? [],
        siteRules: patch.siteRules ?? {},
        fileExplorerIcons: patch.fileExplorerIcons
          ? cloneFileExplorerIconsConfig(patch.fileExplorerIcons)
          : defaults.fileExplorerIcons,
      };
    } else {
      optimistic = {
        ...state.settings,
        ...patch,
        disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
        siteRules: patch.siteRules ?? state.settings.siteRules,
        fileExplorerIcons: patch.fileExplorerIcons
          ? cloneFileExplorerIconsConfig(patch.fileExplorerIcons)
          : state.settings.fileExplorerIcons,
      };
    }

    syncSettingsAndRender(optimistic);

    if (!inExtension) {
      return;
    }

    const res = await requestUpdateSettings(patch, replace);
    if (res.ok) {
      syncSettingsAndRender(res.settings);
    } else {
      syncSettingsAndRender(prevSettings);
      showToast(res.error || 'Could not save settings.', 'error');
    }
  }

  function setActiveView(view: ViewId, syncHash = false): void {
    state.activeView = view;
    for (const btn of navButtons) {
      const isSelected = btn.dataset.tab === view;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }
    for (const [id, panel] of viewPanels) {
      panel.hidden = id !== view;
    }
    if (syncHash) {
      try {
        if (window.location.protocol !== 'file:') {
          const nextUrl = `${window.location.pathname}${window.location.search}#${view}`;
          window.history.replaceState(null, '', nextUrl);
        }
      } catch {
        // Ignore restricted history APIs in embedded preview frames.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Renderers
  // -------------------------------------------------------------------------

  function renderTheme(): void {
    const themeState = applySettingsTheme(state.settings, state.prefersDark);
    const activeFlavor = themeState.flavor;
    const palette = themeState.palette;
    const accentDef = palette.colors[state.settings.accent];

    optGlobalEnabled.checked = state.settings.globalEnabled;
    optAutoSystem.checked = state.settings.autoSystemTheme;
    optFlavorAuto.hidden = !state.settings.autoSystemTheme;
    rowLightFlavor.hidden = !state.settings.autoSystemTheme;
    rowDarkFlavor.hidden = !state.settings.autoSystemTheme;
    optLightFlavor.value = state.settings.lightFlavor;
    optDarkFlavor.value = state.settings.darkFlavor;

    for (const flavorId of FLAVOR_IDS) {
      const entry = flavorButtons.get(flavorId);
      if (!entry) continue;
      const isActive = flavorId === activeFlavor;
      entry.button.classList.toggle('is-active', isActive);
      entry.button.setAttribute('aria-checked', String(isActive));
      entry.button.tabIndex = isActive ? 0 : -1;
      entry.button.title = state.settings.autoSystemTheme
        ? `${PALETTES[flavorId].name} (click to switch off system matching)`
        : PALETTES[flavorId].name;
    }

    optAccentName.textContent = accentDef.name;
    for (const accentId of ACCENT_IDS) {
      const btn = accentButtons.get(accentId);
      if (!btn) continue;
      const colorDef = palette.colors[accentId];
      const fgDef = getAccentForeground(palette, accentId);
      const isActive = accentId === state.settings.accent;

      btn.style.setProperty('--swatch-color', colorDef.hex);
      btn.style.color = fgDef.hex;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
      btn.tabIndex = isActive ? 0 : -1;
      btn.setAttribute('aria-label', colorDef.name);
      btn.title = colorDef.name;
    }

    optOledCrust.checked = state.settings.oledCrust;
    oledHint.hidden = palette.dark;
    optCustomScrollbars.checked = state.settings.customScrollbars;
    optCustomSelection.checked = state.settings.customSelection;

    previewSelectionSample.classList.toggle(
      'is-plain',
      !state.settings.customSelection,
    );
    previewCodeFlavor.textContent = `'${activeFlavor}'`;
    previewCodeAccent.textContent = `'${state.settings.accent}'`;
    previewCodeOled.textContent = String(themeState.oledCrust);
  }

  function renderCategorySelect(disabledCount: number): void {
    if (state.adapterCategory === 'disabled' && disabledCount === 0) {
      state.adapterCategory = 'all';
    }

    if (
      lastSelectAdaptersRef === state.adapters &&
      lastSelectDisabledCount === disabledCount
    ) {
      if (adapterCategorySelect.value !== state.adapterCategory) {
        adapterCategorySelect.value = state.adapterCategory;
      }
      return;
    }

    lastSelectAdaptersRef = state.adapters;
    lastSelectDisabledCount = disabledCount;

    const counts = new Map<AdapterCategory | 'all', number>();
    counts.set('all', state.adapters.length);
    for (const adapter of state.adapters) {
      counts.set(adapter.category, (counts.get(adapter.category) ?? 0) + 1);
    }

    const ordered: (AdapterCategory | 'all')[] = [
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
    for (const cat of ordered) {
      const count = counts.get(cat) ?? 0;
      if (cat !== 'all' && count === 0) continue;
      const opt = document.createElement('option');
      opt.value = cat;
      opt.textContent =
        cat === 'all'
          ? CATEGORY_LABELS.all
          : `${CATEGORY_LABELS[cat]} (${count})`;
      frag.appendChild(opt);
    }
    if (disabledCount > 0) {
      const opt = document.createElement('option');
      opt.value = 'disabled';
      opt.textContent = `Disabled (${disabledCount})`;
      frag.appendChild(opt);
    }

    adapterCategorySelect.replaceChildren(frag);
    adapterCategorySelect.value = state.adapterCategory;
  }

  function renderWebsites(): void {
    ensureWebsiteRowsMounted();

    const disabledSet = new Set(state.settings.disabledAdapters);
    const totalCount = websiteRows.length;
    let disabledCount = 0;
    let disabledPrimaryCount = 0;
    for (let i = 0; i < totalCount; i++) {
      const handle = websiteRows[i]!;
      if (disabledSet.has(handle.id)) {
        disabledCount++;
        if (!handle.isOverlay) disabledPrimaryCount++;
      }
    }

    renderCategorySelect(disabledCount);

    websitesCountMeta.textContent =
      disabledPrimaryCount > 0
        ? `${cachedPrimaryCount - disabledPrimaryCount} of ${cachedPrimaryCount} enabled`
        : disabledCount > 0
          ? `${cachedPrimaryCount} sites · ${disabledCount} overlay off`
          : `${cachedPrimaryCount} sites`;
    enableAllAdaptersBtn.hidden = disabledCount === 0;

    const query = state.adapterQuery.trim().toLowerCase();
    const category = state.adapterCategory;
    let visibleCount = 0;
    let nextLastVisible: HTMLDivElement | null = null;

    // Zero-allocation in-place visibility & state sync
    for (let i = 0; i < totalCount; i++) {
      const handle = websiteRows[i]!;
      const isEnabled = !disabledSet.has(handle.id);

      let isVisible = true;
      if (category === 'disabled') {
        isVisible = !isEnabled;
      } else if (category !== 'all' && handle.category !== category) {
        isVisible = false;
      }
      if (isVisible && query && !handle.haystack.includes(query)) {
        isVisible = false;
      }

      if (handle.visible !== isVisible) {
        handle.visible = isVisible;
        handle.row.hidden = !isVisible;
      }
      if (handle.enabled !== isEnabled) {
        handle.enabled = isEnabled;
        handle.row.classList.toggle('is-disabled', !isEnabled);
        handle.checkbox.checked = isEnabled;
      }

      if (isVisible) {
        visibleCount++;
        nextLastVisible = handle.row;
      }
    }

    if (lastVisibleWebsiteRow !== nextLastVisible) {
      lastVisibleWebsiteRow?.classList.remove('is-last-visible');
      nextLastVisible?.classList.add('is-last-visible');
      lastVisibleWebsiteRow = nextLastVisible;
    }

    adaptersEmpty.hidden = visibleCount > 0;
  }

  let lastRuleMode: EngineMode = 'auto';

  function clearRuleHostnameError(): void {
    ruleHostnameError.hidden = true;
    ruleHostnameError.textContent = '';
    ruleHostnameInput.removeAttribute('aria-invalid');
    ruleHostnameInput.removeAttribute('aria-describedby');
  }

  function showRuleHostnameError(message: string): void {
    ruleHostnameError.textContent = message;
    ruleHostnameError.hidden = false;
    ruleHostnameInput.setAttribute('aria-invalid', 'true');
    ruleHostnameInput.setAttribute('aria-describedby', 'rule-hostname-error');
  }

  function clearRuleCssError(): void {
    ruleCssError.hidden = true;
    ruleCssError.textContent = '';
    ruleCustomCssInput.removeAttribute('aria-invalid');
    ruleCustomCssInput.removeAttribute('aria-describedby');
  }

  function showRuleCssError(message: string): void {
    ruleCssError.textContent = message;
    ruleCssError.hidden = false;
    ruleCustomCssInput.setAttribute('aria-invalid', 'true');
    ruleCustomCssInput.setAttribute('aria-describedby', 'rule-css-error');
  }

  function clearCustomDomainError(): void {
    iconsCustomDomainError.hidden = true;
    iconsCustomDomainError.textContent = '';
    iconsCustomDomainInput.removeAttribute('aria-invalid');
    iconsCustomDomainInput.removeAttribute('aria-describedby');
  }

  function showCustomDomainError(message: string): void {
    iconsCustomDomainError.textContent = message;
    iconsCustomDomainError.hidden = false;
    iconsCustomDomainInput.setAttribute('aria-invalid', 'true');
    iconsCustomDomainInput.setAttribute('aria-describedby', 'icons-custom-domain-error');
  }

  function clearImportFeedback(): void {
    importFeedback.hidden = true;
    importFeedback.textContent = '';
    importFeedback.classList.remove('is-success', 'is-error');
  }

  function openRuleEditor(existingRule?: SiteRule): void {
    clearRuleHostnameError();
    clearRuleCssError();

    if (existingRule) {
      state.editingRuleHost = existingRule.hostname;
      ruleEditorHeading.textContent = `Edit ${existingRule.hostname}`;
      ruleHostnameInput.value = existingRule.hostname;
      ruleHostnameInput.disabled = true;
      ruleModeSelect.value = existingRule.mode;
      lastRuleMode = existingRule.mode;
      ruleFlavorSelect.value = existingRule.flavor ?? '';
      ruleAccentSelect.value = existingRule.accent ?? '';
      ruleEnabledInput.checked = existingRule.enabled && existingRule.mode !== 'off';
      ruleCustomCssInput.value = existingRule.customCss ?? '';
    } else {
      state.editingRuleHost = null;
      ruleEditorHeading.textContent = 'Add website rule';
      ruleHostnameInput.value = '';
      ruleHostnameInput.disabled = false;
      ruleModeSelect.value = 'auto';
      lastRuleMode = 'auto';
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

  function closeRuleEditor(restoreFocus = false): void {
    state.editingRuleHost = null;
    ruleEditorForm.hidden = true;
    clearRuleHostnameError();
    clearRuleCssError();
    if (restoreFocus) {
      addRuleBtn.focus();
    }
  }

  function renderSiteRules(): void {
    const rules = Object.values(state.settings.siteRules).sort((a, b) =>
      a.hostname.localeCompare(b.hostname),
    );

    rulesEmpty.hidden = rules.length > 0;
    const frag = document.createDocumentFragment();

    for (const rule of rules) {
      const isRuleDisabled = !rule.enabled || rule.mode === 'off';
      const row = document.createElement('div');
      row.className = isRuleDisabled ? 'setting-row is-disabled' : 'setting-row';

      const copy = document.createElement('div');
      copy.className = 'row-copy';

      const hostEl = document.createElement('span');
      hostEl.className = 'row-label mono';
      hostEl.textContent = rule.hostname;
      copy.appendChild(hostEl);

      const summaryParts: string[] = [MODE_LABELS[rule.mode]];
      if (!rule.enabled && rule.mode !== 'off') summaryParts.push('Disabled');
      if (rule.flavor) summaryParts.push(PALETTES[rule.flavor].name);
      if (rule.accent) summaryParts.push(PALETTES.mocha.colors[rule.accent].name);
      if (rule.customCss) summaryParts.push('Custom CSS');

      const summaryEl = document.createElement('span');
      summaryEl.className = 'rule-row-summary';
      summaryEl.textContent = summaryParts.join(' · ');
      copy.appendChild(summaryEl);

      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'link-btn link-btn--muted';
      editBtn.textContent = 'Edit';
      editBtn.setAttribute('aria-label', `Edit rule for ${rule.hostname}`);
      editBtn.addEventListener('click', () => openRuleEditor(rule));

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'link-btn link-btn--danger';
      deleteBtn.textContent = 'Remove';
      deleteBtn.setAttribute('aria-label', `Remove rule for ${rule.hostname}`);
      deleteBtn.addEventListener('click', () => {
        const nextRules = { ...state.settings.siteRules };
        delete nextRules[rule.hostname];
        if (state.editingRuleHost === rule.hostname) {
          closeRuleEditor();
        }
        void commitPatch({ siteRules: nextRules });
        showToast(`Removed rule for ${rule.hostname}`, 'info');
      });

      const switchLabel = document.createElement('label');
      switchLabel.className = 'opt-switch';

      const toggleInput = document.createElement('input');
      toggleInput.type = 'checkbox';
      toggleInput.setAttribute('role', 'switch');
      toggleInput.setAttribute('aria-label', `Enable rule for ${rule.hostname}`);
      toggleInput.checked = rule.enabled && rule.mode !== 'off';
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
      track.className = 'opt-switch-track';
      switchLabel.appendChild(toggleInput);
      switchLabel.appendChild(track);

      actions.appendChild(editBtn);
      actions.appendChild(deleteBtn);
      actions.appendChild(switchLabel);

      row.appendChild(copy);
      row.appendChild(actions);
      frag.appendChild(row);
    }

    rulesList.replaceChildren(frag);
  }

  function renderFileExplorerIcons(): void {
    const cfg = state.settings.fileExplorerIcons;
    const enabledProviders = countEnabledFileExplorerProviders(cfg);
    const allEnabled = areAllFileExplorerProvidersEnabled(cfg);
    const activeFlavor = resolveUiFlavor(state.settings, state.prefersDark);

    optIconsEnabled.checked = cfg.enabled;
    viewIcons.classList.toggle('is-icons-disabled', !cfg.enabled);
    enableAllIconsBtn.disabled = allEnabled;
    disableAllIconsBtn.disabled = !cfg.enabled && enabledProviders === 0;
    optIconsSpecificFolders.checked = cfg.specificFolders;
    optIconsMonochrome.checked = cfg.monochrome;

    // Update 10 preview SVGs in place only when flavor/monochrome/specificFolders/pack changed
    const previewKey = `${activeFlavor}|${cfg.monochrome ? 1 : 0}|${cfg.specificFolders ? 1 : 0}|${state.fileIconsPack ? 1 : 0}`;
    if (previewKey !== lastIconPreviewKey) {
      lastIconPreviewKey = previewKey;
      for (const handle of iconPreviewHandles) {
        const targetKey =
          !cfg.specificFolders && handle.spec.genericFallbackId
            ? handle.spec.genericFallbackId
            : handle.spec.iconId;
        const coloredSvg = state.fileIconsPack
          ? renderPackFileIconSvg(
              state.fileIconsPack,
              targetKey,
              activeFlavor,
              cfg.monochrome,
            ) ||
            renderFileIconSvg(
              FALLBACK_PREVIEW_SVGS[targetKey] ??
                FALLBACK_PREVIEW_SVGS[handle.spec.iconId] ??
                '',
              activeFlavor,
              cfg.monochrome,
            )
          : renderFileIconSvg(
              FALLBACK_PREVIEW_SVGS[targetKey] ??
                FALLBACK_PREVIEW_SVGS[handle.spec.iconId] ??
                '',
              activeFlavor,
              cfg.monochrome,
            );
        handle.item.dataset.iconKey = targetKey;
        if (coloredSvg) {
          handle.img.src = svgToDataUri(coloredSvg);
        }
      }
    }

    // Update 7 platform switches in place (0 DOM churn)
    for (const providerId of FILE_EXPLORER_PROVIDER_IDS) {
      const checkbox = providerCheckboxes.get(providerId);
      if (checkbox) {
        const nextChecked = Boolean(cfg.providers[providerId]);
        if (checkbox.checked !== nextChecked) {
          checkbox.checked = nextChecked;
        }
      }
    }

    // Rebuild self-hosted domain chips only when list actually changed
    const domainsKey = cfg.customDomains.join('\0');
    if (domainsKey !== lastCustomDomainsKey) {
      lastCustomDomainsKey = domainsKey;
      const domainsFrag = document.createDocumentFragment();
      for (const domain of cfg.customDomains) {
        const chip = document.createElement('span');
        chip.className = 'domain-chip';

        const label = document.createElement('span');
        label.textContent = domain;

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'domain-chip-remove';
        removeBtn.setAttribute('aria-label', `Remove ${domain}`);
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', () => {
          const nextConfig = cloneFileExplorerIconsConfig(
            state.settings.fileExplorerIcons,
          );
          nextConfig.customDomains = nextConfig.customDomains.filter(
            (d) => d !== domain,
          );
          if (
            countEnabledFileExplorerProviders(nextConfig) === 0 &&
            nextConfig.customDomains.length === 0
          ) {
            nextConfig.enabled = false;
          }
          void commitPatch({ fileExplorerIcons: nextConfig });
          showToast(`Removed ${domain}`, 'info');
        });

        chip.appendChild(label);
        chip.appendChild(removeBtn);
        domainsFrag.appendChild(chip);
      }
      iconsCustomDomainsList.replaceChildren(domainsFrag);
    }
  }

  function renderAdvanced(): void {
    optAdaptiveFallback.checked = state.settings.adaptiveFallback;
    optContrastBoost.checked = state.settings.adaptiveContrastBoost;
    optPreserveMedia.checked = state.settings.preserveMedia;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  for (const btn of navButtons) {
    btn.addEventListener('click', () => {
      const target = resolveView(btn.dataset.tab);
      if (target) setActiveView(target, true);
    });
  }

  sidebarNav.addEventListener('keydown', (e) => {
    const idx = navButtons.indexOf(e.target as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % navButtons.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + navButtons.length) % navButtons.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = navButtons.length - 1;
    }
    if (nextIdx === -1) return;
    e.preventDefault();
    const targetBtn = navButtons[nextIdx]!;
    const targetView = resolveView(targetBtn.dataset.tab);
    if (targetView) {
      setActiveView(targetView, true);
      targetBtn.focus();
    }
  });

  optGlobalEnabled.addEventListener('change', () => {
    void commitPatch({ globalEnabled: optGlobalEnabled.checked });
  });

  for (const [flavorId, entry] of flavorButtons) {
    entry.button.addEventListener('click', () => {
      void commitPatch({ flavor: flavorId, autoSystemTheme: false });
    });
  }

  optFlavorGrid.addEventListener('keydown', (e) => {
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
    void commitPatch({ flavor: flavorId, autoSystemTheme: false });
  });

  optAutoSystem.addEventListener('change', () => {
    void commitPatch({ autoSystemTheme: optAutoSystem.checked });
  });

  optLightFlavor.addEventListener('change', () => {
    void commitPatch({ lightFlavor: optLightFlavor.value as FlavorId });
  });

  optDarkFlavor.addEventListener('change', () => {
    void commitPatch({ darkFlavor: optDarkFlavor.value as FlavorId });
  });

  for (const [accentId, btn] of accentButtons) {
    btn.addEventListener('click', () => {
      void commitPatch({ accent: accentId });
    });
  }

  optAccentGrid.addEventListener('keydown', (e) => {
    const idx = accentButtonList.indexOf(e.target as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % accentButtonList.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + accentButtonList.length) % accentButtonList.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = accentButtonList.length - 1;
    }
    if (nextIdx === -1) return;
    e.preventDefault();
    const target = accentButtonList[nextIdx]!;
    const accentId = target.dataset.accent as AccentId;
    target.focus();
    void commitPatch({ accent: accentId });
  });

  optOledCrust.addEventListener('change', () => {
    void commitPatch({ oledCrust: optOledCrust.checked });
  });

  optCustomScrollbars.addEventListener('change', () => {
    void commitPatch({ customScrollbars: optCustomScrollbars.checked });
  });

  optCustomSelection.addEventListener('change', () => {
    void commitPatch({ customSelection: optCustomSelection.checked });
  });

  previewDemoLink.addEventListener('click', (e) => {
    e.preventDefault();
  });

  previewPrimaryBtn.addEventListener('click', () => {
    const flavorName =
      PALETTES[resolveUiFlavor(state.settings, state.prefersDark)].name;
    const accentName = PALETTES.mocha.colors[state.settings.accent].name;
    showToast(`${flavorName} · ${accentName}`, 'info');
  });

  previewSecondaryBtn.addEventListener('click', () => {
    const nextIdx = (ACCENT_IDS.indexOf(state.settings.accent) + 1) % ACCENT_IDS.length;
    void commitPatch({ accent: ACCENT_IDS[nextIdx]! });
  });

  // Websites events (in-place filter — 0 DOM allocations!)
  adapterSearchInput.addEventListener('input', () => {
    state.adapterQuery = adapterSearchInput.value;
    renderWebsites();
  });

  adapterCategorySelect.addEventListener('change', () => {
    state.adapterCategory = adapterCategorySelect.value as
      | AdapterCategory
      | 'all'
      | 'disabled';
    renderWebsites();
  });

  enableAllAdaptersBtn.addEventListener('click', () => {
    if (state.settings.disabledAdapters.length === 0) return;
    if (state.adapterCategory === 'disabled') {
      state.adapterCategory = 'all';
    }
    void commitPatch({ disabledAdapters: [] });
    showToast('Enabled all built-in site themes.', 'success');
  });

  clearAdapterFilterBtn.addEventListener('click', () => {
    state.adapterQuery = '';
    state.adapterCategory = 'all';
    adapterSearchInput.value = '';
    renderWebsites();
    adapterSearchInput.focus();
  });

  // Rules editor events
  addRuleBtn.addEventListener('click', () => {
    if (!ruleEditorForm.hidden && state.editingRuleHost === null) {
      closeRuleEditor();
    } else {
      openRuleEditor();
    }
  });

  ruleCancelBtn.addEventListener('click', () => {
    closeRuleEditor(true);
  });

  ruleHostnameInput.addEventListener('input', () => {
    if (!ruleHostnameError.hidden) {
      clearRuleHostnameError();
    }
  });

  ruleModeSelect.addEventListener('change', () => {
    const nextMode = ruleModeSelect.value as EngineMode;
    if (nextMode === 'off') {
      ruleEnabledInput.checked = false;
    } else if (lastRuleMode === 'off') {
      ruleEnabledInput.checked = true;
    }
    lastRuleMode = nextMode;
  });

  ruleEnabledInput.addEventListener('change', () => {
    if (ruleEnabledInput.checked && ruleModeSelect.value === 'off') {
      ruleModeSelect.value = 'auto';
      lastRuleMode = 'auto';
    }
  });

  ruleCustomCssInput.addEventListener('input', () => {
    ruleCssBytes.textContent = formatByteCounter(ruleCustomCssInput.value);
    if (!ruleCssError.hidden) {
      clearRuleCssError();
    }
  });

  ruleEditorForm.addEventListener('submit', (e) => {
    e.preventDefault();
    clearRuleHostnameError();
    clearRuleCssError();

    const rawHost = state.editingRuleHost ?? ruleHostnameInput.value;
    const normalizedHost = normalizeHostname(rawHost);

    if (!normalizedHost) {
      showRuleHostnameError('Enter a valid domain such as github.com.');
      ruleHostnameInput.focus();
      return;
    }

    const rawCss = ruleCustomCssInput.value;
    const cssBytes = TEXT_ENCODER.encode(rawCss).byteLength;
    if (cssBytes > MAX_CUSTOM_CSS_BYTES) {
      showRuleCssError('Custom CSS exceeds the 64 KB limit.');
      ruleCustomCssInput.focus();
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

  // File Icons events
  enableAllIconsBtn.addEventListener('click', () => {
    const nextConfig = enableAllFileExplorerIcons(state.settings.fileExplorerIcons);
    void commitPatch({ fileExplorerIcons: nextConfig });
    const count = state.fileIconsPack?.iconCount ?? 656;
    showToast(
      `Enabled all ${count} file icons across ${FILE_EXPLORER_PROVIDER_IDS.length} platforms.`,
      'success',
    );
  });

  disableAllIconsBtn.addEventListener('click', () => {
    const nextConfig = disableAllFileExplorerIcons(state.settings.fileExplorerIcons);
    void commitPatch({ fileExplorerIcons: nextConfig });
    showToast('Disabled file explorer icons.', 'info');
  });

  optIconsEnabled.addEventListener('change', () => {
    const current = state.settings.fileExplorerIcons;
    if (optIconsEnabled.checked) {
      const hasAnyTarget =
        countEnabledFileExplorerProviders(current) > 0 ||
        current.customDomains.length > 0;
      const nextConfig = hasAnyTarget
        ? { ...cloneFileExplorerIconsConfig(current), enabled: true }
        : enableAllFileExplorerIcons(current);
      void commitPatch({ fileExplorerIcons: nextConfig });
    } else {
      const nextConfig = cloneFileExplorerIconsConfig(current);
      nextConfig.enabled = false;
      void commitPatch({ fileExplorerIcons: nextConfig });
    }
  });

  optIconsSpecificFolders.addEventListener('change', () => {
    const nextConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    nextConfig.specificFolders = optIconsSpecificFolders.checked;
    void commitPatch({ fileExplorerIcons: nextConfig });
  });

  optIconsMonochrome.addEventListener('change', () => {
    const nextConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    nextConfig.monochrome = optIconsMonochrome.checked;
    void commitPatch({ fileExplorerIcons: nextConfig });
  });

  iconsCustomDomainInput.addEventListener('input', () => {
    if (!iconsCustomDomainError.hidden) {
      clearCustomDomainError();
    }
  });

  iconsCustomDomainForm.addEventListener('submit', (e) => {
    e.preventDefault();
    clearCustomDomainError();
    const normalized = normalizeHostname(iconsCustomDomainInput.value);
    if (!normalized) {
      showCustomDomainError('Enter a valid hostname such as git.company.com.');
      iconsCustomDomainInput.focus();
      return;
    }

    const nextConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    if (nextConfig.customDomains.includes(normalized)) {
      showCustomDomainError(`${normalized} is already added.`);
      iconsCustomDomainInput.focus();
      return;
    }

    nextConfig.customDomains.push(normalized);
    nextConfig.enabled = true;
    iconsCustomDomainInput.value = '';
    void commitPatch({ fileExplorerIcons: nextConfig });
    showToast(`Added ${normalized}`, 'success');
  });

  // Advanced events
  optAdaptiveFallback.addEventListener('change', () => {
    void commitPatch({ adaptiveFallback: optAdaptiveFallback.checked });
  });

  optContrastBoost.addEventListener('change', () => {
    void commitPatch({ adaptiveContrastBoost: optContrastBoost.checked });
  });

  optPreserveMedia.addEventListener('change', () => {
    void commitPatch({ preserveMedia: optPreserveMedia.checked });
  });

  async function getLatestExportJson(): Promise<string> {
    if (inExtension) {
      const res = await requestExportSettings();
      if (res.ok) return res.json;
    }
    return exportSettingsJson(state.settings);
  }

  exportCopyBtn.addEventListener('click', () => {
    void (async () => {
      const json = await getLatestExportJson();
      const copied = await copyToClipboard(json);
      showToast(
        copied ? 'Settings JSON copied.' : 'Unable to copy to clipboard.',
        copied ? 'success' : 'error',
      );
    })();
  });

  exportDownloadBtn.addEventListener('click', () => {
    void (async () => {
      const json = await getLatestExportJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'catppuccin-settings.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Downloaded catppuccin-settings.json', 'success');
    })();
  });

  importFileBtn.addEventListener('click', () => {
    importFileInput.click();
  });

  importTogglePasteBtn.addEventListener('click', () => {
    const nextHidden = !importPastePanel.hidden;
    importPastePanel.hidden = nextHidden;
    importTogglePasteBtn.setAttribute('aria-expanded', String(!nextHidden));
    if (nextHidden) {
      clearImportFeedback();
    } else {
      importJsonInput.focus();
    }
  });

  importJsonInput.addEventListener('input', () => {
    if (!importFeedback.hidden) {
      clearImportFeedback();
    }
  });

  async function applyImportedJson(
    rawJson: string,
    source: 'paste' | 'file',
  ): Promise<void> {
    clearImportFeedback();

    if (source === 'paste' && !rawJson.trim()) {
      importFeedback.textContent = 'Paste exported JSON first.';
      importFeedback.classList.add('is-error');
      importFeedback.hidden = false;
      importJsonInput.focus();
      return;
    }

    let nextSettings: ExtensionSettings;
    if (inExtension) {
      const res = await requestImportSettings(rawJson);
      if (!res.ok) {
        if (source === 'paste' || !importPastePanel.hidden) {
          importFeedback.textContent = res.error;
          importFeedback.classList.add('is-error');
          importFeedback.hidden = false;
        }
        showToast(res.error, 'error');
        return;
      }
      nextSettings = res.settings;
    } else {
      const parsed = importSettingsJson(rawJson);
      if (!parsed.ok) {
        if (source === 'paste' || !importPastePanel.hidden) {
          importFeedback.textContent = parsed.error;
          importFeedback.classList.add('is-error');
          importFeedback.hidden = false;
        }
        showToast(parsed.error, 'error');
        return;
      }
      nextSettings = parsed.settings;
    }

    syncSettingsAndRender(nextSettings);
    if (source === 'paste' || !importPastePanel.hidden) {
      importFeedback.textContent = 'Settings imported.';
      importFeedback.classList.add('is-success');
      importFeedback.hidden = false;
    }
    showToast('Settings imported.', 'success');
  }

  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    void (async () => {
      try {
        const text = await file.text();
        await applyImportedJson(text, 'file');
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Unable to read file.',
          'error',
        );
      } finally {
        importFileInput.value = '';
      }
    })();
  });

  importApplyBtn.addEventListener('click', () => {
    void applyImportedJson(importJsonInput.value, 'paste');
  });

  // Inline two-click Reset confirmation
  function disarmReset(restoreFocus = false): void {
    state.resetArmed = false;
    resetDefaultsBtn.textContent = 'Reset';
    resetDefaultsBtn.classList.remove('btn-danger-solid');
    resetDefaultsBtn.classList.add('btn-danger-quiet');
    resetCancelBtn.hidden = true;
    if (resetTimer !== undefined) {
      window.clearTimeout(resetTimer);
      resetTimer = undefined;
    }
    if (restoreFocus) {
      resetDefaultsBtn.focus();
    }
  }

  resetDefaultsBtn.addEventListener('click', () => {
    if (!state.resetArmed) {
      state.resetArmed = true;
      resetDefaultsBtn.textContent = 'Confirm reset';
      resetDefaultsBtn.classList.remove('btn-danger-quiet');
      resetDefaultsBtn.classList.add('btn-danger-solid');
      resetCancelBtn.hidden = false;
      resetTimer = window.setTimeout(() => disarmReset(false), 6000);
      return;
    }

    disarmReset();
    closeRuleEditor();
    void commitPatch(createDefaultSettings(), true);
    showToast('Settings restored to defaults.', 'success');
  });

  resetCancelBtn.addEventListener('click', () => disarmReset(true));

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!ruleEditorForm.hidden) {
      e.preventDefault();
      closeRuleEditor(true);
    } else if (state.resetArmed) {
      e.preventDefault();
      disarmReset(true);
    }
  });

  // System theme watcher & hash routing
  watchSystemColorScheme((nextPrefersDark) => {
    state.prefersDark = nextPrefersDark;
    syncSettingsAndRender(state.settings);
  });

  function applyHashView(): void {
    const resolved = resolveView(window.location.hash.replace(/^#/, ''));
    if (resolved) setActiveView(resolved);
  }
  window.addEventListener('hashchange', applyHashView);

  async function loadFileIconsPack(): Promise<void> {
    if (inExtension) {
      const res = await requestFileIconsPack();
      if (res.ok && res.pack) {
        state.fileIconsPack = res.pack;
        renderFileExplorerIcons();
      }
      return;
    }

    try {
      if (typeof fetch === 'function' && window.location.protocol !== 'file:') {
        const res = await fetch('../../icons-pack/file-explorer-icons.json');
        if (res.ok) {
          const parsed = (await res.json()) as FileIconsPack;
          if (parsed && parsed.icons) {
            state.fileIconsPack = parsed;
            renderFileExplorerIcons();
          }
        }
      }
    } catch {
      // Built-in FALLBACK_PREVIEW_SVGS renders all 10 icons cleanly offline.
    }
  }

  // Initial load
  if (inExtension) {
    const [settingsRes, adaptersRes] = await Promise.all([
      requestSettings(),
      requestAdapters(),
    ]);

    const initialSettings = settingsRes.ok
      ? settingsRes.settings
      : await loadSettings();

    if (adaptersRes.ok && adaptersRes.adapters.length > 0) {
      state.adapters = adaptersRes.adapters;
    }

    applyHashView();
    syncSettingsAndRender(initialSettings);

    subscribeSettings((nextSettings) => {
      syncSettingsAndRender(cloneSettings(nextSettings));
    });
  } else {
    const { settings, query } = applyStandaloneQueryOverrides(
      createDefaultSettings(),
    );
    const queryView = resolveView(query.tab);
    if (queryView) {
      setActiveView(queryView);
    } else {
      applyHashView();
    }
    syncSettingsAndRender(settings);
  }

  void loadFileIconsPack();
}

document.addEventListener('DOMContentLoaded', () => {
  void initOptions();
});
