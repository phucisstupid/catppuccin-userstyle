/**
 * Platform selector definitions for all 7 supported Web File Explorer providers
 * (`github`, `gitlab`, `gitea`, `forgejo`, `bitbucket`, `tangled`, `sourcehut`)
 * plus self-hosted `custom` domains.
 *
 * Parity target: `catppuccin/web-file-explorer-icons` v1.7.1.
 * Browser baseline: Chrome 121+ / Firefox 140+ (native `:has()`).
 *
 * Shared DOM helpers & single-pass GitHub scanner live in `./dom-helpers.ts`;
 * O(1) MutationObserver pre-filter hints live in `./mutation-hints.ts`.
 */

import { FILE_EXPLORER_PROVIDER_IDS } from '../../shared/file-icons';
import type { FileExplorerProviderId } from '../../shared/types';
import {
  CSS_SELECTOR_SELF,
  extractFilenameFromHref,
  extractTailFilename,
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  getFastTextContent,
  hasAnyClassInRoot,
  hasClassToken,
  isDocumentRootScope,
  isFastContained,
  queryByClassFast,
  queryDiffFileTreeItems,
  queryReleaseDownloadItems,
  queryRowsInAncestor,
  queryRowsInLabeledUl,
  safeMatches,
  safeQuerySelector,
  safeQuerySelectorAll,
  scanGithubDocumentRows,
  stripLrmAndTrim,
  type ProviderMutationHints,
  type ReplacementSelectorSet,
} from './dom-helpers';
import {
  elementMatchesProviderHintShallow,
  getMutationHintsForProvider,
  subtreeMatchesProviderHintFast,
} from './mutation-hints';

export {
  CSS_SELECTOR_SELF,
  elementMatchesProviderHintShallow,
  extractTailFilename,
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  getFastTextContent,
  getMutationHintsForProvider,
  hasClassToken,
  isFastContained,
  safeMatches,
  safeQuerySelector,
  safeQuerySelectorAll,
  scanGithubDocumentRows,
  stripLrmAndTrim,
  subtreeMatchesProviderHintFast,
  type ProviderMutationHints,
  type ReplacementSelectorSet,
};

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
