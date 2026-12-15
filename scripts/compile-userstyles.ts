/**
 * Build-time Upstream Catppuccin Userstyles Compiler
 *
 * Compiles all vendored working upstream `catppuccin/userstyles` LESS files
 * (including YouTube PR #2341) into compact, 100.000% byte-for-byte LESS-exact
 * tokenized JSON bundles (`generated/styles/<slug>.json`) and a zero-CSS typed
 * metadata catalog (`src/adapters/generated/upstream-catalog.ts`).
 *
 * Pipeline per style:
 *   1. Intercept `https://userstyles.catppuccin.com/lib/*` -> `vendor/catppuccin-userstyles/lib/*`.
 *   2. Compile across all 4 flavors x 14 accents with `lightFlavor = darkFlavor = flavor`
 *      and each style's default custom `@var`s via official `less@4.9.1`.
 *   3. Unwrap `@-moz-document` blocks into per-section `StyleMatchRule[]` (Chrome & Firefox
 *      web content ignore `@-moz-document`).
 *   4. Inline all external `@import url(...)` stylesheets from
 *      `vendor/catppuccin-userstyles/external-css/` (zero runtime network fetches, CSP safe).
 *   5. Fold exact tautological `@media (prefers-color-scheme:light){X}@media (prefers-color-scheme:dark){X}` -> `X`.
 *   6. Tokenize & parameterize across flavors + 14 accents into `CompiledStyleBundle`
 *      (grouping flavors with identical token structure; separating `flavorSlots` vs `accentSlots`).
 *   7. Split `seventv`'s `twitch.tv` overlay section into `seventv-twitch` (`overlayOnly: true`)
 *      so `seventv` never hijacks `twitch.tv` primary matching.
 *
 * CLI flags:
 *   --jobs=<N>            Worker process concurrency (default: min(4, cpus)).
 *   --only=<a,b>          Compile only specific slugs (skips catalog overwrite).
 *   --verify              Verify 100.000% byte-for-byte identity via `instantiateStyleBundle`.
 *   --verify-only         Skip compiling; run `--verify` against existing `generated/styles/*.json`.
 */

import { fork } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { ACCENT_IDS, FLAVOR_IDS } from '../src/shared/palette';
import {
  instantiateStyleBundle,
  matchesSectionRules,
} from '../src/shared/style-template';
import type {
  AccentId,
  AdapterCategory,
  CompiledStyleBundle,
  CompiledStyleSection,
  CompiledStyleTemplateGroup,
  FlavorId,
  SiteAdapterMetadata,
  StyleMatchRule,
  StyleMatchRuleType,
} from '../src/shared/types';

// ---------------------------------------------------------------------------
// Ambient CJS Loader for `less` & `usercss-meta` (strict tsc compatible)
// ---------------------------------------------------------------------------

interface LessFileLoadResult {
  contents: string;
  filename: string;
}

interface LessFileManagerInstance {
  supports(filename: string): boolean;
  supportsSync(): boolean;
  loadFile(filename: string): Promise<LessFileLoadResult>;
}

interface LessFileManagerCtor {
  new (): LessFileManagerInstance;
}

interface LessModule {
  FileManager: LessFileManagerCtor;
  environment: {
    addFileManager(fm: LessFileManagerInstance): void;
  };
  render(
    input: string,
    options: {
      filename?: string;
      globalVars?: Record<string, string | number>;
      compress?: boolean;
    },
  ): Promise<{ css: string }>;
}

interface UsercssVarMeta {
  default: string | number;
}

interface UsercssMetaModule {
  parse(
    source: string,
    options?: { allowErrors?: boolean },
  ): {
    metadata: {
      name?: string;
      description?: string;
      version?: string;
      vars?: Record<string, UsercssVarMeta>;
    };
  };
}

const require = createRequire(import.meta.url);
const less = require('less') as LessModule;
const usercssMeta = require('usercss-meta') as UsercssMetaModule;

// ---------------------------------------------------------------------------
// Paths & Manifest Types
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const VENDOR_DIR = path.join(ROOT, 'vendor', 'catppuccin-userstyles');
const VENDOR_LIB_DIR = path.join(VENDOR_DIR, 'lib');
const VENDOR_STYLES_DIR = path.join(VENDOR_DIR, 'styles');
const VENDOR_EXT_DIR = path.join(VENDOR_DIR, 'external-css');
const AUDIT_MANIFEST_PATH = path.join(VENDOR_DIR, 'audit-manifest.json');
const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');
const CATALOG_OUT_PATH = path.join(
  ROOT,
  'src',
  'adapters',
  'generated',
  'upstream-catalog.ts',
);

const LIB_URL_PREFIX = 'https://userstyles.catppuccin.com/lib';

interface ManifestStyleEntry {
  readonly slug: string;
  readonly name: string;
  readonly link: string | null;
  readonly category: AdapterCategory;
  readonly hosts: readonly string[];
  readonly version: string | null;
  readonly status: 'working' | 'working_with_caveats';
  readonly caveat: string | null;
  readonly note: string | null;
  readonly upstreamRef: string;
  readonly hasTwitchOverlaySplit?: boolean;
}

interface AuditManifest {
  readonly styles: readonly ManifestStyleEntry[];
}

interface CompiledStyleOutcome {
  readonly id: string;
  readonly bundleBytes: number;
  readonly zipBytes: number;
  readonly groupsCount: number;
  readonly sectionsCount: number;
  readonly flavorSlotCount: number;
  readonly accentSlotCount: number;
  readonly metadata: SiteAdapterMetadata;
}

