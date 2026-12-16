/**
 * Offline LESS compilation pipeline, vendored external `@import` inlining,
 * 3-hue accent-invariance detection, custom adapter compilation (`discord`/`gitlab`),
 * and SHA-256 incremental cache management.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

import { createDefaultSettings } from '../../src/shared/defaults';
import {
  ACCENT_IDS,
  FLAVOR_IDS,
  generatePaletteCss,
  getFlavorPalette,
} from '../../src/shared/palette';
import { resolveEffectiveConfig } from '../../src/shared/storage-light';
import type {
  AccentId,
  AdapterRenderContext,
  FlavorId,
  SiteAdapterMetadata,
  StyleMatchRule,
} from '../../src/shared/types';
import {
  dedupeMatchRules,
  extractDisplayHosts,
  foldIdenticalColorSchemeMedia,
  minifyExternalCss,
  unwrapMozDocumentSections,
} from './css-utils';
import {
  buildBundleFromMatrix,
  foldDuplicateDarkLightRootBlocks,
} from './slot-packer';
import {
  CACHE_PATH,
  COMPILER_CACHE_VERSION,
  COMPILER_DIR,
  type CompiledStyleOutcome,
  type CompilerCacheFile,
  type CustomAdapterSpec,
  GENERATED_STYLES_DIR,
  LIB_URL_PREFIX,
  type LessFileLoadResult,
  type LessModule,
  type ManifestStyleEntry,
  ROOT,
  SCRIPTS_DIR,
  type StyleCacheRecord,
  type UnwrappedSection,
  type UsercssMetaModule,
  VENDOR_EXT_DIR,
  VENDOR_LIB_DIR,
  VENDOR_STYLES_DIR,
  type VariantMatrix,
} from './types';

// ---------------------------------------------------------------------------
// Synchronous Local LESS FileManager for Vendored `lib/`
// ---------------------------------------------------------------------------

const require = createRequire(import.meta.url);
const less = require('less') as LessModule;
export const usercssMeta = require('usercss-meta') as UsercssMetaModule;

const libFileSyncCache = new Map<string, string>();

class LocalLibFileManager extends less.FileManager {
  override supports(filename: string): boolean {
    return filename.startsWith(LIB_URL_PREFIX);
  }

  override supportsSync(): boolean {
    return true;
  }

  override loadFileSync(filename: string): LessFileLoadResult {
    const relativePath = filename.slice(LIB_URL_PREFIX.length);
    const localPath = path.join(VENDOR_LIB_DIR, relativePath);
    let cached = libFileSyncCache.get(localPath);
    if (cached === undefined) {
      cached = fs.readFileSync(localPath, 'utf8');
      libFileSyncCache.set(localPath, cached);
    }
    return { contents: cached, filename: localPath };
  }

  override async loadFile(filename: string): Promise<LessFileLoadResult> {
    return this.loadFileSync(filename);
  }
}

less.environment.addFileManager(new LocalLibFileManager());

// ---------------------------------------------------------------------------
// Offline Vendored External CSS Inliner
// ---------------------------------------------------------------------------

const externalIndex: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(VENDOR_EXT_DIR, 'index.json'), 'utf8'),
) as Record<string, string>;

const externalCssCache = new Map<string, string>();

function getVendoredExternalCss(url: string): string {
  const cached = externalCssCache.get(url);
  if (cached !== undefined) {
    return cached;
  }
  const rel = externalIndex[url];
  if (!rel) {
    throw new Error(`Missing vendored external CSS for @import URL: ${url}`);
  }
  const raw = fs.readFileSync(path.join(VENDOR_EXT_DIR, rel), 'utf8');
  const minified = minifyExternalCss(raw);
  externalCssCache.set(url, minified);
  return minified;
}

/**
 * Inline all `@import url("https://...") <optionalMedia>;` statements using
 * vendored offline CSS files. Fails loudly if any remote `@import` remains.
 */
