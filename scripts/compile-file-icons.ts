/**
 * Offline Catppuccin Web File Explorer Icons Compiler.
 *
 * Reads vendored CSS-variable SVGs (656 official `catppuccin/vscode-icons` v1.26.0
 * icons) and default associations (2,372 mappings) from
 * `vendor/catppuccin-file-explorer-icons/`, safely minifies SVG whitespace while
 * preserving all path geometry and `var(--vscode-ctp-<color>)` tokens, verifies
 * 100% asset/association/token integrity, and emits the compact single lazy pack:
 *
 *   generated/icons/file-explorer-icons.json
 *
 * Usage:
 *   npx tsx scripts/compile-file-icons.ts           # Compile pack
 *   npx tsx scripts/compile-file-icons.ts --verify  # Compile + strict audit
 *   npx tsx scripts/compile-file-icons.ts --verify-only
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const VENDOR_DIR = path.join(
  ROOT_DIR,
  'vendor',
  'catppuccin-file-explorer-icons',
);
const VENDOR_ICONS_DIR = path.join(VENDOR_DIR, 'icons');
const VENDOR_ASSOCIATIONS_PATH = path.join(VENDOR_DIR, 'associations.json');
const VENDOR_METADATA_PATH = path.join(VENDOR_DIR, 'metadata.json');
const OUTPUT_DIR = path.join(ROOT_DIR, 'generated', 'icons');
const OUTPUT_PACK_PATH = path.join(OUTPUT_DIR, 'file-explorer-icons.json');

export interface FileIconsAssociations {
  readonly fileNames: Readonly<Record<string, string>>;
  readonly fileExtensions: Readonly<Record<string, string>>;
  readonly folderNames: Readonly<Record<string, string>>;
  readonly languageIds: Readonly<Record<string, string>>;
}

export interface FileIconsPack {
  readonly version: 1;
  readonly iconCount: number;
  readonly icons: Readonly<Record<string, string>>;
  readonly associations: FileIconsAssociations;
}

interface VendorMetadata {
  readonly schemaVersion: number;
  readonly counts: {
    readonly icons: number;
    readonly openFolderIcons: number;
    readonly fileNames: number;
    readonly fileExtensions: number;
    readonly folderNames: number;
    readonly languageIds: number;
    readonly totalAssociations: number;
  };
}

const VALID_CATPPUCCIN_COLORS: ReadonlySet<string> = new Set([
  'rosewater',
  'flamingo',
  'pink',
  'mauve',
  'red',
  'maroon',
  'peach',
  'yellow',
  'green',
  'teal',
  'sky',
  'sapphire',
  'blue',
  'lavender',
  'text',
  'subtext1',
  'subtext0',
  'overlay2',
  'overlay1',
  'overlay0',
  'surface2',
  'surface1',
  'surface0',
  'base',
  'mantle',
  'crust',
]);

const REQUIRED_CORE_ICONS = [
  '_file',
  '_folder',
  '_folder_open',
  'folder_git',
  'folder_git_open',
  'symlink',
  'folder_symlink',
  'folder_symlink_open',
] as const;

const REQUIRED_LICENSE_FILES = [
  'LICENSE',
  'COPYING.md',
  'vscode-icons-LICENSE',
] as const;

/**
 * Known non-rendered SVG `<mask style="mask-type:alpha">` / `<clipPath>` hex colors
 * in upstream `catppuccin/vscode-icons` v1.26.0 (never painted directly as colors).
 */
const ALLOWED_NON_RENDERED_HEXES: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  humans: new Set(['#fff']),
  wally: new Set(['#3700ff', '#df8e1d', '#fff']),
};

/**
 * Safely minify an SVG string without altering paths, viewBox, attributes,
 * or `var(--vscode-ctp-<color>)` CSS custom properties.
 */
export function minifySvg(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s+</g, '><')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+\/>/g, '/>')
    .trim();
}

