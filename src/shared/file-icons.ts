/**
 * Shared Catppuccin Web File Explorer Icons metadata, provider matcher,
 * vscode-icons file/folder name resolver, and flavor-synced SVG colorizer.
 *
 * Zero SVG payload bloat — actual SVG strings live in the lazy-loaded
 * `icons-pack/file-explorer-icons.json` bundle served by `background.js`.
 */

import { PALETTES } from './palette';
import type {
  ColorId,
  FileExplorerIconsConfig,
  FileExplorerProviderId,
  FileIconsPack,
  FlavorId,
} from './types';

export interface FileExplorerProviderMeta {
  readonly id: FileExplorerProviderId;
  readonly name: string;
  readonly hosts: readonly string[];
  readonly description: string;
}

export const FILE_EXPLORER_PROVIDER_IDS: readonly FileExplorerProviderId[] = [
  'github',
  'gitlab',
  'gitea',
  'forgejo',
  'bitbucket',
  'tangled',
  'sourcehut',
] as const;

const PROVIDER_ID_SET: ReadonlySet<string> = new Set(FILE_EXPLORER_PROVIDER_IDS);

export function isFileExplorerProviderId(
  value: unknown,
): value is FileExplorerProviderId {
  return typeof value === 'string' && PROVIDER_ID_SET.has(value);
}