export function inlineExternalImports(css: string, slug: string): string {
  const importRegex =
    /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi;

  const replaced = css.replace(
    importRegex,
    (
      _full,
      u1: string | undefined,
      u2: string | undefined,
      u3: string | undefined,
      u4: string | undefined,
      u5: string | undefined,
      mediaRaw: string | undefined,
    ) => {
      const url = (u1 ?? u2 ?? u3 ?? u4 ?? u5 ?? '').trim();
      if (!/^https?:\/\//i.test(url)) {
        return _full;
      }
      const inlined = getVendoredExternalCss(url);
      const media = (mediaRaw ?? '').trim();
      if (!media) {
        return inlined;
      }
      return `@media ${media}{${inlined}}`;
    },
  );

  if (/@import\s+(?:url\()?["']?https?:/i.test(replaced)) {
    throw new Error(
      `Unresolved remote @import remained in compiled CSS for "${slug}"`,
    );
  }
  return replaced;
}

// ---------------------------------------------------------------------------
// Upstream LESS Variant & Style Compilation
// ---------------------------------------------------------------------------

export function parseDefaultUsercssVars(
  lessRaw: string,
): {
  readonly description: string | undefined;
  readonly defaultVars: Record<string, string | number>;
} {
  const { metadata } = usercssMeta.parse(lessRaw, { allowErrors: true });
  const defaultVars: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(metadata.vars ?? {})) {
    defaultVars[k] = v.default;
  }
  return {
    description: metadata.description?.trim(),
    defaultVars,
  };
}

/**
 * Compile a single LESS source for one `(flavor, accent)` into normalized
 * unwrapped, `@import`-inlined, `@media`-folded, and duplicate-selector-folded
 * CSS sections.
 */
export async function compileOneVariant(
  slug: string,
  lessPath: string,
  lessRaw: string,
  defaultVars: Record<string, string | number>,
  flavor: FlavorId,
  accent: AccentId,
): Promise<UnwrappedSection[]> {
  const out = await less.render(lessRaw, {
    filename: lessPath,
    globalVars: {
      ...defaultVars,
      lightFlavor: flavor,
      darkFlavor: flavor,
      accentColor: accent,
    },
    compress: true,
    syncImport: true,
  });

  const sections = unwrapMozDocumentSections(out.css, slug);
  return sections.map((sec) => {
    const inlined = inlineExternalImports(sec.css, slug);
    const mediaFolded = foldIdenticalColorSchemeMedia(inlined);
    const folded = foldDuplicateDarkLightRootBlocks(mediaFolded);
    if (folded.includes('\0')) {
      throw new Error(`Unexpected NUL byte in compiled CSS for "${slug}"`);
    }
    return {
      rules: sec.rules,
      css: folded,
    };
  });
}

function sectionsCssEqual(
  a: readonly UnwrappedSection[],
  b: readonly UnwrappedSection[],
): boolean {
  return a.length === b.length && a.every((s, idx) => s.css === b[idx]!.css);
}

/**
 * 3-hue probe accents (warm pink, mid green, cool blue) used to safely detect
 * styles that ignore `@accentColor`, preventing false invariance on hue-guarded LESS.
 */
const ACCENT_INVARIANCE_PROBES: readonly [AccentId, AccentId, AccentId] = [
  'rosewater',
  'green',
  'blue',
];

export async function compileStyleEntry(
  entry: ManifestStyleEntry,
  computeZipStats: boolean,
  outputDir: string = GENERATED_STYLES_DIR,
): Promise<CompiledStyleOutcome[]> {
  const lessPath = path.join(
    VENDOR_STYLES_DIR,
    entry.slug,
    'catppuccin.user.less',
  );
  const lessRaw = fs.readFileSync(lessPath, 'utf8').replaceAll('\r\n', '\n');
  const { description, defaultVars } = parseDefaultUsercssVars(lessRaw);

  const [probeA, probeB, probeC] = ACCENT_INVARIANCE_PROBES;
  const matrix = {} as VariantMatrix;

  for (const flavor of FLAVOR_IDS) {
    const byAccent = {} as Record<AccentId, UnwrappedSection[]>;
    const secsA = await compileOneVariant(
      entry.slug,
      lessPath,
      lessRaw,
      defaultVars,
      flavor,
      probeA,
    );
    const secsB = await compileOneVariant(
      entry.slug,
      lessPath,
      lessRaw,
      defaultVars,
      flavor,
      probeB,
    );
    const secsC = await compileOneVariant(
      entry.slug,
      lessPath,
      lessRaw,
      defaultVars,
      flavor,
      probeC,
    );
    byAccent[probeA] = secsA;
    byAccent[probeB] = secsB;
    byAccent[probeC] = secsC;

    const accentInvariant =
      sectionsCssEqual(secsA, secsB) && sectionsCssEqual(secsA, secsC);

    if (accentInvariant) {
      for (const accent of ACCENT_IDS) {
        if (accent !== probeA && accent !== probeB && accent !== probeC) {
          byAccent[accent] = secsA;
        }
      }
    } else {
      for (const accent of ACCENT_IDS) {
        if (accent === probeA || accent === probeB || accent === probeC) {
          continue;
        }
        byAccent[accent] = await compileOneVariant(
          entry.slug,
          lessPath,
          lessRaw,
          defaultVars,
          flavor,
          accent,
        );
      }
    }

    matrix[flavor] = byAccent;
  }

  const totalSections = matrix.mocha.mauve.length;
  const allIndices = Array.from({ length: totalSections }, (_, idx) => idx);

  const outputs: Array<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly overlayOnly: boolean;
    readonly sectionIndices: readonly number[];
  }> = [];

  if (entry.hasTwitchOverlaySplit) {
    const primaryIndices: number[] = [];
    const twitchOverlayIndices: number[] = [];
    for (let idx = 0; idx < totalSections; idx++) {
      const secRules = matrix.mocha.mauve[idx]!.rules;
      const isTwitchOnly =
        secRules.length > 0 &&
        secRules.every((r) => r.type === 'domain' && r.value === 'twitch.tv');
      if (isTwitchOnly) twitchOverlayIndices.push(idx);
      else primaryIndices.push(idx);
    }

    outputs.push({
      id: entry.slug,
      name: entry.name,
      description:
        description || `Official Catppuccin theme for ${entry.name}`,
      overlayOnly: false,
      sectionIndices: primaryIndices,
    });

    if (twitchOverlayIndices.length > 0) {
      outputs.push({
        id: `${entry.slug}-twitch`,
        name: `${entry.name} (Twitch Overlay)`,
        description:
          'Official Catppuccin overlay for 7TV emote picker and chat widgets on Twitch.',
        overlayOnly: true,
        sectionIndices: twitchOverlayIndices,
      });
    }
  } else {
    outputs.push({
      id: entry.slug,
      name: entry.name,
      description:
        description || `Official Catppuccin theme for ${entry.name}`,
      overlayOnly: false,
      sectionIndices: allIndices,
    });
  }

  const outcomes: CompiledStyleOutcome[] = [];

  for (const spec of outputs) {
    const bundle = buildBundleFromMatrix(spec.id, matrix, spec.sectionIndices);
    const json = JSON.stringify(bundle);
    const outPath = path.join(outputDir, `${spec.id}.json`);
    fs.writeFileSync(outPath, json, 'utf8');

    const rawBuf = Buffer.from(json, 'utf8');
    const outputSha256 = crypto
      .createHash('sha256')
      .update(rawBuf)
      .digest('hex');
    const zipBytes = computeZipStats
      ? zlib.deflateRawSync(rawBuf, { level: 9 }).length
      : 0;

    const allRules: StyleMatchRule[] = [];
    for (const secIdx of spec.sectionIndices) {
      allRules.push(...matrix.mocha.mauve[secIdx]!.rules);
    }
    const matchRules = dedupeMatchRules(allRules);
    const hosts = extractDisplayHosts(matchRules, entry.hosts);

    const metaEntry: SiteAdapterMetadata = {
      id: spec.id,
      name: spec.name,
      category: entry.category,
      hosts,
      description: spec.description,
      supportsLight: true,
      source: 'upstream',
      matchRules,
      ...(entry.caveat ? { caveat: entry.caveat } : {}),
      ...(spec.overlayOnly ? { overlayOnly: true } : {}),
      ...(entry.upstreamRef && entry.upstreamRef !== 'main'
        ? { upstreamRef: entry.upstreamRef }
        : {}),
    };

    const g0 = bundle.groups[0]!;
    const firstFlavorKey = Object.keys(g0.flavorSlots)[0] as FlavorId;
    const accentSlots0 = g0.accentSlots?.[firstFlavorKey]?.mauve?.length ?? 0;

    outcomes.push({
      id: spec.id,
      bundleBytes: rawBuf.length,
      zipBytes,
      groupsCount: bundle.groups.length,
      sectionsCount: spec.sectionIndices.length,
      flavorSlotCount: g0.flavorSlotCount,
      accentSlotCount: accentSlots0,
      outputSha256,
      metadata: metaEntry,
    });
  }

  return outcomes;
}

