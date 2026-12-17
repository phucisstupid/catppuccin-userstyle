/**
 * Platform selector definitions and fast O(1) DOM scanners for all 7 supported
 * Web File Explorer providers (`github`, `gitlab`, `gitea`, `forgejo`, `bitbucket`,
 * `tangled`, `sourcehut`) plus self-hosted `custom` domains.
 *
 * Parity target: `catppuccin/web-file-explorer-icons` v1.7.1.
 * Browser baseline: Chrome 121+ / Firefox 140+ (native `:has()`).
 */

import { FILE_EXPLORER_PROVIDER_IDS } from '../../shared/file-icons';
import type { FileExplorerProviderId } from '../../shared/types';

export const FILE_ICONS_ATTR = 'data-catppuccin-file-explorer-icons';
export const FILE_ICONS_OPEN_ATTR = 'data-ctp-icon-open';
export const CSS_SELECTOR_SELF = '__SELF__';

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

/**
 * Cheap O(1) mutation filter hints used inside `MutationObserver` microtasks so
 * we NEVER run `querySelectorAll` or `:has()` inside observer callbacks.
 */
export interface ProviderMutationHints {
  readonly classTokens: readonly string[];
  readonly tags: readonly string[];
  readonly ids: readonly string[];
  readonly attrs: readonly string[];
  /**
   * Enable bounded shallow `[data-qa]` descendant fallback (Bitbucket & `custom`
   * self-hosted domains where file headers wrap `<div data-qa="bk-file__header">`
   * without fixed classes or `<table>`/`<tr>` ancestors).
   */
  readonly allowDataQaSubtreeFallback?: boolean;
}

// ---------------------------------------------------------------------------
// Filename Extraction & Safe DOM Query Helpers
// ---------------------------------------------------------------------------

export function stripLrmAndTrim(raw: string): string {
  if (raw.includes('\u200e') || raw.includes('\u200f')) {
    return raw.replace(/[\u200e\u200f]/g, '').trim();
  }
  return raw.trim();
}

export function getFastTextContent(el: Element): string {
  const first = el.firstChild;
  if (first && first.nodeType === 3 && first.nextSibling === null) {
    return first.nodeValue ?? '';
  }
  return el.textContent ?? '';
}