function normalizeAssociationMap(
  raw: Record<string, string>,
  groupName: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const sorted = Object.entries(raw)
    .map(([k, v]) => [k.toLowerCase(), v] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  for (const [key, target] of sorted) {
    if (key in out && out[key] !== target) {
      throw new Error(
        `[compile-file-icons] Lowercase key collision in ${groupName}: "${key}" -> "${out[key]}" vs "${target}"`,
      );
    }
    out[key] = target;
  }
  return out;
}

function loadVendorMetadata(): VendorMetadata {
  if (!fs.existsSync(VENDOR_METADATA_PATH)) {
    throw new Error(
      `[compile-file-icons] Missing vendor metadata: ${VENDOR_METADATA_PATH}`,
    );
  }
  return JSON.parse(
    fs.readFileSync(VENDOR_METADATA_PATH, 'utf8'),
  ) as VendorMetadata;
}

function loadVendorAssociations(): FileIconsAssociations {
  if (!fs.existsSync(VENDOR_ASSOCIATIONS_PATH)) {
    throw new Error(
      `[compile-file-icons] Missing vendor associations: ${VENDOR_ASSOCIATIONS_PATH}`,
    );
  }
  const raw = JSON.parse(
    fs.readFileSync(VENDOR_ASSOCIATIONS_PATH, 'utf8'),
  ) as Record<string, Record<string, string>>;

  return {
    fileNames: normalizeAssociationMap(raw.fileNames ?? {}, 'fileNames'),
    fileExtensions: normalizeAssociationMap(
      raw.fileExtensions ?? {},
      'fileExtensions',
    ),
    folderNames: normalizeAssociationMap(raw.folderNames ?? {}, 'folderNames'),
    languageIds: normalizeAssociationMap(raw.languageIds ?? {}, 'languageIds'),
  };
}

export function buildFileIconsPack(): FileIconsPack {
  if (!fs.existsSync(VENDOR_ICONS_DIR)) {
    throw new Error(
      `[compile-file-icons] Missing vendored icons directory: ${VENDOR_ICONS_DIR}`,
    );
  }

  const svgFiles = fs
    .readdirSync(VENDOR_ICONS_DIR)
    .filter((file) => file.endsWith('.svg'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (svgFiles.length === 0) {
    throw new Error(
      `[compile-file-icons] No SVG files found in ${VENDOR_ICONS_DIR}`,
    );
  }

  const icons: Record<string, string> = {};
  for (const file of svgFiles) {
    const iconName = file.slice(0, -'.svg'.length);
    const rawSvg = fs.readFileSync(path.join(VENDOR_ICONS_DIR, file), 'utf8');
    const minified = minifySvg(rawSvg);
    if (!minified.startsWith('<svg') || !minified.endsWith('</svg>')) {
      throw new Error(
        `[compile-file-icons] Malformed SVG after minification for "${iconName}"`,
      );
    }
    icons[iconName] = minified;
  }

  const associations = loadVendorAssociations();

  return {
    version: 1,
    iconCount: svgFiles.length,
    icons,
    associations,
  };
}

export function verifyFileIconsPack(packPath = OUTPUT_PACK_PATH): {
  readonly iconCount: number;
  readonly openFolderCount: number;
  readonly associationCount: number;
  readonly paletteTokensUsed: readonly string[];
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly deflateBytes: number;
} {
  for (const licenseFile of REQUIRED_LICENSE_FILES) {
    const full = path.join(VENDOR_DIR, licenseFile);
    if (!fs.existsSync(full)) {
      throw new Error(
        `[verify-file-icons] Missing required MIT attribution file: ${full}`,
      );
    }
  }

  if (!fs.existsSync(packPath)) {
    throw new Error(`[verify-file-icons] Missing compiled pack: ${packPath}`);
  }

  const rawJson = fs.readFileSync(packPath, 'utf8');
  const pack = JSON.parse(rawJson) as FileIconsPack;
  const meta = loadVendorMetadata();

  if (pack.version !== 1) {
    throw new Error(
      `[verify-file-icons] Unexpected pack version: ${String(pack.version)}`,
    );
  }

  const iconEntries = Object.entries(pack.icons);
  if (pack.iconCount !== iconEntries.length) {
    throw new Error(
      `[verify-file-icons] iconCount mismatch: header=${pack.iconCount} vs entries=${iconEntries.length}`,
    );
  }
  if (pack.iconCount !== meta.counts.icons) {
    throw new Error(
      `[verify-file-icons] Expected ${meta.counts.icons} icons from metadata.json, found ${pack.iconCount}`,
    );
  }

  // Verify every vendored SVG exists in compiled pack
  const vendoredSvgs = fs
    .readdirSync(VENDOR_ICONS_DIR)
    .filter((f) => f.endsWith('.svg'))
    .map((f) => f.slice(0, -'.svg'.length));

  for (const expectedName of vendoredSvgs) {
    if (!(expectedName in pack.icons)) {
      throw new Error(
        `[verify-file-icons] Vendored SVG "${expectedName}" missing from compiled pack`,
      );
    }
  }

  // Verify required core/special icons
  for (const coreIcon of REQUIRED_CORE_ICONS) {
    if (!(coreIcon in pack.icons)) {
      throw new Error(
        `[verify-file-icons] Missing required core icon "${coreIcon}"`,
      );
    }
  }

  // Verify SVG structure, CSS variable palette tokens, and literal hex allowlist
  const paletteTokensUsed = new Set<string>();
  let openFolderCount = 0;

  for (const [iconName, svg] of iconEntries) {
    if (iconName.endsWith('_open')) {
      openFolderCount++;
    }
    if (!svg.startsWith('<svg') || !svg.endsWith('</svg>')) {
      throw new Error(
        `[verify-file-icons] Invalid SVG markup in "${iconName}"`,
      );
    }

    // Confirm all CSS variable references use valid Catppuccin palette colors
    for (const match of svg.matchAll(/var\(([^)]+)\)/g)) {
      const varExpr = match[1] ?? '';
      const tokenMatch = /^--vscode-ctp-([a-z0-9]+)$/.exec(varExpr);
      if (!tokenMatch) {
        throw new Error(
          `[verify-file-icons] Unexpected CSS var "${varExpr}" in "${iconName}" (expected --vscode-ctp-<color>)`,
        );
      }
      const colorName = tokenMatch[1] ?? '';
      if (!VALID_CATPPUCCIN_COLORS.has(colorName)) {
        throw new Error(
          `[verify-file-icons] Unknown Catppuccin color "${colorName}" in "${iconName}"`,
        );
      }
      paletteTokensUsed.add(colorName);
    }

    // Confirm no unexpected hardcoded hex colors outside non-rendered masks/clipPaths
    const allowedHexes = ALLOWED_NON_RENDERED_HEXES[iconName];
    for (const hexMatch of svg.matchAll(
      /(?:fill|stroke)="(#[0-9a-fA-F]{3,8})"/g,
    )) {
      const hex = (hexMatch[1] ?? '').toLowerCase();
      if (!allowedHexes || !allowedHexes.has(hex)) {
        throw new Error(
          `[verify-file-icons] Unexpected hardcoded hex "${hex}" in "${iconName}"`,
        );
      }
    }
  }

  // Verify all 4 association maps: lowercase keys + valid targets + open folder variants
  const groups = [
    ['fileNames', pack.associations.fileNames],
    ['fileExtensions', pack.associations.fileExtensions],
    ['folderNames', pack.associations.folderNames],
    ['languageIds', pack.associations.languageIds],
  ] as const;

  let associationCount = 0;
  for (const [groupName, record] of groups) {
    for (const [key, iconTarget] of Object.entries(record)) {
      associationCount++;
      if (key !== key.toLowerCase()) {
        throw new Error(
          `[verify-file-icons] Non-lowercase association key "${key}" in ${groupName}`,
        );
      }
      if (!(iconTarget in pack.icons)) {
        throw new Error(
          `[verify-file-icons] Broken association ${groupName}["${key}"] -> "${iconTarget}" (icon not found)`,
        );
      }
      if (groupName === 'folderNames' && !(`${iconTarget}_open` in pack.icons)) {
        throw new Error(
          `[verify-file-icons] Folder association folderNames["${key}"] -> "${iconTarget}" missing open variant "${iconTarget}_open"`,
        );
      }
    }
  }

  if (associationCount !== meta.counts.totalAssociations) {
    throw new Error(
      `[verify-file-icons] Expected ${meta.counts.totalAssociations} associations from metadata.json, found ${associationCount}`,
    );
  }

  const rawBuffer = Buffer.from(rawJson, 'utf8');
  const gzipBuffer = zlib.gzipSync(rawBuffer, { level: 9 });
  const deflateBuffer = zlib.deflateRawSync(rawBuffer, { level: 9 });

  return {
    iconCount: pack.iconCount,
    openFolderCount,
    associationCount,
    paletteTokensUsed: [...paletteTokensUsed].sort(),
    rawBytes: rawBuffer.byteLength,
    gzipBytes: gzipBuffer.byteLength,
    deflateBytes: deflateBuffer.byteLength,
  };
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const verify = args.has('--verify');
  const verifyOnly = args.has('--verify-only');

  const t0 = performance.now();

  if (!verifyOnly) {
    const pack = buildFileIconsPack();
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const serialized = JSON.stringify(pack);
    fs.writeFileSync(OUTPUT_PACK_PATH, serialized, 'utf8');

    const rawBytes = Buffer.byteLength(serialized, 'utf8');
    const deflateBytes = zlib.deflateRawSync(Buffer.from(serialized, 'utf8'), {
      level: 9,
    }).byteLength;
    const elapsedMs = (performance.now() - t0).toFixed(1);

    console.log(
      `[compile-file-icons] Built ${pack.iconCount} icons + ` +
        `${Object.keys(pack.associations.fileNames).length + Object.keys(pack.associations.fileExtensions).length + Object.keys(pack.associations.folderNames).length + Object.keys(pack.associations.languageIds).length} associations ` +
        `-> generated/icons/file-explorer-icons.json in ${elapsedMs}ms`,
    );
    console.log(
      `[compile-file-icons] Raw: ${(rawBytes / 1024).toFixed(1)} KiB | Zipped (DEFLATE-9): ${(deflateBytes / 1024).toFixed(1)} KiB`,
    );
  }

  if (verify || verifyOnly) {
    const report = verifyFileIconsPack(OUTPUT_PACK_PATH);
    console.log(
      `[verify-file-icons] PASSED: ${report.iconCount}/${report.iconCount} SVGs ` +
        `(${report.openFolderCount} open-folder variants), ` +
        `${report.associationCount} associations (0 broken, 0 non-lowercase), ` +
        `${report.paletteTokensUsed.length} Catppuccin tokens, ` +
        `raw=${(report.rawBytes / 1024).toFixed(1)} KiB, ` +
        `gzip=${(report.gzipBytes / 1024).toFixed(1)} KiB, ` +
        `zipped=${(report.deflateBytes / 1024).toFixed(1)} KiB`,
    );
  }
}

main();
