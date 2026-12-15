/**
 * Catppuccin Web File Explorer Icons Engine (all 7 platforms + self-hosted domains).
 *
 * Design highlights:
 * - Zero SVG bloat in `content.js`: lazily fetches the 656-icon `FileIconsPack`
 *   from `background.js` (`GET_FILE_ICONS_PACK`) ONLY when enabled AND on a matched
 *   provider or custom domain, caching the pack in memory for <1ms live hot-swaps.
 * - SPA-safe DOM strategy (React / Turbo / PJAX / Svelte): NEVER inserts or removes
 *   child DOM nodes inside host rows. Tags rows with `data-catppuccin-file-explorer-icons`
 *   (and `data-ctp-icon-open="1"` for open folders) and paints icons via CSS custom
 *   properties (`--catppuccin-icon` / `--catppuccin-icon-open`).
 * - Emits CSS ONLY for icons actually present on the current page (`usedIcons`),
 *   resolving every `var(--vscode-ctp-<color>)` token into exact active-flavor hexes
 *   (or `text` hex when `monochrome` is enabled) before `data:image/svg+xml` encoding.
 * - Zero-dep frame-batched `MutationObserver` handles dynamic tree expansion, diff
 *   views, and SPA route transitions with minimal overhead.
 * - Clean full `teardown()` removes `<style id="ctp-file-icons-style">`, all row
 *   attributes, and observers with zero residue.
 */

import {
  FILE_EXPLORER_PROVIDER_IDS,
  renderFileIconSvg,
  resolveFileIconName,
  svgToDataUri,
  type FileEntryKind,
} from '../shared/file-icons';
import { requestFileIconsPack } from '../shared/messaging';
import type {
  ExtResponseFor,
  FileExplorerProviderId,
  FileIconsPack,
  FlavorId,
} from '../shared/types';
import {
  detectPageNonce,
  isStyleBlockedByCsp,
  STYLE_MANAGED_ATTR,
} from './injector';

export const FILE_ICONS_STYLE_ID = 'ctp-file-icons-style';
export const FILE_ICONS_ATTR = 'data-catppuccin-file-explorer-icons';
export const FILE_ICONS_OPEN_ATTR = 'data-ctp-icon-open';
export const ICON_CSS_VAR = '--catppuccin-icon';
export const OPEN_ICON_CSS_VAR = '--catppuccin-icon-open';

const CSS_SELECTOR_SELF = '__SELF__';

const OBSERVED_ATTRIBUTES = [
  'class',
  'aria-expanded',
  'aria-label',
  'data-kind',
];

export interface ReplacementSelectorSet {
  readonly row: string;
  readonly filename: string;
  readonly icon: string;
  readonly pseudo?: '::before';
  readonly open?: string;
  readonly styles?: string;
  readonly isDirectory: (
    rowEl: Element,
    fileNameEl: Element,
    iconEl: Element,
  ) => boolean;
  readonly isSubmodule: (
    rowEl: Element,
    fileNameEl: Element,
    iconEl: Element,
  ) => boolean;
  readonly isSymlink?: (
    rowEl: Element,
    fileNameEl: Element,
    iconEl: Element,
  ) => boolean;
  readonly isOpen?: (rowEl: Element) => boolean;
  readonly findIconEl?: (rowEl: Element) => Element | null;
  readonly findFileNameEl?: (rowEl: Element) => Element | null;
  readonly getFilename?: (
    rowEl: Element,
    fileNameEl: Element,
    iconEl: Element,
  ) => string;
}

export type FileIconsPackFetcher = () => Promise<
  ExtResponseFor<'GET_FILE_ICONS_PACK'>
>;

export interface FileExplorerIconsSyncParams {
  readonly provider: FileExplorerProviderId | 'custom' | null;
  readonly flavor: FlavorId;
  readonly specificFolders: boolean;
  readonly monochrome: boolean;
}

export interface FileExplorerIconsEngineOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly fetchPackFn?: FileIconsPackFetcher;
  readonly disableObserver?: boolean;
  /** Invoked when host CSP blocks `<style id="ctp-file-icons-style">` so the controller can merge CSS into fallback. */
  readonly onCspFallbackCss?: (css: string) => void;
}

// ---------------------------------------------------------------------------
// Module-Level Lazy Pack Cache (Zero Extra IPC on Hot-Swaps)
// ---------------------------------------------------------------------------

let sharedPackCache: FileIconsPack | null = null;
let sharedInflightPack: Promise<FileIconsPack | null> | null = null;

/**
 * Clear the module-scoped icon pack cache (intended for unit test isolation).
 */
export function resetFileIconsPackCache(): void {
  sharedPackCache = null;
  sharedInflightPack = null;
}

async function loadSharedFileIconsPack(): Promise<FileIconsPack | null> {
  if (sharedPackCache) {
    return sharedPackCache;
  }
  if (sharedInflightPack) {
    return sharedInflightPack;
  }
  sharedInflightPack = (async () => {
    try {
      const res = await requestFileIconsPack();
      if (res.ok && res.pack) {
        sharedPackCache = res.pack;
        return res.pack;
      }
    } catch {
      // Ignore runtime messaging failures outside extension contexts.
    }
    return null;
  })();

  try {
    return await sharedInflightPack;
  } finally {
    sharedInflightPack = null;
  }
}

