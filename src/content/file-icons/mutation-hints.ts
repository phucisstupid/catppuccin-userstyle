/**
 * O(1) MutationObserver pre-filter hints for all 7 supported Git file-explorer
 * providers (zero `querySelectorAll` or `:has()` calls inside observer microtasks).
 */

import { FILE_EXPLORER_PROVIDER_IDS } from '../../shared/file-icons';
import type { FileExplorerProviderId } from '../../shared/types';
import {
  hasAnyClassInRoot,
  hasAnyTagInRoot,
  hasClassToken,
  type ProviderMutationHints,
} from './dom-helpers';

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
 * `getElementsByClassName` / `getElementsByTagName`.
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
    return hasDataQaInSubtreeBounded(el);
  }
  return false;
}