export const FILE_EXPLORER_PROVIDERS: readonly FileExplorerProviderMeta[] =
  Object.freeze([
    Object.freeze({
      id: 'github',
      name: 'GitHub',
      hosts: Object.freeze(['github.com']),
      description:
        'Repository side trees, file tables, PR/commit diff trees, and release assets.',
    }),
    Object.freeze({
      id: 'gitlab',
      name: 'GitLab',
      hosts: Object.freeze(['gitlab.com']),
      description:
        'Repository tables, file tree browsers, blob headers, and merge request diffs.',
    }),
    Object.freeze({
      id: 'gitea',
      name: 'Gitea',
      hosts: Object.freeze(['gitea.com']),
      description:
        'Repository file lists, side trees, diff trees, and release downloads.',
    }),
    Object.freeze({
      id: 'forgejo',
      name: 'Forgejo / Codeberg',
      hosts: Object.freeze(['codeberg.org']),
      description:
        'Repository tables, diff trees, and release lists on Codeberg and Forgejo.',
    }),
    Object.freeze({
      id: 'bitbucket',
      name: 'Bitbucket',
      hosts: Object.freeze(['bitbucket.org']),
      description: 'Repository directory tables and file view headers.',
    }),
    Object.freeze({
      id: 'tangled',
      name: 'Tangled',
      hosts: Object.freeze(['tangled.org']),
      description: 'Repository file trees and diff directory views.',
    }),
    Object.freeze({
      id: 'sourcehut',
      name: 'SourceHut',
      hosts: Object.freeze(['git.sr.ht', 'hg.sr.ht']),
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

/**
 * Default File Explorer Icons configuration (all 7 platforms & 656 icons enabled by default).
 */
export function createDefaultFileExplorerIconsConfig(): FileExplorerIconsConfig {
  return {
    enabled: true,
    providers: {
      github: true,
      gitlab: true,
      gitea: true,
      forgejo: true,
      bitbucket: true,
      tangled: true,
      sourcehut: true,
    },
    specificFolders: true,
    monochrome: false,
    customDomains: [],
  };
}

export function cloneFileExplorerIconsConfig(
  config: FileExplorerIconsConfig,
): FileExplorerIconsConfig {
  return {
    enabled: config.enabled,
    providers: { ...config.providers },
    specificFolders: config.specificFolders,
    monochrome: config.monochrome,
    customDomains: [...config.customDomains],
  };
}

/**
 * Enable master File Explorer Icons switch AND all 7 built-in git platforms in one step.
 */
export function enableAllFileExplorerIcons(
  current?: Partial<FileExplorerIconsConfig>,
): FileExplorerIconsConfig {
  const base = createDefaultFileExplorerIconsConfig();
  return {
    enabled: true,
    providers: {
      github: true,
      gitlab: true,
      gitea: true,
      forgejo: true,
      bitbucket: true,
      tangled: true,
      sourcehut: true,
    },
    specificFolders: current?.specificFolders ?? base.specificFolders,
    monochrome: current?.monochrome ?? base.monochrome,
    customDomains: current?.customDomains ? [...current.customDomains] : [],
  };
}

/**
 * Disable master File Explorer Icons switch AND all 7 built-in git platforms.
 */
export function disableAllFileExplorerIcons(
  current?: Partial<FileExplorerIconsConfig>,
): FileExplorerIconsConfig {
  const base = createDefaultFileExplorerIconsConfig();
  return {
    enabled: false,
    providers: {
      github: false,
      gitlab: false,
      gitea: false,
      forgejo: false,
      bitbucket: false,
      tangled: false,
      sourcehut: false,
    },
    specificFolders: current?.specificFolders ?? base.specificFolders,
    monochrome: current?.monochrome ?? base.monochrome,
    customDomains: current?.customDomains ? [...current.customDomains] : [],
  };
}

export function countEnabledFileExplorerProviders(
  config: FileExplorerIconsConfig,
): number {
  let count = 0;
  for (const id of FILE_EXPLORER_PROVIDER_IDS) {
    if (config.providers[id]) {
      count++;
    }
  }
  return count;
}

export function areAllFileExplorerProvidersEnabled(
  config: FileExplorerIconsConfig,
): boolean {
  if (!config.enabled) {
    return false;
  }
  return countEnabledFileExplorerProviders(config) === FILE_EXPLORER_PROVIDER_IDS.length;
}

function normalizeHostForIconMatch(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return clean.startsWith('www.') ? clean.slice(4) : clean;
}

// Fast O(1) lookup from normalized built-in host -> provider ID
const BUILTIN_HOST_TO_PROVIDER: ReadonlyMap<string, FileExplorerProviderId> =
  new Map(
    FILE_EXPLORER_PROVIDERS.flatMap((provider) =>
      provider.hosts.map((host) => [normalizeHostForIconMatch(host), provider.id]),
    ),
  );

/**
 * Match a page hostname against enabled File Explorer Icon providers and custom domains.
 * Returns the matched built-in provider ID, `'custom'` for a configured self-hosted domain,
 * or `null` when disabled or unmatched.
 */
export function matchFileExplorerProvider(
  hostname: string,
  config: FileExplorerIconsConfig,
): FileExplorerProviderId | 'custom' | null {
  if (!config.enabled) {
    return null;
  }

  const host = normalizeHostForIconMatch(hostname);
  if (!host) {
    return null;
  }

  const builtinProvider = BUILTIN_HOST_TO_PROVIDER.get(host);
  if (builtinProvider) {
    if (config.providers[builtinProvider]) {
      return builtinProvider;
    }
    // If the user explicitly left this built-in provider off, still check customDomains
    // only if they explicitly added the host there.
  }

  for (let i = 0; i < config.customDomains.length; i++) {
    const domain = normalizeHostForIconMatch(config.customDomains[i]!);
    if (!domain) continue;
    if (host === domain || host.endsWith(`.${domain}`)) {
      return 'custom';
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Exact `catppuccin/vscode-icons` File / Folder Name Resolution
// ---------------------------------------------------------------------------

const ownHas = Object.prototype.hasOwnProperty;

function hasIcon(pack: FileIconsPack, iconId: string): boolean {
  return ownHas.call(pack.icons, iconId);
}

function ownLookup(
  map: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  return ownHas.call(map, key) ? map[key] : undefined;
}

function resolveOpenFolderIcon(
  pack: FileIconsPack,
  baseId: string,
  isOpen: boolean,
): string {
  if (isOpen) {
    const openId = `${baseId}_open`;
    if (hasIcon(pack, openId)) {
      return openId;
    }
  }
  if (hasIcon(pack, baseId)) {
    return baseId;
  }
  if (isOpen && hasIcon(pack, '_folder_open')) {
    return '_folder_open';
  }
  return '_folder';
}

function cleanEntryName(raw: string): string {
  // Strip LRM/RLM bidi markers (e.g. GitLab \u200E), whitespace, and trailing slashes
  return raw
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .trim()
    .replace(/\/+$/, '');
}

export type FileEntryKind = 'file' | 'folder' | 'submodule' | 'symlink';

export interface ResolveFileIconOptions {
  readonly isOpen?: boolean;
  readonly specificFolders?: boolean;
}

/**
 * Resolve a file, folder, submodule, or symlink entry name to a valid icon key
 * inside `pack.icons` following `catppuccin/vscode-icons` resolution precedence.
 */
export function resolveFileIconName(
  pack: FileIconsPack,
  name: string,
  kind: FileEntryKind,
  options: ResolveFileIconOptions = {},
): string {
  const isOpen = Boolean(options.isOpen);
  const specificFolders = options.specificFolders ?? true;
  const cleaned = cleanEntryName(name);
  const lower = cleaned.toLowerCase();

  if (kind === 'submodule') {
    if (specificFolders && hasIcon(pack, 'folder_git')) {
      return resolveOpenFolderIcon(pack, 'folder_git', isOpen);
    }
    return isOpen && hasIcon(pack, '_folder_open') ? '_folder_open' : '_folder';
  }

  if (kind === 'symlink') {
    for (const candidate of ['symlink', 'file_symlink', 'folder_symlink', '_file']) {
      if (hasIcon(pack, candidate)) {
        return candidate;
      }
    }
    return '_file';
  }

  if (kind === 'folder') {
    if (specificFolders && lower) {
      const folderNames = pack.associations.folderNames;
      const candidates: string[] = [lower];
      if (lower.startsWith('.') && lower.length > 1) {
        candidates.push(lower.slice(1));
      }
      // Handle collapsed directory paths like `src/components` (GitHub/GitLab)
      const slashIdx = lower.lastIndexOf('/');
      if (slashIdx !== -1 && slashIdx < lower.length - 1) {
        const tail = lower.slice(slashIdx + 1);
        candidates.push(tail);
        if (tail.startsWith('.') && tail.length > 1) {
          candidates.push(tail.slice(1));
        }
      }

      for (const candidate of candidates) {
        const mapped = ownLookup(folderNames, candidate);
        if (mapped && hasIcon(pack, mapped)) {
          return resolveOpenFolderIcon(pack, mapped, isOpen);
        }
      }
    }

    return isOpen && hasIcon(pack, '_folder_open') ? '_folder_open' : '_folder';
  }

  // kind === 'file'
  const slashIdx = lower.lastIndexOf('/');
  const fileName = slashIdx !== -1 ? lower.slice(slashIdx + 1) : lower;
  if (!fileName) {
    return '_file';
  }

  const { fileNames, fileExtensions, languageIds } = pack.associations;

  // 1. Exact fileName match (e.g. `package.json`, `dockerfile`, `.gitignore`)
  const exactFile = ownLookup(fileNames, fileName);
  if (exactFile && hasIcon(pack, exactFile)) {
    return exactFile;
  }

  // 2. Multi-part extensions from longest to shortest (e.g. `foo.spec.ts` -> `spec.ts` -> `ts`)
  const extensions: string[] = [];
  let dotIdx = fileName.indexOf('.');
  while (dotIdx !== -1 && dotIdx < fileName.length - 1) {
    const ext = fileName.slice(dotIdx + 1);
    if (ext) {
      extensions.push(ext);
      const extMapped = ownLookup(fileExtensions, ext);
      if (extMapped && hasIcon(pack, extMapped)) {
        return extMapped;
      }
    }
    dotIdx = fileName.indexOf('.', dotIdx + 1);
  }

  // 3. Language ID fallback (exact name, then extensions longest-to-shortest)
  const exactLang = ownLookup(languageIds, fileName);
  if (exactLang && hasIcon(pack, exactLang)) {
    return exactLang;
  }
  for (const ext of extensions) {
    const langMapped = ownLookup(languageIds, ext);
    if (langMapped && hasIcon(pack, langMapped)) {
      return langMapped;
    }
  }

  return '_file';
}

// ---------------------------------------------------------------------------
// Flavor-Synced SVG Rendering & CSP-Safe Data URI Encoding
// ---------------------------------------------------------------------------

const VSCODE_CTP_VAR_REGEX =
  /var\(\s*--vscode-ctp-([a-z0-9]+)(?:\s*,[^)]+)?\)/gi;

/**
 * Resolve every `var(--vscode-ctp-<color>)` token inside an upstream CSS-variable
 * SVG template to the active Catppuccin flavor's exact hex color (or `text` hex
 * in monochrome mode), making the SVG valid for both inline DOM and `data:image/svg+xml`.
 */
export function renderFileIconSvg(
  svgTemplate: string,
  flavor: FlavorId,
  monochrome = false,
): string {
  if (!svgTemplate) {
    return '';
  }
  const palette = PALETTES[flavor];
  const fallbackHex = palette.colors.text.hex;

  return svgTemplate.replace(VSCODE_CTP_VAR_REGEX, (_match, rawColor: string) => {
    if (monochrome) {
      return fallbackHex;
    }
    const key = rawColor.toLowerCase() as ColorId;
    const def = ownHas.call(palette.colors, key) ? palette.colors[key] : undefined;
    return def ? def.hex : fallbackHex;
  });
}

/**
 * Encode a compact SVG string into a minimal, CSP-safe `data:image/svg+xml,...` URI.
 */
export function svgToDataUri(svg: string): string {
  const compact = svg.trim().replace(/[\r\n\t]+/g, ' ');
  const encoded = compact
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/"/g, '%22')
    .replace(/&/g, '%26');
  return `data:image/svg+xml,${encoded}`;
}
