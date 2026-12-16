/**
 * Build-time Catppuccin Userstyles & Custom Adapters Compiler (Schema v2)
 *
 * Compiles all 128 vendored working upstream `catppuccin/userstyles` LESS files
 * (127 sites including YouTube PR #2341 + 2026 v2_0 Fix & Gmail GM3 Fix + 1
 * `seventv-twitch` overlay) AND our 2 custom adapters (`discord`, `gitlab`) into
 * 130 compact, 100.000% byte-for-byte exact tokenized JSON bundles
 * (`generated/styles/<id>.json`), plus:
 *   - `src/adapters/generated/upstream-matcher.ts` (ultra-lightweight runtime URL matcher)
 *   - `src/adapters/generated/upstream-catalog.ts` (compact UI/background metadata catalog)
 *
 * Round 2 Lossless Optimizations:
 *   1. Fine quoted-string sub-tokenization (inline SVG data-URI geometry stays ONCE in template).
 *   2. Schema v2 backtick `` ` `` delimiter (3.5x smaller than `\u0000` in JSON; auto-fallback to v1).
 *   3. Rule-level + declaration-level LCS 4-flavor unification (merges split latte+dark3 bundles).
 *   4. Omit empty `accentSlots` when a template group has 0 accent-dependent slots.
 *   5. Strict boundary-safe duplicate dark/light selector folding (`:root[dark]` + `:root:not([dark])`
 *      -> `:root:is([dark],:not([dark]))` with identical CSS specificity).
 *   6. Sync LESS library FileManager + LPT 8-core worker pool + parallel `--verify` +
 *      SHA-256 incremental cache (`.cache/compile-styles.json`, bypassed by `--no-cache`/`--verify`).
 *
 * CLI flags:
 *   --jobs=<N>            Worker process concurrency (default: min(8, cpus)).
 *   --only=<a,b>          Compile only specific slugs (skips catalog overwrite).
 *   --no-cache            Bypass SHA-256 incremental cache.
 *   --stats               Compute DEFLATE-9 zipped byte stats during compile.
 *   --verify              Verify 100.000% byte-for-byte identity via `instantiateStyleBundle`.
 *   --verify-only         Skip compiling; run `--verify` against existing `generated/styles/*.json`.
 */

import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { discordAdapter } from '../src/adapters/sites/discord';
import { gitlabAdapter } from '../src/adapters/sites/gitlab';
import { createDefaultSettings } from '../src/shared/defaults';
import {
  ACCENT_IDS,
  FLAVOR_IDS,
  generatePaletteCss,
  getFlavorPalette,
} from '../src/shared/palette';
import { resolveEffectiveConfig } from '../src/shared/storage';
import {
  applyOledDeepening,
  instantiateStyleBundle,
  matchesSectionRules,
} from '../src/shared/style-template';
import type {
  AccentId,
  AdapterCategory,
  AdapterRenderContext,
  CompiledStyleBundle,
  CompiledStyleSection,
  CompiledStyleTemplateGroup,
  FlavorId,
  SiteAdapter,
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
  loadFileSync(filename: string): LessFileLoadResult;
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
      syncImport?: boolean;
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
// Paths, Constants & Manifest Types
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const VENDOR_DIR = path.join(ROOT, 'vendor', 'catppuccin-userstyles');
const VENDOR_LIB_DIR = path.join(VENDOR_DIR, 'lib');
const VENDOR_STYLES_DIR = path.join(VENDOR_DIR, 'styles');
const VENDOR_EXT_DIR = path.join(VENDOR_DIR, 'external-css');
const AUDIT_MANIFEST_PATH = path.join(VENDOR_DIR, 'audit-manifest.json');
const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');
const GENERATED_ADAPTERS_DIR = path.join(ROOT, 'src', 'adapters', 'generated');
const MATCHER_OUT_PATH = path.join(GENERATED_ADAPTERS_DIR, 'upstream-matcher.ts');
const CATALOG_OUT_PATH = path.join(GENERATED_ADAPTERS_DIR, 'upstream-catalog.ts');
const CACHE_PATH = path.join(ROOT, '.cache', 'compile-styles.json');

const COMPILER_CACHE_VERSION = 'v2-round3-1';
const LIB_URL_PREFIX = 'https://userstyles.catppuccin.com/lib';

const CATEGORY_ORDER: readonly AdapterCategory[] = [
  'code',
  'social',
  'media',
  'search',
  'knowledge',
  'ai',
  'productivity',
  'other',
];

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
  readonly outputSha256: string;
  readonly metadata?: SiteAdapterMetadata;
}

interface StyleCacheRecord {
  readonly inputHash: string;
  readonly outcomes: readonly CompiledStyleOutcome[];
}

interface CompilerCacheFile {
  readonly version: string;
  readonly entries: Record<string, StyleCacheRecord>;
}

interface CustomAdapterSpec {
  readonly id: 'discord' | 'gitlab';
  readonly adapter: SiteAdapter;
  readonly hostname: string;
  readonly testUrl: string;
  readonly rules: readonly StyleMatchRule[];
  readonly sourceFiles: readonly string[];
}

const CUSTOM_BUNDLE_SPECS: readonly CustomAdapterSpec[] = [
  {
    id: 'discord',
    adapter: discordAdapter,
    hostname: 'discord.com',
    testUrl: 'https://discord.com/channels/@me',
    rules: [{ type: 'domain', value: 'discord.com' }],
    sourceFiles: [
      path.join(ROOT, 'src', 'adapters', 'sites', 'discord.ts'),
      path.join(ROOT, 'src', 'adapters', 'common.ts'),
      path.join(ROOT, 'src', 'shared', 'palette.ts'),
    ],
  },
  {
    id: 'gitlab',
    adapter: gitlabAdapter,
    hostname: 'gitlab.com',
    testUrl: 'https://gitlab.com/explore',
    rules: [{ type: 'domain', value: 'gitlab.com' }],
    sourceFiles: [
      path.join(ROOT, 'src', 'adapters', 'sites', 'gitlab.ts'),
      path.join(ROOT, 'src', 'adapters', 'common.ts'),
      path.join(ROOT, 'src', 'shared', 'palette.ts'),
    ],
  },
];

// ---------------------------------------------------------------------------
// Synchronous Local LESS FileManager for Vendored `lib/`
// ---------------------------------------------------------------------------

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
// CSS Lexical Utilities, `@-moz-document` Unwrapping & Canonical Folding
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
      if (
        second &&
        second.scheme !== first.scheme &&
        first.body === second.body
      ) {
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
// Strict Boundary-Safe Duplicate Dark/Light Selector Folding
// ---------------------------------------------------------------------------

function splitTopLevelRules(css: string): string[] {
  const rules: string[] = [];
  let i = 0;
  const len = css.length;
  let start = 0;
  let depth = 0;

  while (i < len) {
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(css, i);
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        rules.push(css.slice(start, i + 1));
        start = i + 1;
      }
    } else if (ch === ';' && depth === 0) {
      rules.push(css.slice(start, i + 1));
      start = i + 1;
    }
    i++;
  }

  if (start < len) {
    const tail = css.slice(start);
    if (tail.trim()) {
      rules.push(tail);
    }
  }
  return rules;
}