// ---------------------------------------------------------------------------
// Filename Extraction & Safe DOM Query Helpers
// ---------------------------------------------------------------------------

function stripLrmAndTrim(raw: string): string {
  return raw.replace(/[\u200e\u200f]/g, '').trim();
}

function extractFilenameFromHref(el: Element): string {
  const href =
    (el as HTMLAnchorElement).href || el.getAttribute('href') || '';
  if (!href) {
    return stripLrmAndTrim(el.textContent ?? '');
  }
  const withoutQuery = href.split(/[?#]/, 1)[0] ?? '';
  const cleaned = withoutQuery.replace(/\/+$/, '');
  const slashIdx = cleaned.lastIndexOf('/');
  const segment = slashIdx !== -1 ? cleaned.slice(slashIdx + 1) : cleaned;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function safeQuerySelector(root: ParentNode, selector: string): Element | null {
  try {
    const trimmed = selector.trim();
    if (trimmed.startsWith('>')) {
      return root.querySelector(`:scope ${trimmed}`);
    }
    return root.querySelector(trimmed);
  } catch {
    return null;
  }
}

function safeQuerySelectorAll(
  root: ParentNode,
  selector: string,
): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function safeMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// All 7 Web File Explorer Providers (Exact Upstream v1.7.1 Selector Parity)
// ---------------------------------------------------------------------------

const GITHUB_SIDE_TREE_BASE: Omit<ReplacementSelectorSet, 'row'> = {
  filename:
    '.PRIVATE_TreeView-item-content > .PRIVATE_TreeView-item-content-text, .PRIVATE_TreeView-item-content-text',
  icon: '.PRIVATE_TreeView-item-visual svg',
  isDirectory: (_rowEl, _fileNameEl, iconEl) =>
    (iconEl.getAttribute('class') ?? '').includes('octicon-file-directory-'),
  isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
    iconEl.classList.contains('octicon-file-submodule'),
  open: ':has(.octicon-file-directory-open-fill)',
  isOpen: (rowEl) =>
    rowEl.querySelector('.octicon-file-directory-open-fill') !== null,
};

const GITHUB_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    ...GITHUB_SIDE_TREE_BASE,
    row: 'ul[aria-label="Files"] .PRIVATE_TreeView-item-content',
  },
  {
    ...GITHUB_SIDE_TREE_BASE,
    row: '#diff_file_tree ul[aria-label="File Tree"] .PRIVATE_TreeView-item-content',
  },
  {
    row: '.react-directory-filename-column',
    filename: '.react-directory-filename-cell a',
    icon: 'svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('icon-directory'),
    isSubmodule: (_rowEl, fileNameEl) =>
      (fileNameEl.getAttribute('aria-label') ?? '').includes('(Submodule)'),
  },
  {
    row: 'file-tree .ActionList-content',
    filename: '.ActionList-item-label',
    icon: '.ActionList-item-visual--leading svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.getAttribute('aria-label') === 'Directory',
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.getAttribute('aria-label') === 'Submodule',
    open: '[aria-expanded="true"]',
    isOpen: (rowEl) => rowEl.getAttribute('aria-expanded') === 'true',
  },
  {
    row: '#folder-row-0 [aria-label="Parent directory"]',
    filename: 'div',
    icon: 'svg',
    isDirectory: () => true,
    isSubmodule: () => false,
    getFilename: () => '..',
  },
  {
    row: 'li.Box-row:has(a[href*="/releases/download/"], a[href*="/archive/refs/tags/"])',
    filename:
      'a[href*="/releases/download/"], a[href*="/archive/refs/tags/"]',
    icon: 'svg:is(.octicon-package, .octicon-file-zip)',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
  },
];

const GITLAB_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    row: '.tree-table .tree-item',
    filename: '.tree-item-file-name .tree-item-link',
    icon: 'span svg:has(use)',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('folder-icon'),
    isSubmodule: (_rowEl, fileNameEl) =>
      fileNameEl.classList.contains('is-submodule'),
  },
  {
    row: '.file-tree-browser .repository-tree-list .file-row',
    filename: '.file-row-name',
    icon: 'svg',
    isDirectory: (rowEl) => rowEl.classList.contains('folder'),
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) =>
      stripLrmAndTrim(fileNameEl.textContent ?? ''),
    open: '.is-open',
    isOpen: (rowEl) => rowEl.classList.contains('is-open'),
  },
  {
    row: '.tree-ref-container + div > [data-testid="repository-heading"]',
    filename: 'span',
    icon: 'span svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('folder-icon'),
    isSubmodule: () => false,
    getFilename: (rowEl) => stripLrmAndTrim(rowEl.textContent ?? ''),
  },
  {
    row: '.blob-content-holder .file-holder .file-header-content',
    filename: '.file-title-name',
    icon: 'span svg:has(use)',
    isDirectory: () => false,
    isSubmodule: () => false,
  },
  {
    row: '.diff-tree-list .file-row',
    filename: '.file-row-name',
    icon: '.file-row-name svg',
    isDirectory: (rowEl) => rowEl.classList.contains('folder'),
    isSubmodule: (_rowEl, _fileNameEl, iconEl) => {
      const child = iconEl.firstElementChild;
      const href =
        child?.getAttribute('href') ?? child?.getAttribute('xlink:href') ?? '';
      return href.endsWith('#folder-git');
    },
    open: '.is-open',
    isOpen: (rowEl) => rowEl.classList.contains('is-open'),
    getFilename: (_rowEl, fileNameEl) =>
      stripLrmAndTrim(fileNameEl.textContent ?? ''),
  },
];

