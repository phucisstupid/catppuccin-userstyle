/**
 * UI-only Catppuccin Web File Explorer Icons provider labels, descriptions,
 * and live preview strip specifications.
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

export interface LiveIconPreviewSpec {
  readonly label: string;
  readonly iconId: string;
  readonly genericFallbackId?: string;
}

export const FILE_EXPLORER_PROVIDERS: readonly FileExplorerProviderMeta[] =
  /*#__PURE__*/ Object.freeze([
    /*#__PURE__*/ Object.freeze({
      id: 'github',
      name: 'GitHub',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.github,
      description:
        'Repository side trees, file tables, PR/commit diff trees, and release assets.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'gitlab',
      name: 'GitLab',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.gitlab,
      description:
        'Repository tables, file tree browsers, blob headers, and merge request diffs.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'gitea',
      name: 'Gitea',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.gitea,
      description:
        'Repository file lists, side trees, diff trees, and release downloads.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'forgejo',
      name: 'Forgejo / Codeberg',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.forgejo,
      description:
        'Repository tables, diff trees, and release lists on Codeberg and Forgejo.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'bitbucket',
      name: 'Bitbucket',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.bitbucket,
      description: 'Repository directory tables and file view headers.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'tangled',
      name: 'Tangled',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.tangled,
      description: 'Repository file trees and diff directory views.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'sourcehut',
      name: 'SourceHut',
      hosts: FILE_EXPLORER_PROVIDER_HOSTS.sourcehut,
      description: 'Git and Mercurial repository tree listings on SourceHut.',
    }),
  ]);

export const LIVE_ICON_PREVIEW_SPECS: readonly LiveIconPreviewSpec[] =
  /*#__PURE__*/ Object.freeze([
    /*#__PURE__*/ Object.freeze({
      label: 'src/',
      iconId: 'folder_src_open',
      genericFallbackId: '_folder_open',
    }),
    /*#__PURE__*/ Object.freeze({
      label: '.github/',
      iconId: 'folder_github',
      genericFallbackId: '_folder',
    }),
    /*#__PURE__*/ Object.freeze({ label: 'index.ts', iconId: 'typescript' }),
    /*#__PURE__*/ Object.freeze({ label: 'main.rs', iconId: 'rust' }),
    /*#__PURE__*/ Object.freeze({ label: 'app.py', iconId: 'python' }),
    /*#__PURE__*/ Object.freeze({ label: 'package.json', iconId: 'json' }),
    /*#__PURE__*/ Object.freeze({ label: 'README.md', iconId: 'markdown' }),
    /*#__PURE__*/ Object.freeze({ label: 'Dockerfile', iconId: 'docker' }),
    /*#__PURE__*/ Object.freeze({ label: '.gitignore', iconId: 'git' }),
    /*#__PURE__*/ Object.freeze({ label: 'ci.yml', iconId: 'yaml' }),
  ]);
