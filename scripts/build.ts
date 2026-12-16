/**
 * Dual Chrome MV3 & Firefox MV3 build and packaging script powered by esbuild.
 *
 * Flags:
 *   --dev             Build unminified bundles with linked sourcemaps.
 *   --strict          Fail if any optional Phase 2/3 entrypoint or UI asset is missing.
 *   --zip             Create dist/catppuccin-chrome.zip and dist/catppuccin-firefox.xpi.
 *   --target=<name>   Build only `chrome` or `firefox` (default: both).
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import { getPrepaintVariants } from '../src/shared/prepaint';

type BrowserTarget = 'chrome' | 'firefox';

interface EntrySpec {
  readonly name: string;
  readonly src: string;
  readonly outfile: string;
  readonly requiredAlways: boolean;
}

interface StaticAssetGroup {
  readonly name: string;
  readonly srcDir: string;
  readonly destRelDir: string;
  readonly extensions: readonly string[];
}

const ROOT = process.cwd();
const STRICT_BUNDLE_BUDGET_BYTES: Readonly<Record<string, number>> = {
  background: 95 * 1024,
  content: 85 * 1024,
  adaptive: 48 * 1024,
  'file-icons': 60 * 1024,
  popup: 40 * 1024,
  options: 88 * 1024,
};
const DIST_ROOT = path.join(ROOT, 'dist');
const MANIFESTS_DIR = path.join(ROOT, 'manifests');
const PUBLIC_ICONS_DIR = path.join(ROOT, 'public', 'icons');
const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');
const GENERATED_FILE_ICONS_FILE = path.join(
  ROOT,
  'generated',
  'icons',
  'file-explorer-icons.json',
);
const LICENSE_FILES: readonly {
  readonly srcRel: string;
  readonly destName: string;
}[] = [
  { srcRel: 'LICENSE', destName: 'LICENSE' },
  {
    srcRel: 'vendor/catppuccin-userstyles/LICENSE',
    destName: 'catppuccin-userstyles-LICENSE',
  },
  {
    srcRel: 'vendor/catppuccin-file-explorer-icons/LICENSE',
    destName: 'catppuccin-file-explorer-icons-LICENSE',
  },
  {
    srcRel: 'vendor/catppuccin-file-explorer-icons/vscode-icons-LICENSE',
    destName: 'vscode-icons-LICENSE',
  },
];

const ENTRIES: readonly EntrySpec[] = [
  {
    name: 'background',
    src: 'src/background/index.ts',
    outfile: 'background.js',
    requiredAlways: true,
  },
  {
    name: 'content',
    src: 'src/content/index.ts',
    outfile: 'content.js',
    requiredAlways: false,
  },
  {
    name: 'adaptive',
    src: 'src/content/adaptive-entry.ts',
    outfile: 'adaptive.js',
    requiredAlways: false,
  },
  {
    name: 'file-icons',
    src: 'src/content/file-icons-entry.ts',
    outfile: 'file-icons.js',
    requiredAlways: false,
  },
  {
    name: 'popup',
    src: 'src/ui/popup/popup.ts',
    outfile: 'ui/popup/popup.js',
    requiredAlways: false,
  },
  {
    name: 'options',
    src: 'src/ui/options/options.ts',
    outfile: 'ui/options/options.js',
    requiredAlways: false,
  },
];

const UI_ASSET_GROUPS: readonly StaticAssetGroup[] = [
  {
    name: 'popup UI assets',
    srcDir: 'src/ui/popup',
    destRelDir: 'ui/popup',
    extensions: ['.html', '.css'],
  },
  {
    name: 'options UI assets',
    srcDir: 'src/ui/options',
    destRelDir: 'ui/options',
    extensions: ['.html', '.css'],
  },
  {
    name: 'shared UI assets',
    srcDir: 'src/ui/shared',
    destRelDir: 'ui/shared',
    extensions: ['.css'],
  },
];

function parseArgs(argv: readonly string[]): {
  isDev: boolean;
  isStrict: boolean;
  shouldZip: boolean;
  targets: BrowserTarget[];
} {
  let isDev = false;
  let isStrict = false;
  let shouldZip = false;
  let singleTarget: BrowserTarget | null = null;

  for (const arg of argv) {
    if (arg === '--dev') isDev = true;
    else if (arg === '--strict') isStrict = true;
    else if (arg === '--zip') shouldZip = true;
    else if (arg === '--target=chrome') singleTarget = 'chrome';
    else if (arg === '--target=firefox') singleTarget = 'firefox';
    else if (arg.startsWith('--target=')) {
      throw new Error(`Unsupported target "${arg}". Use chrome or firefox.`);
    } else {
      throw new Error(
        `Unknown CLI argument "${arg}". Supported flags: --dev, --strict, --zip, --target=chrome|firefox.`,
      );
    }
  }

  return {
    isDev,
    isStrict,
    shouldZip,
    targets: singleTarget ? [singleTarget] : ['chrome', 'firefox'],
  };
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      existing !== null &&
      typeof existing === 'object' &&
      !Array.isArray(existing)
    ) {
      result[key] = deepMerge(
        existing as Record<string, unknown>,
        value as Record<string, unknown>,
      );
    } else {
      result[key] = value;
    }
  }
  return result;
}

function readExtensionVersion(): string {
  const pkg = readJson(path.join(ROOT, 'package.json'));
  return typeof pkg.version === 'string' && pkg.version.trim()
    ? pkg.version.trim()
    : '0.0.0';
}

function buildManifest(
  target: BrowserTarget,
  outDir: string,
  extVersion: string,
): Record<string, unknown> {
  const base = readJson(path.join(MANIFESTS_DIR, 'base.json'));
  const overlay = readJson(path.join(MANIFESTS_DIR, `${target}.json`));
  const merged = deepMerge(base, overlay);

  merged.version = extVersion;

  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(merged, null, 2)}\n`,
    'utf8',
  );
  return merged;
}

function resolveEsbuildTarget(
  target: BrowserTarget,
  manifest: Record<string, unknown>,
): string[] {
  if (target === 'chrome') {
    const raw =
      typeof manifest.minimum_chrome_version === 'string'
        ? manifest.minimum_chrome_version
        : '';
    const major = Number.parseInt(raw, 10);
    if (!Number.isInteger(major) || major < 121) {
      throw new Error(
        `Invalid Chrome minimum_chrome_version "${raw}" in manifests/chrome.json`,
      );
    }
    return [`chrome${major}`];
  }
  const bss = manifest.browser_specific_settings as
    | { gecko?: { strict_min_version?: string } }
    | undefined;
  const raw = bss?.gecko?.strict_min_version ?? '';
  const major = Number.parseInt(raw, 10);
  if (!Number.isInteger(major) || major < 140) {
    throw new Error(
      `Invalid Firefox strict_min_version "${raw}" in manifests/firefox.json`,
    );
  }
  return [`firefox${major}`];
}

function copyIcons(outDir: string): void {
  if (!fs.existsSync(PUBLIC_ICONS_DIR)) {
    throw new Error(
      `Missing icons directory at ${PUBLIC_ICONS_DIR}. Run "npm run icons" first.`,
    );
  }
  const dest = path.join(outDir, 'icons');
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(PUBLIC_ICONS_DIR)) {
    if (entry.endsWith('.png') || entry.endsWith('.svg')) {
      fs.copyFileSync(
        path.join(PUBLIC_ICONS_DIR, entry),
        path.join(dest, entry),
      );
    }
  }
}

const PROTECTED_HTML_BLOCK_REGEX =
  /<(pre|code|textarea|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;

function minifyHtmlSafe(html: string): string {
  const preserved: string[] = [];
  const tokenized = html.replace(PROTECTED_HTML_BLOCK_REGEX, (match) => {
    const id = preserved.length;
    preserved.push(match);
    return `\u0000HTML_KEEP_${id}\u0000`;
  });

  const compacted = tokenized
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s*\r?\n\s*</g, '><')
    .replace(/[ \t]*\r?\n[ \t]+/g, ' ')
    .replace(/[ \t]+\r?\n[ \t]*/g, ' ')
    .trim();

  return compacted.replace(
    /\u0000HTML_KEEP_(\d+)\u0000/g,
    (_m, idx: string) => preserved[Number(idx)] ?? '',
  );
}