function splitSelectorList(sel: string): string[] {
  const items: string[] = [];
  let i = 0;
  let start = 0;
  let paren = 0;
  let bracket = 0;
  const len = sel.length;

  while (i < len) {
    const ch = sel[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(sel, i);
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    else if (ch === ',' && paren === 0 && bracket === 0) {
      items.push(sel.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  items.push(sel.slice(start));
  return items;
}

function isSelectorTokenBoundary(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  return (
    ch === ' ' ||
    ch === '>' ||
    ch === '+' ||
    ch === '~' ||
    ch === ':' ||
    ch === '.' ||
    ch === '[' ||
    ch === '#' ||
    ch === '\t' ||
    ch === '\n'
  );
}

function findFirstUnquotedBrace(rule: string): number {
  let i = 0;
  const len = rule.length;
  while (i < len) {
    const ch = rule[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(rule, i);
      continue;
    }
    if (ch === '{') return i;
    i++;
  }
  return -1;
}

function transformRulePrefixStrict(
  rule: string,
  fromPrefix: string,
  toPrefix: string,
): string | null {
  const trimmed = rule.trimStart();
  const leadingWs = rule.slice(0, rule.length - trimmed.length);
  const braceIdx = findFirstUnquotedBrace(trimmed);
  if (braceIdx === -1) return null;

  if (trimmed.startsWith('@')) {
    if (!/^@(?:media|supports|container|layer)\b/i.test(trimmed)) {
      return null;
    }
    const header = trimmed.slice(0, braceIdx + 1);
    const inner = trimmed.slice(braceIdx + 1, -1);
    const innerRules = splitTopLevelRules(inner);
    if (innerRules.length === 0) return null;
    const out: string[] = [];
    for (const r of innerRules) {
      const t = transformRulePrefixStrict(r, fromPrefix, toPrefix);
      if (t === null) return null;
      out.push(t);
    }
    return leadingWs + header + out.join('') + '}';
  }

  const selectorPart = trimmed.slice(0, braceIdx);
  const bodyPart = trimmed.slice(braceIdx);
  const items = splitSelectorList(selectorPart);
  const outItems: string[] = [];

  for (const item of items) {
    const itemTrimmed = item.trimStart();
    const itemWs = item.slice(0, item.length - itemTrimmed.length);
    if (!itemTrimmed.startsWith(fromPrefix)) return null;
    if (!isSelectorTokenBoundary(itemTrimmed[fromPrefix.length])) return null;
    outItems.push(itemWs + toPrefix + itemTrimmed.slice(fromPrefix.length));
  }

  return leadingWs + outItems.join(',') + bodyPart;
}

const DARK_LIGHT_SELECTOR_PAIRS: ReadonlyArray<
  readonly [string, string, string]
> = [
  [':root[dark]', ':root:not([dark])', ':root:is([dark],:not([dark]))'],
  [':root:not([dark])', ':root[dark]', ':root:is(:not([dark]),[dark])'],
  [
    ':root[data-theme="dark"]',
    ':root[data-theme="light"]',
    ':root:is([data-theme="dark"],[data-theme="light"])',
  ],
  [
    ':root[data-theme="light"]',
    ':root[data-theme="dark"]',
    ':root:is([data-theme="light"],[data-theme="dark"])',
  ],
  [
    '[data-theme="dark"]',
    '[data-theme="light"]',
    ':is([data-theme="dark"],[data-theme="light"])',
  ],
  [
    '[data-theme="light"]',
    '[data-theme="dark"]',
    ':is([data-theme="light"],[data-theme="dark"])',
  ],
  [':root.dark-mode', ':root.light-mode', ':root:is(.dark-mode,.light-mode)'],
  [':root.light-mode', ':root.dark-mode', ':root:is(.light-mode,.dark-mode)'],
  [':root.dark', ':root.light', ':root:is(.dark,.light)'],
  [':root.light', ':root.dark', ':root:is(.light,.dark)'],
  ['html.dark', 'html.light', 'html:is(.dark,.light)'],
  ['html.light', 'html.dark', 'html:is(.light,.dark)'],
  ['body.dark', 'body.light', 'body:is(.dark,.light)'],
  ['body.light', 'body.dark', 'body:is(.light,.dark)'],
  ['.dark-mode', '.light-mode', ':is(.dark-mode,.light-mode)'],
  ['.light-mode', '.dark-mode', ':is(.light-mode,.dark-mode)'],
  ['.theme-dark', '.theme-light', ':is(.theme-dark,.theme-light)'],
  ['.theme-light', '.theme-dark', ':is(.theme-light,.theme-dark)'],
  [
    '[data-color-scheme="dark"]',
    '[data-color-scheme="light"]',
    ':is([data-color-scheme="dark"],[data-color-scheme="light"])',
  ],
  [
    '[data-color-scheme="light"]',
    '[data-color-scheme="dark"]',
    ':is([data-color-scheme="light"],[data-color-scheme="dark"])',
  ],
  ['.dark', '.light', ':is(.dark,.light)'],
  ['.light', '.dark', ':is(.light,.dark)'],
];

/**
 * Safely collapse adjacent identical dark/light selector rule sequences emitted
 * when `lightFlavor === darkFlavor` (e.g., `:root[dark]` + `:root:not([dark])`
 * -> `:root:is([dark],:not([dark]))`) preserving 100% identical CSS specificity,
 * selector token boundaries, and declaration bytes.
 */
export function foldDuplicateDarkLightRootBlocks(css: string): string {
  if (!css.includes('dark') && !css.includes('light')) return css;
  const rules = splitTopLevelRules(css);
  if (rules.length < 2) return css;

  // Pre-index rule text -> sorted occurrence indices for O(1) partner lookup
  const rulePositions = new Map<string, number[]>();
  for (let idx = 0; idx < rules.length; idx++) {
    const r = rules[idx]!;
    const list = rulePositions.get(r);
    if (list) list.push(idx);
    else rulePositions.set(r, [idx]);
  }

  let changed = false;
  const out: string[] = [];
  let i = 0;

  while (i < rules.length) {
    let matched = false;
    for (const [p1, p2, merged] of DARK_LIGHT_SELECTOR_PAIRS) {
      const firstAsP2 = transformRulePrefixStrict(rules[i]!, p1, p2);
      if (firstAsP2 === null) continue;

      const candidates = rulePositions.get(firstAsP2);
      if (!candidates) continue;

      // Find first candidate index j > i
      let j = -1;
      for (let c = 0; c < candidates.length; c++) {
        if (candidates[c]! > i) {
          j = candidates[c]!;
          break;
        }
      }
      if (j === -1) continue;

      const blockLen = j - i;
      if (j + blockLen <= rules.length) {
        let allOk = true;
        const mergedBlock: string[] = [];
        for (let k = 0; k < blockLen; k++) {
          const r1 = rules[i + k]!;
          const r2 = rules[j + k]!;
          const asP2 = transformRulePrefixStrict(r1, p1, p2);
          if (asP2 !== null && asP2 === r2) {
            const m = transformRulePrefixStrict(r1, p1, merged);
            if (m === null) {
              allOk = false;
              break;
            }
            mergedBlock.push(m);
          } else if (r1 === r2 && !r1.includes(p1) && !r1.includes(p2)) {
            mergedBlock.push(r1);
          } else {
            allOk = false;
            break;
          }
        }

        if (allOk) {
          let origBytes = 0;
          for (let idx = i; idx < j + blockLen; idx++) {
            origBytes += rules[idx]!.length;
          }
          let mergedBytes = 0;
          for (const r of mergedBlock) mergedBytes += r.length;

          if (mergedBytes < origBytes) {
            out.push(...mergedBlock);
            i = j + blockLen;
            changed = true;
            matched = true;
            break;
          }
        }
      }
    }

    if (!matched) {
      out.push(rules[i]!);
      i++;
    }
  }

  return changed ? out.join('') : css;
}

// ---------------------------------------------------------------------------
// Tokenized Slot-Table Parameterizer (Fine SVG Sub-Splitting + 4-Flavor LCS)
// ---------------------------------------------------------------------------

const LONG_STRING_COLOR_SPLIT_RE =
  /(%23[0-9a-fA-F]{3,8}|#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|%22|%27|%3B|%7D)/g;

function tokenizeCss(css: string, fineQuoted = true): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      const j = skipQuotedString(css, i);
      const raw = css.slice(i, j);
      if (
        fineQuoted &&
        raw.length > 48 &&
        (raw.includes('%23') ||
          raw.includes('#') ||
          raw.includes('rgb') ||
          raw.includes('hsl'))
      ) {
        const sub = raw.split(LONG_STRING_COLOR_SPLIT_RE);
        for (let k = 0; k < sub.length; k++) {
          const piece = sub[k]!;
          if (piece) tokens.push(piece);
        }
      } else {
        tokens.push(raw);
      }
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
 * unwrapped, `@import`-inlined, `@media`-folded, and duplicate-selector-folded
 * CSS sections.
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

type VariantMatrix = Record<FlavorId, Record<AccentId, UnwrappedSection[]>>;

function computeSectionSignature(
  sections: readonly UnwrappedSection[],
  fineQuoted: boolean,
): string {
  return sections
    .map((s) => `${JSON.stringify(s.rules)}:${tokenizeCss(s.css, fineQuoted).length}`)
    .join('|');
}

type TemplatePart = string | { kind: 'F' | 'A'; idx: number };

class SlotTableBuilder {
  readonly groupFlavors: readonly FlavorId[];
  readonly flavorSlotMap = new Map<string, number>();
  readonly flavorSlotValues: string[][] = [];
  readonly accentSlotMap = new Map<string, number>();
  readonly accentSlotValues: string[][][] = [];

  constructor(groupFlavors: readonly FlavorId[]) {
    this.groupFlavors = groupFlavors;
  }

  /**
   * Emit one aligned cell where `values[fPos][aPos]` is the exact string for
   * `(groupFlavors[fPos], ACCENT_IDS[aPos])`.
   */
  emitCell(values: readonly (readonly string[])[], parts: TemplatePart[]): void {
    const numF = this.groupFlavors.length;
    const numA = ACCENT_IDS.length;
    const refVal = values[0]![0]!;

    let allIdentical = true;
    outer: for (let f = 0; f < numF; f++) {
      const row = values[f]!;
      for (let a = 0; a < numA; a++) {
        if (row[a]! !== refVal) {
          allIdentical = false;
          break outer;
        }
      }
    }

    if (allIdentical) {
      if (refVal) parts.push(refVal);
      return;
    }

    // Shared prefix & suffix extraction
    let minLen = refVal.length;
    for (let f = 0; f < numF; f++) {
      const row = values[f]!;
      for (let a = 0; a < numA; a++) {
        const l = row[a]!.length;
        if (l < minLen) minLen = l;
      }
    }

    let prefixLen = 0;
    prefixLoop: while (prefixLen < minLen) {
      const c = refVal[prefixLen]!;
      for (let f = 0; f < numF; f++) {
        const row = values[f]!;
        for (let a = 0; a < numA; a++) {
          if (row[a]![prefixLen]! !== c) break prefixLoop;
        }
      }
      prefixLen++;
    }

    let suffixLen = 0;
    suffixLoop: while (suffixLen < minLen - prefixLen) {
      const c = refVal[refVal.length - 1 - suffixLen]!;
      for (let f = 0; f < numF; f++) {
        const row = values[f]!;
        for (let a = 0; a < numA; a++) {
          const v = row[a]!;
          if (v[v.length - 1 - suffixLen]! !== c) break suffixLoop;
        }
      }
      suffixLen++;
    }

    const prefix = prefixLen > 0 ? refVal.slice(0, prefixLen) : '';
    const suffix =
      suffixLen > 0 ? refVal.slice(refVal.length - suffixLen) : '';

    const extractMid = (v: string): string =>
      suffixLen > 0
        ? v.slice(prefixLen, v.length - suffixLen)
        : v.slice(prefixLen);

    let variesByAccent = false;
    accentLoop: for (let f = 0; f < numF; f++) {
      const row = values[f]!;
      const baseMid = extractMid(row[0]!);
      for (let a = 1; a < numA; a++) {
        if (extractMid(row[a]!) !== baseMid) {
          variesByAccent = true;
          break accentLoop;
        }
      }
    }

    if (prefix) parts.push(prefix);

    if (!variesByAccent) {
      const perFlavor: string[] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        perFlavor[f] = extractMid(values[f]![0]!);
      }
      const key = JSON.stringify(perFlavor);
      let fIdx = this.flavorSlotMap.get(key);
      if (fIdx === undefined) {
        fIdx = this.flavorSlotValues.length;
        this.flavorSlotMap.set(key, fIdx);
        this.flavorSlotValues.push(perFlavor);
      }
      parts.push({ kind: 'F', idx: fIdx });
    } else {
      const perFlavorAccent: string[][] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        const row = values[f]!;
        const accArr: string[] = new Array(numA);
        for (let a = 0; a < numA; a++) {
          accArr[a] = extractMid(row[a]!);
        }
        perFlavorAccent[f] = accArr;
      }
      const key = JSON.stringify(perFlavorAccent);
      let aIdx = this.accentSlotMap.get(key);
      if (aIdx === undefined) {
        aIdx = this.accentSlotValues.length;
        this.accentSlotMap.set(key, aIdx);
        this.accentSlotValues.push(perFlavorAccent);
      }
      parts.push({ kind: 'A', idx: aIdx });
    }

    if (suffix) parts.push(suffix);
  }

  /**
   * Emit a chunk where ONLY `presentFlavorIndices` have non-empty strings (the
   * remaining flavors are `""`). If accent-dependent, tokenizes the present
   * flavors so static/flavor text stays in `flavorSlots` and ONLY tiny accent
   * tokens enter `accentSlots` (never duplicating an entire rule 42x!).
   */
  emitSubsetChunk(
    presentFlavorIndices: readonly number[],
    values: readonly (readonly string[])[],
    fineQuoted: boolean,
    parts: TemplatePart[],
  ): void {
    const numF = this.groupFlavors.length;
    const numA = ACCENT_IDS.length;

    let variesByAccent = false;
    outer: for (const f of presentFlavorIndices) {
      const row = values[f]!;
      const base = row[0]!;
      for (let a = 1; a < numA; a++) {
        if (row[a]! !== base) {
          variesByAccent = true;
          break outer;
        }
      }
    }

    if (!variesByAccent) {
      this.emitCell(values, parts);
      return;
    }

    // Check if all present flavors x 14 accents tokenize to identical length
    const tokGrid: Record<number, string[][]> = {};
    let expectedLen = -1;
    let uniformTokens = true;

    for (const f of presentFlavorIndices) {
      const rows: string[][] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        const toks = tokenizeCss(values[f]![a]!, fineQuoted);
        if (expectedLen === -1) expectedLen = toks.length;
        else if (toks.length !== expectedLen) uniformTokens = false;
        rows[a] = toks;
      }
      tokGrid[f] = rows;
    }

    if (!uniformTokens || expectedLen <= 0) {
      this.emitCell(values, parts);
      return;
    }

    // Coalesce consecutive accent-invariant tokens into single flavor slots
    const pendingFlavorChunks: string[] = new Array(numF).fill('');
    let hasPending = false;

    const flushPending = (): void => {
      if (!hasPending) return;
      const cell: string[][] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        cell[f] = new Array(numA).fill(pendingFlavorChunks[f]!);
      }
      this.emitCell(cell, parts);
      pendingFlavorChunks.fill('');
      hasPending = false;
    };

    for (let t = 0; t < expectedLen; t++) {
      let tokVariesByAccent = false;
      for (const f of presentFlavorIndices) {
        const fRows = tokGrid[f]!;
        const ref = fRows[0]![t]!;
        for (let a = 1; a < numA; a++) {
          if (fRows[a]![t]! !== ref) {
            tokVariesByAccent = true;
            break;
          }
        }
        if (tokVariesByAccent) break;
      }

      if (!tokVariesByAccent) {
        for (const f of presentFlavorIndices) {
          pendingFlavorChunks[f] += tokGrid[f]![0]![t]!;
        }
        hasPending = true;
      } else {
        flushPending();
        const cell: string[][] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          const fRows = tokGrid[f];
          if (fRows) {
            const accArr: string[] = new Array(numA);
            for (let a = 0; a < numA; a++) {
              accArr[a] = fRows[a]![t]!;
            }
            cell[f] = accArr;
          } else {
            cell[f] = new Array(numA).fill('');
          }
        }
        this.emitCell(cell, parts);
      }
    }
    flushPending();
  }

  finalize(
    rawSectionTemplates: ReadonlyArray<{
      readonly rules: readonly StyleMatchRule[];
      readonly parts: readonly TemplatePart[];
    }>,
    delimiter: '`' | '\0',
  ): CompiledStyleTemplateGroup {
    const flavorSlotCount = this.flavorSlotValues.length;
    const hasAccentSlots = this.accentSlotValues.length > 0;

    const sections: CompiledStyleSection[] = rawSectionTemplates.map((sec) => {
      const outParts: string[] = [];
      for (let i = 0; i < sec.parts.length; i++) {
        const part = sec.parts[i]!;
        if (typeof part === 'string') {
          outParts.push(part);
        } else if (part.kind === 'F') {
          outParts.push(`${delimiter}${part.idx}${delimiter}`);
        } else {
          outParts.push(`${delimiter}${flavorSlotCount + part.idx}${delimiter}`);
        }
      }
      return {
        rules: sec.rules,
        template: outParts.join(''),
      };
    });

    const flavorSlots: Partial<Record<FlavorId, readonly string[]>> = {};
    for (let fPos = 0; fPos < this.groupFlavors.length; fPos++) {
      const flavor = this.groupFlavors[fPos]!;
      flavorSlots[flavor] = this.flavorSlotValues.map((row) => row[fPos]!);
    }

    if (!hasAccentSlots) {
      return {
        sections,
        flavorSlotCount,
        flavorSlots,
      };
    }

    const accentSlots: Partial<
      Record<FlavorId, Readonly<Record<AccentId, readonly string[]>>>
    > = {};
    for (let fPos = 0; fPos < this.groupFlavors.length; fPos++) {
      const flavor = this.groupFlavors[fPos]!;
      const byAccent = {} as Record<AccentId, readonly string[]>;
      for (let aPos = 0; aPos < ACCENT_IDS.length; aPos++) {
        const accent = ACCENT_IDS[aPos]!;
        byAccent[accent] = this.accentSlotValues.map((row) => row[fPos]![aPos]!);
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
}

function buildStandardTemplateGroup(
  slug: string,
  groupFlavors: readonly FlavorId[],
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
  fineQuoted: boolean,
  delimiter: '`' | '\0',
): CompiledStyleTemplateGroup {
  const numF = groupFlavors.length;
  const numA = ACCENT_IDS.length;
  const secCount = sectionFilterIndices.length;

  const tokenized: string[][][][] = new Array(numF);
  for (let f = 0; f < numF; f++) {
    const flavor = groupFlavors[f]!;
    const fAccs: string[][][] = new Array(numA);
    for (let a = 0; a < numA; a++) {
      const allSecs = matrix[flavor][ACCENT_IDS[a]!];
      fAccs[a] = sectionFilterIndices.map((secIdx) =>
        tokenizeCss(allSecs[secIdx]!.css, fineQuoted),
      );
    }
    tokenized[f] = fAccs;
  }

  const firstRuleSource = matrix[groupFlavors[0]!][ACCENT_IDS[0]!];
  const builder = new SlotTableBuilder(groupFlavors);
  const rawSections: Array<{
    readonly rules: readonly StyleMatchRule[];
    readonly parts: TemplatePart[];
  }> = [];

  for (let s = 0; s < secCount; s++) {
    const expectedLen = tokenized[0]![0]![s]!.length;
    for (let f = 0; f < numF; f++) {
      for (let a = 0; a < numA; a++) {
        const actualLen = tokenized[f]![a]![s]!.length;
        if (actualLen !== expectedLen) {
          throw new Error(
            `Token count mismatch in "${slug}" group [${groupFlavors.join(',')}] section ${s} (${groupFlavors[f]}/${ACCENT_IDS[a]}: ${actualLen} vs ${expectedLen})`,
          );
        }
      }
    }

    const parts: TemplatePart[] = [];
    const cell: string[][] = Array.from({ length: numF }, () =>
      new Array<string>(numA),
    );

    for (let t = 0; t < expectedLen; t++) {
      for (let f = 0; f < numF; f++) {
        const fToks = tokenized[f]!;
        const cRow = cell[f]!;
        for (let a = 0; a < numA; a++) {
          cRow[a] = fToks[a]![s]![t]!;
        }
      }
      builder.emitCell(cell, parts);
    }

    rawSections.push({
      rules: firstRuleSource[sectionFilterIndices[s]!]!.rules,
      parts,
    });
  }

  return builder.finalize(rawSections, delimiter);
}

// ---------------------------------------------------------------------------
// Rule-Level + Declaration-Level LCS 4-Flavor Unification
// ---------------------------------------------------------------------------

type AlignOp =
  | { readonly kind: 'both'; readonly aIdx: number; readonly bIdx: number }
  | { readonly kind: 'a'; readonly aIdx: number }
  | { readonly kind: 'b'; readonly bIdx: number };

const MAX_LCS_CELLS = 4_000_000;

function alignKeySequences(
  keysA: readonly string[],
  keysB: readonly string[],
): AlignOp[] | null {
  const nA = keysA.length;
  const nB = keysB.length;

  // Trim shared prefix
  let prefix = 0;
  while (prefix < nA && prefix < nB && keysA[prefix] === keysB[prefix]) {
    prefix++;
  }

  // Trim shared suffix
  let suffix = 0;
  while (
    suffix < nA - prefix &&
    suffix < nB - prefix &&
    keysA[nA - 1 - suffix] === keysB[nB - 1 - suffix]
  ) {
    suffix++;
  }

  const m = nA - prefix - suffix;
  const n = nB - prefix - suffix;

  const ops: AlignOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'both', aIdx: i, bIdx: i });
  }

  if (m === 0) {
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'b', bIdx: prefix + j });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'a', aIdx: prefix + i });
    }
  } else {
    if ((m + 1) * (n + 1) > MAX_LCS_CELLS) {
      return null;
    }
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
      const kA = keysA[prefix + i]!;
      const rowOff = i * stride;
      const nextOff = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (kA === keysB[prefix + j]!) {
          dp[rowOff + j] = dp[nextOff + j + 1]! + 1;
        } else {
          const down = dp[nextOff + j]!;
          const right = dp[rowOff + j + 1]!;
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (keysA[prefix + i] === keysB[prefix + j]) {
        ops.push({ kind: 'both', aIdx: prefix + i, bIdx: prefix + j });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: 'a', aIdx: prefix + i });
        i++;
      } else {
        ops.push({ kind: 'b', bIdx: prefix + j });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: 'a', aIdx: prefix + i });
      i++;
    }
    while (j < n) {
      ops.push({ kind: 'b', bIdx: prefix + j });
      j++;
    }
  }

  for (let s = suffix - 1; s >= 0; s--) {
    ops.push({ kind: 'both', aIdx: nA - 1 - s, bIdx: nB - 1 - s });
  }

  return ops;
}

