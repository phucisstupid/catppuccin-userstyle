/**
 * UI-only Catppuccin Web File Explorer Icons provider labels, descriptions,
 * and preview sample names.
 *
 * Kept separate from `src/shared/file-icons.ts` (and excluded from
 * `src/shared/index.ts`) so zero UI description strings ever bundle into
 * `content.js`, `background.js`, or `popup.js`.
 */

import { FILE_EXPLORER_PROVIDER_HOSTS } from './file-icons';
import type { FileExplorerProviderId } from './types';

export interface FileExplorerProviderMeta {
  readonly id: FileExplorerProviderId;
  readonly name: string;
  readonly hosts: readonly string[];
  readonly description: string;
}

export const FILE_EXPLORER_PROVIDERS: readonly FileExplorerProviderMeta[] =
  Object.freeze([
    Object.freeze({
      id: 'github',
      name: 'GitHub',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.github,
      description:
        'Repository side trees, file tables, PR/commit diff trees, and release assets.',
    }),
    Object.freeze({
      id: 'gitlab',
      name: 'GitLab',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.gitlab,
      description:
        'Repository tables, file tree browsers, blob headers, and merge request diffs.',
    }),
    Object.freeze({
      id: 'gitea',
      name: 'Gitea',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.gitea,
      description:
        'Repository file lists, side trees, diff trees, and release downloads.',
    }),
    Object.freeze({
      id: 'forgejo',
      name: 'Forgejo / Codeberg',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.forgejo,
      description:
        'Repository tables, diff trees, and release lists on Codeberg and Forgejo.',
    }),
    Object.freeze({
      id: 'bitbucket',
      name: 'Bitbucket',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.bitbucket,
      description: 'Repository directory tables and file view headers.',
    }),
    Object.freeze({
      id: 'tangled',
      name: 'Tangled',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.tangled,
      description: 'Repository file trees and diff directory views.',
    }),
    Object.freeze({
      id: 'sourcehut',
      name: 'SourceHut',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.sourcehut,
      description: 'Git and Mercurial repository tree listings on SourceHut.',
    }),
  ]);

export const FILE_ICON_PREVIEW_SAMPLES: readonly string[] = Object.freeze([
  'folder_src_open',
  'typescript',
  'rust',
  'python',
  'json',
  'markdown',
  'docker',
  'git',
]);
