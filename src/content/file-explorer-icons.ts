/**
 * Catppuccin Web File Explorer Icons Engine (all 7 platforms + self-hosted domains).
 *
 * Optimizations:
 * - Zero SVG bloat in `content.js`: lazily fetches the 656-icon `FileIconsPack`
 *   from `background.js` (`GET_FILE_ICONS_PACK`) ONLY when enabled AND on a matched
 *   provider or custom domain, caching the pack in memory for <1ms live hot-swaps.
 * - SPA-safe DOM strategy (React / Turbo / PJAX / Svelte): NEVER inserts or removes
 *   child DOM nodes inside host rows.
 * - `WeakMap<Element, CachedRowState>` caches resolved `(iconEl, fileNameEl, rawName,
 *   iconName, isOpen)` per row so rescans skip 100% of redundant DOM queries and
 *   icon lookups on unchanged rows; O(1) ID/tag/class pre-checks avoid expensive
 *   `:has(...)` scans on irrelevant views.
 * - Target-filtered `MutationObserver` ignores unrelated page mutations (`0 ms`, `0`
 *   rAF scheduled) and processes ONLY dirty rows/subtrees on incremental updates.
 * - Incremental `styleEl.sheet.insertRule()` appends newly discovered icon rules
 *   without rebuilding or reparsing the existing stylesheet.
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
  STYLE_ELEMENT_ID,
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
  readonly isOpen?: (rowEl: Element, iconEl: Element) => boolean;
  readonly queryRows?: (doc: Document, root: ParentNode) => Element[];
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

interface CachedRowState {
  readonly spec: ReplacementSelectorSet;
  readonly iconEl: Element;
  readonly fileNameEl: Element;
  readonly rawName: string;
  readonly isDirectory: boolean;
  readonly isSubmodule: boolean;
  readonly isSymlink: boolean;
  readonly isOpen: boolean;
  readonly iconName: string;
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
  if (raw.includes('\u200e') || raw.includes('\u200f')) {
    return raw.replace(/[\u200e\u200f]/g, '').trim();
  }
  return raw.trim();
}

function getFastTextContent(el: Element): string {
  const first = el.firstChild;
  if (first && first.nodeType === 3 && first.nextSibling === null) {
    return first.nodeValue ?? '';
  }
  return el.textContent ?? '';
}

function isFastContained(parent: Element, child: Element): boolean {
  if (child === parent) {
    return true;
  }
  let cur = child.parentElement;
  if (cur === parent) {
    return true;
  }
  if (cur) {
    cur = cur.parentElement;
    if (cur === parent) {
      return true;
    }
  }
  return parent.contains(child);
}

function hasClassToken(cls: string, token: string): boolean {
  if (cls === token) {
    return true;
  }
  const idx = cls.indexOf(token);
  if (idx === -1) {
    return false;
  }
  const len = token.length;
  let pos = idx;
  while (pos !== -1) {
    const beforeOk = pos === 0 || cls.charCodeAt(pos - 1) <= 32;
    const afterIdx = pos + len;
    const afterOk = afterIdx === cls.length || cls.charCodeAt(afterIdx) <= 32;
    if (beforeOk && afterOk) {
      return true;
    }
    pos = cls.indexOf(token, pos + 1);
  }
  return false;
}

function extractTailFilename(raw: string): string {
  const slashIdx = raw.lastIndexOf('/');
  const tail = slashIdx === -1 ? raw : raw.slice(slashIdx + 1);
  return stripLrmAndTrim(tail);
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

function isDocumentRootScope(doc: Document, root: ParentNode): boolean {
  return root === doc || root === doc.body || root === doc.documentElement;
}

function hasAnyClassInRoot(root: ParentNode, className: string): boolean {
  const fn = (root as Element).getElementsByClassName;
  if (typeof fn === 'function') {
    return fn.call(root, className).length > 0;
  }
  return true;
}

function hasAnyTagInRoot(root: ParentNode, tagName: string): boolean {
  const fn = (root as Element).getElementsByTagName;
  if (typeof fn === 'function') {
    return fn.call(root, tagName).length > 0;
  }
  return true;
}

function queryByClassFast(root: ParentNode, className: string): Element[] {
  const fn = (root as Element).getElementsByClassName;
  if (typeof fn === 'function') {
    return Array.from(fn.call(root, className));
  }
  return safeQuerySelectorAll(root, `.${className}`);
}

// ---------------------------------------------------------------------------
// All 7 Web File Explorer Providers (Exact Upstream v1.7.1 Selector Parity)
// ---------------------------------------------------------------------------

function queryRowsInLabeledUl(
  root: ParentNode,
  ariaLabel: string,
  rowClass: string,
  requiredAncestorId?: string,
): Element[] {
  const getByTag = (root as Element).getElementsByTagName;
  if (typeof getByTag !== 'function') {
    const sel = requiredAncestorId
      ? `#${requiredAncestorId} ul[aria-label="${ariaLabel}"] .${rowClass}`
      : `ul[aria-label="${ariaLabel}"] .${rowClass}`;
    return safeQuerySelectorAll(root, sel);
  }
  const uls = getByTag.call(root, 'ul');
  if (uls.length === 0) {
    return [];
  }
  const out: Element[] = [];
  for (let i = 0; i < uls.length; i++) {
    const ul = uls[i]!;
    if (ul.getAttribute('aria-label') !== ariaLabel) {
      continue;
    }
    if (requiredAncestorId && !ul.closest(`#${requiredAncestorId}`)) {
      continue;
    }
    const items = ul.getElementsByClassName(rowClass);
    for (let j = 0; j < items.length; j++) {
      out.push(items[j]!);
    }
  }
  return out;
}

const GITHUB_SIDE_TREE_BASE: Omit<ReplacementSelectorSet, 'row' | 'queryRows'> = {
  filename:
    '.PRIVATE_TreeView-item-content > .PRIVATE_TreeView-item-content-text, .PRIVATE_TreeView-item-content-text',
  icon: '.PRIVATE_TreeView-item-visual svg',
  findIconEl: (rowEl) => {
    const visual = rowEl.getElementsByClassName('PRIVATE_TreeView-item-visual')[0];
    if (visual) {
      return visual.getElementsByTagName('svg')[0] ?? null;
    }
    return safeQuerySelector(rowEl, '.PRIVATE_TreeView-item-visual svg');
  },
  findFileNameEl: (rowEl) =>
    rowEl.getElementsByClassName('PRIVATE_TreeView-item-content-text')[0] ?? null,
  isDirectory: (_rowEl, _fileNameEl, iconEl) =>
    (iconEl.getAttribute('class') ?? '').includes('octicon-file-directory-'),
  isSubmodule: (_rowEl, _fileNameEl, iconEl) =>
    hasClassToken(iconEl.getAttribute('class') ?? '', 'octicon-file-submodule'),
  open: ':has(.octicon-file-directory-open-fill)',
  isOpen: (rowEl, iconEl) => {
    const cls = iconEl.getAttribute('class') ?? '';
    if (hasClassToken(cls, 'octicon-file-directory-open-fill')) {
      return true;
    }
    if (hasClassToken(cls, 'octicon-file-directory-fill')) {
      return false;
    }
    return (
      rowEl.getElementsByClassName('octicon-file-directory-open-fill').length > 0
    );
  },
};

const GITHUB_SKIP_DESCEND_TAGS = new Set([
  'SVG',
  'PATH',
  'G',
  'CIRCLE',
  'RECT',
  'LINE',
  'POLYGON',
  'POLYLINE',
  'USE',
  'DEFS',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'IMG',
  'PICTURE',
  'VIDEO',
  'AUDIO',
  'CANVAS',
  'IFRAME',
  'BR',
  'HR',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'CODE',
  'PRE',
]);

// Bitmask ancestor flags tracked top-down in a single O(n) pass for GitHub
const GH_FLAG_FILES_UL = 1;
const GH_FLAG_DIFF_TREE = 2;
const GH_FLAG_DIFF_TREE_UL = 4;
const GH_FLAG_FILE_TREE_TAG = 8;
const GH_FLAG_FOLDER_ROW_0 = 16;

function scanGithubDocumentRows(
  root: Element,
  specs: readonly ReplacementSelectorSet[],
  onRow: (rowEl: Element, spec: ReplacementSelectorSet) => void,
): void {
  const specFilesUl = specs[0]!;
  const specDiffTree = specs[1]!;
  const specReactDir = specs[2]!;
  const specFileTree = specs[3]!;
  const specParentDir = specs[4]!;
  const specRelease = specs[5]!;

  const elStack: Element[] = [root];
  const flagStack: number[] = [0];

  while (elStack.length > 0) {
    const el = elStack.pop()!;
    let flags = flagStack.pop()!;

    const tag = el.tagName.toUpperCase();
    if (GITHUB_SKIP_DESCEND_TAGS.has(tag)) {
      continue;
    }

    const id = el.id;
    if (id) {
      if (id === 'diff_file_tree') {
        flags |= GH_FLAG_DIFF_TREE;
      } else if (id === 'folder-row-0') {
        flags |= GH_FLAG_FOLDER_ROW_0;
      }
    }

    if (tag === 'UL') {
      const label = el.getAttribute('aria-label');
      if (label === 'Files') {
        flags |= GH_FLAG_FILES_UL;
      } else if (label === 'File Tree' && (flags & GH_FLAG_DIFF_TREE) !== 0) {
        flags |= GH_FLAG_DIFF_TREE_UL;
      }
    } else if (tag === 'FILE-TREE') {
      flags |= GH_FLAG_FILE_TREE_TAG;
    }

    if (
      (flags & GH_FLAG_FOLDER_ROW_0) !== 0 &&
      el.getAttribute('aria-label') === 'Parent directory'
    ) {
      onRow(el, specParentDir);
      continue;
    }

    const cls = el.getAttribute('class');
    if (cls) {
      if (
        (flags & (GH_FLAG_FILES_UL | GH_FLAG_DIFF_TREE_UL)) !== 0 &&
        hasClassToken(cls, 'PRIVATE_TreeView-item-content')
      ) {
        onRow(
          el,
          (flags & GH_FLAG_DIFF_TREE_UL) !== 0 ? specDiffTree : specFilesUl,
        );
        // Row itself never contains nested rows (child subtrees are sibling <ul>s)
        continue;
      }
      if (hasClassToken(cls, 'react-directory-filename-column')) {
        onRow(el, specReactDir);
        continue;
      }
      if (
        (flags & GH_FLAG_FILE_TREE_TAG) !== 0 &&
        hasClassToken(cls, 'ActionList-content')
      ) {
        onRow(el, specFileTree);
        continue;
      }
      if (tag === 'LI' && hasClassToken(cls, 'Box-row')) {
        if (
          safeQuerySelector(
            el,
            'a[href*="/releases/download/"], a[href*="/archive/refs/tags/"]',
          ) !== null
        ) {
          onRow(el, specRelease);
          continue;
        }
      }
    }

    const children = el.children;
    for (let i = children.length - 1; i >= 0; i--) {
      elStack.push(children[i]!);
      flagStack.push(flags);
    }
  }
}

const GITHUB_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
  {
    ...GITHUB_SIDE_TREE_BASE,
    row: 'ul[aria-label="Files"] .PRIVATE_TreeView-item-content',
    queryRows: (doc, root) => {
      if (!hasAnyClassInRoot(root, 'PRIVATE_TreeView-item-content')) {
        return [];
      }
      if (isDocumentRootScope(doc, root)) {
        return queryRowsInLabeledUl(
          root,
          'Files',
          'PRIVATE_TreeView-item-content',
        );
      }
      if ((root as Element).closest?.('ul[aria-label="Files"]')) {
        return queryByClassFast(root, 'PRIVATE_TreeView-item-content');
      }
      return queryRowsInLabeledUl(
        root,
        'Files',
        'PRIVATE_TreeView-item-content',
      );
    },
  },
  {
    ...GITHUB_SIDE_TREE_BASE,
    row: '#diff_file_tree ul[aria-label="File Tree"] .PRIVATE_TreeView-item-content',
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const container = doc.getElementById('diff_file_tree');
        if (!container) return [];
        return queryRowsInLabeledUl(
          container,
          'File Tree',
          'PRIVATE_TreeView-item-content',
        );
      }
      if (!hasAnyClassInRoot(root, 'PRIVATE_TreeView-item-content')) {
        return [];
      }
      if (
        (root as Element).closest?.('#diff_file_tree ul[aria-label="File Tree"]')
      ) {
        return queryByClassFast(root, 'PRIVATE_TreeView-item-content');
      }
      return queryRowsInLabeledUl(
        root,
        'File Tree',
        'PRIVATE_TreeView-item-content',
        'diff_file_tree',
      );
    },
  },
  {
    row: '.react-directory-filename-column',
    filename: '.react-directory-filename-cell a',
    icon: 'svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('icon-directory'),
    isSubmodule: (_rowEl, fileNameEl) =>
      (fileNameEl.getAttribute('aria-label') ?? '').includes('(Submodule)'),
    queryRows: (_doc, root) =>
      queryByClassFast(root, 'react-directory-filename-column'),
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
    queryRows: (_doc, root) => {
      if (!hasAnyTagInRoot(root, 'file-tree')) {
        return [];
      }
      return safeQuerySelectorAll(root, 'file-tree .ActionList-content');
    },
  },
  {
    row: '#folder-row-0 [aria-label="Parent directory"]',
    filename: 'div',
    icon: 'svg',
    isDirectory: () => true,
    isSubmodule: () => false,
    getFilename: () => '..',
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const folderRow = doc.getElementById('folder-row-0');
        if (!folderRow) return [];
        return safeQuerySelectorAll(
          folderRow,
          '[aria-label="Parent directory"]',
        );
      }
      return safeQuerySelectorAll(
        root,
        '#folder-row-0 [aria-label="Parent directory"]',
      );
    },
  },
  {
    row: 'li.Box-row:has(a[href*="/releases/download/"], a[href*="/archive/refs/tags/"])',
    filename:
      'a[href*="/releases/download/"], a[href*="/archive/refs/tags/"]',
    icon: 'svg:is(.octicon-package, .octicon-file-zip)',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
    queryRows: (_doc, root) => {
      if (!hasAnyClassInRoot(root, 'Box-row')) {
        return [];
      }
      return safeQuerySelectorAll(
        root,
        'li.Box-row:has(a[href*="/releases/download/"], a[href*="/archive/refs/tags/"])',
      );
    },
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'tree-item')
        ? safeQuerySelectorAll(root, '.tree-table .tree-item')
        : [],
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'file-row')
        ? safeQuerySelectorAll(
            root,
            '.file-tree-browser .repository-tree-list .file-row',
          )
        : [],
  },
  {
    row: '.tree-ref-container + div > [data-testid="repository-heading"]',
    filename: 'span',
    icon: 'span svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('folder-icon'),
    isSubmodule: () => false,
    getFilename: (rowEl) => stripLrmAndTrim(rowEl.textContent ?? ''),
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'tree-ref-container')
        ? safeQuerySelectorAll(
            root,
            '.tree-ref-container + div > [data-testid="repository-heading"]',
          )
        : [],
  },
  {
    row: '.blob-content-holder .file-holder .file-header-content',
    filename: '.file-title-name',
    icon: 'span svg:has(use)',
    isDirectory: () => false,
    isSubmodule: () => false,
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'file-header-content')
        ? safeQuerySelectorAll(
            root,
            '.blob-content-holder .file-holder .file-header-content',
          )
        : [],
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'diff-tree-list')
        ? safeQuerySelectorAll(root, '.diff-tree-list .file-row')
        : [],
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
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const table = doc.getElementById('repo-files-table');
        return table ? queryByClassFast(table, 'repo-file-item') : [];
      }
      return safeQuerySelectorAll(root, '#repo-files-table .repo-file-item');
    },
  },
  {
    row: '#repo-files-table .repo-file-line.parent-link',
    filename: CSS_SELECTOR_SELF,
    icon: '.svg',
    isDirectory: () => true,
    isSubmodule: () => false,
    getFilename: () => '..',
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const table = doc.getElementById('repo-files-table');
        return table
          ? safeQuerySelectorAll(table, '.repo-file-line.parent-link')
          : [];
      }
      return safeQuerySelectorAll(
        root,
        '#repo-files-table .repo-file-line.parent-link',
      );
    },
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'view-file-tree-items')
        ? safeQuerySelectorAll(root, '.view-file-tree-items .tree-item')
        : [],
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'diff-file-tree-items')
        ? safeQuerySelectorAll(
            root,
            '.diff-file-tree-items .item-directory, .diff-file-tree-items .item-file',
          )
        : [],
  },
  {
    row: '#release-list .download li',
    filename: 'a',
    icon: 'a svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const list = doc.getElementById('release-list');
        return list ? safeQuerySelectorAll(list, '.download li') : [];
      }
      return safeQuerySelectorAll(root, '#release-list .download li');
    },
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
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const table = doc.getElementById('repo-files-table');
        return table ? queryByClassFast(table, 'entry') : [];
      }
      return safeQuerySelectorAll(root, '#repo-files-table .entry');
    },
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'diff-file-tree-items')
        ? safeQuerySelectorAll(
            root,
            '.diff-file-tree-items .item-directory, .diff-file-tree-items .item-file',
          )
        : [],
  },
  {
    row: '#release-list .download li',
    filename: 'a',
    icon: 'a > svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
    queryRows: (doc, root) => {
      if (isDocumentRootScope(doc, root)) {
        const list = doc.getElementById('release-list');
        return list ? safeQuerySelectorAll(list, '.download li') : [];
      }
      return safeQuerySelectorAll(root, '#release-list .download li');
    },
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'tree-entry') ||
      hasAnyClassInRoot(root, 'tree-file')
        ? safeQuerySelectorAll(
            root,
            '.file-tree .tree-entry, .diff-file-tree .tree-file',
          )
        : [],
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'tree-directory')
        ? safeQuerySelectorAll(root, '.diff-file-tree .tree-directory')
        : [],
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
    queryRows: (_doc, root) =>
      hasAnyClassInRoot(root, 'tree-list')
        ? safeQuerySelectorAll(root, '.tree-list .name')
        : [],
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
 * (or v2 `~0`..`~f`) tokens resolved to the active Catppuccin flavor hex.
 */