// ---------------------------------------------------------------------------
// Custom Non-Upstream Adapter Compilation (`discord.json`, `gitlab.json`)
// ---------------------------------------------------------------------------

export function renderCustomAdapterBundleCss(
  spec: CustomAdapterSpec,
  flavor: FlavorId,
  accent: AccentId,
): string {
  const baseSettings = createDefaultSettings();
  const settings = {
    ...baseSettings,
    autoSystemTheme: false,
    flavor,
    accent,
    oledCrust: false,
  };
  const isDark = flavor !== 'latte';
  const effectiveConfig = resolveEffectiveConfig(
    settings,
    spec.hostname,
    isDark,
  );
  const ctx: AdapterRenderContext = {
    hostname: spec.hostname,
    flavor,
    accent,
    isDark,
    oledCrust: false,
    palette: getFlavorPalette(flavor, false),
    settings,
    effectiveConfig,
  };

  const paletteCss = minifyExternalCss(
    generatePaletteCss({
      flavor,
      accent,
      oledCrust: false,
      selector: ':root, :host',
      includeColorScheme: true,
    }),
  );
  const rawAdapterCss =
    typeof spec.adapter.css === 'function'
      ? spec.adapter.css(ctx)
      : spec.adapter.css;
  const adapterCss = minifyExternalCss(rawAdapterCss);
  return `${paletteCss}\n${adapterCss}`;
}

