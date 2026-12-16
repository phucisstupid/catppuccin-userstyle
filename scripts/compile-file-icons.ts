/**
 * Offline Catppuccin Web File Explorer Icons Compiler (Schema v2).
 *
 * Reads vendored CSS-variable SVGs (656 official `catppuccin/vscode-icons` v1.26.0
 * icons) and default associations (2,372 mappings) from
 * `vendor/catppuccin-file-explorer-icons/`, safely encodes them into compact
 * lossless Schema v2 (`generated/icons/file-explorer-icons.json`):
 *   - Strips standard `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">...</svg>`
 *     wrapper (recording custom `viewBoxes` only for non-`0 0 16 16` icons)
 *   - Hoists common `<g fill="none" stroke-linecap="round" stroke-linejoin="round">...</g>`
 *     wrapper into a single leading `!` marker
 *   - Replaces verbose `var(--vscode-ctp-<color>)` with 2-char `~0`..`~f` tokens
 *     indexed by `FILE_ICON_COLOR_TABLE` (16 Catppuccin palette colors)
 *   - Inverts association maps (`icon -> key | key[]`) for compact JSON & fast
 *     lazy expansion via `expandFileIconsAssociations()`
 *
 * Usage:
 *   npx tsx scripts/compile-file-icons.ts           # Compile pack
 *   npx tsx scripts/compile-file-icons.ts --verify  # Compile + strict 656x4 round-trip audit
 *   npx tsx scripts/compile-file-icons.ts --verify-only
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  expandFileIconsAssociations,
  FILE_ICON_COLOR_TABLE,
  renderFileIconSvg,
  renderPackFileIconSvg,
  resolveFileIconName,
  svgToDataUri,
} from '../src/shared/file-icons';
import { FLAVOR_IDS } from '../src/shared/palette';
import type {
  FileIconsAssociationsDirect,
  FileIconsAssociationsInverted,
  FileIconsPack,
  InvertedAssociationMap,
} from '../src/shared/types';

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

const COLOR_TO_HEX_INDEX: ReadonlyMap<string, string> = new Map(
  FILE_ICON_COLOR_TABLE.map((colorId, idx) => [colorId, idx.toString(16)]),
);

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

const SVG_OPEN_REGEX =
  /^<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"(?:\s+width="[^"]+")?(?:\s+height="[^"]+")?\s+viewBox="([^"]+)">/;
const SVG_CLOSE = '</svg>';
const HOISTED_GROUP_OPEN =
  '<g fill="none" stroke-linecap="round" stroke-linejoin="round">';
const HOISTED_GROUP_CLOSE = '</g>';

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

function encodeSvgV2(
  iconName: string,
  minifiedSvg: string,
): { readonly encoded: string; readonly customViewBox?: string } {
  if (!minifiedSvg.startsWith('<svg') || !minifiedSvg.endsWith(SVG_CLOSE)) {
    throw new Error(
      `[compile-file-icons] Malformed SVG after minification for "${iconName}"`,
    );
  }
  if (minifiedSvg.includes('~')) {
    throw new Error(
      `[compile-file-icons] Unexpected "~" character in vendored SVG "${iconName}"`,
    );
  }

  // Validate all CSS var() references and compact to ~0..~f tokens
  const tokenized = minifiedSvg.replace(/var\(([^)]+)\)/g, (_m, expr: string) => {
    const tokenMatch = /^--vscode-ctp-([a-z0-9]+)$/.exec(expr.trim());
    if (!tokenMatch) {
      throw new Error(
        `[compile-file-icons] Unexpected CSS var "${expr}" in "${iconName}" (expected --vscode-ctp-<color>)`,
      );
    }
    const colorName = tokenMatch[1]!;
    const hexDigit = COLOR_TO_HEX_INDEX.get(colorName);
    if (hexDigit === undefined) {
      throw new Error(
        `[compile-file-icons] Color "${colorName}" in "${iconName}" is not in FILE_ICON_COLOR_TABLE`,
      );
    }
    return `~${hexDigit}`;
  });

  // Validate no unexpected hardcoded hex colors outside non-rendered masks/clipPaths
  const allowedHexes = ALLOWED_NON_RENDERED_HEXES[iconName];
  for (const hexMatch of tokenized.matchAll(
    /(?:fill|stroke)="(#[0-9a-fA-F]{3,8})"/g,
  )) {
    const hex = (hexMatch[1] ?? '').toLowerCase();
    if (!allowedHexes || !allowedHexes.has(hex)) {
      throw new Error(
        `[compile-file-icons] Unexpected hardcoded hex "${hex}" in "${iconName}"`,
      );
    }
  }

  // Strip outer <svg xmlns="..." ... viewBox="...">...</svg> wrapper
  const openMatch = SVG_OPEN_REGEX.exec(tokenized);
  if (!openMatch) {
    // Unusual SVG root attributes: keep full <svg> safely
    return { encoded: tokenized };
  }

  const viewBox = openMatch[1]!;
  let inner = tokenized.slice(openMatch[0].length, -SVG_CLOSE.length);

  // Hoist common `<g fill="none" stroke-linecap="round" stroke-linejoin="round">...</g>`
  if (
    !inner.startsWith('!') &&
    inner.startsWith(HOISTED_GROUP_OPEN) &&
    inner.endsWith(HOISTED_GROUP_CLOSE)
  ) {
    const insideGroup = inner.slice(
      HOISTED_GROUP_OPEN.length,
      -HOISTED_GROUP_CLOSE.length,
    );
    if (!insideGroup.includes('<g') && !insideGroup.includes('</g>')) {
      inner = `!${insideGroup}`;
    }
  }

  if (viewBox !== '0 0 16 16') {
    return { encoded: inner, customViewBox: viewBox };
  }
  return { encoded: inner };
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

function invertAssociationMap(
  direct: Readonly<Record<string, string>>,
): InvertedAssociationMap {
  const grouped = new Map<string, string[]>();
  for (const [key, iconId] of Object.entries(direct)) {
    const list = grouped.get(iconId);
    if (list) list.push(key);
    else grouped.set(iconId, [key]);
  }
  const out: Record<string, string | readonly string[]> = {};
  const sortedIcons = [...grouped.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const iconId of sortedIcons) {
    const keys = grouped.get(iconId)!;
    out[iconId] = keys.length === 1 ? keys[0]! : keys;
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

function loadVendorAssociationsDirect(): FileIconsAssociationsDirect {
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
  const viewBoxes: Record<string, string> = {};

  for (const file of svgFiles) {
    const iconName = file.slice(0, -'.svg'.length);
    const rawSvg = fs.readFileSync(path.join(VENDOR_ICONS_DIR, file), 'utf8');
    const minified = minifySvg(rawSvg);
    const { encoded, customViewBox } = encodeSvgV2(iconName, minified);
    icons[iconName] = encoded;
    if (customViewBox) {
      viewBoxes[iconName] = customViewBox;
    }
  }

  const directAssociations = loadVendorAssociationsDirect();
  const associations: FileIconsAssociationsInverted = {
    fileNames: invertAssociationMap(directAssociations.fileNames),
    fileExtensions: invertAssociationMap(directAssociations.fileExtensions),
    folderNames: invertAssociationMap(directAssociations.folderNames),
    languageIds: invertAssociationMap(directAssociations.languageIds),
  };

  return {
    version: 2,
    iconCount: svgFiles.length,
    icons,
    ...(Object.keys(viewBoxes).length > 0 ? { viewBoxes } : {}),
    associations,
  };
}

export function verifyFileIconsPack(packPath = OUTPUT_PACK_PATH): {
  readonly iconCount: number;
  readonly openFolderCount: number;
  readonly customViewBoxCount: number;
  readonly hoistedGroupCount: number;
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

  if (pack.version !== 2) {
    throw new Error(
      `[verify-file-icons] Expected Schema v2 pack, got version=${String(pack.version)}`,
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

  // Verify every vendored SVG exists and round-trips 100.000% identically across all 4 flavors + monochrome!
  const vendoredSvgs = fs
    .readdirSync(VENDOR_ICONS_DIR)
    .filter((f) => f.endsWith('.svg'))
    .sort();

  const paletteTokensUsed = new Set<string>();
  let openFolderCount = 0;
  let hoistedGroupCount = 0;

  for (const file of vendoredSvgs) {
    const iconName = file.slice(0, -'.svg'.length);
    const encoded = pack.icons[iconName];
    if (typeof encoded !== 'string' || encoded.length === 0) {
      throw new Error(
        `[verify-file-icons] Vendored SVG "${iconName}" missing from compiled pack`,
      );
    }
    if (iconName.endsWith('_open')) openFolderCount++;
    if (encoded.startsWith('!')) hoistedGroupCount++;

    for (const m of encoded.matchAll(/~([0-9a-f])/g)) {
      const idx = parseInt(m[1]!, 16);
      const colorName = FILE_ICON_COLOR_TABLE[idx];
      if (!colorName) {
        throw new Error(
          `[verify-file-icons] Out-of-range v2 token "~${m[1]}" in "${iconName}"`,
        );
      }
      paletteTokensUsed.add(colorName);
    }

    // Exact round-trip check against raw vendored SVG rendered via v1 path
    const rawMinified = minifySvg(
      fs.readFileSync(path.join(VENDOR_ICONS_DIR, file), 'utf8'),
    );
    const normalizedExpectedTemplate = rawMinified.replace(
      SVG_OPEN_REGEX,
      (_m, vb: string) =>
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}">`,
    );

    for (const flavor of FLAVOR_IDS) {
      for (const mono of [false, true]) {
        const expected = renderFileIconSvg(
          normalizedExpectedTemplate,
          flavor,
          mono,
        );
        const actual = renderPackFileIconSvg(pack, iconName, flavor, mono);
        if (actual !== expected) {
          throw new Error(
            `[verify-file-icons] Round-trip mismatch for "${iconName}" (${flavor}, mono=${mono}):\n  expected: ${expected.slice(0, 140)}\n  actual:   ${actual.slice(0, 140)}`,
          );
        }
        if (actual.includes('var(--vscode-ctp-') || /~[0-9a-f]/.test(actual)) {
          throw new Error(
            `[verify-file-icons] Unresolved token leaked in rendered "${iconName}" (${flavor})`,
          );
        }
      }
    }

    const uri = svgToDataUri(renderPackFileIconSvg(pack, iconName, 'mocha'));
    if (!uri.startsWith('data:image/svg+xml,%3Csvg')) {
      throw new Error(
        `[verify-file-icons] Invalid data URI generated for "${iconName}"`,
      );
    }
  }

  for (const coreIcon of REQUIRED_CORE_ICONS) {
    if (!(coreIcon in pack.icons)) {
      throw new Error(
        `[verify-file-icons] Missing required core icon "${coreIcon}"`,
      );
    }
  }

  // Verify v2 inverted associations expand 100% identically to vendor associations.json
  const expectedDirect = loadVendorAssociationsDirect();
  const expanded = expandFileIconsAssociations(pack);

  const groups = [
    ['fileNames', expanded.fileNames, expectedDirect.fileNames],
    ['fileExtensions', expanded.fileExtensions, expectedDirect.fileExtensions],
    ['folderNames', expanded.folderNames, expectedDirect.folderNames],
    ['languageIds', expanded.languageIds, expectedDirect.languageIds],
  ] as const;

  let associationCount = 0;
  for (const [groupName, actualMap, expectedMap] of groups) {
    const actualKeys = Object.keys(actualMap);
    const expectedKeys = Object.keys(expectedMap);
    if (actualKeys.length !== expectedKeys.length) {
      throw new Error(
        `[verify-file-icons] Expanded ${groupName} count mismatch: ${actualKeys.length} vs ${expectedKeys.length}`,
      );
    }
    for (const key of expectedKeys) {
      associationCount++;
      if (key !== key.toLowerCase()) {
        throw new Error(
          `[verify-file-icons] Non-lowercase key "${key}" in ${groupName}`,
        );
      }
      const target = actualMap[key];
      if (target !== expectedMap[key]) {
        throw new Error(
          `[verify-file-icons] Association mismatch in ${groupName}["${key}"]: "${target}" vs "${expectedMap[key]}"`,
        );
      }
      if (!target || !(target in pack.icons)) {
        throw new Error(
          `[verify-file-icons] Broken association ${groupName}["${key}"] -> "${target}"`,
        );
      }
      if (groupName === 'folderNames' && !(`${target}_open` in pack.icons)) {
        throw new Error(
          `[verify-file-icons] Folder "${target}" missing open variant "${target}_open"`,
        );
      }
    }
  }

  if (associationCount !== meta.counts.totalAssociations) {
    throw new Error(
      `[verify-file-icons] Expected ${meta.counts.totalAssociations} associations, got ${associationCount}`,
    );
  }

  // Sanity-check resolver against expanded v2 pack
  const resolverChecks: ReadonlyArray<[string, 'file' | 'folder' | 'submodule' | 'symlink', boolean, string]> = [
    ['index.ts', 'file', false, 'typescript'],
    ['Cargo.toml', 'file', false, 'cargo'],
    ['src', 'folder', true, 'folder_src_open'],
    ['.github', 'folder', false, 'folder_github'],
    ['submod', 'submodule', false, 'folder_git'],
    ['link.sh', 'symlink', false, 'symlink'],
  ];
  for (const [name, kind, isOpen, expectedIcon] of resolverChecks) {
    const resolved = resolveFileIconName(pack, name, kind, {
      isOpen,
      specificFolders: true,
    });
    if (resolved !== expectedIcon) {
      throw new Error(
        `[verify-file-icons] resolveFileIconName("${name}", "${kind}", open=${isOpen}) = "${resolved}" (expected "${expectedIcon}")`,
      );
    }
  }

  const rawBuffer = Buffer.from(rawJson, 'utf8');
  const gzipBuffer = zlib.gzipSync(rawBuffer, { level: 9 });
  const deflateBuffer = zlib.deflateRawSync(rawBuffer, { level: 9 });

  return {
    iconCount: pack.iconCount,
    openFolderCount,
    customViewBoxCount: Object.keys(pack.viewBoxes ?? {}).length,
    hoistedGroupCount,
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

    // Stage output to a temp file and verify BEFORE promoting to
    // `generated/icons/file-explorer-icons.json` so a failed `--verify` never
    // leaves corrupted or unverified artifacts in `generated/`.
    const tmpPath = path.join(
      OUTPUT_DIR,
      `.file-explorer-icons.${process.pid}.${Date.now()}.tmp.json`,
    );
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');

      const rawBytes = Buffer.byteLength(serialized, 'utf8');
      const deflateBytes = zlib.deflateRawSync(
        Buffer.from(serialized, 'utf8'),
        { level: 9 },
      ).byteLength;
      const elapsedMs = (performance.now() - t0).toFixed(1);

      console.log(
        `[compile-file-icons] Built Schema v2 pack (${pack.iconCount} icons, ` +
          `${Object.keys(pack.viewBoxes ?? {}).length} custom viewBoxes) ` +
          `-> generated/icons/file-explorer-icons.json in ${elapsedMs}ms`,
      );
      console.log(
        `[compile-file-icons] Raw: ${(rawBytes / 1024).toFixed(1)} KiB | Zipped (DEFLATE-9): ${(deflateBytes / 1024).toFixed(1)} KiB`,
      );

      if (verify) {
        const report = verifyFileIconsPack(tmpPath);
        console.log(
          `[verify-file-icons] PASSED: ${report.iconCount}/${report.iconCount} SVGs x 4 flavors x mono round-trip ` +
            `(${report.openFolderCount} open-folder, ${report.hoistedGroupCount} hoisted-<g>, ${report.customViewBoxCount} custom-viewBox), ` +
            `${report.associationCount} associations, ${report.paletteTokensUsed.length} tokens, ` +
            `raw=${(report.rawBytes / 1024).toFixed(1)} KiB, gzip=${(report.gzipBytes / 1024).toFixed(1)} KiB, zipped=${(report.deflateBytes / 1024).toFixed(1)} KiB`,
        );
      }

      fs.renameSync(tmpPath, OUTPUT_PACK_PATH);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      throw err;
    }
    return;
  }

  const report = verifyFileIconsPack(OUTPUT_PACK_PATH);
  console.log(
    `[verify-file-icons] PASSED: ${report.iconCount}/${report.iconCount} SVGs x 4 flavors x mono round-trip ` +
      `(${report.openFolderCount} open-folder, ${report.hoistedGroupCount} hoisted-<g>, ${report.customViewBoxCount} custom-viewBox), ` +
      `${report.associationCount} associations, ${report.paletteTokensUsed.length} tokens, ` +
      `raw=${(report.rawBytes / 1024).toFixed(1)} KiB, gzip=${(report.gzipBytes / 1024).toFixed(1)} KiB, zipped=${(report.deflateBytes / 1024).toFixed(1)} KiB`,
  );
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  main();
}