const GITEA_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    row: '#repo-files-table .repo-file-item',
    filename: '.name a',
    icon: '.svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-directory-fill'),
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-submodule'),
  },
  {
    row: '#repo-files-table .repo-file-line.parent-link',
    filename: CSS_SELECTOR_SELF,
    icon: '.svg',
    isDirectory: () => true,
    isSubmodule: () => false,
    getFilename: () => '..',
  },
  {
    row: '.view-file-tree-items .tree-item',
    filename: '.item-content .gt-ellipsis',
    icon: '.item-content .svg',
    isDirectory: (rowEl) => rowEl.classList.contains('type-directory'),
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-submodule'),
    open: ':has(.item-toggle .octicon-chevron-down)',
    isOpen: (rowEl) =>
      rowEl.querySelector('.item-toggle .octicon-chevron-down') !== null,
  },
  {
    row: '.diff-file-tree-items .item-directory, .diff-file-tree-items .item-file',
    filename: '.gt-ellipsis',
    icon: '.octicon-file-directory-fill, .octicon-file-directory-open-fill, .octicon-file',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-directory-fill') ||
      iconEl.classList.contains('octicon-file-directory-open-fill'),
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-submodule'),
    open: ':has(.octicon-chevron-down)',
    isOpen: (rowEl) => rowEl.querySelector('.octicon-chevron-down') !== null,
  },
  {
    row: '#release-list .download li',
    filename: 'a',
    icon: 'a svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
  },
];

const FORGEJO_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    row: '#repo-files-table .entry',
    filename: '.name a',
    icon: '.svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-directory-fill'),
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-submodule'),
  },
  {
    row: '.diff-file-tree-items .item-directory, .diff-file-tree-items .item-file',
    filename: '.gt-ellipsis',
    icon: '.octicon-file-directory-fill, .octicon-file',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-directory-fill'),
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-submodule'),
    open: ':has(.octicon-chevron-down)',
    isOpen: (rowEl) => rowEl.querySelector('.octicon-chevron-down') !== null,
  },
  {
    row: '#release-list .download li',
    filename: 'a',
    icon: 'a > svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
  },
];

const BITBUCKET_MAIN_ROW =
  'table[data-qa="repository-directory"] tr:not(:has(a[aria-label="Parent directory"]))';
const BITBUCKET_HEADER_ROW = '[data-qa="bk-file__header"]';

const BITBUCKET_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    row: BITBUCKET_MAIN_ROW,
    filename: 'td:first-of-type',
    icon: 'svg',
    isDirectory: (rowEl) =>
      rowEl.querySelector('a[aria-label^="Directory,"]') !== null,
    isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('octicon-file-submodule'),
    // Flat standard CSS (Chrome 109+ / Firefox 109+ safe; no CSS Nesting required)
    styles:
      `${BITBUCKET_MAIN_ROW}[${FILE_ICONS_ATTR}] span:has(> span > svg){background:none !important;}\n` +
      `${BITBUCKET_MAIN_ROW}[${FILE_ICONS_ATTR}] svg{background-size:16px !important;}`,
  },
  {
    row: BITBUCKET_HEADER_ROW,
    filename: 'span:has(+ div [aria-label="Copy File Path"])',
    icon: '> div:first-child svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    findIconEl: (rowEl) => {
      const firstDiv = rowEl.firstElementChild;
      return firstDiv && firstDiv.tagName.toUpperCase() === 'DIV'
        ? firstDiv.querySelector('svg')
        : null;
    },
    findFileNameEl: (rowEl) => {
      const viaSelector = safeQuerySelector(
        rowEl,
        'span:has(+ div [aria-label="Copy File Path"])',
      );
      if (viaSelector) return viaSelector;
      // Fallback for engines without relative combinator inside :has(+ ...)
      const spans = rowEl.querySelectorAll('span');
      for (let i = 0; i < spans.length; i++) {
        const span = spans[i]!;
        const next = span.nextElementSibling;
        if (
          next &&
          next.tagName.toUpperCase() === 'DIV' &&
          next.querySelector('[aria-label="Copy File Path"]') !== null
        ) {
          return span;
        }
      }
      return null;
    },
    styles: `${BITBUCKET_HEADER_ROW}[${FILE_ICONS_ATTR}] > div:first-child svg{background-size:16px !important;}`,
  },
];