function getCssRuleStructuralKey(rule: string): string {
  const braceIdx = findFirstUnquotedBrace(rule);
  if (braceIdx === -1) return rule;
  return rule.slice(0, braceIdx);
}

function splitDeclarationsWithSemi(body: string): string[] {
  const decls: string[] = [];
  let i = 0;
  const len = body.length;
  let start = 0;
  let paren = 0;
  let brace = 0;

  while (i < len) {
    const ch = body[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(body, i);
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === ';' && paren === 0 && brace === 0) {
      decls.push(body.slice(start, i + 1));
      start = i + 1;
    }
    i++;
  }

  if (start < len) {
    decls.push(body.slice(start));
  }
  return decls;
}

function getDeclarationPropertyKey(decl: string): string {
  let i = 0;
  const len = decl.length;
  while (i < len) {
    const ch = decl[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(decl, i);
      continue;
    }
    if (ch === ':') return decl.slice(0, i);
    i++;
  }
  return decl;
}

function tryEmitTokenAlignedStrings(
  strings: readonly (readonly string[])[],
  fineQuoted: boolean,
  builder: SlotTableBuilder,
  parts: TemplatePart[],
): boolean {
  const numF = strings.length;
  const numA = ACCENT_IDS.length;

  const tokGrid: string[][][] = new Array(numF);
  let expectedLen = -1;

  for (let f = 0; f < numF; f++) {
    const fRow = strings[f]!;
    const fToks: string[][] = new Array(numA);
    for (let a = 0; a < numA; a++) {
      const toks = tokenizeCss(fRow[a]!, fineQuoted);
      if (expectedLen === -1) expectedLen = toks.length;
      else if (toks.length !== expectedLen) return false;
      fToks[a] = toks;
    }
    tokGrid[f] = fToks;
  }

  const cell: string[][] = Array.from({ length: numF }, () =>
    new Array<string>(numA),
  );
  for (let t = 0; t < expectedLen; t++) {
    for (let f = 0; f < numF; f++) {
      const cRow = cell[f]!;
      const fToks = tokGrid[f]!;
      for (let a = 0; a < numA; a++) {
        cRow[a] = fToks[a]![t]!;
      }
    }
    builder.emitCell(cell, parts);
  }
  return true;
}