export function compileCustomAdapterBundle(
  spec: CustomAdapterSpec,
  computeZipStats: boolean,
  outputDir: string = GENERATED_STYLES_DIR,
): CompiledStyleOutcome {
  const matrix = {} as VariantMatrix;
  for (const flavor of FLAVOR_IDS) {
    const byAccent = {} as Record<AccentId, UnwrappedSection[]>;
    for (const accent of ACCENT_IDS) {
      byAccent[accent] = [
        {
          rules: spec.rules,
          css: renderCustomAdapterBundleCss(spec, flavor, accent),
        },
      ];
    }
    matrix[flavor] = byAccent;
  }

  const bundle = buildBundleFromMatrix(spec.id, matrix, [0]);
  const json = JSON.stringify(bundle);
  const outPath = path.join(outputDir, `${spec.id}.json`);
  fs.writeFileSync(outPath, json, 'utf8');

  const rawBuf = Buffer.from(json, 'utf8');
  const outputSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const zipBytes = computeZipStats
    ? zlib.deflateRawSync(rawBuf, { level: 9 }).length
    : 0;

  const g0 = bundle.groups[0]!;
  const firstFlavorKey = Object.keys(g0.flavorSlots)[0] as FlavorId;
  const accentSlots0 = g0.accentSlots?.[firstFlavorKey]?.mauve?.length ?? 0;

  return {
    id: spec.id,
    bundleBytes: rawBuf.length,
    zipBytes,
    groupsCount: bundle.groups.length,
    sectionsCount: 1,
    flavorSlotCount: g0.flavorSlotCount,
    accentSlotCount: accentSlots0,
    outputSha256,
  };
}

// ---------------------------------------------------------------------------
// SHA-256 Incremental Cache Helpers
// ---------------------------------------------------------------------------

/**
 * Recursively collects deterministic, lexicographically sorted POSIX relative
 * paths (`/`-separated) for all regular files under `rootDir`.
 */
export function collectRelativeFilesRecursive(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (
        entry.isFile() ||
        (entry.isSymbolicLink() && fs.statSync(full).isFile())
      ) {
        results.push(rel);
      }
    }
  };
  walk(rootDir, '');
  results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return results;
}

function readInstalledPkgVersion(pkgName: string): string {
  const pkgPath = path.join(ROOT, 'node_modules', pkgName, 'package.json');
  const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    version?: unknown;
  };
  return typeof parsed.version === 'string' ? parsed.version : 'unknown';
}

const SHARED_COMPILER_DEPS = [
  'palette.ts',
  'defaults.ts',
  'storage-light.ts',
  'storage.ts',
  'css-sanitize.ts',
  'file-icons.ts',
] as const;