const TANGLED_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    row: '.file-tree .tree-entry, .diff-file-tree .tree-file',
    filename: '.tree-name',
    icon: '.tree-icon',
    isDirectory: (rowEl) => rowEl.getAttribute('data-kind') === 'directory',
    isSubmodule: (rowEl) => rowEl.getAttribute('data-kind') === 'submodule',
    isSymlink: (rowEl) => rowEl.getAttribute('data-kind') === 'symlink',
  },
  {
    row: '.diff-file-tree .tree-directory',
    filename: '.tree-name',
    icon: '.tree-name',
    pseudo: '::before',
    isDirectory: () => true,
    isSubmodule: () => false,
    open: '[aria-expanded="true"]',
    isOpen: (rowEl) => rowEl.getAttribute('aria-expanded') === 'true',
    styles:
      '.diff-file-tree .tree-directory .tree-name::before{width:14px;height:14px;margin-right:8px;vertical-align:-2px;}',
  },
];

const SOURCEHUT_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    row: '.tree-list .name',
    filename: 'a',
    icon: 'a',
    pseudo: '::before',
    isDirectory: (rowEl) =>
      rowEl.classList.contains('tree') || rowEl.classList.contains('dir'),
    isSubmodule: (rowEl) => rowEl.classList.contains('commit'),
    isSymlink: (rowEl) =>
      rowEl.previousElementSibling?.querySelector('[title="120000"]') !== null,
    getFilename: (_rowEl, fileNameEl) =>
      stripLrmAndTrim(fileNameEl.textContent ?? '').replace(/\/+$/, ''),
    styles: `.tree-list .name[${FILE_ICONS_ATTR}] a::before{width:1em;height:1em;margin-right:0.4em;vertical-align:-0.125em;}`,
  },
];

export const PROVIDER_REPLACEMENTS: Readonly<
  Record<FileExplorerProviderId, readonly ReplacementSelectorSet[]>
> = Object.freeze({
  github: GITHUB_REPLACEMENTS,
  gitlab: GITLAB_REPLACEMENTS,
  gitea: GITEA_REPLACEMENTS,
  forgejo: FORGEJO_REPLACEMENTS,
  bitbucket: BITBUCKET_REPLACEMENTS,
  tangled: TANGLED_REPLACEMENTS,
  sourcehut: SOURCEHUT_REPLACEMENTS,
});

const ALL_PROVIDER_REPLACEMENTS: readonly ReplacementSelectorSet[] =
  Object.freeze(
    FILE_EXPLORER_PROVIDER_IDS.flatMap((id) => PROVIDER_REPLACEMENTS[id]),
  );

export function getReplacementsForProvider(
  provider: FileExplorerProviderId | 'custom',
): readonly ReplacementSelectorSet[] {
  if (provider === 'custom') {
    return ALL_PROVIDER_REPLACEMENTS;
  }
  return PROVIDER_REPLACEMENTS[provider];
}

// ---------------------------------------------------------------------------
// Flavor-Synced CSS Generation (Only Emits Icons Actually Used On Page)
// ---------------------------------------------------------------------------

function buildIconTargetSelector(
  rowSelector: string,
  rowQualifier: string,
  iconSelector: string,
  pseudo: string,
): string {
  const trimmedIcon = iconSelector.trim();
  if (trimmedIcon.startsWith('>')) {
    return `:is(${rowSelector})${rowQualifier} ${trimmedIcon}${pseudo}`;
  }
  return `:is(${rowSelector})${rowQualifier} :is(${trimmedIcon})${pseudo}`;
}

/**
 * Emit the static platform CSS rules painting matched icon elements via
 * `--catppuccin-icon` / `--catppuccin-icon-open` without mutating child DOM nodes.
 */
export function buildPlatformIconCss(
  replacements: readonly ReplacementSelectorSet[],
): string {
  const blocks: string[] = [];

  for (let i = 0; i < replacements.length; i++) {
    const r = replacements[i]!;
    const pseudo = r.pseudo ?? '';
    const iconSel = buildIconTargetSelector(
      r.row,
      `[${FILE_ICONS_ATTR}]`,
      r.icon,
      pseudo,
    );

    if (r.pseudo) {
      blocks.push(
        `${iconSel}{content:'' !important;display:inline-block;background:var(${ICON_CSS_VAR}) center / contain no-repeat !important;}`,
      );
    } else {
      blocks.push(
        `${iconSel}{background:var(${ICON_CSS_VAR}) center / contain no-repeat !important;}` +
          `${iconSel} > *{display:none !important;}` +
          `${iconSel}::before,${iconSel}::after{content:none !important;}`,
      );
    }

    if (r.open) {
      const openByAttr = buildIconTargetSelector(
        r.row,
        `[${FILE_ICONS_ATTR}][${FILE_ICONS_OPEN_ATTR}="1"]`,
        r.icon,
        pseudo,
      );
      const openBySel = buildIconTargetSelector(
        r.row,
        `[${FILE_ICONS_ATTR}]:is(${r.open})`,
        r.icon,
        pseudo,
      );
      blocks.push(
        `${openByAttr}{background-image:var(${OPEN_ICON_CSS_VAR},var(${ICON_CSS_VAR})) !important;}`,
      );
      blocks.push(
        `${openBySel}{background-image:var(${OPEN_ICON_CSS_VAR},var(${ICON_CSS_VAR})) !important;}`,
      );
    }

    if (r.styles) {
      blocks.push(r.styles);
    }
  }

  return blocks.join('\n');
}