export function buildIconVariableRule(
  pack: FileIconsPack,
  iconName: string,
  flavor: FlavorId,
  monochrome: boolean,
): string {
  const resolvedName = ownHas.call(pack.icons, iconName) ? iconName : '_file';
  const rawSvg = pack.icons[resolvedName];
  if (!rawSvg) {
    return '';
  }

  const baseViewBox =
    pack.viewBoxes && ownHas.call(pack.viewBoxes, resolvedName)
      ? pack.viewBoxes[resolvedName]
      : undefined;
  const baseUri = svgToDataUri(
    renderFileIconSvg(rawSvg, flavor, monochrome, baseViewBox),
  );
  let decls = `${ICON_CSS_VAR}:url("${baseUri}");`;

  const openName = `${iconName}_open`;
  if (ownHas.call(pack.icons, openName)) {
    const openSvg = pack.icons[openName];
    if (openSvg) {
      const openViewBox =
        pack.viewBoxes && ownHas.call(pack.viewBoxes, openName)
          ? pack.viewBoxes[openName]
          : undefined;
      const openUri = svgToDataUri(
        renderFileIconSvg(openSvg, flavor, monochrome, openViewBox),
      );
      decls += `${OPEN_ICON_CSS_VAR}:url("${openUri}");`;
    }
  }

  return `[${FILE_ICONS_ATTR}="${iconName}"]{${decls}}`;
}