export function computeGlobalCompilerHash(
  vendorLibDir: string = VENDOR_LIB_DIR,
): string {
  const hash = crypto.createHash('sha256');
  hash.update(COMPILER_CACHE_VERSION);

  // Hash installed LESS / usercss-meta versions so upgrades invalidate cache
  hash.update(`pkg:less\0${readInstalledPkgVersion('less')}\0`);
  hash.update(`pkg:usercss-meta\0${readInstalledPkgVersion('usercss-meta')}\0`);

  // Hash shared runtime modules imported by the compiler
  for (const rel of SHARED_COMPILER_DEPS) {
    const full = path.join(ROOT, 'src', 'shared', rel);
    if (fs.existsSync(full)) {
      const buf = fs.readFileSync(full);
      hash.update(`shared:${rel}\0${buf.length}\0`);
      hash.update(buf);
    }
  }

  // Hash entrypoint + every compiler submodule so any compiler edit invalidates cache
  const entryPath = path.join(SCRIPTS_DIR, 'compile-userstyles.ts');
  hash.update('entry:compile-userstyles.ts\0');
  hash.update(fs.readFileSync(entryPath));

  const compilerFiles = collectRelativeFilesRecursive(COMPILER_DIR).filter(
    (f) => f.endsWith('.ts'),
  );
  for (const rel of compilerFiles) {
    const buf = fs.readFileSync(path.join(COMPILER_DIR, rel));
    hash.update(`compiler:${rel}\0${buf.length}\0`);
    hash.update(buf);
  }

  const libFiles = collectRelativeFilesRecursive(vendorLibDir);
  for (const rel of libFiles) {
    const buf = fs.readFileSync(path.join(vendorLibDir, rel));
    hash.update(`lib:${rel}\0${buf.length}\0`);
    hash.update(buf);
  }

  hash.update('ext:index\0');
  hash.update(fs.readFileSync(path.join(VENDOR_EXT_DIR, 'index.json')));
  for (const rel of Object.values(externalIndex).sort()) {
    const full = path.join(VENDOR_EXT_DIR, rel);
    if (fs.existsSync(full)) {
      hash.update(`ext:${rel}\0`);
      hash.update(fs.readFileSync(full));
    }
  }

  return hash.digest('hex');
}

export function computeStyleEntryHash(
  globalHash: string,
  entry: ManifestStyleEntry,
): string {
  const lessPath = path.join(
    VENDOR_STYLES_DIR,
    entry.slug,
    'catppuccin.user.less',
  );
  const hash = crypto.createHash('sha256');
  hash.update(globalHash);
  hash.update(JSON.stringify(entry));
  hash.update(fs.readFileSync(lessPath));
  return hash.digest('hex');
}

export function computeCustomSpecHash(
  globalHash: string,
  spec: CustomAdapterSpec,
): string {
  const hash = crypto.createHash('sha256');
  hash.update(globalHash);
  hash.update(`custom:${spec.id}`);
  hash.update(JSON.stringify(spec.rules));
  for (const srcPath of spec.sourceFiles) {
    hash.update(srcPath);
    hash.update(fs.readFileSync(srcPath));
  }
  return hash.digest('hex');
}

export function loadCompilerCache(): CompilerCacheFile {
  try {
    const raw = JSON.parse(
      fs.readFileSync(CACHE_PATH, 'utf8'),
    ) as CompilerCacheFile;
    if (raw && raw.version === COMPILER_CACHE_VERSION && raw.entries) {
      return raw;
    }
  } catch {
    // Missing or invalid cache — start clean
  }
  return { version: COMPILER_CACHE_VERSION, entries: {} };
}

export function saveCompilerCache(cache: CompilerCacheFile): void {
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache), 'utf8');
}

export function isCacheRecordValidOnDisk(
  record: StyleCacheRecord | undefined,
  expectedHash: string,
): record is StyleCacheRecord {
  if (
    !record ||
    record.inputHash !== expectedHash ||
    record.outcomes.length === 0
  ) {
    return false;
  }
  for (const o of record.outcomes) {
    const filePath = path.join(GENERATED_STYLES_DIR, `${o.id}.json`);
    if (!fs.existsSync(filePath)) return false;
    const diskBuf = fs.readFileSync(filePath);
    if (diskBuf.length !== o.bundleBytes) return false;
    const diskSha = crypto.createHash('sha256').update(diskBuf).digest('hex');
    if (diskSha !== o.outputSha256) return false;
  }
  return true;
}