const ownHas = Object.prototype.hasOwnProperty;

/**
 * Generate the per-icon CSS variable declaration block with all `var(--vscode-ctp-*)`
 * tokens resolved to the active Catppuccin flavor hex (or `text` in monochrome mode).
 */
export function buildIconVariableRule(
  pack: FileIconsPack,
  iconName: string,
  flavor: FlavorId,
  monochrome: boolean,
): string {
  const rawSvg = ownHas.call(pack.icons, iconName)
    ? pack.icons[iconName]
    : pack.icons._file;
  if (!rawSvg) {
    return '';
  }

  const baseUri = svgToDataUri(renderFileIconSvg(rawSvg, flavor, monochrome));
  let decls = `${ICON_CSS_VAR}:url("${baseUri}");`;

  const openName = `${iconName}_open`;
  if (ownHas.call(pack.icons, openName)) {
    const openSvg = pack.icons[openName];
    if (openSvg) {
      const openUri = svgToDataUri(
        renderFileIconSvg(openSvg, flavor, monochrome),
      );
      decls += `${OPEN_ICON_CSS_VAR}:url("${openUri}");`;
    }
  }

  return `[${FILE_ICONS_ATTR}="${iconName}"]{${decls}}`;
}

// ---------------------------------------------------------------------------
// FileExplorerIconsEngine (Lazy Pack Fetch, Batched Observer, Clean Teardown)
// ---------------------------------------------------------------------------

export class FileExplorerIconsEngine {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly customFetchPackFn?: FileIconsPackFetcher;
  private readonly disableObserver: boolean;
  private readonly onCspFallbackCss?: (css: string) => void;

  private instancePackCache: FileIconsPack | null = null;
  private activeProvider: FileExplorerProviderId | 'custom' | null = null;
  private replacements: readonly ReplacementSelectorSet[] = [];
  private platformCss = '';

  private flavor: FlavorId = 'mocha';
  private specificFolders = true;
  private monochrome = false;

  private usedIcons = new Set<string>();
  private iconRulesMap = new Map<string, string>();
  private styleEl: HTMLStyleElement | null = null;
  private currentCss = '';
  private usingCspFallback = false;

  private syncGeneration = 0;
  private pendingSyncPromise: Promise<void> | null = null;

  private observer: MutationObserver | null = null;
  private domReadyHandler: (() => void) | null = null;
  private scheduledScanHandle: { kind: 'raf' | 'timeout'; id: number } | null =
    null;

  constructor(options: FileExplorerIconsEngineOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.customFetchPackFn = options.fetchPackFn;
    this.disableObserver = Boolean(options.disableObserver);
    this.onCspFallbackCss = options.onCspFallbackCss;
  }

  /**
   * Sync the file explorer icons engine with the active provider, flavor, and options.
   * Tears down cleanly when `provider === null`.
   */
  public sync(params: FileExplorerIconsSyncParams): void {
    const { provider, flavor, specificFolders, monochrome } = params;

    if (!provider) {
      if (this.activeProvider !== null || this.styleEl !== null) {
        this.teardown();
      } else {
        this.syncGeneration++;
        this.pendingSyncPromise = null;
      }
      return;
    }

    const providerChanged = this.activeProvider !== provider;
    const paletteChanged =
      this.flavor !== flavor || this.monochrome !== monochrome;
    const resolutionChanged =
      providerChanged || this.specificFolders !== specificFolders;

    this.activeProvider = provider;
    this.flavor = flavor;
    this.specificFolders = specificFolders;
    this.monochrome = monochrome;

    if (providerChanged) {
      this.replacements = getReplacementsForProvider(provider);
      this.platformCss = buildPlatformIconCss(this.replacements);
      this.usedIcons.clear();
      this.iconRulesMap.clear();
    }

    const pack = this.getCachedPack();
    if (pack) {
      this.pendingSyncPromise = null;
      this.applyWithPack(pack, { paletteChanged, resolutionChanged });
      return;
    }

    // Lazy-fetch the 656-icon pack from background.js ONLY on matched enabled hosts
    const gen = ++this.syncGeneration;
    const promise = this.loadPack()
      .then((loadedPack) => {
        if (!loadedPack || gen !== this.syncGeneration || !this.activeProvider) {
          return;
        }
        this.applyWithPack(loadedPack, {
          paletteChanged: true,
          resolutionChanged: true,
        });
      })
      .catch(() => {
        // Never surface unhandled promise rejections inside host page contexts.
      })
      .finally(() => {
        if (gen === this.syncGeneration) {
          this.pendingSyncPromise = null;
        }
      });

    this.pendingSyncPromise = promise;
  }