function copyUiAssets(
  outDir: string,
  isStrict: boolean,
  isDev: boolean,
  logs: string[],
): string[] {
  const missingStrict: string[] = [];
  for (const group of UI_ASSET_GROUPS) {
    const absSrcDir = path.join(ROOT, group.srcDir);
    if (!fs.existsSync(absSrcDir)) {
      if (isStrict) {
        missingStrict.push(group.srcDir);
      } else {
        logs.push(`  [skip] ${group.name} (${group.srcDir} not present yet)`);
      }
      continue;
    }

    const files = fs
      .readdirSync(absSrcDir)
      .filter((f) => group.extensions.some((ext) => f.endsWith(ext)));

    if (files.length === 0) {
      if (isStrict) {
        missingStrict.push(`${group.srcDir} (${group.extensions.join('/')})`);
      }
      continue;
    }

    const absDestDir = path.join(outDir, group.destRelDir);
    fs.mkdirSync(absDestDir, { recursive: true });
    for (const file of files) {
      const srcPath = path.join(absSrcDir, file);
      const destPath = path.join(absDestDir, file);
      if (!isDev && file.endsWith('.css')) {
        const rawCss = fs.readFileSync(srcPath, 'utf8');
        const minified = esbuild.transformSync(rawCss, {
          loader: 'css',
          minify: true,
        }).code;
        fs.writeFileSync(destPath, minified, 'utf8');
      } else if (!isDev && file.endsWith('.html')) {
        const rawHtml = fs.readFileSync(srcPath, 'utf8');
        fs.writeFileSync(destPath, minifyHtmlSafe(rawHtml), 'utf8');
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
  return missingStrict;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024).toFixed(2)} KiB`;
}

function copyLicenses(
  outDir: string,
  isStrict: boolean,
  logs: string[],
): string[] {
  const destDir = path.join(outDir, 'licenses');
  const missing: string[] = [];
  let copied = 0;

  for (const entry of LICENSE_FILES) {
    const absSrc = path.join(ROOT, entry.srcRel);
    if (!fs.existsSync(absSrc)) {
      if (isStrict) {
        missing.push(entry.srcRel);
      }
      continue;
    }
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(absSrc, path.join(destDir, entry.destName));
    copied++;
  }

  if (copied > 0) {
    logs.push(`  [ok]   licenses/* (${copied} MIT license files)`);
  }
  return missing;
}

function copyCompiledStyles(outDir: string, isStrict: boolean, logs: string[]): string[] {
  const expectedFiles = new Set(ADAPTER_METADATA.map((entry) => `${entry.id}.json`));

  if (!fs.existsSync(GENERATED_STYLES_DIR)) {
    if (isStrict) {
      return [
        `generated/styles/*.json (missing — run "npm run compile:styles" first; expected ${expectedFiles.size} bundles)`,
      ];
    }
    logs.push(
      '  [skip] compiled upstream styles (generated/styles not present yet — run "npm run compile:styles")',
    );
    return [];
  }

  const files = fs
    .readdirSync(GENERATED_STYLES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  if (isStrict) {
    const actualFiles = new Set(files);
    const missingBundles = [...expectedFiles]
      .filter((name) => !actualFiles.has(name))
      .sort();
    const strayBundles = files.filter((name) => !expectedFiles.has(name));
    if (missingBundles.length > 0 || strayBundles.length > 0) {
      const issues: string[] = [];
      if (missingBundles.length > 0) {
        issues.push(
          `generated/styles/*.json missing ${missingBundles.length} catalog bundle(s): ${missingBundles.slice(0, 8).join(', ')}`,
        );
      }
      if (strayBundles.length > 0) {
        issues.push(
          `generated/styles/*.json contains ${strayBundles.length} stray non-catalog bundle(s): ${strayBundles.slice(0, 8).join(', ')}`,
        );
      }
      return issues;
    }
  } else if (files.length === 0) {
    logs.push('  [skip] compiled upstream styles (0 bundles in generated/styles)');
    return [];
  }

  const dest = path.join(outDir, 'styles');
  fs.mkdirSync(dest, { recursive: true });
  let totalBytes = 0;
  for (const file of files) {
    const srcPath = path.join(GENERATED_STYLES_DIR, file);
    const destPath = path.join(dest, file);
    fs.copyFileSync(srcPath, destPath);
    totalBytes += fs.statSync(srcPath).size;
  }

  logs.push(
    `  [ok]   styles/*.json (${files.length} bundles, ${formatSize(totalBytes)} raw)`,
  );
  return [];
}

function copyFileIconsPack(outDir: string, isStrict: boolean, logs: string[]): string[] {
  if (!fs.existsSync(GENERATED_FILE_ICONS_FILE)) {
    if (isStrict) {
      return [
        'generated/icons/file-explorer-icons.json (missing — run "npm run compile:icons" first)',
      ];
    }
    logs.push(
      '  [skip] file explorer icons pack (generated/icons/file-explorer-icons.json not present yet — run "npm run compile:icons")',
    );
    return [];
  }

  const destDir = path.join(outDir, 'icons-pack');
  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, 'file-explorer-icons.json');
  fs.copyFileSync(GENERATED_FILE_ICONS_FILE, destFile);
  const bytes = fs.statSync(GENERATED_FILE_ICONS_FILE).size;
  logs.push(
    `  [ok]   icons-pack/file-explorer-icons.json (${formatSize(bytes)} raw)`,
  );
  return [];
}

function emitPrepaintCss(outDir: string, logs: string[]): void {
  const variants = getPrepaintVariants();
  let totalBytes = 0;
  for (const variant of variants) {
    const destPath = path.join(outDir, variant.path);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, variant.css, 'utf8');
    totalBytes += Buffer.byteLength(variant.css, 'utf8');
  }
  logs.push(
    `  [ok]   prepaint/*.css (${variants.length} files, ${formatSize(totalBytes)} raw)`,
  );
}

async function buildTarget(
  target: BrowserTarget,
  options: { isDev: boolean; isStrict: boolean },
): Promise<string[]> {
  const logs: string[] = [];
  const outDir = path.join(DIST_ROOT, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  logs.push(`\nBuilding ${target} MV3 -> ${path.relative(ROOT, outDir)}`);

  const extVersion = readExtensionVersion();
  const manifest = buildManifest(target, outDir, extVersion);
  copyIcons(outDir);
  emitPrepaintCss(outDir, logs);
  const missingAssets = [
    ...copyLicenses(outDir, options.isStrict, logs),
    ...copyUiAssets(outDir, options.isStrict, options.isDev, logs),
    ...copyCompiledStyles(outDir, options.isStrict, logs),
    ...copyFileIconsPack(outDir, options.isStrict, logs),
  ];

  const missingEntries: string[] = [];
  const esbuildTarget = resolveEsbuildTarget(target, manifest);

  for (const entry of ENTRIES) {
    const absSrc = path.join(ROOT, entry.src);
    if (!fs.existsSync(absSrc)) {
      if (entry.requiredAlways || options.isStrict) {
        missingEntries.push(entry.src);
      } else {
        logs.push(
          `  [skip] entrypoint "${entry.name}" (${entry.src} not present yet)`,
        );
      }
      continue;
    }

    const absOut = path.join(outDir, entry.outfile);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });

    const result = await esbuild.build({
      entryPoints: [absSrc],
      outfile: absOut,
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: esbuildTarget,
      minify: !options.isDev,
      sourcemap: options.isDev ? 'linked' : false,
      treeShaking: true,
      legalComments: 'none',
      metafile: true,
      define: {
        __TARGET_BROWSER__: JSON.stringify(target),
        __DEV__: JSON.stringify(options.isDev),
        __EXT_VERSION__: JSON.stringify(extVersion),
        __STANDALONE_PREVIEW__: JSON.stringify(options.isDev),
      },
    });

    if (result.metafile) {
      for (const [outPath, meta] of Object.entries(result.metafile.outputs)) {
        if (outPath.endsWith('.map')) continue;
        logs.push(
          `  [ok]   ${path.relative(outDir, path.resolve(ROOT, outPath))} (${formatSize(meta.bytes)})`,
        );
        const maxBudgetBytes = STRICT_BUNDLE_BUDGET_BYTES[entry.name];
        if (
          options.isStrict &&
          !options.isDev &&
          maxBudgetBytes !== undefined &&
          meta.bytes > maxBudgetBytes
        ) {
          throw new Error(
            `Strict build failed for ${target}: ${entry.outfile} (${formatSize(meta.bytes)}) exceeds ${formatSize(maxBudgetBytes)} budget.`,
          );
        }
      }
    }
  }

  const allMissing = [...missingEntries, ...missingAssets];
  if (allMissing.length > 0) {
    throw new Error(
      `Strict build failed for ${target}: missing required files:\n  - ${allMissing.join('\n  - ')}`,
    );
  }
  return logs;
}

// ---------------------------------------------------------------------------
// Cross-Platform Deterministic Pure-Node ZIP Emitter (DEFLATE-9, Zero CLI Deps)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectFilesRecursive(baseDir: string, relPrefix = ''): string[] {
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(abs, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

// Fixed deterministic DOS timestamp (2026-01-01 00:00:00) for reproducible builds
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;
const UNIX_FILE_ATTRS = (0o100644 << 16) >>> 0;

function writeZipArchive(sourceDir: string, archivePath: string): void {
  const relPaths = collectFilesRecursive(sourceDir).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const relPath of relPaths) {
    const absPath = path.join(sourceDir, ...relPath.split('/'));
    const raw = fs.readFileSync(absPath);
    const nameBuf = Buffer.from(relPath, 'utf8');
    const crc = computeCrc32(raw);

    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6); // General purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // Compression method (0=STORE, 8=DEFLATE)
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localChunks.push(localHeader, nameBuf, payload);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(0x0314, 4); // Version made by (Unix, 2.0)
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract (2.0)
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE(UNIX_FILE_ATTRS, 38); // External file attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(relPaths.length, 8); // Entries on this disk
  eocd.writeUInt16LE(relPaths.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // Size of central directory
  eocd.writeUInt32LE(offset, 16); // Offset of central directory
  eocd.writeUInt16LE(0, 20); // Comment length

  fs.writeFileSync(
    archivePath,
    Buffer.concat([...localChunks, centralDirBuf, eocd]),
  );
}

function packageTarget(target: BrowserTarget): string {
  const sourceDir = path.join(DIST_ROOT, target);
  const archiveName =
    target === 'chrome' ? 'catppuccin-chrome.zip' : 'catppuccin-firefox.xpi';
  const archivePath = path.join(DIST_ROOT, archiveName);

  fs.rmSync(archivePath, { force: true });
  writeZipArchive(sourceDir, archivePath);

  const stats = fs.statSync(archivePath);
  return `Packaged ${path.relative(ROOT, archivePath)} (${formatSize(stats.size)})`;
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  const { isDev, isStrict, shouldZip, targets } = parseArgs(
    process.argv.slice(2),
  );

  const outputs = await Promise.all(
    targets.map(async (target) => {
      const logs = await buildTarget(target, { isDev, isStrict });
      if (shouldZip) {
        logs.push(packageTarget(target));
      }
      return logs;
    }),
  );

  for (const logs of outputs) {
    console.log(logs.join('\n'));
  }

  const elapsedMs = (performance.now() - startedAt).toFixed(0);
  console.log(
    `\nDone (${targets.join(', ')}) in ${elapsedMs} ms${isDev ? ' [dev]' : ' [prod]'}${isStrict ? ' [strict]' : ''}.`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