export function isFastContained(parent: Element, child: Element): boolean {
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

export function hasClassToken(cls: string, token: string): boolean {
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

export function extractTailFilename(raw: string): string {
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

export function safeQuerySelector(
  root: ParentNode,
  selector: string,
): Element | null {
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

export function safeQuerySelectorAll(
  root: ParentNode,
  selector: string,
): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

export function safeMatches(el: Element, selector: string): boolean {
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

/**
 * Query rows matching `<ancestorSelector> .<rowClass>` across BOTH full-document
 * scans and incremental subtree mutations (where `root` may be the container
 * itself, an expanded subfolder inside the container, or an outer wrapper).
 */
function queryRowsInAncestor(
  doc: Document,
  root: ParentNode,
  ancestorSelector: string,
  rowClass: string,
  fullSelector: string,
): Element[] {
  if (!hasAnyClassInRoot(root, rowClass)) {
    return [];
  }
  if (!isDocumentRootScope(doc, root)) {
    const el = root as Element;
    if (typeof el.closest === 'function' && el.closest(ancestorSelector)) {
      return queryByClassFast(root, rowClass);
    }
  }
  return safeQuerySelectorAll(root, fullSelector);
}

function queryDiffFileTreeItems(doc: Document, root: ParentNode): Element[] {
  if (
    !hasAnyClassInRoot(root, 'item-directory') &&
    !hasAnyClassInRoot(root, 'item-file')
  ) {
    return [];
  }
  if (!isDocumentRootScope(doc, root)) {
    const el = root as Element;
    if (
      typeof el.closest === 'function' &&
      el.closest('.diff-file-tree-items')
    ) {
      return safeQuerySelectorAll(root, '.item-directory, .item-file');
    }
  }
  return safeQuerySelectorAll(
    root,
    '.diff-file-tree-items .item-directory, .diff-file-tree-items .item-file',
  );
}

function queryReleaseDownloadItems(doc: Document, root: ParentNode): Element[] {
  if (isDocumentRootScope(doc, root)) {
    const list = doc.getElementById('release-list');
    return list ? safeQuerySelectorAll(list, '.download li') : [];
  }
  const el = root as Element;
  if (typeof el.closest === 'function') {
    if (el.closest('#release-list .download')) {
      return safeQuerySelectorAll(root, 'li');
    }
    if (el.closest('#release-list')) {
      return safeQuerySelectorAll(root, '.download li');
    }
  }
  return safeQuerySelectorAll(root, '#release-list .download li');
}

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

// ---------------------------------------------------------------------------
// Single-Pass Top-Down GitHub Document Row Scanner (O(n), skips SVG/leaf subtrees)
// ---------------------------------------------------------------------------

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

const GH_FLAG_FILES_UL = 1;
const GH_FLAG_DIFF_TREE = 2;
const GH_FLAG_DIFF_TREE_UL = 4;
const GH_FLAG_FILE_TREE_TAG = 8;
const GH_FLAG_FOLDER_ROW_0 = 16;

export function scanGithubDocumentRows(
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

// ---------------------------------------------------------------------------
// All 7 Provider Replacement Sets
// ---------------------------------------------------------------------------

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

export const GITHUB_REPLACEMENTS: readonly ReplacementSelectorSet[] = [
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
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        'file-tree',
        'ActionList-content',
        'file-tree .ActionList-content',
      ),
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
      if ((root as Element).closest?.('#folder-row-0')) {
        return safeQuerySelectorAll(root, '[aria-label="Parent directory"]');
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
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.tree-table',
        'tree-item',
        '.tree-table .tree-item',
      ),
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
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.file-tree-browser .repository-tree-list',
        'file-row',
        '.file-tree-browser .repository-tree-list .file-row',
      ),
  },
  {
    row: '.tree-ref-container + div > [data-testid="repository-heading"]',
    filename: 'span',
    icon: 'span svg',
    isDirectory: (_rowEl, _fileNameEl, iconEl) =>
      iconEl.classList.contains('folder-icon'),
    isSubmodule: () => false,
    getFilename: (rowEl) => stripLrmAndTrim(rowEl.textContent ?? ''),
    queryRows: (doc, root) => {
      if (!isDocumentRootScope(doc, root)) {
        const el = root as Element;
        if (safeMatches(el, '.tree-ref-container + div')) {
          const out: Element[] = [];
          const children = el.children;
          for (let i = 0; i < children.length; i++) {
            const child = children[i];
            if (child?.getAttribute('data-testid') === 'repository-heading') {
              out.push(child);
            }
          }
          return out;
        }
        return safeQuerySelectorAll(
          root,
          '.tree-ref-container + div > [data-testid="repository-heading"]',
        );
      }
      return hasAnyClassInRoot(root, 'tree-ref-container')
        ? safeQuerySelectorAll(
            root,
            '.tree-ref-container + div > [data-testid="repository-heading"]',
          )
        : [];
    },
  },
  {
    row: '.blob-content-holder .file-holder .file-header-content',
    filename: '.file-title-name',
    icon: 'span svg:has(use)',
    isDirectory: () => false,
    isSubmodule: () => false,
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.blob-content-holder .file-holder',
        'file-header-content',
        '.blob-content-holder .file-holder .file-header-content',
      ),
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
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.diff-tree-list',
        'file-row',
        '.diff-tree-list .file-row',
      ),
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
      return queryRowsInAncestor(
        doc,
        root,
        '#repo-files-table',
        'repo-file-item',
        '#repo-files-table .repo-file-item',
      );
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
      if ((root as Element).closest?.('#repo-files-table')) {
        return safeQuerySelectorAll(root, '.repo-file-line.parent-link');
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
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.view-file-tree-items',
        'tree-item',
        '.view-file-tree-items .tree-item',
      ),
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
    queryRows: queryDiffFileTreeItems,
  },
  {
    row: '#release-list .download li',
    filename: 'a',
    icon: 'a svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
    queryRows: queryReleaseDownloadItems,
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
      return queryRowsInAncestor(
        doc,
        root,
        '#repo-files-table',
        'entry',
        '#repo-files-table .entry',
      );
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
    queryRows: queryDiffFileTreeItems,
  },
  {
    row: '#release-list .download li',
    filename: 'a',
    icon: 'a > svg',
    isDirectory: () => false,
    isSubmodule: () => false,
    getFilename: (_rowEl, fileNameEl) => extractFilenameFromHref(fileNameEl),
    queryRows: queryReleaseDownloadItems,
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
    // Flat standard CSS (Chrome 121+ / Firefox 140+ (:has()); no CSS Nesting required)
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
    queryRows: (doc, root) => {
      const hasEntry = hasAnyClassInRoot(root, 'tree-entry');
      const hasFile = hasAnyClassInRoot(root, 'tree-file');
      if (!hasEntry && !hasFile) {
        return [];
      }
      if (!isDocumentRootScope(doc, root)) {
        const el = root as Element;
        if (typeof el.closest === 'function') {
          const inFileTree = hasEntry && Boolean(el.closest('.file-tree'));
          const inDiffTree = hasFile && Boolean(el.closest('.diff-file-tree'));
          if (inFileTree && inDiffTree) {
            return safeQuerySelectorAll(root, '.tree-entry, .tree-file');
          }
          if (inFileTree) {
            return queryByClassFast(root, 'tree-entry');
          }
          if (inDiffTree) {
            return queryByClassFast(root, 'tree-file');
          }
        }
      }
      return safeQuerySelectorAll(
        root,
        '.file-tree .tree-entry, .diff-file-tree .tree-file',
      );
    },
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
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.diff-file-tree',
        'tree-directory',
        '.diff-file-tree .tree-directory',
      ),
    styles: `.diff-file-tree .tree-directory[${FILE_ICONS_ATTR}] .tree-name::before{width:14px;height:14px;margin-right:8px;vertical-align:-2px;}`,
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
      Boolean(rowEl.previousElementSibling?.querySelector('[title="120000"]')),
    getFilename: (_rowEl, fileNameEl) =>
      stripLrmAndTrim(fileNameEl.textContent ?? '').replace(/\/+$/, ''),
    queryRows: (doc, root) =>
      queryRowsInAncestor(
        doc,
        root,
        '.tree-list',
        'name',
        '.tree-list .name',
      ),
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
// O(1) MutationObserver Pre-Filter Hints (Zero `querySelectorAll` / `:has()`!)
// ---------------------------------------------------------------------------

const PROVIDER_MUTATION_HINTS: Readonly<
  Record<FileExplorerProviderId, ProviderMutationHints>
> = Object.freeze({
  github: {
    classTokens: [
      'PRIVATE_TreeView-item-content',
      'react-directory-filename-column',
      'ActionList-content',
      'Box-row',
    ],
    tags: ['FILE-TREE'],
    ids: ['diff_file_tree', 'folder-row-0'],
    attrs: ['aria-label'],
  },
  gitlab: {
    classTokens: [
      'tree-item',
      'file-row',
      'tree-ref-container',
      'file-header-content',
      'diff-tree-list',
    ],
    tags: [],
    ids: [],
    attrs: ['data-testid'],
  },
  gitea: {
    classTokens: [
      'repo-file-item',
      'repo-file-line',
      'tree-item',
      'item-directory',
      'item-file',
      'download',
    ],
    tags: [],
    ids: ['repo-files-table', 'release-list'],
    attrs: [],
  },
  forgejo: {
    classTokens: ['entry', 'item-directory', 'item-file', 'download'],
    tags: [],
    ids: ['repo-files-table', 'release-list'],
    attrs: [],
  },
  bitbucket: {
    classTokens: [],
    tags: ['TR', 'TABLE'],
    ids: [],
    attrs: ['data-qa'],
    allowDataQaSubtreeFallback: true,
  },
  tangled: {
    classTokens: ['tree-entry', 'tree-file', 'tree-directory'],
    tags: [],
    ids: [],
    attrs: ['data-kind'],
  },
  sourcehut: {
    classTokens: ['tree-list', 'name'],
    tags: [],
    ids: [],
    attrs: [],
  },
});

const ALL_PROVIDER_HINTS: ProviderMutationHints = Object.freeze({
  classTokens: Array.from(
    new Set(
      FILE_EXPLORER_PROVIDER_IDS.flatMap(
        (id) => PROVIDER_MUTATION_HINTS[id].classTokens,
      ),
    ),
  ),
  tags: Array.from(
    new Set(
      FILE_EXPLORER_PROVIDER_IDS.flatMap((id) => PROVIDER_MUTATION_HINTS[id].tags),
    ),
  ),
  ids: Array.from(
    new Set(
      FILE_EXPLORER_PROVIDER_IDS.flatMap((id) => PROVIDER_MUTATION_HINTS[id].ids),
    ),
  ),
  attrs: Array.from(
    new Set(
      FILE_EXPLORER_PROVIDER_IDS.flatMap(
        (id) => PROVIDER_MUTATION_HINTS[id].attrs,
      ),
    ),
  ),
  allowDataQaSubtreeFallback: FILE_EXPLORER_PROVIDER_IDS.some((id) =>
    Boolean(PROVIDER_MUTATION_HINTS[id].allowDataQaSubtreeFallback),
  ),
});

export function getMutationHintsForProvider(
  provider: FileExplorerProviderId | 'custom',
): ProviderMutationHints {
  return provider === 'custom'
    ? ALL_PROVIDER_HINTS
    : PROVIDER_MUTATION_HINTS[provider];
}

/**
 * O(1) shallow check on a single mutated element — NEVER invokes `querySelectorAll`
 * or `:has()` inside `MutationObserver` microtasks.
 */
export function elementMatchesProviderHintShallow(
  el: Element,
  hints: ProviderMutationHints,
): boolean {
  const id = el.id;
  if (id) {
    for (let i = 0; i < hints.ids.length; i++) {
      if (id === hints.ids[i]) return true;
    }
  }
  const tag = el.tagName.toUpperCase();
  for (let i = 0; i < hints.tags.length; i++) {
    if (tag === hints.tags[i]) return true;
  }
  const cls = el.getAttribute('class');
  if (cls) {
    for (let i = 0; i < hints.classTokens.length; i++) {
      if (hasClassToken(cls, hints.classTokens[i]!)) return true;
    }
  }
  for (let i = 0; i < hints.attrs.length; i++) {
    const attr = hints.attrs[i]!;
    if (attr === 'aria-label') {
      if (el.getAttribute('aria-label') === 'Parent directory') return true;
    } else if (el.hasAttribute(attr)) {
      return true;
    }
  }
  return false;
}

function hasDataQaInSubtreeBounded(el: Element, maxInspect = 64): boolean {
  const stack: Element[] = [];
  const firstChildren = el.children;
  for (let i = firstChildren.length - 1; i >= 0; i--) {
    const child = firstChildren[i];
    if (child) stack.push(child);
  }
  let inspected = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.hasAttribute('data-qa')) {
      return true;
    }
    inspected++;
    if (inspected >= maxInspect) {
      return true;
    }
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }
  return false;
}