  /**
   * Returns `true` when an async `GET_FILE_ICONS_PACK` fetch is currently in flight.
   */
  public hasPending(): boolean {
    return this.pendingSyncPromise !== null;
  }

  /**
   * Wait for any in-flight `GET_FILE_ICONS_PACK` fetch to settle.
   */
  public async flushPending(): Promise<void> {
    if (this.pendingSyncPromise) {
      await this.pendingSyncPromise;
    }
  }

  /**
   * Synchronously rescan the document right now (canceling any pending frame batch).
   */
  public rescanSync(): number {
    this.cancelScheduledScan();
    const pack = this.getCachedPack();
    if (!pack || !this.activeProvider) {
      return 0;
    }
    return this.scanDocument(pack);
  }

  /**
   * Re-assert `<style id="ctp-file-icons-style">` after SPA head swaps or hydration.
   */
  public ensureIntact(): void {
    if (!this.activeProvider || !this.currentCss) {
      return;
    }
    if (!this.usingCspFallback && (!this.styleEl || !this.styleEl.isConnected)) {
      this.mountStyleCss(this.currentCss);
    }
    this.scheduleScan();
  }

  /**
   * Cleanly remove `<style id="ctp-file-icons-style">`, all row attributes,
   * observers, and pending timers with zero residue.
   */
  public teardown(): void {
    this.syncGeneration++;
    this.pendingSyncPromise = null;
    this.cancelScheduledScan();
    this.disconnectObserver();

    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }

    this.stripRowAttributes();
    this.removeStyleElement();

    if (this.usingCspFallback) {
      this.usingCspFallback = false;
      this.onCspFallbackCss?.('');
    }

