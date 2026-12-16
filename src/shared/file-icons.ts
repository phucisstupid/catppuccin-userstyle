/**
 * Shared Catppuccin Web File Explorer Icons metadata, provider matcher,
 * vscode-icons file/folder name resolver, and flavor-synced SVG colorizer.
 *
 * Supports both Schema v1 (full `<svg>` + `var(--vscode-ctp-*)` + direct maps)
 * and compact Schema v2 (stripped standard `16x16` `<svg>` wrapper, leading `!`
 * hoisted `<g>`, `~0`..`~f` 16-color tokens, and lazily expanded inverted maps).
 *
 * Pure constants are annotated with `/*#__PURE__*\/` so UI-only provider labels
 * and preview samples tree-shake cleanly out of `content.js`.
 */

import { PALETTES } from './palette';
import type {
  ColorId,
  FileExplorerIconsConfig,
  FileExplorerProviderId,
  FileIconsAssociationsDirect,
  FileIconsPack,
  FlavorId,
  InvertedAssociationMap,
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

/**
 * Exact alphabetical 16-color lookup table for Schema v2 `~0`..`~f` SVG tokens.
 */
export const FILE_ICON_COLOR_TABLE: readonly ColorId[] = /*#__PURE__*/ Object.freeze([
  'blue',      // ~0
  'flamingo',  // ~1
  'green',     // ~2
  'lavender',  // ~3
  'maroon',    // ~4
  'mauve',     // ~5
  'overlay1',  // ~6
  'peach',     // ~7
  'pink',      // ~8
  'red',       // ~9
  'rosewater', // ~a
  'sapphire',  // ~b
  'sky',       // ~c
  'teal',      // ~d
  'text',      // ~e
  'yellow',    // ~f
] as const);

const PROVIDER_ID_SET: ReadonlySet<string> = /*#__PURE__*/ new Set(
  FILE_EXPLORER_PROVIDER_IDS,
);

export function isFileExplorerProviderId(
  value: unknown,
): value is FileExplorerProviderId {
  return typeof value === 'string' && PROVIDER_ID_SET.has(value);
}

export const FILE_EXPLORER_PROVIDERS: readonly FileExplorerProviderMeta[] =
  /*#__PURE__*/ Object.freeze([
    /*#__PURE__*/ Object.freeze({
      id: 'github',
      name: 'GitHub',
      hosts: /*#__PURE__*/ Object.freeze(['github.com']),
      description:
        'Repository side trees, file tables, PR/commit diff trees, and release assets.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'gitlab',
      name: 'GitLab',
      hosts: /*#__PURE__*/ Object.freeze(['gitlab.com']),
      description:
        'Repository tables, file tree browsers, blob headers, and merge request diffs.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'gitea',
      name: 'Gitea',
      hosts: /*#__PURE__*/ Object.freeze(['gitea.com']),
      description:
        'Repository file lists, side trees, diff trees, and release downloads.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'forgejo',
      name: 'Forgejo / Codeberg',
      hosts: /*#__PURE__*/ Object.freeze(['codeberg.org']),
      description:
        'Repository tables, diff trees, and release lists on Codeberg and Forgejo.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'bitbucket',
      name: 'Bitbucket',
      hosts: /*#__PURE__*/ Object.freeze(['bitbucket.org']),
      description: 'Repository directory tables and file view headers.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'tangled',
      name: 'Tangled',
      hosts: /*#__PURE__*/ Object.freeze(['tangled.org']),
      description: 'Repository file trees and diff directory views.',
    }),
    /*#__PURE__*/ Object.freeze({
      id: 'sourcehut',
      name: 'SourceHut',
      hosts: /*#__PURE__*/ Object.freeze(['git.sr.ht', 'hg.sr.ht']),
      description: 'Git and Mercurial repository tree listings on SourceHut.',
    }),
  ]);

export const FILE_ICON_PREVIEW_SAMPLES: readonly string[] =
  /*#__PURE__*/ Object.freeze([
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
  return (
    countEnabledFileExplorerProviders(config) ===
    FILE_EXPLORER_PROVIDER_IDS.length
  );
}

function normalizeHostForIconMatch(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return clean.startsWith('www.') ? clean.slice(4) : clean;
}

// Compact built-in host -> provider table (avoids referencing UI descriptions in content.js)
const BUILTIN_HOST_TO_PROVIDER: Readonly<
  Record<string, FileExplorerProviderId>
> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'gitea.com': 'gitea',
  'codeberg.org': 'forgejo',
  'bitbucket.org': 'bitbucket',
  'tangled.org': 'tangled',
  'git.sr.ht': 'sourcehut',
  'hg.sr.ht': 'sourcehut',
};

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

  const builtinProvider = ownHas.call(BUILTIN_HOST_TO_PROVIDER, host)
    ? BUILTIN_HOST_TO_PROVIDER[host]
    : undefined;
  if (builtinProvider && config.providers[builtinProvider]) {
    return builtinProvider;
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
// Lazy Schema v1 / v2 Association Expansion
// ---------------------------------------------------------------------------

const ownHas = Object.prototype.hasOwnProperty;
const expandedAssociationsCache = new WeakMap<
  FileIconsPack,
  FileIconsAssociationsDirect
>();

function invertAssociationGroup(
  inverted: InvertedAssociationMap,
): Record<string, string> {
  const direct: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const [iconId, keys] of Object.entries(inverted)) {
    if (typeof keys === 'string') {
      direct[keys] = iconId;
    } else if (Array.isArray(keys)) {
      for (let i = 0; i < keys.length; i++) {
        direct[keys[i]!] = iconId;
      }
    }
  }
  return direct;
}

/**
 * Return direct `key -> iconId` association tables for either a Schema v1 or
 * Schema v2 (inverted) `FileIconsPack`, caching v2 expansion once per pack instance.
 */
export function expandFileIconsAssociations(
  pack: FileIconsPack,
): FileIconsAssociationsDirect {
  if (pack.version === 1) {
    return pack.associations as FileIconsAssociationsDirect;
  }

  const cached = expandedAssociationsCache.get(pack);
  if (cached) {
    return cached;
  }

  const inv = pack.associations as {
    readonly fileNames: InvertedAssociationMap;
    readonly fileExtensions: InvertedAssociationMap;
    readonly folderNames: InvertedAssociationMap;
    readonly languageIds: InvertedAssociationMap;
  };

  const expanded: FileIconsAssociationsDirect = {
    fileNames: invertAssociationGroup(inv.fileNames),
    fileExtensions: invertAssociationGroup(inv.fileExtensions),
    folderNames: invertAssociationGroup(inv.folderNames),
    languageIds: invertAssociationGroup(inv.languageIds),
  };

  expandedAssociationsCache.set(pack, expanded);
  return expanded;
}

// ---------------------------------------------------------------------------
// Exact `catppuccin/vscode-icons` File / Folder Name Resolution
// ---------------------------------------------------------------------------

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
    for (const candidate of [
      'symlink',
      'file_symlink',
      'folder_symlink',
      '_file',
    ]) {
      if (hasIcon(pack, candidate)) {
        return candidate;
      }
    }
    return '_file';
  }

  const associations = expandFileIconsAssociations(pack);

  if (kind === 'folder') {
    if (specificFolders && lower) {
      const folderNames = associations.folderNames;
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

  const { fileNames, fileExtensions, languageIds } = associations;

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
// Flavor-Synced SVG Rendering (Schema v1 + v2) & CSP-Safe Data URI Encoding
// ---------------------------------------------------------------------------

const VSCODE_CTP_VAR_REGEX =
  /var\(\s*--vscode-ctp-([a-z0-9]+)(?:\s*,[^)]+)?\)/gi;
const V2_COLOR_TOKEN_REGEX = /~([0-9a-f])/g;
const HOISTED_GROUP_OPEN =
  '<g fill="none" stroke-linecap="round" stroke-linejoin="round">';

const flavorIconColorLut = new Map<FlavorId, readonly string[]>();

function getFlavorIconColorLut(flavor: FlavorId): readonly string[] {
  const cached = flavorIconColorLut.get(flavor);
  if (cached) {
    return cached;
  }
  const colors = PALETTES[flavor].colors;
  const lut = FILE_ICON_COLOR_TABLE.map((colorId) => colors[colorId].hex);
  flavorIconColorLut.set(flavor, lut);
  return lut;
}

/**
 * Render an icon template (Schema v1 full `<svg>` with `var(--vscode-ctp-*)` OR
 * Schema v2 compact inner body with leading `!` group hoist and `~0`..`~f` tokens)
 * into a complete `<svg xmlns="http://www.w3.org/2000/svg" ...>...</svg>` string
 * colored for the active Catppuccin flavor (or monochrome `@text`).
 */
export function renderFileIconSvg(
  svgTemplate: string,
  flavor: FlavorId,
  monochrome = false,
  viewBox?: string,
): string {
  if (!svgTemplate) {
    return '';
  }

  const palette = PALETTES[flavor];
  const fallbackHex = palette.colors.text.hex;

  let body = svgTemplate;
  let wrapped = body.startsWith('<svg');

  if (!wrapped) {
    if (body.charCodeAt(0) === 33 /* '!' */) {
      body = `${HOISTED_GROUP_OPEN}${body.slice(1)}</g>`;
    }
  }

  // Fast Schema v2 `~0`..`~f` substitution
  if (body.includes('~')) {
    if (monochrome) {
      body = body.replace(V2_COLOR_TOKEN_REGEX, fallbackHex);
    } else {
      const lut = getFlavorIconColorLut(flavor);
      body = body.replace(V2_COLOR_TOKEN_REGEX, (_match, hexDigit: string) => {
        const code = hexDigit.charCodeAt(0);
        const idx = code <= 57 ? code - 48 : code - 87;
        return lut[idx] ?? fallbackHex;
      });
    }
  }

  // Schema v1 `var(--vscode-ctp-<color>)` substitution
  if (body.includes('var(--vscode-ctp-')) {
    body = body.replace(
      VSCODE_CTP_VAR_REGEX,
      (_match, rawColor: string) => {
        if (monochrome) {
          return fallbackHex;
        }
        const key = rawColor.toLowerCase() as ColorId;
        const def = ownHas.call(palette.colors, key)
          ? palette.colors[key]
          : undefined;
        return def ? def.hex : fallbackHex;
      },
    );
  }

  if (!wrapped) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox ?? '0 0 16 16'}">${body}</svg>`;
  }

  return body;
}

/**
 * Convenience helper to render a named icon directly from a `FileIconsPack`,
 * automatically applying any custom `pack.viewBoxes[iconName]`.
 */
export function renderPackFileIconSvg(
  pack: FileIconsPack,
  iconName: string,
  flavor: FlavorId,
  monochrome = false,
): string {
  const template = ownHas.call(pack.icons, iconName)
    ? pack.icons[iconName]
    : undefined;
  if (!template) {
    return '';
  }
  const customViewBox =
    pack.viewBoxes && ownHas.call(pack.viewBoxes, iconName)
      ? pack.viewBoxes[iconName]
      : undefined;
  return renderFileIconSvg(template, flavor, monochrome, customViewBox);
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