/**
 * Cheap subtree hint check for `childList` added nodes using native O(1)
 * `getElementsByClassName` / `getElementsByTagName` (zero `querySelectorAll`
 * or `:has()` calls inside the `MutationObserver` microtask).
 */
export function subtreeMatchesProviderHintFast(
  el: Element,
  hints: ProviderMutationHints,
): boolean {
  if (elementMatchesProviderHintShallow(el, hints)) {
    return true;
  }
  if (el.childElementCount === 0) {
    return false;
  }
  for (let i = 0; i < hints.classTokens.length; i++) {
    if (hasAnyClassInRoot(el, hints.classTokens[i]!)) {
      return true;
    }
  }
  for (let i = 0; i < hints.tags.length; i++) {
    if (hasAnyTagInRoot(el, hints.tags[i]!)) {
      return true;
    }
  }
  if (hints.attrs.length > 0) {
    const directChildren = el.children;
    const limit = Math.min(directChildren.length, 16);
    for (let i = 0; i < limit; i++) {
      const child = directChildren[i];
      if (child && elementMatchesProviderHintShallow(child, hints)) {
        return true;
      }
    }
  }
  if (hints.allowDataQaSubtreeFallback) {
    // Bitbucket & custom domains use `[data-qa]` containers without fixed classes
    return hasDataQaInSubtreeBounded(el);
  }
  return false;
}