    this.activeProvider = null;
    this.replacements = [];
    this.platformCss = '';
    this.usedIcons.clear();
    this.iconRulesMap.clear();
    this.currentCss = '';
  }

  public getActiveProvider(): FileExplorerProviderId | 'custom' | null {
    return this.activeProvider;
  }

  public getStyledCount(): number {
    if (!this.activeProvider) {
      return 0;
    }
    return this.doc.querySelectorAll(`[${FILE_ICONS_ATTR}]`).length;
  }

  public getUsedIcons(): readonly string[] {
    return Array.from(this.usedIcons);
  }

  public getStyleElement(): HTMLStyleElement | null {
    return this.styleEl;
  }

  public isUsingCspFallback(): boolean {
    return this.usingCspFallback;
  }

  // -------------------------------------------------------------------------
  // Internal Pack Loading, Row Resolution & Stylesheet Management
  // -------------------------------------------------------------------------

  private getCachedPack(): FileIconsPack | null {
    if (this.customFetchPackFn) {
      return this.instancePackCache;
    }
    return sharedPackCache;
  }

  private async loadPack(): Promise<FileIconsPack | null> {
    if (this.customFetchPackFn) {
      if (this.instancePackCache) {
        return this.instancePackCache;
      }
      const res = await this.customFetchPackFn();
      if (res.ok && res.pack) {
        this.instancePackCache = res.pack;
        return res.pack;
      }
      return null;
    }
    return loadSharedFileIconsPack();
  }

  private applyWithPack(
    pack: FileIconsPack,
    flags: { paletteChanged: boolean; resolutionChanged: boolean },
  ): void {
    if (flags.resolutionChanged) {
      this.usedIcons.clear();
      this.iconRulesMap.clear();
    } else if (flags.paletteChanged) {
      this.rebuildIconRulesForCurrentFlavor(pack);
    }

    if (this.doc.readyState === 'loading') {
      // Mount platform rules immediately and scan rows as soon as DOM parses
      this.flushStyleSheet();
      if (!this.domReadyHandler) {
        this.domReadyHandler = () => {
          this.domReadyHandler = null;
          if (!this.activeProvider) return;
          const activePack = this.getCachedPack();
          if (activePack) {
            this.scanDocument(activePack, true);
            this.attachObserver();
          }
        };
        this.doc.addEventListener('DOMContentLoaded', this.domReadyHandler, {
          once: true,
        });
      }
      return;
    }

    if (flags.resolutionChanged) {
      this.scanDocument(pack, true);
    } else if (flags.paletteChanged) {
      this.flushStyleSheet();
    }

    this.attachObserver();
  }

  private rebuildIconRulesForCurrentFlavor(pack: FileIconsPack): void {
    this.iconRulesMap.clear();
    for (const iconName of this.usedIcons) {
      const rule = buildIconVariableRule(
        pack,
        iconName,
        this.flavor,
        this.monochrome,
      );
      if (rule) {
        this.iconRulesMap.set(iconName, rule);
      }
    }
  }

  private ensureIconDefined(pack: FileIconsPack, iconName: string): boolean {
    if (this.usedIcons.has(iconName)) {
      return false;
    }
    this.usedIcons.add(iconName);
    const rule = buildIconVariableRule(
      pack,
      iconName,
      this.flavor,
      this.monochrome,
    );
    if (rule) {
      this.iconRulesMap.set(iconName, rule);
    }
    return true;
  }

  private scanDocument(pack: FileIconsPack, forceFlush = false): number {
    if (!this.activeProvider || this.replacements.length === 0) {
      return 0;
    }

    const root = this.doc.body ?? this.doc.documentElement;
    if (!root) {
      return 0;
    }

    let cssDirty = forceFlush || (!this.styleEl && !this.usingCspFallback);
    let styledCount = 0;

    for (let i = 0; i < this.replacements.length; i++) {
      const spec = this.replacements[i]!;
      const rows = safeQuerySelectorAll(root, spec.row);
      for (let j = 0; j < rows.length; j++) {
        const rowEl = rows[j]!;
        const outcome = this.tagRow(pack, rowEl, spec);
        if (outcome.addedNewIcon) {
          cssDirty = true;
        }
        if (outcome.styled) {
          styledCount++;
        }
      }
    }

    if (cssDirty || !this.currentCss) {
      this.flushStyleSheet();
    }

    return styledCount;
  }

  private tagRow(
    pack: FileIconsPack,
    rowEl: Element,
    spec: ReplacementSelectorSet,
  ): { readonly styled: boolean; readonly addedNewIcon: boolean } {
    const iconEl = spec.findIconEl
      ? spec.findIconEl(rowEl)
      : safeQuerySelector(rowEl, spec.icon);
    if (!iconEl) {
      rowEl.removeAttribute(FILE_ICONS_ATTR);
      rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
      return { styled: false, addedNewIcon: false };
    }

    const fileNameEl = spec.findFileNameEl
      ? spec.findFileNameEl(rowEl)
      : spec.filename === CSS_SELECTOR_SELF
        ? rowEl
        : safeQuerySelector(rowEl, spec.filename);
    if (!fileNameEl) {
      rowEl.removeAttribute(FILE_ICONS_ATTR);
      rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
      return { styled: false, addedNewIcon: false };
    }

    const rawName = spec.getFilename
      ? spec.getFilename(rowEl, fileNameEl, iconEl)
      : stripLrmAndTrim(
          (fileNameEl.textContent ?? '').split('/').at(-1) ?? '',
        );

    const isDirectory = spec.isDirectory(rowEl, fileNameEl, iconEl);
    const isSubmodule = spec.isSubmodule(rowEl, fileNameEl, iconEl);
    const isSymlink = spec.isSymlink
      ? spec.isSymlink(rowEl, fileNameEl, iconEl)
      : false;

    const iconName = this.resolveRowIconName(pack, rawName, {
      isDirectory,
      isSubmodule,
      isSymlink,
    });

    // Ensure CSS variable rule is emitted before tagging the row
    const addedNewIcon = this.ensureIconDefined(pack, iconName);

    if (rowEl.getAttribute(FILE_ICONS_ATTR) !== iconName) {
      rowEl.setAttribute(FILE_ICONS_ATTR, iconName);
    }

    if (spec.open) {
      const openNow = spec.isOpen
        ? spec.isOpen(rowEl)
        : safeMatches(rowEl, spec.open);
      if (openNow) {
        if (rowEl.getAttribute(FILE_ICONS_OPEN_ATTR) !== '1') {
          rowEl.setAttribute(FILE_ICONS_OPEN_ATTR, '1');
        }
      } else if (rowEl.hasAttribute(FILE_ICONS_OPEN_ATTR)) {
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
      }
    }

    return { styled: true, addedNewIcon };
  }

  private resolveRowIconName(
    pack: FileIconsPack,
    rawName: string,
    flags: {
      readonly isDirectory: boolean;
      readonly isSubmodule: boolean;
      readonly isSymlink: boolean;
    },
  ): string {
    const cleaned = stripLrmAndTrim(rawName);

    // Parent directory always renders the generic folder icon
    if (cleaned === '..' || cleaned === '.') {
      return '_folder';
    }

    // Symlink directories get `folder_symlink` (matching upstream v1.7.1)
    if (flags.isSymlink) {
      if (flags.isDirectory && ownHas.call(pack.icons, 'folder_symlink')) {
        return 'folder_symlink';
      }
      return resolveFileIconName(pack, cleaned, 'symlink', {
        isOpen: false,
        specificFolders: this.specificFolders,
      });
    }

    const kind: FileEntryKind = flags.isSubmodule
      ? 'submodule'
      : flags.isDirectory
        ? 'folder'
        : 'file';

    // Always tag row with the CLOSED base icon name; open variants are painted via
    // `--catppuccin-icon-open` so toggling a folder swaps icons with 0 CSS rewrites!
    return resolveFileIconName(pack, cleaned, kind, {
      isOpen: false,
      specificFolders: this.specificFolders,
    });
  }

  private flushStyleSheet(): void {
    const parts: string[] = [];
    if (this.platformCss) {
      parts.push(this.platformCss);
    }
    for (const rule of this.iconRulesMap.values()) {
      parts.push(rule);
    }
    const nextCss = parts.join('\n');

    if (
      nextCss === this.currentCss &&
      (this.usingCspFallback || (this.styleEl && this.styleEl.isConnected))
    ) {
      return;
    }

    this.currentCss = nextCss;
    this.mountStyleCss(nextCss);
  }

  private mountStyleCss(css: string): void {
    if (!css.trim()) {
      this.removeStyleElement();
      if (this.usingCspFallback) {
        this.usingCspFallback = false;
        this.onCspFallbackCss?.('');
      }
      return;
    }

    if (this.usingCspFallback && this.onCspFallbackCss) {
      this.removeStyleElement();
      this.onCspFallbackCss(css);
      return;
    }

    const target = this.doc.head ?? this.doc.documentElement;
    if (!target) {
      return;
    }

    let styleEl = this.styleEl;
    if (!styleEl || !styleEl.isConnected) {
      const existing = this.doc.getElementById(FILE_ICONS_STYLE_ID);
      if (existing && existing.tagName === 'STYLE') {
        styleEl = existing as HTMLStyleElement;
      } else {
        styleEl = this.doc.createElement('style');
        styleEl.id = FILE_ICONS_STYLE_ID;
        styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');
        const nonce = detectPageNonce(this.doc);
        if (nonce) {
          styleEl.setAttribute('nonce', nonce);
          try {
            (styleEl as HTMLStyleElement & { nonce?: string }).nonce = nonce;
          } catch {
            // Ignore read-only nonce property.
          }
        }
        target.appendChild(styleEl);
      }
      this.styleEl = styleEl;
    }

    if (styleEl.textContent !== css) {
      styleEl.textContent = css;
    }

    if (this.onCspFallbackCss && isStyleBlockedByCsp(styleEl, css)) {
      this.usingCspFallback = true;
      this.removeStyleElement();
      this.onCspFallbackCss(css);
    }
  }

  private removeStyleElement(): void {
    if (this.styleEl) {
      this.styleEl.parentNode?.removeChild(this.styleEl);
      this.styleEl = null;
    }
    const stray = this.doc.getElementById(FILE_ICONS_STYLE_ID);
    if (stray && stray.getAttribute(STYLE_MANAGED_ATTR) === '1') {
      stray.parentNode?.removeChild(stray);
    }
  }

  private stripRowAttributes(): void {
    const nodes = this.doc.querySelectorAll(
      `[${FILE_ICONS_ATTR}],[${FILE_ICONS_OPEN_ATTR}]`,
    );
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!el) continue;
      el.removeAttribute(FILE_ICONS_ATTR);
      el.removeAttribute(FILE_ICONS_OPEN_ATTR);
    }
  }

  // -------------------------------------------------------------------------
  // Zero-Dep Frame-Batched MutationObserver
  // -------------------------------------------------------------------------

  private attachObserver(): void {
    if (this.disableObserver || typeof MutationObserver === 'undefined') {
      return;
    }
    if (this.observer) {
      return;
    }
    const target = this.doc.body ?? this.doc.documentElement;
    if (!target) {
      return;
    }

    this.observer = new MutationObserver((records) => {
      if (!this.activeProvider) {
        return;
      }
      let relevant = false;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i]!;
        if (
          rec.type === 'characterData' ||
          rec.type === 'attributes' ||
          rec.addedNodes.length > 0
        ) {
          if (
            rec.target === this.styleEl ||
            (rec.target instanceof Element &&
              rec.target.id === FILE_ICONS_STYLE_ID)
          ) {
            continue;
          }
          relevant = true;
          break;
        }
      }
      if (relevant) {
        this.scheduleScan();
      }
    });

    this.observer.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
  }

  private disconnectObserver(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
  }

  private scheduleScan(): void {
    if (!this.activeProvider || this.scheduledScanHandle !== null) {
      return;
    }

    const run = () => {
      this.scheduledScanHandle = null;
      const pack = this.getCachedPack();
      if (pack && this.activeProvider) {
        this.scanDocument(pack);
      }
    };

    if (typeof this.win.requestAnimationFrame === 'function') {
      const id = this.win.requestAnimationFrame(run);
      this.scheduledScanHandle = { kind: 'raf', id };
    } else {
      const id = Number(setTimeout(run, 16));
      this.scheduledScanHandle = { kind: 'timeout', id };
    }
  }

  private cancelScheduledScan(): void {
    if (!this.scheduledScanHandle) {
      return;
    }
    const { kind, id } = this.scheduledScanHandle;
    this.scheduledScanHandle = null;
    if (
      kind === 'raf' &&
      typeof this.win.cancelAnimationFrame === 'function'
    ) {
      this.win.cancelAnimationFrame(id);
    } else {
      clearTimeout(id);
    }
  }
}
