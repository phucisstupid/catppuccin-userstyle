/**
 * Shared DOM query helpers, filename extractors, selector types, and single-pass
 * O(n) GitHub document scanner for Web File Explorer Icons providers.
 */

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

export function extractFilenameFromHref(el: Element): string {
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

export function isDocumentRootScope(doc: Document, root: ParentNode): boolean {
  return root === doc || root === doc.body || root === doc.documentElement;
}

export function hasAnyClassInRoot(root: ParentNode, className: string): boolean {
  const fn = (root as Element).getElementsByClassName;
  if (typeof fn === 'function') {
    return fn.call(root, className).length > 0;
  }
  return true;
}

export function hasAnyTagInRoot(root: ParentNode, tagName: string): boolean {
  const fn = (root as Element).getElementsByTagName;
  if (typeof fn === 'function') {
    return fn.call(root, tagName).length > 0;
  }
  return true;
}

export function queryByClassFast(root: ParentNode, className: string): Element[] {
  const fn = (root as Element).getElementsByClassName;
  if (typeof fn === 'function') {
    return Array.from(fn.call(root, className));
  }
  return safeQuerySelectorAll(root, `.${className}`);
}

/**
 * Query rows matching `<ancestorSelector> .<rowClass>` across BOTH full-document
 * scans and incremental subtree mutations.
 */
export function queryRowsInAncestor(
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

export function queryDiffFileTreeItems(doc: Document, root: ParentNode): Element[] {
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

export function queryReleaseDownloadItems(
  doc: Document,
  root: ParentNode,
): Element[] {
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

export function queryRowsInLabeledUl(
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