// ---------------------------------------------------------------------------
// FileExplorerIconsEngine (Lazy Pack Fetch, Incremental Scan & Rule Append)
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
  private rowCache = new WeakMap<Element, CachedRowState>();
  private dirtyRows = new Set<Element>();
  private dirtyRoots = new Set<Element>();
  private needsFullScan = false;

  private styleEl: HTMLStyleElement | null = null;
  private currentCss = '';
  private usingCspFallback = false;

  private syncGeneration = 0;
  private pendingSyncPromise: Promise<void> | null = null;

  private observer: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private rootBodyObserver: MutationObserver | null = null;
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
      this.rowCache = new WeakMap<Element, CachedRowState>();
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
   * Synchronously rescan the document right now (canceling any pending frame batch),
   * leveraging `WeakMap` row caching and incremental `sheet.insertRule()` append.
   */
  public rescanSync(): number {
    this.cancelScheduledScan();
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.needsFullScan = false;
    const pack = this.getCachedPack();
    if (!pack || !this.activeProvider) {
      return 0;
    }
    this.attachObserver();
    return this.scanDocument(pack);
  }

  /**
   * Re-assert `<style id="ctp-file-icons-style">` and body MutationObserver attachment
   * after SPA head or `<body>` swaps (e.g. GitHub Turbo navigations).
   */
  public ensureIntact(): void {
    if (!this.activeProvider) {
      return;
    }
    this.attachObserver();
    if (!this.currentCss) {
      return;
    }
    if (!this.usingCspFallback && (!this.styleEl || !this.styleEl.isConnected)) {
      this.mountStyleCss(this.currentCss);
    }
    this.needsFullScan = true;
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
    this.rowCache = new WeakMap<Element, CachedRowState>();
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.needsFullScan = false;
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
  // Internal Pack Loading, Row Resolution & Incremental Stylesheet Append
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
      this.rowCache = new WeakMap<Element, CachedRowState>();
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

  private ensureIconDefined(pack: FileIconsPack, iconName: string): string | null {
    if (this.usedIcons.has(iconName)) {
      return null;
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
      return rule;
    }
    return null;
  }

  private queryRowsForSpec(
    root: ParentNode,
    spec: ReplacementSelectorSet,
  ): Element[] {
    if (spec.queryRows) {
      return spec.queryRows(this.doc, root);
    }
    return safeQuerySelectorAll(root, spec.row);
  }

  private scanDocument(pack: FileIconsPack, forceFullRebuild = false): number {
    if (!this.activeProvider || this.replacements.length === 0) {
      return 0;
    }

    const root = this.doc.body ?? this.doc.documentElement;
    if (!root) {
      return 0;
    }

    const newRules: string[] = [];
    let styledCount = 0;

    // Single-pass top-down DOM walk for GitHub (checks all 6 selector sets in
    // one pass while skipping SVG/leaf subtrees and matched row interiors).
    if (this.activeProvider === 'github' && this.replacements === GITHUB_REPLACEMENTS) {
      scanGithubDocumentRows(root, this.replacements, (rowEl, spec) => {
        const outcome = this.tagRow(pack, rowEl, spec);
        if (outcome.newRule) {
          newRules.push(outcome.newRule);
        }
        if (outcome.styled) {
          styledCount++;
        }
      });
    } else {
      for (let i = 0; i < this.replacements.length; i++) {
        const spec = this.replacements[i]!;
        const rows = this.queryRowsForSpec(root, spec);
        for (let j = 0; j < rows.length; j++) {
          const rowEl = rows[j]!;
          const outcome = this.tagRow(pack, rowEl, spec);
          if (outcome.newRule) {
            newRules.push(outcome.newRule);
          }
          if (outcome.styled) {
            styledCount++;
          }
        }
      }
    }

    this.applyPendingCssRules(newRules, forceFullRebuild);
    return styledCount;
  }

  private scanDirtyTargets(pack: FileIconsPack): void {
    if (!this.activeProvider || this.replacements.length === 0) {
      return;
    }

    const rowsToCheck = Array.from(this.dirtyRows);
    const rootsToCheck = Array.from(this.dirtyRoots);
    this.dirtyRows.clear();
    this.dirtyRoots.clear();

    const newRules: string[] = [];
    const processedRows = new Set<Element>();

    // 1. Re-tag directly mutated rows using cached spec (O(dirty rows))
    for (let i = 0; i < rowsToCheck.length; i++) {
      const rowEl = rowsToCheck[i]!;
      if (!rowEl.isConnected || processedRows.has(rowEl)) {
        continue;
      }
      const cached = this.rowCache.get(rowEl);
      const spec = cached?.spec ?? this.findMatchingSpecForRow(rowEl);
      if (!spec) {
        continue;
      }
      processedRows.add(rowEl);
      const outcome = this.tagRow(pack, rowEl, spec);
      if (outcome.newRule) {
        newRules.push(outcome.newRule);
      }
    }

    // 2. Scan only newly inserted subtrees that contain provider rows
    for (let i = 0; i < rootsToCheck.length; i++) {
      const subRoot = rootsToCheck[i]!;
      if (!subRoot.isConnected) {
        continue;
      }
      for (let s = 0; s < this.replacements.length; s++) {
        const spec = this.replacements[s]!;
        if (!processedRows.has(subRoot) && safeMatches(subRoot, spec.row)) {
          processedRows.add(subRoot);
          const outcome = this.tagRow(pack, subRoot, spec);
          if (outcome.newRule) {
            newRules.push(outcome.newRule);
          }
        }
        const rows = this.queryRowsForSpec(subRoot, spec);
        for (let j = 0; j < rows.length; j++) {
          const rowEl = rows[j]!;
          if (processedRows.has(rowEl)) {
            continue;
          }
          processedRows.add(rowEl);
          const outcome = this.tagRow(pack, rowEl, spec);
          if (outcome.newRule) {
            newRules.push(outcome.newRule);
          }
        }
      }
    }

    if (newRules.length > 0) {
      this.applyPendingCssRules(newRules, false);
    }
  }

  private findMatchingSpecForRow(rowEl: Element): ReplacementSelectorSet | null {
    for (let i = 0; i < this.replacements.length; i++) {
      const spec = this.replacements[i]!;
      if (safeMatches(rowEl, spec.row)) {
        return spec;
      }
    }
    return null;
  }

  private tagRow(
    pack: FileIconsPack,
    rowEl: Element,
    spec: ReplacementSelectorSet,
  ): { readonly styled: boolean; readonly newRule: string | null } {
    const cached = this.rowCache.get(rowEl);
    let iconEl: Element | null = null;
    let fileNameEl: Element | null = null;

    if (
      cached &&
      cached.spec === spec &&
      cached.iconEl.isConnected &&
      cached.fileNameEl.isConnected &&
      isFastContained(rowEl, cached.iconEl) &&
      isFastContained(rowEl, cached.fileNameEl)
    ) {
      iconEl = cached.iconEl;
      fileNameEl = cached.fileNameEl;
    } else {
      iconEl = spec.findIconEl
        ? spec.findIconEl(rowEl)
        : safeQuerySelector(rowEl, spec.icon);
      if (!iconEl) {
        rowEl.removeAttribute(FILE_ICONS_ATTR);
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
        this.rowCache.delete(rowEl);
        return { styled: false, newRule: null };
      }

      fileNameEl = spec.findFileNameEl
        ? spec.findFileNameEl(rowEl)
        : spec.filename === CSS_SELECTOR_SELF
          ? rowEl
          : safeQuerySelector(rowEl, spec.filename);
      if (!fileNameEl) {
        rowEl.removeAttribute(FILE_ICONS_ATTR);
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
        this.rowCache.delete(rowEl);
        return { styled: false, newRule: null };
      }
    }

    const rawName = spec.getFilename
      ? spec.getFilename(rowEl, fileNameEl, iconEl)
      : extractTailFilename(getFastTextContent(fileNameEl));

    const isDirectory = spec.isDirectory(rowEl, fileNameEl, iconEl);
    const isSubmodule = spec.isSubmodule(rowEl, fileNameEl, iconEl);
    const isSymlink = spec.isSymlink
      ? spec.isSymlink(rowEl, fileNameEl, iconEl)
      : false;

    const openNow =
      (isDirectory || isSubmodule) && spec.open
        ? spec.isOpen
          ? spec.isOpen(rowEl, iconEl)
          : safeMatches(rowEl, spec.open)
        : false;

    // Fast O(1) cache hit: row's name, kind, open state, and tag are completely unchanged!
    if (
      cached &&
      cached.spec === spec &&
      cached.iconEl === iconEl &&
      cached.fileNameEl === fileNameEl &&
      cached.rawName === rawName &&
      cached.isDirectory === isDirectory &&
      cached.isSubmodule === isSubmodule &&
      cached.isSymlink === isSymlink &&
      this.usedIcons.has(cached.iconName) &&
      rowEl.getAttribute(FILE_ICONS_ATTR) === cached.iconName
    ) {
      if (cached.isOpen !== openNow && spec.open) {
        if (openNow) {
          rowEl.setAttribute(FILE_ICONS_OPEN_ATTR, '1');
        } else {
          rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
        }
        this.rowCache.set(rowEl, { ...cached, isOpen: openNow });
      }
      return { styled: true, newRule: null };
    }

    const iconName = this.resolveRowIconName(pack, rawName, {
      isDirectory,
      isSubmodule,
      isSymlink,
    });

    // Ensure CSS variable rule is emitted before tagging the row
    const newRule = this.ensureIconDefined(pack, iconName);

    if (rowEl.getAttribute(FILE_ICONS_ATTR) !== iconName) {
      rowEl.setAttribute(FILE_ICONS_ATTR, iconName);
    }

    if (spec.open) {
      if (openNow) {
        if (rowEl.getAttribute(FILE_ICONS_OPEN_ATTR) !== '1') {
          rowEl.setAttribute(FILE_ICONS_OPEN_ATTR, '1');
        }
      } else if (rowEl.hasAttribute(FILE_ICONS_OPEN_ATTR)) {
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
      }
    }

    this.rowCache.set(rowEl, {
      spec,
      iconEl,
      fileNameEl,
      rawName,
      isDirectory,
      isSubmodule,
      isSymlink,
      isOpen: openNow,
      iconName,
    });

    return { styled: true, newRule };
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

  /**
   * Append newly discovered icon rules incrementally via `sheet.insertRule()`
   * without rebuilding or reparsing the existing `<style>` stylesheet; fall back
   * to full `flushStyleSheet()` on initial mount, flavor/monochrome swaps, or CSP fallback.
   */
  private applyPendingCssRules(
    newRules: readonly string[],
    forceFullRebuild: boolean,
  ): void {
    if (
      forceFullRebuild ||
      !this.currentCss ||
      this.usingCspFallback ||
      !this.styleEl ||
      !this.styleEl.isConnected
    ) {
      this.flushStyleSheet();
      return;
    }

    if (newRules.length === 0) {
      return;
    }

    const sheet = this.styleEl.sheet;
    if (sheet) {
      try {
        for (let i = 0; i < newRules.length; i++) {
          sheet.insertRule(newRules[i]!, sheet.cssRules.length);
        }
        this.currentCss = `${this.currentCss}\n${newRules.join('\n')}`;
        return;
      } catch {
        // Fall through to full textContent update if sheet.insertRule is unsupported.
      }
    }

    this.flushStyleSheet();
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
  // Target-Filtered Frame-Batched MutationObserver (Zero Work on Unrelated DOM)
  // -------------------------------------------------------------------------

  private subtreeContainsMatchingRows(node: Element): boolean {
    for (let i = 0; i < this.replacements.length; i++) {
      const spec = this.replacements[i]!;
      if (safeMatches(node, spec.row)) {
        return true;
      }
      if (this.queryRowsForSpec(node, spec).length > 0) {
        return true;
      }
    }
    return false;
  }

  private attachObserver(): void {
    if (this.disableObserver || typeof MutationObserver === 'undefined') {
      return;
    }
    this.attachRootBodyWatcher();

    const target = this.doc.body ?? this.doc.documentElement;
    if (!target) {
      return;
    }
    if (this.observer) {
      if (this.observedBody === target && target.isConnected) {
        return;
      }
      this.observer.disconnect();
      this.observer = null;
    }
    this.observedBody = target;

    this.observer = new MutationObserver((records) => {
      if (!this.activeProvider) {
        return;
      }

      let foundDirty = false;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i]!;

        if (rec.type === 'characterData') {
          const parent = rec.target.parentElement;
          const taggedRow = parent?.closest(`[${FILE_ICONS_ATTR}]`);
          if (taggedRow) {
            this.dirtyRows.add(taggedRow);
            foundDirty = true;
          }
          continue;
        }

        if (rec.type === 'attributes') {
          const el = rec.target as Element;
          if (
            el.nodeType !== 1 ||
            el.id === FILE_ICONS_STYLE_ID ||
            el.id === STYLE_ELEMENT_ID
          ) {
            continue;
          }
          const taggedRow = el.closest(`[${FILE_ICONS_ATTR}]`);
          if (taggedRow) {
            this.dirtyRows.add(taggedRow);
            foundDirty = true;
          } else if (this.findMatchingSpecForRow(el) !== null) {
            this.dirtyRows.add(el);
            foundDirty = true;
          }
          continue;
        }

        // childList mutation
        const targetEl = rec.target as Element;
        if (
          targetEl.nodeType === 1 &&
          (targetEl.id === FILE_ICONS_STYLE_ID ||
            targetEl.id === STYLE_ELEMENT_ID)
        ) {
          continue;
        }

        if (rec.removedNodes.length > 0 && targetEl.nodeType === 1) {
          const taggedRow = targetEl.closest(`[${FILE_ICONS_ATTR}]`);
          if (taggedRow) {
            this.dirtyRows.add(taggedRow);
            foundDirty = true;
          }
        }

        const added = rec.addedNodes;
        for (let j = 0; j < added.length; j++) {
          const node = added[j];
          if (!node || node.nodeType !== 1) {
            continue;
          }
          const el = node as Element;
          const tag = el.tagName.toUpperCase();
          if (
            tag === 'STYLE' ||
            tag === 'SCRIPT' ||
            el.id === FILE_ICONS_STYLE_ID ||
            el.id === STYLE_ELEMENT_ID
          ) {
            continue;
          }
          const taggedRow = el.closest(`[${FILE_ICONS_ATTR}]`);
          if (taggedRow) {
            this.dirtyRows.add(taggedRow);
            foundDirty = true;
          } else if (this.subtreeContainsMatchingRows(el)) {
            this.dirtyRoots.add(el);
            foundDirty = true;
          }
        }
      }

      if (foundDirty) {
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

  /**
   * Lightweight direct-child-only watcher on `<html>` (zero subtree overhead) so
   * GitHub Turbo `<body>` replacements immediately re-attach the body observer and
   * rescan the new file tree.
   */
  private attachRootBodyWatcher(): void {
    if (
      this.disableObserver ||
      this.rootBodyObserver ||
      typeof MutationObserver === 'undefined'
    ) {
      return;
    }
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    this.rootBodyObserver = new MutationObserver(() => {
      if (!this.activeProvider) {
        return;
      }
      const liveBody = this.doc.body;
      if (liveBody && liveBody !== this.observedBody) {
        this.attachObserver();
        this.needsFullScan = true;
        this.scheduleScan();
      }
    });
    this.rootBodyObserver.observe(root, { childList: true });
  }

  private disconnectObserver(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.rootBodyObserver) {
      this.rootBodyObserver.disconnect();
      this.rootBodyObserver = null;
    }
    this.observedBody = null;
  }

  private scheduleScan(): void {
    if (!this.activeProvider || this.scheduledScanHandle !== null) {
      return;
    }

    const run = () => {
      this.scheduledScanHandle = null;
      const pack = this.getCachedPack();
      if (!pack || !this.activeProvider) {
        return;
      }
      if (this.needsFullScan) {
        this.needsFullScan = false;
        this.dirtyRows.clear();
        this.dirtyRoots.clear();
        this.scanDocument(pack);
      } else {
        this.scanDirtyTargets(pack);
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