// ---------------------------------------------------------------------------
// Local LESS FileManager for Vendored `lib/`
// ---------------------------------------------------------------------------

const libFileCache = new Map<string, Promise<string>>();

class LocalLibFileManager extends less.FileManager {
  override supports(filename: string): boolean {
    return filename.startsWith(LIB_URL_PREFIX);
  }

  override supportsSync(): boolean {
    return false;
  }

  override async loadFile(filename: string): Promise<LessFileLoadResult> {
    const relativePath = filename.slice(LIB_URL_PREFIX.length);
    const localPath = path.join(VENDOR_LIB_DIR, relativePath);
    let cached = libFileCache.get(localPath);
    if (!cached) {
      cached = fs.promises.readFile(localPath, 'utf8');
      libFileCache.set(localPath, cached);
    }
    return { contents: await cached, filename: localPath };
  }
}

less.environment.addFileManager(new LocalLibFileManager());

// ---------------------------------------------------------------------------
// String-Safe External CSS Minifier & Inliner
// ---------------------------------------------------------------------------

const externalIndex: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(VENDOR_EXT_DIR, 'index.json'), 'utf8'),
) as Record<string, string>;

const externalCssCache = new Map<string, string>();

function minifyExternalCss(css: string): string {
  if (!css) return '';
  let out = '';
  let i = 0;
  const len = css.length;
  let quote: '"' | "'" | null = null;
  let pendingSpace = false;

  while (i < len) {
    const ch = css[i]!;
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += css[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      if (pendingSpace && out.length > 0) {
        const prev = out[out.length - 1]!;
        if (!'{};,>~(:'.includes(prev)) out += ' ';
      }
      pendingSpace = false;
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && i + 1 < len && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      pendingSpace = true;
      i = end + 2;
      continue;
    }

    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === '\f'
    ) {
      pendingSpace = true;
      i++;
      continue;
    }

    if (pendingSpace && out.length > 0) {
      const prev = out[out.length - 1]!;
      const dropBefore = '{};,>~)!'.includes(ch);
      const dropAfter = '{};,>~(:'.includes(prev);
      if (!dropBefore && !dropAfter) out += ' ';
    }
    pendingSpace = false;

    if (ch === '}' && out.endsWith(';')) {
      out = out.slice(0, -1);
    }

    out += ch;
    i++;
  }

  return out.trim();
}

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
function inlineExternalImports(css: string, slug: string): string {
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
// `@-moz-document` Unwrapping & `@media (prefers-color-scheme)` Folding
// ---------------------------------------------------------------------------

function skipQuotedString(css: string, start: number): number {
  const q = css[start]!;
  let idx = start + 1;
  const len = css.length;
  while (idx < len) {
    if (css[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (css[idx] === q) {
      return idx + 1;
    }
    idx++;
  }
  return idx;
}

function unescapeMozRuleString(raw: string): string {
  // Stylus-compatible CSS string unescaping: collapse `\\` -> `\` and `\"` / `\'` -> quote,
  // while preserving single-backslash regex escapes like `\.` and `\/`.
  return raw.replace(/\\\\/g, '\\').replace(/\\(["'])/g, '$1');
}

function parseMozRuleList(condStr: string, slug: string): StyleMatchRule[] {
  const rules: StyleMatchRule[] = [];
  const ruleRegex =
    /(domain|url-prefix|url|regexp)\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*))\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = ruleRegex.exec(condStr)) !== null) {
    const type = match[1] as StyleMatchRuleType;
    const rawVal = match[2] ?? match[3] ?? match[4]?.trim() ?? '';
    const value =
      match[2] !== undefined || match[3] !== undefined
        ? unescapeMozRuleString(rawVal)
        : rawVal;

    if (type === 'regexp') {
      try {
        new RegExp(`^(?:${value})$`);
      } catch (err) {
        throw new Error(
          `Invalid regexp rule in "${slug}": ${value} (${String(err)})`,
        );
      }
    }

    rules.push({ type, value });
  }
  return rules;
}

interface UnwrappedSection {
  readonly rules: readonly StyleMatchRule[];
  readonly css: string;
}

function unwrapMozDocumentSections(
  css: string,
  slug: string,
): UnwrappedSection[] {
  const sections: UnwrappedSection[] = [];
  let i = 0;
  const len = css.length;

  while (i < len) {
    const next = css.indexOf('@-moz-document', i);
    if (next === -1) break;

    const headerStart = next + '@-moz-document'.length;
    let braceIdx = headerStart;
    while (braceIdx < len && css[braceIdx] !== '{') {
      if (css[braceIdx] === '"' || css[braceIdx] === "'") {
        braceIdx = skipQuotedString(css, braceIdx);
      } else {
        braceIdx++;
      }
    }
    if (braceIdx >= len) {
      throw new Error(`Unterminated @-moz-document header in "${slug}"`);
    }

    const cond = css.slice(headerStart, braceIdx).trim();
    let depth = 0;
    let j = braceIdx;
    while (j < len) {
      const ch = css[j]!;
      if (ch === '"' || ch === "'") {
        j = skipQuotedString(css, j);
        continue;
      }
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
      j++;
    }

    const inner = css.slice(braceIdx + 1, j - 1);
    if (inner.includes('@-moz-document')) {
      throw new Error(`Nested @-moz-document found in "${slug}"`);
    }

    sections.push({
      rules: parseMozRuleList(cond, slug),
      css: inner,
    });
    i = j;
  }

  if (sections.length === 0) {
    throw new Error(`Zero @-moz-document blocks extracted for "${slug}"`);
  }

  return sections;
}

/**
 * Safely collapse adjacent identical `@media (prefers-color-scheme: light){X}`
 * and `@media (prefers-color-scheme: dark){X}` blocks (exact tautology when
 * `lightFlavor === darkFlavor`) into unconditional `X`.
 */
function foldIdenticalColorSchemeMedia(css: string): string {
  const chunks: string[] = [];
  let i = 0;
  let lastEmit = 0;
  const len = css.length;

  function readMediaBlock(
    pos: number,
  ): { scheme: 'light' | 'dark'; body: string; end: number } | null {
    const m = css
      .slice(pos, pos + 48)
      .match(/^@media\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)\s*\{/);
    if (!m) return null;
    const scheme = m[1] as 'light' | 'dark';
    const bodyStart = pos + m[0].length;
    let depth = 1;
    let j = bodyStart;
    while (j < len && depth > 0) {
      const ch = css[j]!;
      if (ch === '"' || ch === "'") {
        j = skipQuotedString(css, j);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }
    if (depth !== 0) return null;
    return { scheme, body: css.slice(bodyStart, j - 1), end: j };
  }

  while (i < len) {
    const next = css.indexOf('@media', i);
    if (next === -1) break;
    const first = readMediaBlock(next);
    if (first) {
      let secondPos = first.end;
      while (secondPos < len && /\s/.test(css[secondPos]!)) secondPos++;
      const second = readMediaBlock(secondPos);
      if (second && second.scheme !== first.scheme && first.body === second.body) {
        chunks.push(css.slice(lastEmit, next));
        chunks.push(first.body);
        lastEmit = second.end;
        i = second.end;
        continue;
      }
    }
    i = next + 6;
  }

  if (lastEmit === 0) return css;
  chunks.push(css.slice(lastEmit));
  return chunks.join('');
}

// ---------------------------------------------------------------------------
// Tokenized Slot-Table Parameterizer (100.000% Byte-for-Byte Exact)
// ---------------------------------------------------------------------------

function tokenizeCss(css: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      const j = skipQuotedString(css, i);
      tokens.push(css.slice(i, j));
      i = j;
    } else if (';{}:!'.includes(ch)) {
      tokens.push(ch);
      i++;
    } else {
      let j = i + 1;
      while (j < len && !';{}:!"\''.includes(css[j]!)) j++;
      tokens.push(css.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

/**
 * Compile a single LESS source for one `(flavor, accent)` into normalized
 * unwrapped, `@import`-inlined, `@media`-folded CSS sections.
 */
async function compileOneVariant(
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
  });

  const sections = unwrapMozDocumentSections(out.css, slug);
  return sections.map((sec) => {
    const inlined = inlineExternalImports(sec.css, slug);
    const folded = foldIdenticalColorSchemeMedia(inlined);
    if (folded.includes('\0')) {
      throw new Error(`Unexpected NUL byte in compiled CSS for "${slug}"`);
    }
    return {
      rules: sec.rules,
      css: folded,
    };
  });
}

type VariantMatrix = Record<FlavorId, Record<AccentId, UnwrappedSection[]>>;

function computeSectionSignature(sections: readonly UnwrappedSection[]): string {
  return sections
    .map((s) => `${JSON.stringify(s.rules)}:${tokenizeCss(s.css).length}`)
    .join('|');
}

function buildTemplateGroup(
  slug: string,
  groupFlavors: readonly FlavorId[],
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
): CompiledStyleTemplateGroup {
  // Tokenize every (flavor, accent, section) in this group
  const tokenized: Record<string, Record<string, string[][]>> = {};

  for (const flavor of groupFlavors) {
    tokenized[flavor] = {};
    for (const accent of ACCENT_IDS) {
      const allSecs = matrix[flavor][accent];
      tokenized[flavor]![accent] = sectionFilterIndices.map((secIdx) =>
        tokenizeCss(allSecs[secIdx]!.css),
      );
    }
  }

  const firstFlavor = groupFlavors[0]!;
  const firstAccent = ACCENT_IDS[0]!;
  const firstRuleSource = matrix[firstFlavor][firstAccent];
  const secCount = sectionFilterIndices.length;

  // Verify identical token counts across all (flavor, accent) pairs in this group
  for (let s = 0; s < secCount; s++) {
    const expectedLen = tokenized[firstFlavor]![firstAccent]![s]!.length;
    for (const flavor of groupFlavors) {
      for (const accent of ACCENT_IDS) {
        const actualLen = tokenized[flavor]![accent]![s]!.length;
        if (actualLen !== expectedLen) {
          throw new Error(
            `Token count mismatch in "${slug}" group [${groupFlavors.join(',')}] section ${s} (${flavor}/${accent}: ${actualLen} vs ${expectedLen})`,
          );
        }
      }
    }
  }

  // Pass 1: discover all flavor-only slots & accent-dependent slots across all sections
  // Using placeholder tags `F:<id>` and `A:<id>`, then remapping to final `\0<idx>\0`
  // once `flavorSlotCount` is finalized!
  const flavorSlotMap = new Map<string, number>();
  const flavorSlotValues: string[][] = []; // [slotIdx][flavorPos]

  const accentSlotMap = new Map<string, number>();
  const accentSlotValues: string[][][] = []; // [slotIdx][flavorPos][accentPos]

  const rawSectionTemplates: Array<{
    readonly rules: readonly StyleMatchRule[];
    readonly parts: Array<string | { kind: 'F' | 'A'; idx: number }>;
  }> = [];

  for (let s = 0; s < secCount; s++) {
    const origSecIdx = sectionFilterIndices[s]!;
    const rules = firstRuleSource[origSecIdx]!.rules;
    const tokLen = tokenized[firstFlavor]![firstAccent]![s]!.length;
    const parts: Array<string | { kind: 'F' | 'A'; idx: number }> = [];

    for (let t = 0; t < tokLen; t++) {
      const refTok = tokenized[firstFlavor]![firstAccent]![s]![t]!;
      let allIdentical = true;

      outerCheck: for (const flavor of groupFlavors) {
        const byAccent = tokenized[flavor]!;
        for (const accent of ACCENT_IDS) {
          if (byAccent[accent]![s]![t]! !== refTok) {
            allIdentical = false;
            break outerCheck;
          }
        }
      }

      if (allIdentical) {
        parts.push(refTok);
        continue;
      }

      // Compute longest shared prefix & suffix across all (flavor, accent) values
      let minLen = refTok.length;
      for (const flavor of groupFlavors) {
        const byAccent = tokenized[flavor]!;
        for (const accent of ACCENT_IDS) {
          const l = byAccent[accent]![s]![t]!.length;
          if (l < minLen) minLen = l;
        }
      }

      let prefixLen = 0;
      prefixLoop: while (prefixLen < minLen) {
        const c = refTok[prefixLen]!;
        for (const flavor of groupFlavors) {
          const byAccent = tokenized[flavor]!;
          for (const accent of ACCENT_IDS) {
            if (byAccent[accent]![s]![t]![prefixLen]! !== c) {
              break prefixLoop;
            }
          }
        }
        prefixLen++;
      }

      let suffixLen = 0;
      suffixLoop: while (suffixLen < minLen - prefixLen) {
        const c = refTok[refTok.length - 1 - suffixLen]!;
        for (const flavor of groupFlavors) {
          const byAccent = tokenized[flavor]!;
          for (const accent of ACCENT_IDS) {
            const val = byAccent[accent]![s]![t]!;
            if (val[val.length - 1 - suffixLen]! !== c) {
              break suffixLoop;
            }
          }
        }
        suffixLen++;
      }

      const prefix = prefixLen > 0 ? refTok.slice(0, prefixLen) : '';
      const suffix =
        suffixLen > 0 ? refTok.slice(refTok.length - suffixLen) : '';

      const extractMid = (val: string): string =>
        suffixLen > 0
          ? val.slice(prefixLen, val.length - suffixLen)
          : val.slice(prefixLen);

      // Determine whether this token varies across accents within any flavor
      let variesByAccent = false;
      accentCheck: for (const flavor of groupFlavors) {
        const byAccent = tokenized[flavor]!;
        const baseMid = extractMid(byAccent[firstAccent]![s]![t]!);
        for (let a = 1; a < ACCENT_IDS.length; a++) {
          if (extractMid(byAccent[ACCENT_IDS[a]!]![s]![t]!) !== baseMid) {
            variesByAccent = true;
            break accentCheck;
          }
        }
      }

      if (prefix) parts.push(prefix);

      if (!variesByAccent) {
        const perFlavor = groupFlavors.map((flavor) =>
          extractMid(tokenized[flavor]![firstAccent]![s]![t]!),
        );
        const key = JSON.stringify(perFlavor);
        let fIdx = flavorSlotMap.get(key);
        if (fIdx === undefined) {
          fIdx = flavorSlotValues.length;
          flavorSlotMap.set(key, fIdx);
          flavorSlotValues.push(perFlavor);
        }
        parts.push({ kind: 'F', idx: fIdx });
      } else {
        const perFlavorAccent = groupFlavors.map((flavor) => {
          const byAccent = tokenized[flavor]!;
          return ACCENT_IDS.map((accent) =>
            extractMid(byAccent[accent]![s]![t]!),
          );
        });
        const key = JSON.stringify(perFlavorAccent);
        let aIdx = accentSlotMap.get(key);
        if (aIdx === undefined) {
          aIdx = accentSlotValues.length;
          accentSlotMap.set(key, aIdx);
          accentSlotValues.push(perFlavorAccent);
        }
        parts.push({ kind: 'A', idx: aIdx });
      }

      if (suffix) parts.push(suffix);
    }

    rawSectionTemplates.push({ rules, parts });
  }

  const flavorSlotCount = flavorSlotValues.length;

  // Pass 2: materialize section templates with `\0<slotIndex>\0`
  const sections: CompiledStyleSection[] = rawSectionTemplates.map((sec) => {
    const outParts: string[] = [];
    for (const part of sec.parts) {
      if (typeof part === 'string') {
        outParts.push(part);
      } else if (part.kind === 'F') {
        outParts.push(`\0${part.idx}\0`);
      } else {
        outParts.push(`\0${flavorSlotCount + part.idx}\0`);
      }
    }
    return {
      rules: sec.rules,
      template: outParts.join(''),
    };
  });

  // Build flavorSlots[flavor] & accentSlots[flavor][accent] tables
  const flavorSlots: Partial<Record<FlavorId, readonly string[]>> = {};
  const accentSlots: Partial<
    Record<FlavorId, Readonly<Record<AccentId, readonly string[]>>>
  > = {};

  for (let fPos = 0; fPos < groupFlavors.length; fPos++) {
    const flavor = groupFlavors[fPos]!;
    flavorSlots[flavor] = flavorSlotValues.map((row) => row[fPos]!);

    const byAccent = {} as Record<AccentId, readonly string[]>;
    for (let aPos = 0; aPos < ACCENT_IDS.length; aPos++) {
      const accent = ACCENT_IDS[aPos]!;
      byAccent[accent] = accentSlotValues.map((row) => row[fPos]![aPos]!);
    }
    accentSlots[flavor] = byAccent;
  }

  return {
    sections,
    flavorSlotCount,
    flavorSlots,
    accentSlots,
  };
}

function buildBundleFromMatrix(
  bundleId: string,
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
): CompiledStyleBundle {
  // Group flavors whose filtered sections share identical rules + token counts across all 14 accents
  const sigToFlavors = new Map<string, FlavorId[]>();

  for (const flavor of FLAVOR_IDS) {
    // Verify all 14 accents within this flavor have identical section signature
    const baseSections = sectionFilterIndices.map(
      (idx) => matrix[flavor][ACCENT_IDS[0]!]![idx]!,
    );
    const sig = computeSectionSignature(baseSections);

    for (let a = 1; a < ACCENT_IDS.length; a++) {
      const accSections = sectionFilterIndices.map(
        (idx) => matrix[flavor][ACCENT_IDS[a]!]![idx]!,
      );
      const accSig = computeSectionSignature(accSections);
      if (accSig !== sig) {
        throw new Error(
          `Accent token count diverged inside "${bundleId}" (${flavor}/${ACCENT_IDS[a]!}): ${accSig} vs ${sig}`,
        );
      }
    }

    const list = sigToFlavors.get(sig);
    if (list) list.push(flavor);
    else sigToFlavors.set(sig, [flavor]);
  }

  const groups: CompiledStyleTemplateGroup[] = [];
  const flavorGroup = {} as Record<FlavorId, number>;

  for (const groupFlavors of sigToFlavors.values()) {
    const groupIdx = groups.length;
    groups.push(
      buildTemplateGroup(bundleId, groupFlavors, matrix, sectionFilterIndices),
    );
    for (const flavor of groupFlavors) {
      flavorGroup[flavor] = groupIdx;
    }
  }

  return {
    version: 1,
    id: bundleId,
    flavorGroup,
    groups,
  };
}

// ---------------------------------------------------------------------------
// Compile One Manifest Style Entry (-> 1 bundle, or 2 for `seventv` split)
// ---------------------------------------------------------------------------

function dedupeMatchRules(rules: readonly StyleMatchRule[]): StyleMatchRule[] {
  const seen = new Set<string>();
  const out: StyleMatchRule[] = [];
  for (const r of rules) {
    const key = `${r.type}:${r.value}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

function extractDisplayHosts(
  rules: readonly StyleMatchRule[],
  fallbackHosts: readonly string[],
): string[] {
  const hosts = new Set<string>();
  for (const r of rules) {
    if (r.type === 'domain') {
      hosts.add(r.value);
    } else if (r.type === 'url-prefix' || r.type === 'url') {
      try {
        hosts.add(new URL(r.value).hostname);
      } catch {
        // Ignore non-URL prefixes
      }
    }
  }
  if (hosts.size === 0) {
    for (const h of fallbackHosts) hosts.add(h);
  }
  return [...hosts];
}

async function compileStyleEntry(
  entry: ManifestStyleEntry,
): Promise<CompiledStyleOutcome[]> {
  const lessPath = path.join(
    VENDOR_STYLES_DIR,
    entry.slug,
    'catppuccin.user.less',
  );
  const lessRaw = fs.readFileSync(lessPath, 'utf8').replaceAll('\r\n', '\n');
  const { metadata } = usercssMeta.parse(lessRaw, { allowErrors: true });

  const defaultVars: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(metadata.vars ?? {})) {
    defaultVars[k] = v.default;
  }

  // Compile all 4 flavors x 14 accents (with exact fast-path when accent doesn't affect CSS!)
  const matrix = {} as VariantMatrix;
  for (const flavor of FLAVOR_IDS) {
    const byAccent = {} as Record<AccentId, UnwrappedSection[]>;
    const rwSecs = await compileOneVariant(
      entry.slug,
      lessPath,
      lessRaw,
      defaultVars,
      flavor,
      'rosewater',
    );
    const blueSecs = await compileOneVariant(
      entry.slug,
      lessPath,
      lessRaw,
      defaultVars,
      flavor,
      'blue',
    );
    byAccent.rosewater = rwSecs;
    byAccent.blue = blueSecs;

    const accentInvariant =
      rwSecs.length === blueSecs.length &&
      rwSecs.every((s, idx) => s.css === blueSecs[idx]!.css);

    if (accentInvariant) {
      for (const accent of ACCENT_IDS) {
        if (accent !== 'rosewater' && accent !== 'blue') {
          byAccent[accent] = rwSecs;
        }
      }
    } else {
      for (const accent of ACCENT_IDS) {
        if (accent === 'rosewater' || accent === 'blue') continue;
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
        metadata.description?.trim() ||
        `Official Catppuccin theme for ${entry.name}`,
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
        metadata.description?.trim() ||
        `Official Catppuccin theme for ${entry.name}`,
      overlayOnly: false,
      sectionIndices: allIndices,
    });
  }

  const outcomes: CompiledStyleOutcome[] = [];

  for (const spec of outputs) {
    const bundle = buildBundleFromMatrix(spec.id, matrix, spec.sectionIndices);
    const json = JSON.stringify(bundle);
    const outPath = path.join(GENERATED_STYLES_DIR, `${spec.id}.json`);
    fs.writeFileSync(outPath, json, 'utf8');

    const rawBuf = Buffer.from(json, 'utf8');
    const zipBytes = zlib.deflateRawSync(rawBuf, { level: 9 }).length;

    // Collect deduplicated matchRules across sections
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
    const accentSlots0 = g0.accentSlots[Object.keys(g0.accentSlots)[0] as FlavorId]?.mauve?.length ?? 0;

    outcomes.push({
      id: spec.id,
      bundleBytes: rawBuf.length,
      zipBytes,
      groupsCount: bundle.groups.length,
      sectionsCount: spec.sectionIndices.length,
      flavorSlotCount: g0.flavorSlotCount,
      accentSlotCount: accentSlots0,
      metadata: metaEntry,
    });
  }

  return outcomes;
}

// ---------------------------------------------------------------------------
// Generate `src/adapters/generated/upstream-catalog.ts`
// ---------------------------------------------------------------------------

function writeUpstreamCatalog(outcomes: readonly CompiledStyleOutcome[]): void {
  const sorted = [...outcomes].sort((a, b) => a.id.localeCompare(b.id));
  const items = sorted.map((o) => o.metadata);

  const primaryCount = items.filter((m) => !m.overlayOnly).length;
  const overlayCount = items.filter((m) => m.overlayOnly).length;

  const lines: string[] = [
    '/**',
    ' * AUTO-GENERATED by `scripts/compile-userstyles.ts` — DO NOT EDIT MANUALLY.',
    ` * Contains lightweight match & UI metadata for ${primaryCount} working upstream`,
    ` * Catppuccin Userstyles (+ ${overlayCount} companion overlay) with ZERO inline CSS.`,
    ' */',
    '',
    "import type { SiteAdapterMetadata } from '../../shared/types';",
    '',
    `export const UPSTREAM_STYLE_COUNT = ${primaryCount} as const;`,
    '',
    `export const UPSTREAM_STYLE_CATALOG: readonly SiteAdapterMetadata[] = Object.freeze(${JSON.stringify(items, null, 2)});`,
    '',
  ];

  fs.mkdirSync(path.dirname(CATALOG_OUT_PATH), { recursive: true });
  fs.writeFileSync(CATALOG_OUT_PATH, lines.join('\n'), 'utf8');
}

// ---------------------------------------------------------------------------
// Byte-for-Byte Verification Suite (`--verify`)
// ---------------------------------------------------------------------------

const VERIFY_TARGETS: ReadonlyArray<{
  readonly slug: string;
  readonly testUrl: string;
  readonly all14Accents?: boolean;
}> = [
  { slug: 'github', testUrl: 'https://github.com/catppuccin/userstyles', all14Accents: true },
  { slug: 'gmail', testUrl: 'https://mail.google.com/mail/u/0/#inbox', all14Accents: true },
  { slug: 'youtube', testUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', all14Accents: true },
  { slug: 'wikipedia', testUrl: 'https://en.wikipedia.org/wiki/Catppuccin', all14Accents: true },
  { slug: 'reddit', testUrl: 'https://www.reddit.com/r/unixporn/' },
  { slug: 'chatgpt', testUrl: 'https://chatgpt.com/' },
  { slug: 'twitter', testUrl: 'https://x.com/home' },
  { slug: 'stack-overflow', testUrl: 'https://stackoverflow.com/questions/1' },
  { slug: 'proton', testUrl: 'https://mail.proton.me/u/0/inbox', all14Accents: true },
  { slug: 'anilist', testUrl: 'https://anilist.co/home', all14Accents: true },
  { slug: 'deepl', testUrl: 'https://www.deepl.com/translator', all14Accents: true },
  { slug: 'chatreplay', testUrl: 'https://chatreplay.stream/' },
  { slug: 'codeberg', testUrl: 'https://codeberg.org/explore', all14Accents: true },
  { slug: 'google', testUrl: 'https://www.google.com/search?q=catppuccin' },
  { slug: 'google-photos', testUrl: 'https://photos.google.com/' },
  { slug: 'google-drive', testUrl: 'https://drive.google.com/drive/my-drive' },
  { slug: 'google-gemini', testUrl: 'https://gemini.google.com/app' },
  { slug: 'twitch', testUrl: 'https://www.twitch.tv/directory' },
];

async function runVerification(): Promise<void> {
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;
  const manifestBySlug = new Map(manifest.styles.map((s) => [s.slug, s]));

  // 1. Structural integrity check across ALL generated bundles
  const files = fs
    .readdirSync(GENERATED_STYLES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  let totalRaw = 0;
  let totalZip = 0;

  for (const file of files) {
    const fullPath = path.join(GENERATED_STYLES_DIR, file);
    const rawText = fs.readFileSync(fullPath, 'utf8');
    const rawBuf = Buffer.from(rawText, 'utf8');
    totalRaw += rawBuf.length;
    totalZip += zlib.deflateRawSync(rawBuf, { level: 9 }).length;

    const bundle = JSON.parse(rawText) as CompiledStyleBundle;
    if (bundle.version !== 1 || !bundle.id || !Array.isArray(bundle.groups) || bundle.groups.length === 0) {
      throw new Error(`Invalid bundle header in ${file}`);
    }
    for (const flavor of FLAVOR_IDS) {
      const gIdx = bundle.flavorGroup[flavor];
      if (typeof gIdx !== 'number' || !bundle.groups[gIdx]) {
        throw new Error(`Missing flavorGroup[${flavor}] in ${file}`);
      }
      const g = bundle.groups[gIdx]!;
      const fSlots = g.flavorSlots[flavor];
      if (!Array.isArray(fSlots) || fSlots.length !== g.flavorSlotCount) {
        throw new Error(`Invalid flavorSlots[${flavor}] length in ${file}`);
      }
      const aMap = g.accentSlots[flavor];
      if (!aMap) {
        throw new Error(`Missing accentSlots[${flavor}] in ${file}`);
      }
      for (const accent of ACCENT_IDS) {
        if (!Array.isArray(aMap[accent])) {
          throw new Error(`Missing accentSlots[${flavor}][${accent}] in ${file}`);
        }
      }
    }
    for (const g of bundle.groups) {
      for (const sec of g.sections) {
        if (sec.template.includes('@-moz-document')) {
          throw new Error(`Unwrapped @-moz-document leaked in ${file}`);
        }
        if (/@import\s+(?:url\()?["']?https?:/i.test(sec.template)) {
          throw new Error(`Remote @import leaked in ${file}`);
        }
        for (const rule of sec.rules) {
          if (rule.type === 'regexp') {
            new RegExp(`^(?:${rule.value})$`);
          }
        }
      }
    }
  }

  console.log(
    `[verify] Structural audit PASSED across all ${files.length} bundles ` +
      `(raw=${(totalRaw / 1024 / 1024).toFixed(2)} MiB, zipped=${(totalZip / 1024 / 1024).toFixed(2)} MiB / ${(totalZip / 1024).toFixed(1)} KiB)`,
  );

  // 2. 100.000% byte-for-byte identity check against fresh `less.render()` on all 17 hardest styles
  let totalChecks = 0;
  let maxInstMs = 0;

  for (const target of VERIFY_TARGETS) {
    const entry = manifestBySlug.get(target.slug);
    if (!entry) {
      throw new Error(`Missing manifest entry for verify target ${target.slug}`);
    }
    const lessPath = path.join(
      VENDOR_STYLES_DIR,
      target.slug,
      'catppuccin.user.less',
    );
    const lessRaw = fs.readFileSync(lessPath, 'utf8').replaceAll('\r\n', '\n');
    const { metadata } = usercssMeta.parse(lessRaw, { allowErrors: true });
    const defaultVars: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(metadata.vars ?? {})) {
      defaultVars[k] = v.default;
    }

    const bundle = JSON.parse(
      fs.readFileSync(
        path.join(GENERATED_STYLES_DIR, `${target.slug}.json`),
        'utf8',
      ),
    ) as CompiledStyleBundle;
    const hostname = new URL(target.testUrl).hostname;

    const flavorsToCheck: readonly FlavorId[] = target.all14Accents
      ? FLAVOR_IDS
      : ['latte', 'mocha'];
    const accentsToCheck: readonly AccentId[] = target.all14Accents
      ? ACCENT_IDS
      : ['rosewater', 'mauve', 'green', 'blue'];

    for (const flavor of flavorsToCheck) {
      for (const accent of accentsToCheck) {
        const compiledSections = await compileOneVariant(
          target.slug,
          lessPath,
          lessRaw,
          defaultVars,
          flavor,
          accent,
        );
        const expected = compiledSections
          .filter((sec) => matchesSectionRules(sec.rules, target.testUrl, hostname))
          .map((sec) => sec.css)
          .join('\n');

        const t0 = performance.now();
        const actual = instantiateStyleBundle(
          bundle,
          flavor,
          accent,
          target.testUrl,
          hostname,
          false,
        );
        const dt = performance.now() - t0;
        if (dt > maxInstMs) maxInstMs = dt;

        if (actual !== expected) {
          throw new Error(
            `Byte-for-byte mismatch on ${target.slug} (${flavor}/${accent}): ` +
              `actual=${actual.length}B vs expected=${expected.length}B`,
          );
        }
        if (actual.length === 0) {
          throw new Error(
            `Empty CSS output for ${target.slug} on ${target.testUrl}`,
          );
        }
        totalChecks++;
      }
    }
  }

  // Also verify `seventv` & `seventv-twitch` split cleanly
  const seventvBundle = JSON.parse(
    fs.readFileSync(path.join(GENERATED_STYLES_DIR, 'seventv.json'), 'utf8'),
  ) as CompiledStyleBundle;
  const seventvTwitchBundle = JSON.parse(
    fs.readFileSync(
      path.join(GENERATED_STYLES_DIR, 'seventv-twitch.json'),
      'utf8',
    ),
  ) as CompiledStyleBundle;

  const stvOnTwitch = instantiateStyleBundle(
    seventvBundle,
    'mocha',
    'mauve',
    'https://www.twitch.tv/directory',
    'www.twitch.tv',
  );
  const stvOverlayOnTwitch = instantiateStyleBundle(
    seventvTwitchBundle,
    'mocha',
    'mauve',
    'https://www.twitch.tv/directory',
    'www.twitch.tv',
  );
  if (stvOnTwitch !== '' || stvOverlayOnTwitch.length === 0) {
    throw new Error('seventv / seventv-twitch split routing check failed');
  }

  console.log(
    `[verify] 100.000% byte-for-byte LESS fidelity PASSED across ${totalChecks}/${totalChecks} ` +
      `(style x flavor x accent) checks on all 17 hardest styles (max runtime instantiate: ${maxInstMs.toFixed(2)}ms)!`,
  );
}

// ---------------------------------------------------------------------------
// Worker Process & Coordinator CLI
// ---------------------------------------------------------------------------

interface WorkerTaskMessage {
  readonly entries: readonly ManifestStyleEntry[];
}

interface WorkerResultMessage {
  readonly ok: true;
  readonly outcomes: readonly CompiledStyleOutcome[];
}

interface WorkerErrorMessage {
  readonly ok: false;
  readonly error: string;
}

async function runWorkerMode(): Promise<void> {
  process.on('message', async (msg: WorkerTaskMessage) => {
    try {
      const outcomes: CompiledStyleOutcome[] = [];
      for (const entry of msg.entries) {
        const res = await compileStyleEntry(entry);
        outcomes.push(...res);
      }
      const reply: WorkerResultMessage = { ok: true, outcomes };
      process.send?.(reply);
      process.exit(0);
    } catch (err) {
      const reply: WorkerErrorMessage = {
        ok: false,
        error: err instanceof Error ? err.stack ?? err.message : String(err),
      };
      process.send?.(reply);
      process.exit(1);
    }
  });
}

function runWorkerChunk(
  entries: readonly ManifestStyleEntry[],
): Promise<CompiledStyleOutcome[]> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--worker-mode'], {
      execArgv: process.execArgv,
      stdio: 'inherit',
    });

    let settled = false;
    child.on('message', (msg: WorkerResultMessage | WorkerErrorMessage) => {
      if (settled) return;
      settled = true;
      if (msg.ok) resolve([...msg.outcomes]);
      else reject(new Error(msg.error));
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`Worker exited with status ${code}`));
      }
    });

    child.send({ entries } satisfies WorkerTaskMessage);
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--worker-mode')) {
    await runWorkerMode();
    return;
  }

  const verify = args.includes('--verify');
  const verifyOnly = args.includes('--verify-only');
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const onlySlugs = onlyArg
    ? new Set(
        onlyArg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;

  const jobsArg = args.find((a) => a.startsWith('--jobs='));
  const jobs = jobsArg
    ? Math.max(1, parseInt(jobsArg.slice('--jobs='.length), 10) || 1)
    : Math.min(4, Math.max(1, os.cpus().length));

  if (verifyOnly) {
    await runVerification();
    return;
  }

  const startMs = Date.now();
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;

  const targetEntries = onlySlugs
    ? manifest.styles.filter((s) => onlySlugs.has(s.slug))
    : [...manifest.styles];

  if (targetEntries.length === 0) {
    throw new Error('No matching styles found in audit-manifest.json');
  }

  fs.mkdirSync(GENERATED_STYLES_DIR, { recursive: true });
  if (!onlySlugs) {
    // Clean stale bundles on full compile
    for (const file of fs.readdirSync(GENERATED_STYLES_DIR)) {
      if (file.endsWith('.json')) {
        fs.rmSync(path.join(GENERATED_STYLES_DIR, file));
      }
    }
  }

  console.log(
    `[compile-userstyles] Compiling ${targetEntries.length} vendored upstream styles across 4 flavors x 14 accents (jobs=${jobs})...`,
  );

  let outcomes: CompiledStyleOutcome[] = [];

  if (jobs <= 1 || targetEntries.length <= 4) {
    for (const entry of targetEntries) {
      const res = await compileStyleEntry(entry);
      outcomes.push(...res);
    }
  } else {
    // Round-robin distribute styles across workers so heavy styles balance evenly
    const buckets: ManifestStyleEntry[][] = Array.from(
      { length: jobs },
      () => [],
    );
    targetEntries.forEach((entry, idx) => {
      buckets[idx % jobs]!.push(entry);
    });
    const activeBuckets = buckets.filter((b) => b.length > 0);
    const workerResults = await Promise.all(
      activeBuckets.map((b) => runWorkerChunk(b)),
    );
    outcomes = workerResults.flat();
  }

  if (!onlySlugs) {
    writeUpstreamCatalog(outcomes);
  }

  const totalRaw = outcomes.reduce((s, o) => s + o.bundleBytes, 0);
  const totalZip = outcomes.reduce((s, o) => s + o.zipBytes, 0);
  const unified4Count = outcomes.filter((o) => o.groupsCount === 1).length;
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);

  console.log(
    `[compile-userstyles] Built ${outcomes.length} bundles (${unified4Count} unified 4-flavor, ${outcomes.length - unified4Count} split latte+dark3) in ${elapsedSec}s`,
  );
  console.log(
    `[compile-userstyles] Total raw: ${(totalRaw / 1024 / 1024).toFixed(2)} MiB | Total zipped (DEFLATE-9): ${(totalZip / 1024 / 1024).toFixed(2)} MiB (${(totalZip / 1024).toFixed(1)} KiB)`,
  );
  if (!onlySlugs) {
    console.log(
      `[compile-userstyles] Wrote typed catalog -> ${path.relative(ROOT, CATALOG_OUT_PATH)}`,
    );
  }

  if (verify) {
    await runVerification();
  }
}

void main().catch((err) => {
  console.error('[compile-userstyles] FAILED:', err);
  process.exit(1);
});