function alignTwoGroupRuleList(
  rulesGrid: readonly (readonly (readonly string[])[])[], // [fPos][aPos][ruleIdx]
  groupAIndices: readonly number[],
  groupBIndices: readonly number[],
  fineQuoted: boolean,
  builder: SlotTableBuilder,
  parts: TemplatePart[],
): boolean {
  const numF = FLAVOR_IDS.length;
  const numA = ACCENT_IDS.length;
  const repA = groupAIndices[0]!;
  const repB = groupBIndices[0]!;

  // Verify each subgroup has uniform rule count & keys across its flavors/accents
  const lenA = rulesGrid[repA]![0]!.length;
  const lenB = rulesGrid[repB]![0]!.length;
  for (const f of groupAIndices) {
    for (let a = 0; a < numA; a++) {
      if (rulesGrid[f]![a]!.length !== lenA) return false;
    }
  }
  for (const f of groupBIndices) {
    for (let a = 0; a < numA; a++) {
      if (rulesGrid[f]![a]!.length !== lenB) return false;
    }
  }

  const keysA = rulesGrid[repA]![0]!.map(getCssRuleStructuralKey);
  const keysB = rulesGrid[repB]![0]!.map(getCssRuleStructuralKey);
  const ops = alignKeySequences(keysA, keysB);
  if (!ops) return false;

  const emptyAccRow: readonly string[] = new Array<string>(numA).fill('');

  for (const op of ops) {
    if (op.kind === 'a') {
      const cell: (readonly string[])[] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        if (groupAIndices.includes(f)) {
          const row: string[] = new Array(numA);
          for (let a = 0; a < numA; a++) row[a] = rulesGrid[f]![a]![op.aIdx]!;
          cell[f] = row;
        } else {
          cell[f] = emptyAccRow;
        }
      }
      builder.emitSubsetChunk(groupAIndices, cell, fineQuoted, parts);
      continue;
    }

    if (op.kind === 'b') {
      const cell: (readonly string[])[] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        if (groupBIndices.includes(f)) {
          const row: string[] = new Array(numA);
          for (let a = 0; a < numA; a++) row[a] = rulesGrid[f]![a]![op.bIdx]!;
          cell[f] = row;
        } else {
          cell[f] = emptyAccRow;
        }
      }
      builder.emitSubsetChunk(groupBIndices, cell, fineQuoted, parts);
      continue;
    }

    // op.kind === 'both': gather the aligned rule across all 4 flavors x 14 accents
    const ruleValues: string[][] = new Array(numF);
    for (let f = 0; f < numF; f++) {
      const rIdx = groupAIndices.includes(f) ? op.aIdx : op.bIdx;
      const row: string[] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        row[a] = rulesGrid[f]![a]![rIdx]!;
      }
      ruleValues[f] = row;
    }

    // Fast path: identical token lengths across all 4 flavors x 14 accents
    if (tryEmitTokenAlignedStrings(ruleValues, fineQuoted, builder, parts)) {
      continue;
    }

    // Mismatched token lengths inside a matched rule!
    const refRule = ruleValues[0]![0]!;
    const braceIdx = findFirstUnquotedBrace(refRule);
    if (braceIdx === -1) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const header = refRule.slice(0, braceIdx);
    let sameHeaderAndBraces = true;
    for (let f = 0; f < numF && sameHeaderAndBraces; f++) {
      for (let a = 0; a < numA; a++) {
        const rv = ruleValues[f]![a]!;
        if (
          !rv.startsWith(header) ||
          rv[braceIdx] !== '{' ||
          rv[rv.length - 1] !== '}'
        ) {
          sameHeaderAndBraces = false;
          break;
        }
      }
    }

    if (!sameHeaderAndBraces) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const trimmedHeader = header.trimStart();
    if (trimmedHeader.startsWith('@')) {
      // Nested @media / @supports / @container / @layer: recurse on inner rules!
      if (/^@(?:media|supports|container|layer)\b/i.test(trimmedHeader)) {
        const innerGrid: string[][][] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          const accLists: string[][] = new Array(numA);
          for (let a = 0; a < numA; a++) {
            const rv = ruleValues[f]![a]!;
            accLists[a] = splitTopLevelRules(rv.slice(braceIdx + 1, -1));
          }
          innerGrid[f] = accLists;
        }
        const savedPartsLen = parts.length;
        parts.push(header + '{');
        if (
          alignTwoGroupRuleList(
            innerGrid,
            groupAIndices,
            groupBIndices,
            fineQuoted,
            builder,
            parts,
          )
        ) {
          parts.push('}');
          continue;
        }
        parts.length = savedPartsLen;
      }
      builder.emitCell(ruleValues, parts);
      continue;
    }

    // Plain CSS style rule `selector{decl1;decl2;...}` -> declaration-level LCS!
    const declGrid: string[][][] = new Array(numF);
    for (let f = 0; f < numF; f++) {
      const accLists: string[][] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        const rv = ruleValues[f]![a]!;
        accLists[a] = splitDeclarationsWithSemi(rv.slice(braceIdx + 1, -1));
      }
      declGrid[f] = accLists;
    }

    const dLenA = declGrid[repA]![0]!.length;
    const dLenB = declGrid[repB]![0]!.length;
    let uniformDeclCounts = true;
    for (const f of groupAIndices) {
      for (let a = 0; a < numA; a++) {
        if (declGrid[f]![a]!.length !== dLenA) uniformDeclCounts = false;
      }
    }
    for (const f of groupBIndices) {
      for (let a = 0; a < numA; a++) {
        if (declGrid[f]![a]!.length !== dLenB) uniformDeclCounts = false;
      }
    }

    if (!uniformDeclCounts) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const dKeysA = declGrid[repA]![0]!.map(getDeclarationPropertyKey);
    const dKeysB = declGrid[repB]![0]!.map(getDeclarationPropertyKey);
    const dOps = alignKeySequences(dKeysA, dKeysB);
    if (!dOps) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    parts.push(header + '{');
    for (const dop of dOps) {
      if (dop.kind === 'a') {
        const cell: (readonly string[])[] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          if (groupAIndices.includes(f)) {
            const row: string[] = new Array(numA);
            for (let a = 0; a < numA; a++) row[a] = declGrid[f]![a]![dop.aIdx]!;
            cell[f] = row;
          } else {
            cell[f] = emptyAccRow;
          }
        }
        builder.emitSubsetChunk(groupAIndices, cell, fineQuoted, parts);
      } else if (dop.kind === 'b') {
        const cell: (readonly string[])[] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          if (groupBIndices.includes(f)) {
            const row: string[] = new Array(numA);
            for (let a = 0; a < numA; a++) row[a] = declGrid[f]![a]![dop.bIdx]!;
            cell[f] = row;
          } else {
            cell[f] = emptyAccRow;
          }
        }
        builder.emitSubsetChunk(groupBIndices, cell, fineQuoted, parts);
      } else {
        // Matched declaration across all 4 flavors: separate optional trailing `;`
        // so `prop:val` and `prop:val;` share 100% of their core tokens!
        const coreValues: string[][] = new Array(numF);
        const semiValues: string[][] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          const dIdx = groupAIndices.includes(f) ? dop.aIdx : dop.bIdx;
          const cRow: string[] = new Array(numA);
          const sRow: string[] = new Array(numA);
          for (let a = 0; a < numA; a++) {
            const raw = declGrid[f]![a]![dIdx]!;
            if (raw.endsWith(';')) {
              cRow[a] = raw.slice(0, -1);
              sRow[a] = ';';
            } else {
              cRow[a] = raw;
              sRow[a] = '';
            }
          }
          coreValues[f] = cRow;
          semiValues[f] = sRow;
        }

        if (!tryEmitTokenAlignedStrings(coreValues, fineQuoted, builder, parts)) {
          builder.emitCell(coreValues, parts);
        }
        builder.emitCell(semiValues, parts);
      }
    }
    parts.push('}');
  }

  return true;
}

function tryBuildUnified4FlavorBundle(
  bundleId: string,
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
  groupAFlavors: readonly FlavorId[],
  groupBFlavors: readonly FlavorId[],
  fineQuoted: boolean,
  delimiter: '`' | '\0',
  version: 1 | 2,
): CompiledStyleBundle | null {
  const numF = FLAVOR_IDS.length;
  const numA = ACCENT_IDS.length;
  const groupAIndices = groupAFlavors.map((fl) => FLAVOR_IDS.indexOf(fl));
  const groupBIndices = groupBFlavors.map((fl) => FLAVOR_IDS.indexOf(fl));

  // Verify all 4 flavors share identical section rules for every filtered section
  for (const secIdx of sectionFilterIndices) {
    const refRulesJson = JSON.stringify(
      matrix[FLAVOR_IDS[0]!][ACCENT_IDS[0]!]![secIdx]!.rules,
    );
    for (const flavor of FLAVOR_IDS) {
      const rulesJson = JSON.stringify(
        matrix[flavor][ACCENT_IDS[0]!]![secIdx]!.rules,
      );
      if (rulesJson !== refRulesJson) return null;
    }
  }

  const builder = new SlotTableBuilder(FLAVOR_IDS);
  const rawSections: Array<{
    readonly rules: readonly StyleMatchRule[];
    readonly parts: TemplatePart[];
  }> = [];

  for (const secIdx of sectionFilterIndices) {
    const rules = matrix[FLAVOR_IDS[0]!][ACCENT_IDS[0]!]![secIdx]!.rules;
    const parts: TemplatePart[] = [];

    // Fast path: if this individual section ALREADY has identical token lengths across all 4 flavors
    const secStrings: string[][] = new Array(numF);
    for (let f = 0; f < numF; f++) {
      const flavor = FLAVOR_IDS[f]!;
      const row: string[] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        row[a] = matrix[flavor][ACCENT_IDS[a]!]![secIdx]!.css;
      }
      secStrings[f] = row;
    }

    if (!tryEmitTokenAlignedStrings(secStrings, fineQuoted, builder, parts)) {
      const rulesGrid: string[][][] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        const accRules: string[][] = new Array(numA);
        for (let a = 0; a < numA; a++) {
          accRules[a] = splitTopLevelRules(secStrings[f]![a]!);
        }
        rulesGrid[f] = accRules;
      }

      if (
        !alignTwoGroupRuleList(
          rulesGrid,
          groupAIndices,
          groupBIndices,
          fineQuoted,
          builder,
          parts,
        )
      ) {
        return null;
      }
    }

    rawSections.push({ rules, parts });
  }

  const group = builder.finalize(rawSections, delimiter);
  const candidate: CompiledStyleBundle = {
    version,
    id: bundleId,
    flavorGroup: { latte: 0, frappe: 0, macchiato: 0, mocha: 0 },
    groups: [group],
  };

  // Exhaustive 100.000% byte-for-byte self-check across ALL 4 flavors x 14 accents x sections!
  for (const flavor of FLAVOR_IDS) {
    const fSlots = group.flavorSlots[flavor] ?? [];
    for (const accent of ACCENT_IDS) {
      const aSlots = group.accentSlots?.[flavor]?.[accent] ?? [];
      for (let s = 0; s < sectionFilterIndices.length; s++) {
        const expected = matrix[flavor][accent]![sectionFilterIndices[s]!]!.css;
        const tpl = group.sections[s]!.template;
        let out = '';
        let last = 0;
        let pos = tpl.indexOf(delimiter);
        while (pos !== -1) {
          const end = tpl.indexOf(delimiter, pos + 1);
          if (end === -1) break;
          if (pos > last) out += tpl.slice(last, pos);
          const slotIdx = Number(tpl.slice(pos + 1, end));
          out +=
            slotIdx < group.flavorSlotCount
              ? (fSlots[slotIdx] ?? '')
              : (aSlots[slotIdx - group.flavorSlotCount] ?? '');
          last = end + 1;
          pos = tpl.indexOf(delimiter, last);
        }
        if (last === 0) out = tpl;
        else if (last < tpl.length) out += tpl.slice(last);

        if (out !== expected) {
          return null;
        }
      }
    }
  }

  return candidate;
}

function matrixContainsBacktick(
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
): boolean {
  for (const flavor of FLAVOR_IDS) {
    for (const accent of ACCENT_IDS) {
      const secs = matrix[flavor][accent];
      for (const secIdx of sectionFilterIndices) {
        if (secs[secIdx]!.css.includes('`')) return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Bundle-Level Shared SVG & Rule-Body Pool (`bundle.shared` + `` `s<idx>` ``)
// ---------------------------------------------------------------------------

type SharedPoolPassKind = 'quoted' | 'body' | 'rule';

function extractSharedCandidateSpans(
  tpl: string,
  kind: SharedPoolPassKind,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const len = tpl.length;

  if (kind === 'quoted') {
    let i = 0;
    while (i < len) {
      const ch = tpl[i]!;
      if (ch === '"' || ch === "'") {
        const j = skipQuotedString(tpl, i);
        if (j - i >= 24) spans.push([i, j]);
        i = j;
        continue;
      }
      i++;
    }
    return spans;
  }

  if (kind === 'body') {
    let i = 0;
    while (i < len) {
      const ch = tpl[i]!;
      if (ch === '"' || ch === "'") {
        i = skipQuotedString(tpl, i);
        continue;
      }
      if (ch === '{') {
        let j = i + 1;
        let nested = false;
        while (j < len) {
          const c = tpl[j]!;
          if (c === '"' || c === "'") {
            j = skipQuotedString(tpl, j);
            continue;
          }
          if (c === '{') {
            nested = true;
            break;
          }
          if (c === '}') break;
          j++;
        }
        if (!nested && j < len && tpl[j] === '}') {
          if (j + 1 - i >= 16) spans.push([i, j + 1]);
          i = j + 1;
          continue;
        }
      }
      i++;
    }
    return spans;
  }

  // `rule`: non-overlapping flat CSS rules at depth 0 or inside `@media`/`@supports` (depth 1)
  let i = 0;
  let start = 0;
  let depth = 0;
  while (i < len) {
    const ch = tpl[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(tpl, i);
      continue;
    }
    if (ch === '{') {
      if (depth === 0 && tpl[start] === '@') {
        depth = 1;
        start = i + 1;
      } else {
        depth++;
      }
    } else if (ch === '}') {
      depth--;
      if (depth === 0 || depth === 1) {
        if (i + 1 - start >= 24 && tpl[start] !== '@') {
          spans.push([start, i + 1]);
        }
        start = i + 1;
      }
    } else if (ch === ';' && depth === 0) {
      start = i + 1;
    }
    i++;
  }
  return spans;
}

function expandSharedTokensOnly(
  text: string,
  delim: '`' | '\0',
  shared: readonly string[],
  depth = 0,
): string {
  if (depth > 4) {
    throw new Error('Shared pool expansion exceeded max depth 4');
  }
  let pos = text.indexOf(delim);
  if (pos === -1) return text;
  const parts: string[] = [];
  let last = 0;

  while (pos !== -1) {
    const end = text.indexOf(delim, pos + 1);
    if (end === -1) break;
    if (end > pos + 2 && text.charCodeAt(pos + 1) === 115 /* 's' */) {
      let sIdx = 0;
      let valid = true;
      for (let k = pos + 2; k < end; k++) {
        const d = text.charCodeAt(k) - 48;
        if (d < 0 || d > 9) {
          valid = false;
          break;
        }
        sIdx = sIdx * 10 + d;
      }
      if (valid && sIdx < shared.length) {
        if (pos > last) parts.push(text.slice(last, pos));
        parts.push(expandSharedTokensOnly(shared[sIdx]!, delim, shared, depth + 1));
        last = end + 1;
        pos = text.indexOf(delim, last);
        continue;
      }
    }
    pos = text.indexOf(delim, pos + 1);
  }

  if (last === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts.join('');
}

const SHARED_POOL_PASSES: ReadonlyArray<readonly [SharedPoolPassKind, number]> = [
  ['quoted', 160],
  ['body', 320],
  ['rule', 320],
];

/**
 * Hoist high-value repeated quoted strings (SVG data URIs), flat `{...}`
 * declaration bodies, and flat CSS rules into `bundle.shared` referenced via
 * `` `s<idx>` `` tokens (defeating DEFLATE's 32 KiB sliding window).
 *
 * Strictly lossless: verifies 100.000% exact round-trip AND only accepts the
 * pooled bundle when BOTH raw size AND DEFLATE-9 zipped size improve.
 */
function applyBundleSharedPool(bundle: CompiledStyleBundle): CompiledStyleBundle {
  const delim: '`' | '\0' = bundle.version === 2 ? '`' : '\0';
  const origTemplates: string[] = [];
  for (const g of bundle.groups) {
    for (const sec of g.sections) {
      origTemplates.push(sec.template);
    }
  }

  let current = origTemplates;
  const shared: string[] = [];
  const depths: number[] = [];
  const sharedRefRe = new RegExp(
    `${delim === '`' ? '`' : '\\x00'}s(\\d+)${delim === '`' ? '`' : '\\x00'}`,
    'g',
  );

  for (const [kind, minNetSave] of SHARED_POOL_PASSES) {
    const counts = new Map<string, number>();
    for (const tpl of current) {
      for (const [s, e] of extractSharedCandidateSpans(tpl, kind)) {
        const sub = tpl.slice(s, e);
        counts.set(sub, (counts.get(sub) ?? 0) + 1);
      }
    }

    const winners: Array<{
      readonly str: string;
      readonly save: number;
      readonly depth: number;
    }> = [];

    for (const [str, count] of counts) {
      if (count < 2) continue;
      let innerDepth = 0;
      sharedRefRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = sharedRefRe.exec(str)) !== null) {
        const d = depths[Number(m[1])]! + 1;
        if (d > innerDepth) innerDepth = d;
      }
      if (innerDepth >= 3) continue; // Keep max expansion depth <= 3 (runtime cap = 4)

      const save = (count - 1) * str.length - count * 5 - 3;
      if (save >= minNetSave) {
        winners.push({ str, save, depth: innerDepth });
      }
    }

    if (winners.length === 0) continue;
    winners.sort((a, b) => b.save - a.save);

    const strToToken = new Map<string, string>();
    for (const w of winners) {
      const idx = shared.length;
      shared.push(w.str);
      depths.push(w.depth);
      strToToken.set(w.str, `${delim}s${idx}${delim}`);
    }

    current = current.map((tpl) => {
      const spans = extractSharedCandidateSpans(tpl, kind);
      const parts: string[] = [];
      let last = 0;
      for (let i = 0; i < spans.length; i++) {
        const [s, e] = spans[i]!;
        if (s < last) continue;
        const tok = strToToken.get(tpl.slice(s, e));
        if (tok) {
          if (s > last) parts.push(tpl.slice(last, s));
          parts.push(tok);
          last = e;
        }
      }
      if (last === 0) return tpl;
      if (last < tpl.length) parts.push(tpl.slice(last));
      return parts.join('');
    });
  }

  if (shared.length === 0) {
    return bundle;
  }

  // Exhaustive round-trip verification before considering candidate
  for (let i = 0; i < origTemplates.length; i++) {
    if (expandSharedTokensOnly(current[i]!, delim, shared) !== origTemplates[i]!) {
      return bundle;
    }
  }

  let tIdx = 0;
  const candidate: CompiledStyleBundle = {
    version: bundle.version,
    id: bundle.id,
    flavorGroup: bundle.flavorGroup,
    shared,
    groups: bundle.groups.map((g) => ({
      ...g,
      sections: g.sections.map((sec) => ({
        rules: sec.rules,
        template: current[tIdx++]!,
      })),
    })),
  };

  const origBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  const candBuf = Buffer.from(JSON.stringify(candidate), 'utf8');
  if (candBuf.length >= origBuf.length) {
    return bundle;
  }

  const origZip = zlib.deflateRawSync(origBuf, { level: 9 }).length;
  const candZip = zlib.deflateRawSync(candBuf, { level: 9 }).length;
  return candZip <= origZip ? candidate : bundle;
}

function buildBundleFromMatrix(
  bundleId: string,
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
): CompiledStyleBundle {
  const hasBacktick = matrixContainsBacktick(matrix, sectionFilterIndices);
  const version: 1 | 2 = hasBacktick ? 1 : 2;
  const delimiter: '`' | '\0' = version === 2 ? '`' : '\0';

  // Prefer fine quoted-string sub-tokenization; safely fall back to coarse if accents ever diverge
  let fineQuoted = true;
  const tryComputeGroups = (
    useFine: boolean,
  ): Map<string, FlavorId[]> | null => {
    const sigToFlavors = new Map<string, FlavorId[]>();
    for (const flavor of FLAVOR_IDS) {
      const baseSections = sectionFilterIndices.map(
        (idx) => matrix[flavor][ACCENT_IDS[0]!]![idx]!,
      );
      const sig = computeSectionSignature(baseSections, useFine);

      for (let a = 1; a < ACCENT_IDS.length; a++) {
        const accSections = sectionFilterIndices.map(
          (idx) => matrix[flavor][ACCENT_IDS[a]!]![idx]!,
        );
        const accSig = computeSectionSignature(accSections, useFine);
        if (accSig !== sig) {
          return null;
        }
      }

      const list = sigToFlavors.get(sig);
      if (list) list.push(flavor);
      else sigToFlavors.set(sig, [flavor]);
    }
    return sigToFlavors;
  };

  let sigToFlavors = tryComputeGroups(true);
  if (!sigToFlavors) {
    fineQuoted = false;
    sigToFlavors = tryComputeGroups(false);
    if (!sigToFlavors) {
      throw new Error(
        `Accent token count diverged inside "${bundleId}" even with coarse tokenization`,
      );
    }
  }

  const groups: CompiledStyleTemplateGroup[] = [];
  const flavorGroup = {} as Record<FlavorId, number>;
  const flavorSubgroups = [...sigToFlavors.values()];

  for (const groupFlavors of flavorSubgroups) {
    const groupIdx = groups.length;
    groups.push(
      buildStandardTemplateGroup(
        bundleId,
        groupFlavors,
        matrix,
        sectionFilterIndices,
        fineQuoted,
        delimiter,
      ),
    );
    for (const flavor of groupFlavors) {
      flavorGroup[flavor] = groupIdx;
    }
  }

  const splitBundle: CompiledStyleBundle = {
    version,
    id: bundleId,
    flavorGroup,
    groups,
  };

  let chosen = splitBundle;

  // Attempt 4-flavor rule + declaration LCS unification when split into 2 flavor subgroups
  if (flavorSubgroups.length === 2) {
    const unified = tryBuildUnified4FlavorBundle(
      bundleId,
      matrix,
      sectionFilterIndices,
      flavorSubgroups[0]!,
      flavorSubgroups[1]!,
      fineQuoted,
      delimiter,
      version,
    );
    if (unified) {
      const splitLen = JSON.stringify(splitBundle).length;
      const unifiedLen = JSON.stringify(unified).length;
      if (unifiedLen < splitLen) {
        chosen = unified;
      }
    }
  }

  return applyBundleSharedPool(chosen);
}

// ---------------------------------------------------------------------------
// Compile Custom Non-Upstream Adapters (`discord.json`, `gitlab.json`)
// ---------------------------------------------------------------------------

function renderCustomAdapterBundleCss(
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

function compileCustomAdapterBundle(
  spec: CustomAdapterSpec,
  computeZipStats: boolean,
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
  const outPath = path.join(GENERATED_STYLES_DIR, `${spec.id}.json`);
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
  computeZipStats: boolean,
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
// SHA-256 Incremental Cache Helpers
// ---------------------------------------------------------------------------

function computeGlobalCompilerHash(): string {
  const hash = crypto.createHash('sha256');
  hash.update(COMPILER_CACHE_VERSION);
  hash.update(fs.readFileSync(__filename));

  const libFiles = fs.readdirSync(VENDOR_LIB_DIR).sort();
  for (const f of libFiles) {
    const full = path.join(VENDOR_LIB_DIR, f);
    if (fs.statSync(full).isFile()) {
      hash.update(`lib:${f}\0`);
      hash.update(fs.readFileSync(full));
    }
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

function computeStyleEntryHash(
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

function computeCustomSpecHash(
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

function loadCompilerCache(): CompilerCacheFile {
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

function saveCompilerCache(cache: CompilerCacheFile): void {
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache), 'utf8');
}

function isCacheRecordValidOnDisk(
  record: StyleCacheRecord | undefined,
  expectedHash: string,
): record is StyleCacheRecord {
  if (!record || record.inputHash !== expectedHash || record.outcomes.length === 0) {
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

// ---------------------------------------------------------------------------
// Generate Split `upstream-matcher.ts` + Compact `upstream-catalog.ts`
// ---------------------------------------------------------------------------

function encodeCompactMatchRule(rule: StyleMatchRule): string {
  switch (rule.type) {
    case 'domain':
      if (
        rule.value.startsWith('^') ||
        rule.value.startsWith('=') ||
        rule.value.startsWith('/')
      ) {
        throw new Error(`Ambiguous domain rule prefix: ${rule.value}`);
      }
      return rule.value;
    case 'url-prefix':
      return `^${rule.value}`;
    case 'url':
      return `=${rule.value}`;
    case 'regexp':
      return `/${rule.value}`;
  }
}

function writeUpstreamMatcherAndCatalog(
  outcomes: readonly CompiledStyleOutcome[],
): void {
  const items = outcomes
    .map((o) => o.metadata)
    .filter((m): m is SiteAdapterMetadata => m !== undefined)
    .sort((a, b) => a.id.localeCompare(b.id));

  const primaryCount = items.filter((m) => !m.overlayOnly).length;
  const overlayCount = items.filter((m) => m.overlayOnly).length;

  // 1. `src/adapters/generated/upstream-matcher.ts` — ultra-lightweight runtime table
  const matcherRows = items.map((m) => {
    const encodedRules = (m.matchRules ?? []).map(encodeCompactMatchRule);
    return m.overlayOnly
      ? [m.id, encodedRules, 1]
      : [m.id, encodedRules];
  });

  const matcherLines: string[] = [
    '/**',
    ' * AUTO-GENERATED by `scripts/compile-userstyles.ts` — DO NOT EDIT MANUALLY.',
    ` * Ultra-lightweight runtime URL-matching table for ${primaryCount} working upstream`,
    ` * Catppuccin Userstyles (+ ${overlayCount} companion overlay).`,
    ' * Contains ZERO display names, descriptions, caveats, categories, or CSS.',
    ' */',
    '',
    "import type { StyleMatchRule } from '../../shared/types';",
    '',
    '/**',
    ' * Compact `@-moz-document` rule string encoding:',
    ' *   - plain string (no prefix): `domain`',
    ' *   - `^<value>`: `url-prefix`',
    ' *   - `=<value>`: `url`',
    ' *   - `/<value>`: `regexp`',
    ' */',
    'export type CompactUpstreamMatcherEntry =',
    '  | readonly [id: string, rules: readonly string[]]',
    '  | readonly [id: string, rules: readonly string[], overlayOnly: 1];',
    '',
    'export function decodeCompactMatchRule(encoded: string): StyleMatchRule {',
    '  const ch = encoded[0];',
    "  if (ch === '^') return { type: 'url-prefix', value: encoded.slice(1) };",
    "  if (ch === '=') return { type: 'url', value: encoded.slice(1) };",
    "  if (ch === '/') return { type: 'regexp', value: encoded.slice(1) };",
    "  return { type: 'domain', value: encoded };",
    '}',
    '',
    'export function decodeCompactMatchRules(',
    '  encoded: readonly string[],',
    '): readonly StyleMatchRule[] {',
    '  const out: StyleMatchRule[] = new Array(encoded.length);',
    '  for (let i = 0; i < encoded.length; i++) {',
    '    out[i] = decodeCompactMatchRule(encoded[i]!);',
    '  }',
    '  return out;',
    '}',
    '',
    'export const UPSTREAM_MATCHER_ENTRIES: readonly CompactUpstreamMatcherEntry[] =',
    '  /*#__PURE__*/ Object.freeze([',
    ...matcherRows.map((row) => `    ${JSON.stringify(row)},`),
    '  ]);',
    '',
  ];

  // 2. `src/adapters/generated/upstream-catalog.ts` — compact UI/background metadata
  // Hydrates 100% identical `SiteAdapterMetadata` objects from `UPSTREAM_MATCHER_ENTRIES`
  const catalogRows = items.map((m) => {
    const catIdx = CATEGORY_ORDER.indexOf(m.category);
    if (catIdx === -1) {
      throw new Error(`Unknown adapter category "${m.category}" on "${m.id}"`);
    }

    const derivedHosts = extractDisplayHosts(m.matchRules ?? [], []);
    const needsHostsOverride =
      derivedHosts.length !== m.hosts.length ||
      derivedHosts.some((h, idx) => h !== m.hosts[idx]);

    const defaultDesc = `Soothing pastel theme for ${m.name}`;
    const extra: Record<string, unknown> = {};
    if (needsHostsOverride) extra.h = m.hosts;
    if (m.description !== defaultDesc) extra.d = m.description;
    if (m.caveat) extra.c = m.caveat;
    if (m.upstreamRef) extra.r = m.upstreamRef;

    return Object.keys(extra).length > 0
      ? [m.name, catIdx, extra]
      : [m.name, catIdx];
  });

  const catalogLines: string[] = [
    '/**',
    ' * AUTO-GENERATED by `scripts/compile-userstyles.ts` — DO NOT EDIT MANUALLY.',
    ` * Compact UI & background metadata catalog for ${primaryCount} working upstream`,
    ` * Catppuccin Userstyles (+ ${overlayCount} companion overlay) with ZERO inline CSS.`,
    ' */',
    '',
    "import type { AdapterCategory, SiteAdapterMetadata, StyleMatchRule } from '../../shared/types';",
    'import {',
    '  decodeCompactMatchRules,',
    '  UPSTREAM_MATCHER_ENTRIES,',
    "} from './upstream-matcher';",
    '',
    `export const UPSTREAM_STYLE_COUNT = ${primaryCount} as const;`,
    '',
    `const CATS: readonly AdapterCategory[] = ${JSON.stringify(CATEGORY_ORDER)};`,
    '',
    'interface CompactCatalogExtra {',
    '  readonly h?: readonly string[];',
    '  readonly d?: string;',
    '  readonly c?: string;',
    '  readonly r?: string;',
    '}',
    '',
    'type CompactCatalogRow =',
    '  | readonly [name: string, catIdx: number]',
    '  | readonly [name: string, catIdx: number, extra: CompactCatalogExtra];',
    '',
    'const RAW_META: readonly CompactCatalogRow[] = [',
    ...catalogRows.map((row) => `  ${JSON.stringify(row)},`),
    '];',
    '',
    'function deriveHosts(rules: readonly StyleMatchRule[]): string[] {',
    '  const hosts = new Set<string>();',
    '  for (let i = 0; i < rules.length; i++) {',
    '    const r = rules[i]!;',
    "    if (r.type === 'domain') {",
    '      hosts.add(r.value);',
    "    } else if (r.type === 'url-prefix' || r.type === 'url') {",
    '      try {',
    '        hosts.add(new URL(r.value).hostname);',
    '      } catch {',
    '        // Ignore non-URL prefixes',
    '      }',
    '    }',
    '  }',
    '  return [...hosts];',
    '}',
    '',
    'function hydrateCatalog(): readonly SiteAdapterMetadata[] {',
    '  const list: SiteAdapterMetadata[] = new Array(UPSTREAM_MATCHER_ENTRIES.length);',
    '  for (let i = 0; i < UPSTREAM_MATCHER_ENTRIES.length; i++) {',
    '    const [id, encodedRules, overlayFlag] = UPSTREAM_MATCHER_ENTRIES[i]!;',
    '    const [name, catIdx, extra] = RAW_META[i]!;',
    '    const matchRules = decodeCompactMatchRules(encodedRules);',
    '    const hosts = extra?.h ? [...extra.h] : deriveHosts(matchRules);',
    '    const entry: SiteAdapterMetadata = {',
    '      id,',
    '      name,',
    '      category: CATS[catIdx]!,',
    '      hosts,',
    '      description: extra?.d ?? `Soothing pastel theme for ${name}`,',
    '      supportsLight: true,',
    "      source: 'upstream',",
    '      matchRules,',
    '      ...(extra?.c ? { caveat: extra.c } : {}),',
    '      ...(overlayFlag === 1 ? { overlayOnly: true } : {}),',
    '      ...(extra?.r ? { upstreamRef: extra.r } : {}),',
    '    };',
    '    list[i] = entry;',
    '  }',
    '  return Object.freeze(list);',
    '}',
    '',
    'export const UPSTREAM_STYLE_CATALOG: readonly SiteAdapterMetadata[] =',
    '  /*#__PURE__*/ hydrateCatalog();',
    '',
  ];

  fs.mkdirSync(GENERATED_ADAPTERS_DIR, { recursive: true });
  fs.writeFileSync(MATCHER_OUT_PATH, matcherLines.join('\n'), 'utf8');
  fs.writeFileSync(CATALOG_OUT_PATH, catalogLines.join('\n'), 'utf8');
}

// ---------------------------------------------------------------------------
// Parallel Byte-for-Byte Verification Suite (`--verify`)
// ---------------------------------------------------------------------------

interface VerifyTarget {
  readonly slug: string;
  readonly testUrl: string;
  readonly all14Accents?: boolean;
}

const VERIFY_TARGETS: readonly VerifyTarget[] = [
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
  { slug: 'alternativeto', testUrl: 'https://alternativeto.net/' },
  { slug: 'chess.com', testUrl: 'https://www.chess.com/home' },
  { slug: 'linkedin', testUrl: 'https://www.linkedin.com/feed/' },
];

async function verifyTargetSubset(
  targets: readonly VerifyTarget[],
): Promise<{ checks: number; maxInstMs: number }> {
  let checks = 0;
  let maxInstMs = 0;

  for (const target of targets) {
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
          .filter((sec) =>
            matchesSectionRules(sec.rules, target.testUrl, hostname),
          )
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
        checks++;
      }
    }
  }

  return { checks, maxInstMs };
}

async function runVerification(jobs: number): Promise<void> {
  const verifyStartMs = Date.now();
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;
  const manifestBySlug = new Map(manifest.styles.map((s) => [s.slug, s]));

  // 1. Structural integrity check across ALL generated bundles (128 upstream + 2 custom = 130)
  const files = fs
    .readdirSync(GENERATED_STYLES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  let totalRaw = 0;
  let totalZip = 0;
  let v2Count = 0;
  let unified4Count = 0;
  let sharedBundleCount = 0;
  let totalSharedEntries = 0;
  let oledChecks = 0;
  const darkFlavors: readonly FlavorId[] = ['frappe', 'macchiato', 'mocha'];

  for (const file of files) {
    const fullPath = path.join(GENERATED_STYLES_DIR, file);
    const rawText = fs.readFileSync(fullPath, 'utf8');
    const rawBuf = Buffer.from(rawText, 'utf8');
    totalRaw += rawBuf.length;
    totalZip += zlib.deflateRawSync(rawBuf, { level: 9 }).length;

    const bundle = JSON.parse(rawText) as CompiledStyleBundle;
    if (
      (bundle.version !== 1 && bundle.version !== 2) ||
      !bundle.id ||
      !Array.isArray(bundle.groups) ||
      bundle.groups.length === 0
    ) {
      throw new Error(`Invalid bundle header in ${file}`);
    }
    if (bundle.version === 2) v2Count++;
    if (bundle.groups.length === 1) unified4Count++;
    if (bundle.shared !== undefined) {
      if (!Array.isArray(bundle.shared) || bundle.shared.length === 0) {
        throw new Error(`Invalid empty shared pool in ${file}`);
      }
      sharedBundleCount++;
      totalSharedEntries += bundle.shared.length;
      for (const item of bundle.shared) {
        if (item.includes('@-moz-document')) {
          throw new Error(`Unwrapped @-moz-document leaked in shared pool of ${file}`);
        }
        if (/@import\s+(?:url\()?["']?https?:/i.test(item)) {
          throw new Error(`Remote @import leaked in shared pool of ${file}`);
        }
      }
    }

    const delim: '`' | '\0' = bundle.version === 2 ? '`' : '\0';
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
      if (g.accentSlots !== undefined) {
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
    }
    for (const g of bundle.groups) {
      for (const sec of g.sections) {
        if (sec.template.includes('@-moz-document')) {
          throw new Error(`Unwrapped @-moz-document leaked in ${file}`);
        }
        if (/@import\s+(?:url\()?["']?https?:/i.test(sec.template)) {
          throw new Error(`Remote @import leaked in ${file}`);
        }
        if (bundle.shared) {
          const expanded = expandSharedTokensOnly(
            sec.template,
            delim,
            bundle.shared,
          );
          if (new RegExp(`${delim === '`' ? '`' : '\\x00'}s\\d+${delim === '`' ? '`' : '\\x00'}`).test(expanded)) {
            throw new Error(`Unexpanded shared pool token remained in ${file}`);
          }
        }
        for (const rule of sec.rules) {
          if (rule.type === 'regexp') {
            new RegExp(`^(?:${rule.value})$`);
          }
        }
      }
    }

    // Verify OLED deepening 100.000% byte-for-byte across all 3 dark flavors on every bundle!
    const allSectionBundle: CompiledStyleBundle = {
      ...bundle,
      groups: bundle.groups.map((g: CompiledStyleTemplateGroup) => ({
        ...g,
        sections: g.sections.map((sec: CompiledStyleSection) => ({
          rules: [],
          template: sec.template,
        })),
      })),
    };
    for (const df of darkFlavors) {
      const stdCss = instantiateStyleBundle(
        allSectionBundle,
        df,
        'mauve',
        'https://example.com/',
        'example.com',
        false,
      );
      const oledCss = instantiateStyleBundle(
        allSectionBundle,
        df,
        'mauve',
        'https://example.com/',
        'example.com',
        true,
      );
      if (stdCss.includes('`s') || oledCss.includes('`s')) {
        throw new Error(`Unexpanded \`s token leaked into instantiated CSS in ${file} (${df})`);
      }
      const expectedOled = applyOledDeepening(stdCss, df);
      if (oledCss !== expectedOled) {
        throw new Error(`OLED deepening mismatch in ${file} (${df})`);
      }
      oledChecks++;
    }
  }

  console.log(
    `[verify] Structural + OLED audit PASSED across all ${files.length} bundles ` +
      `(${v2Count} v2, ${unified4Count}/${files.length} unified 4-flavor, ` +
      `${sharedBundleCount} with shared pool [${totalSharedEntries} entries], ` +
      `${oledChecks}/${oledChecks} OLED exact, ` +
      `raw=${(totalRaw / 1024 / 1024).toFixed(2)} MiB, ` +
      `zipped=${(totalZip / 1024 / 1024).toFixed(2)} MiB / ${(totalZip / 1024).toFixed(1)} KiB)`,
  );

  // 2. Parallel 100.000% byte-for-byte identity check against fresh `less.render()`
  for (const target of VERIFY_TARGETS) {
    if (!manifestBySlug.has(target.slug)) {
      throw new Error(`Missing manifest entry for verify target ${target.slug}`);
    }
  }

  let totalChecks = 0;
  let maxInstMs = 0;

  const verifyWorkers = Math.min(jobs, VERIFY_TARGETS.length);
  if (verifyWorkers <= 1) {
    const res = await verifyTargetSubset(VERIFY_TARGETS);
    totalChecks += res.checks;
    maxInstMs = Math.max(maxInstMs, res.maxInstMs);
  } else {
    // LPT balance verify targets by check count * file size
    const weighted = VERIFY_TARGETS.map((t) => {
      const lp = path.join(VENDOR_STYLES_DIR, t.slug, 'catppuccin.user.less');
      const sz = fs.statSync(lp).size;
      return { target: t, weight: sz * (t.all14Accents ? 56 : 8) };
    }).sort((a, b) => b.weight - a.weight);

    const buckets: VerifyTarget[][] = Array.from(
      { length: verifyWorkers },
      () => [],
    );
    const loads = new Array<number>(verifyWorkers).fill(0);
    for (const item of weighted) {
      let minIdx = 0;
      for (let i = 1; i < verifyWorkers; i++) {
        if (loads[i]! < loads[minIdx]!) minIdx = i;
      }
      buckets[minIdx]!.push(item.target);
      loads[minIdx]! += item.weight;
    }

    const results = await Promise.all(
      buckets.filter((b) => b.length > 0).map((b) => runVerifyWorkerChunk(b)),
    );
    for (const r of results) {
      totalChecks += r.checks;
      if (r.maxInstMs > maxInstMs) maxInstMs = r.maxInstMs;
    }
  }

  // 3. Verify custom compiled bundles (`discord.json`, `gitlab.json`) across ALL 4x14 = 56 combos
  for (const spec of CUSTOM_BUNDLE_SPECS) {
    const bundle = JSON.parse(
      fs.readFileSync(path.join(GENERATED_STYLES_DIR, `${spec.id}.json`), 'utf8'),
    ) as CompiledStyleBundle;
    for (const flavor of FLAVOR_IDS) {
      for (const accent of ACCENT_IDS) {
        const expected = renderCustomAdapterBundleCss(spec, flavor, accent);
        const t0 = performance.now();
        const actual = instantiateStyleBundle(
          bundle,
          flavor,
          accent,
          spec.testUrl,
          spec.hostname,
          false,
        );
        const dt = performance.now() - t0;
        if (dt > maxInstMs) maxInstMs = dt;
        if (actual !== expected) {
          throw new Error(
            `Byte-for-byte mismatch on custom bundle "${spec.id}" (${flavor}/${accent})`,
          );
        }
        totalChecks++;
      }
    }
  }

  // 4. Verify `seventv` & `seventv-twitch` split cleanly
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

  const verifySec = ((Date.now() - verifyStartMs) / 1000).toFixed(1);
  console.log(
    `[verify] 100.000% byte-for-byte LESS + custom fidelity PASSED across ${totalChecks}/${totalChecks} ` +
      `checks (${VERIFY_TARGETS.length} upstream + ${CUSTOM_BUNDLE_SPECS.length} custom) in ${verifySec}s ` +
      `(max runtime instantiate: ${maxInstMs.toFixed(2)}ms)!`,
  );
}

// ---------------------------------------------------------------------------
// Worker Process & Coordinator CLI
// ---------------------------------------------------------------------------

interface WorkerCompileMessage {
  readonly mode: 'compile';
  readonly entries: readonly ManifestStyleEntry[];
  readonly computeZipStats: boolean;
}

interface WorkerVerifyMessage {
  readonly mode: 'verify';
  readonly targets: readonly VerifyTarget[];
}

type WorkerTaskMessage = WorkerCompileMessage | WorkerVerifyMessage;

interface WorkerCompileResult {
  readonly ok: true;
  readonly outcomes: readonly CompiledStyleOutcome[];
  readonly outcomesBySlug: Readonly<Record<string, readonly CompiledStyleOutcome[]>>;
}

interface WorkerVerifyResult {
  readonly ok: true;
  readonly checks: number;
  readonly maxInstMs: number;
}

interface WorkerErrorMessage {
  readonly ok: false;
  readonly error: string;
}

async function runWorkerMode(): Promise<void> {
  process.on('message', async (msg: WorkerTaskMessage) => {
    try {
      if (msg.mode === 'verify') {
        const res = await verifyTargetSubset(msg.targets);
        const reply: WorkerVerifyResult = {
          ok: true,
          checks: res.checks,
          maxInstMs: res.maxInstMs,
        };
        process.send?.(reply);
        process.exit(0);
        return;
      }

      const outcomes: CompiledStyleOutcome[] = [];
      const outcomesBySlug: Record<string, CompiledStyleOutcome[]> = {};
      for (const entry of msg.entries) {
        const res = await compileStyleEntry(entry, msg.computeZipStats);
        outcomes.push(...res);
        outcomesBySlug[entry.slug] = res;
      }
      const reply: WorkerCompileResult = { ok: true, outcomes, outcomesBySlug };
      process.send?.(reply);
      process.exit(0);
    } catch (err) {
      const reply: WorkerErrorMessage = {
        ok: false,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      };
      process.send?.(reply);
      process.exit(1);
    }
  });
}

function runCompileWorkerChunk(
  entries: readonly ManifestStyleEntry[],
  computeZipStats: boolean,
): Promise<{
  outcomes: CompiledStyleOutcome[];
  outcomesBySlug: Readonly<Record<string, readonly CompiledStyleOutcome[]>>;
}> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--worker-mode'], {
      execArgv: process.execArgv,
      stdio: 'inherit',
    });

    let settled = false;
    child.on('message', (msg: WorkerCompileResult | WorkerErrorMessage) => {
      if (settled) return;
      settled = true;
      if (msg.ok) {
        resolve({
          outcomes: [...msg.outcomes],
          outcomesBySlug: msg.outcomesBySlug,
        });
      } else {
        reject(new Error(msg.error));
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`Compile worker exited with status ${code}`));
      }
    });

    child.send({
      mode: 'compile',
      entries,
      computeZipStats,
    } satisfies WorkerCompileMessage);
  });
}

function runVerifyWorkerChunk(
  targets: readonly VerifyTarget[],
): Promise<{ checks: number; maxInstMs: number }> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--worker-mode'], {
      execArgv: process.execArgv,
      stdio: 'inherit',
    });

    let settled = false;
    child.on('message', (msg: WorkerVerifyResult | WorkerErrorMessage) => {
      if (settled) return;
      settled = true;
      if (msg.ok) {
        resolve({ checks: msg.checks, maxInstMs: msg.maxInstMs });
      } else {
        reject(new Error(msg.error));
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`Verify worker exited with status ${code}`));
      }
    });

    child.send({ mode: 'verify', targets } satisfies WorkerVerifyMessage);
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
  const noCache = args.includes('--no-cache');
  const computeZipStats = verify || args.includes('--stats');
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
    : Math.min(8, Math.max(1, os.cpus().length));

  if (verifyOnly) {
    await runVerification(jobs);
    return;
  }

  const startMs = Date.now();
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;

  const targetEntries = onlySlugs
    ? manifest.styles.filter((s) => onlySlugs.has(s.slug))
    : [...manifest.styles];

  const targetCustomSpecs = onlySlugs
    ? CUSTOM_BUNDLE_SPECS.filter((s) => onlySlugs.has(s.id))
    : [...CUSTOM_BUNDLE_SPECS];

  if (targetEntries.length === 0 && targetCustomSpecs.length === 0) {
    throw new Error('No matching styles found in audit-manifest.json or custom adapters');
  }

  fs.mkdirSync(GENERATED_STYLES_DIR, { recursive: true });

  const useCache = !verify && !noCache;
  const cache = loadCompilerCache();
  const globalHash = computeGlobalCompilerHash();

  const cachedOutcomes: CompiledStyleOutcome[] = [];
  const entriesToCompile: ManifestStyleEntry[] = [];
  const entryHashes = new Map<string, string>();

  for (const entry of targetEntries) {
    const inputHash = computeStyleEntryHash(globalHash, entry);
    entryHashes.set(entry.slug, inputHash);
    const cacheKey = `upstream:${entry.slug}`;
    const record = cache.entries[cacheKey];
    if (useCache && isCacheRecordValidOnDisk(record, inputHash)) {
      cachedOutcomes.push(...record.outcomes);
    } else {
      entriesToCompile.push(entry);
    }
  }

  const customSpecsToCompile: CustomAdapterSpec[] = [];
  const customHashes = new Map<string, string>();
  const customOutcomes: CompiledStyleOutcome[] = [];

  for (const spec of targetCustomSpecs) {
    const inputHash = computeCustomSpecHash(globalHash, spec);
    customHashes.set(spec.id, inputHash);
    const cacheKey = `custom:${spec.id}`;
    const record = cache.entries[cacheKey];
    if (useCache && isCacheRecordValidOnDisk(record, inputHash)) {
      customOutcomes.push(...record.outcomes);
    } else {
      customSpecsToCompile.push(spec);
    }
  }

  const cacheHitStyles = targetEntries.length - entriesToCompile.length;
  console.log(
    `[compile-userstyles] Compiling ${entriesToCompile.length}/${targetEntries.length} upstream` +
      (cacheHitStyles > 0 ? ` (${cacheHitStyles} cached)` : '') +
      ` + ${customSpecsToCompile.length}/${targetCustomSpecs.length} custom styles ` +
      `across 4 flavors x 14 accents (jobs=${jobs})...`,
  );

  let freshUpstreamOutcomes: CompiledStyleOutcome[] = [];

  if (entriesToCompile.length > 0) {
    if (jobs <= 1 || entriesToCompile.length <= 3) {
      for (const entry of entriesToCompile) {
        const res = await compileStyleEntry(entry, computeZipStats);
        freshUpstreamOutcomes.push(...res);
        cache.entries[`upstream:${entry.slug}`] = {
          inputHash: entryHashes.get(entry.slug)!,
          outcomes: res,
        };
      }
    } else {
      // LPT greedy bin-packing by `.user.less` size descending to minimize tail latency
      const weighted = entriesToCompile
        .map((entry) => {
          const lp = path.join(
            VENDOR_STYLES_DIR,
            entry.slug,
            'catppuccin.user.less',
          );
          return { entry, size: fs.statSync(lp).size };
        })
        .sort((a, b) => b.size - a.size);

      const workerCount = Math.min(jobs, weighted.length);
      const buckets: ManifestStyleEntry[][] = Array.from(
        { length: workerCount },
        () => [],
      );
      const loads = new Array<number>(workerCount).fill(0);

      for (const item of weighted) {
        let minIdx = 0;
        for (let i = 1; i < workerCount; i++) {
          if (loads[i]! < loads[minIdx]!) minIdx = i;
        }
        buckets[minIdx]!.push(item.entry);
        loads[minIdx]! += item.size;
      }

      const workerResults = await Promise.all(
        buckets
          .filter((b) => b.length > 0)
          .map((b) => runCompileWorkerChunk(b, computeZipStats)),
      );
      for (const wr of workerResults) {
        freshUpstreamOutcomes.push(...wr.outcomes);
        for (const [slug, res] of Object.entries(wr.outcomesBySlug)) {
          cache.entries[`upstream:${slug}`] = {
            inputHash: entryHashes.get(slug)!,
            outcomes: res,
          };
        }
      }
    }
  }

  for (const spec of customSpecsToCompile) {
    const res = compileCustomAdapterBundle(spec, computeZipStats);
    customOutcomes.push(res);
    cache.entries[`custom:${spec.id}`] = {
      inputHash: customHashes.get(spec.id)!,
      outcomes: [res],
    };
  }

  const allUpstreamOutcomes = [...cachedOutcomes, ...freshUpstreamOutcomes];
  const allOutcomes = [...allUpstreamOutcomes, ...customOutcomes];

  // On full compile, remove only stale `.json` bundles not produced in this build
  if (!onlySlugs) {
    const expectedFiles = new Set(allOutcomes.map((o) => `${o.id}.json`));
    for (const file of fs.readdirSync(GENERATED_STYLES_DIR)) {
      if (file.endsWith('.json') && !expectedFiles.has(file)) {
        fs.rmSync(path.join(GENERATED_STYLES_DIR, file));
      }
    }
    writeUpstreamMatcherAndCatalog(allUpstreamOutcomes);
  }

  saveCompilerCache(cache);

  const totalRaw = allOutcomes.reduce((s, o) => s + o.bundleBytes, 0);
  const unified4Count = allOutcomes.filter((o) => o.groupsCount === 1).length;
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);

  console.log(
    `[compile-userstyles] Built ${allOutcomes.length} bundles ` +
      `(${allUpstreamOutcomes.length} upstream + ${customOutcomes.length} custom; ` +
      `${unified4Count}/${allOutcomes.length} unified 4-flavor) in ${elapsedSec}s`,
  );
  if (computeZipStats) {
    const totalZip = allOutcomes.reduce((s, o) => s + o.zipBytes, 0);
    console.log(
      `[compile-userstyles] Total raw: ${(totalRaw / 1024 / 1024).toFixed(2)} MiB | ` +
        `Total zipped (DEFLATE-9): ${(totalZip / 1024 / 1024).toFixed(2)} MiB (${(totalZip / 1024).toFixed(1)} KiB)`,
    );
  } else {
    console.log(
      `[compile-userstyles] Total raw: ${(totalRaw / 1024 / 1024).toFixed(2)} MiB`,
    );
  }
  if (!onlySlugs) {
    console.log(
      `[compile-userstyles] Wrote matcher -> ${path.relative(ROOT, MATCHER_OUT_PATH)} & catalog -> ${path.relative(ROOT, CATALOG_OUT_PATH)}`,
    );
  }

  if (verify) {
    await runVerification(jobs);
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  void main().catch((err) => {
    console.error('[compile-userstyles] FAILED:', err);
    process.exit(1);
  });
}
