/**
 * 100%-coverage byte-for-byte fidelity & structural verifier for all 130
 * compiled style bundles (128 upstream + 2 custom) and 390 OLED combinations.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { ACCENT_IDS, FLAVOR_IDS } from '../../src/shared/palette';
import {
  applyOledDeepening,
  instantiateStyleBundle,
  matchesSectionRules,
} from '../../src/shared/style-template';
import type {
  AccentId,
  CompiledStyleBundle,
  CompiledStyleSection,
  CompiledStyleTemplateGroup,
  FlavorId,
} from '../../src/shared/types';
import {
  compileOneVariant,
  parseDefaultUsercssVars,
  renderCustomAdapterBundleCss,
} from './less-pipeline';
import { expandSharedTokensOnly } from './shared-pool';
import {
  AUDIT_MANIFEST_PATH,
  type AuditManifest,
  CUSTOM_BUNDLE_SPECS,
  GENERATED_STYLES_DIR,
  VENDOR_STYLES_DIR,
  type VerifyTarget,
} from './types';

// Flagship URL-matched verification targets (expanded dynamically to 100% of all manifest styles)
const FLAGSHIP_VERIFY_TARGETS: readonly VerifyTarget[] = [
  { slug: 'github', testUrl: 'https://github.com/catppuccin/userstyles', all14Accents: true },
  { slug: 'gmail', testUrl: 'https://mail.google.com/mail/u/0/#inbox', all14Accents: true },
  { slug: 'youtube', testUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', all14Accents: true },
  { slug: 'wikipedia', testUrl: 'https://en.wikipedia.org/wiki/Catppuccin', all14Accents: true },
  { slug: 'proton', testUrl: 'https://mail.proton.me/u/0/inbox', all14Accents: true },
  { slug: 'anilist', testUrl: 'https://anilist.co/home', all14Accents: true },
  { slug: 'deepl', testUrl: 'https://www.deepl.com/translator', all14Accents: true },
  { slug: 'codeberg', testUrl: 'https://codeberg.org/explore', all14Accents: true },
  { slug: 'reddit', testUrl: 'https://www.reddit.com/r/unixporn/', multiAccent: true },
  { slug: 'chatgpt', testUrl: 'https://chatgpt.com/', multiAccent: true },
  { slug: 'twitter', testUrl: 'https://x.com/home', multiAccent: true },
  { slug: 'stack-overflow', testUrl: 'https://stackoverflow.com/questions/1', multiAccent: true },
  { slug: 'chatreplay', testUrl: 'https://chatreplay.stream/', multiAccent: true },
  { slug: 'google', testUrl: 'https://www.google.com/search?q=catppuccin', multiAccent: true },
  { slug: 'google-photos', testUrl: 'https://photos.google.com/', multiAccent: true },
  { slug: 'google-drive', testUrl: 'https://drive.google.com/drive/my-drive', multiAccent: true },
  { slug: 'google-gemini', testUrl: 'https://gemini.google.com/app', multiAccent: true },
  { slug: 'twitch', testUrl: 'https://www.twitch.tv/directory', multiAccent: true },
  { slug: 'alternativeto', testUrl: 'https://alternativeto.net/', multiAccent: true },
  { slug: 'chess.com', testUrl: 'https://www.chess.com/home', multiAccent: true },
  { slug: 'linkedin', testUrl: 'https://www.linkedin.com/feed/', multiAccent: true },
];

export const ALLOWED_FIRST_PARTY_URL_HOSTS_BY_BUNDLE: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  instagram: new Set(['static.cdninstagram.com']),
  jisho: new Set(['assets.jisho.org']),
  npm: new Set(['static-production.npmjs.com']),
  quizlet: new Set(['assets.quizlet.com']),
};

export interface ExtractedExternalUrl {
  readonly construct:
    | '@import'
    | 'url'
    | 'src'
    | 'image'
    | 'image-set'
    | '-webkit-image-set';
  readonly url: string;
}

const CSS_HEX_ESCAPE_RE = /^\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?/;
const EXTERNAL_URL_SCHEME_RE = /^(?:https?:|[/\\]{2})/i;
const REMOTE_IMPORT_SCHEME_RE = /^(?:https?:|[/\\]{2}|data:|blob:)/i;

function isCssIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9_-]/.test(ch);
}

/**
 * Advances past a single CSS escape sequence starting at `css[start] === '\\'`
 * per CSS Syntax Level 3 §4.3.7 (1–6 hex digits + optional single whitespace / CRLF,
 * escaped newline continuation, or single escaped character).
 */
function advanceCssEscape(css: string, start: number): number {
  if (css[start] !== '\\') return start + 1;
  if (css[start + 1] === '\r' && css[start + 2] === '\n') {
    return start + 3;
  }
  const hexMatch = CSS_HEX_ESCAPE_RE.exec(css.slice(start, start + 10));
  if (hexMatch) {
    return start + hexMatch[0].length;
  }
  return Math.min(css.length, start + 2);
}

function decodeCssEscapedText(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '\\') {
      if (raw[i + 1] === '\r' && raw[i + 2] === '\n') {
        i += 3;
        continue;
      }
      if (
        raw[i + 1] === '\n' ||
        raw[i + 1] === '\r' ||
        raw[i + 1] === '\f'
      ) {
        i += 2;
        continue;
      }
      const hexMatch = CSS_HEX_ESCAPE_RE.exec(raw.slice(i));
      if (hexMatch) {
        const cp = parseInt(hexMatch[1]!, 16);
        out +=
          cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
            ? '\uFFFD'
            : String.fromCodePoint(cp);
        i += hexMatch[0].length;
        continue;
      }
      if (i + 1 < raw.length) {
        out += raw[i + 1]!;
        i += 2;
        continue;
      }
    }
    out += raw[i]!;
    i++;
  }
  return out;
}

function skipCssWsAndComments(css: string, start: number): number {
  let i = start;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i++;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function readCssQuotedString(
  css: string,
  start: number,
): { value: string; nextIndex: number } {
  const quote = css[start]!;
  let i = start + 1;
  const contentStart = i;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\') {
      i = advanceCssEscape(css, i);
      continue;
    }
    if (ch === quote) {
      const raw = css.slice(contentStart, i);
      return { value: decodeCssEscapedText(raw), nextIndex: i + 1 };
    }
    i++;
  }
  return {
    value: decodeCssEscapedText(css.slice(contentStart)),
    nextIndex: css.length,
  };
}

function readCssIdent(
  css: string,
  start: number,
): { ident: string; nextIndex: number } {
  let i = start;
  while (i < css.length) {
    const ch = css[i]!;
    if (ch === '\\') {
      i = advanceCssEscape(css, i);
      continue;
    }
    if (isCssIdentChar(ch)) {
      i++;
      continue;
    }
    break;
  }
  return {
    ident: decodeCssEscapedText(css.slice(start, i)).toLowerCase(),
    nextIndex: i,
  };
}

function normalizeUrlCandidate(raw: string): string {
  // Strip WHATWG URL §4.3 leading/trailing C0 controls + spaces and embedded ASCII tab/LF/CR
  return raw
    .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '')
    .replace(/[\t\n\r]/g, '');
}

/**
 * Lexically scans CSS for external URLs inside `@import`, `url(...)`, `src(...)`,
 * `image(...)`, `image-set(...)`, and `-webkit-image-set(...)` constructs.
 */
export function extractExternalCssUrls(css: string): ExtractedExternalUrl[] {
  const found: ExtractedExternalUrl[] = [];
  const len = css.length;

  const pushIfExternal = (
    construct: ExtractedExternalUrl['construct'],
    rawValue: string,
  ): void => {
    const candidate = normalizeUrlCandidate(rawValue);
    if (!candidate) return;
    const re =
      construct === '@import' ? REMOTE_IMPORT_SCHEME_RE : EXTERNAL_URL_SCHEME_RE;
    if (re.test(candidate)) {
      found.push({ construct, url: candidate });
    }
  };

  const scanUrlFunctionArgs = (
    construct: 'url' | 'src' | '@import',
    openParenIdx: number,
  ): number => {
    let i = skipCssWsAndComments(css, openParenIdx + 1);
    if (i >= len) return len;
    if (css[i] === '"' || css[i] === "'") {
      const q = readCssQuotedString(css, i);
      pushIfExternal(construct, q.value);
      i = q.nextIndex;
    } else {
      const argStart = i;
      while (i < len) {
        const ch = css[i]!;
        if (ch === '\\') {
          i = advanceCssEscape(css, i);
          continue;
        }
        if (ch === ')' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
          break;
        }
        if (ch === '/' && css[i + 1] === '*') {
          break;
        }
        i++;
      }
      pushIfExternal(construct, decodeCssEscapedText(css.slice(argStart, i)));
    }
    // Advance past closing ')'
    let depth = 1;
    while (i < len && depth > 0) {
      const ch = css[i]!;
      if (ch === '"' || ch === "'") {
        i = readCssQuotedString(css, i).nextIndex;
        continue;
      }
      if (ch === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }
      if (ch === '\\') {
        i = advanceCssEscape(css, i);
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    return i;
  };

  const scanImageSetLikeArgs = (
    construct: 'image' | 'image-set' | '-webkit-image-set',
    openParenIdx: number,
  ): number => {
    let i = openParenIdx + 1;
    let depth = 1;
    while (i < len && depth > 0) {
      i = skipCssWsAndComments(css, i);
      if (i >= len) break;
      const ch = css[i]!;
      if (ch === ')') {
        depth--;
        i++;
        continue;
      }
      if (ch === '(') {
        depth++;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = readCssQuotedString(css, i);
        pushIfExternal(construct, q.value);
        i = q.nextIndex;
        continue;
      }
      if (isCssIdentChar(ch) || ch === '\\') {
        const prev = i > 0 ? css[i - 1] : undefined;
        const { ident, nextIndex } = readCssIdent(css, i);
        if (
          !isCssIdentChar(prev) &&
          css[nextIndex] === '(' &&
          (ident === 'url' || ident === 'src')
        ) {
          i = scanUrlFunctionArgs(ident, nextIndex);
          continue;
        }
        i = nextIndex > i ? nextIndex : i + 1;
        continue;
      }
      i++;
    }
    return i;
  };

  for (let i = 0; i < len; ) {
    const ch = css[i]!;
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readCssQuotedString(css, i).nextIndex;
      continue;
    }
    if (ch === '@') {
      const { ident, nextIndex } = readCssIdent(css, i + 1);
      if (ident === 'import') {
        const afterWs = skipCssWsAndComments(css, nextIndex);
        if (css[afterWs] === '"' || css[afterWs] === "'") {
          const q = readCssQuotedString(css, afterWs);
          pushIfExternal('@import', q.value);
          i = q.nextIndex;
          continue;
        }
        if (afterWs < len && (isCssIdentChar(css[afterWs]) || css[afterWs] === '\\')) {
          const fn = readCssIdent(css, afterWs);
          if (fn.ident === 'url' && css[fn.nextIndex] === '(') {
            i = scanUrlFunctionArgs('@import', fn.nextIndex);
            continue;
          }
        }
      }
      i = nextIndex;
      continue;
    }
    if (isCssIdentChar(ch) || ch === '\\') {
      const prev = i > 0 ? css[i - 1] : undefined;
      const { ident, nextIndex } = readCssIdent(css, i);
      if (!isCssIdentChar(prev) && css[nextIndex] === '(') {
        if (ident === 'url' || ident === 'src') {
          i = scanUrlFunctionArgs(ident, nextIndex);
          continue;
        }
        if (
          ident === 'image' ||
          ident === 'image-set' ||
          ident === '-webkit-image-set'
        ) {
          i = scanImageSetLikeArgs(ident, nextIndex);
          continue;
        }
      }
      i = nextIndex > i ? nextIndex : i + 1;
      continue;
    }
    i++;
  }

  return found;
}

export function auditBundleExternalUrls(
  bundleId: string,
  flavor: FlavorId,
  css: string,
): string[] {
  const extracted = extractExternalCssUrls(css);
  const allowedHosts = ALLOWED_FIRST_PARTY_URL_HOSTS_BY_BUNDLE[bundleId];
  const matchedAllowedHosts: string[] = [];

  for (const item of extracted) {
    if (item.construct === '@import') {
      throw new Error(
        `Disallowed external @import "${item.url}" in ${bundleId}.json (${flavor})`,
      );
    }

    const normalized = item.url.replace(/^[/\\]{2}/, 'https://');
    let hostname = '';
    try {
      hostname = new URL(normalized).hostname.toLowerCase();
    } catch {
      throw new Error(
        `Malformed external ${item.construct}() URL "${item.url}" in ${bundleId}.json (${flavor})`,
      );
    }

    if (!hostname || !allowedHosts?.has(hostname)) {
      throw new Error(
        `Disallowed third-party external URL in ${bundleId}.json (${flavor}) via ${item.construct}(): "${item.url}" (host "${hostname}" is not allowlisted)`,
      );
    }
    matchedAllowedHosts.push(hostname);
  }

  return matchedAllowedHosts;
}

function makeMatchAllBundle(bundle: CompiledStyleBundle): CompiledStyleBundle {
  return {
    ...bundle,
    groups: bundle.groups.map((g: CompiledStyleTemplateGroup) => ({
      ...g,
      sections: g.sections.map((sec: CompiledStyleSection) => ({
        rules: [],
        template: sec.template,
      })),
    })),
  };
}

function buildAllVerifyTargets(manifest: AuditManifest): VerifyTarget[] {
  const bySlug = new Map<string, VerifyTarget>();
  for (const t of FLAGSHIP_VERIFY_TARGETS) {
    bySlug.set(t.slug, t);
  }

  const allTargets: VerifyTarget[] = [];
  for (const entry of manifest.styles) {
    const flagship = bySlug.get(entry.slug);
    if (flagship) {
      allTargets.push(
        entry.hasTwitchOverlaySplit
          ? { ...flagship, hasTwitchOverlaySplit: true }
          : flagship,
      );
    } else {
      allTargets.push({
        slug: entry.slug,
        ...(entry.hasTwitchOverlaySplit ? { hasTwitchOverlaySplit: true } : {}),
      });
    }
  }
  return allTargets;
}

export async function verifyTargetSubset(
  targets: readonly VerifyTarget[],
  stylesDir: string = GENERATED_STYLES_DIR,
): Promise<{ checks: number; stylesVerified: number; maxInstMs: number }> {
  let checks = 0;
  let stylesVerified = 0;
  let maxInstMs = 0;

  for (const target of targets) {
    const lessPath = path.join(
      VENDOR_STYLES_DIR,
      target.slug,
      'catppuccin.user.less',
    );
    const lessRaw = fs.readFileSync(lessPath, 'utf8').replaceAll('\r\n', '\n');
    const { defaultVars } = parseDefaultUsercssVars(lessRaw);

    const bundle = JSON.parse(
      fs.readFileSync(path.join(stylesDir, `${target.slug}.json`), 'utf8'),
    ) as CompiledStyleBundle;

    const pairsToCheck: Array<readonly [FlavorId, AccentId]> = [];
    if (target.all14Accents) {
      for (const f of FLAVOR_IDS) {
        for (const a of ACCENT_IDS) pairsToCheck.push([f, a]);
      }
    } else if (target.multiAccent) {
      for (const f of ['latte', 'mocha'] as const) {
        for (const a of ['rosewater', 'mauve', 'green', 'blue'] as const) {
          pairsToCheck.push([f, a]);
        }
      }
    } else {
      // Every remaining style verified across both light & dark polarities and two distinct accents
      pairsToCheck.push(['latte', 'mauve'], ['mocha', 'blue']);
    }

    if (target.hasTwitchOverlaySplit) {
      const overlayBundle = JSON.parse(
        fs.readFileSync(
          path.join(stylesDir, `${target.slug}-twitch.json`),
          'utf8',
        ),
      ) as CompiledStyleBundle;
      const primaryAll = makeMatchAllBundle(bundle);
      const overlayAll = makeMatchAllBundle(overlayBundle);

      for (const [flavor, accent] of pairsToCheck) {
        const compiledSections = await compileOneVariant(
          target.slug,
          lessPath,
          lessRaw,
          defaultVars,
          flavor,
          accent,
        );
        const primaryExpected = compiledSections
          .filter(
            (sec) =>
              !(
                sec.rules.length > 0 &&
                sec.rules.every(
                  (r) => r.type === 'domain' && r.value === 'twitch.tv',
                )
              ),
          )
          .map((sec) => sec.css)
          .join('\n');
        const overlayExpected = compiledSections
          .filter(
            (sec) =>
              sec.rules.length > 0 &&
              sec.rules.every(
                (r) => r.type === 'domain' && r.value === 'twitch.tv',
              ),
          )
          .map((sec) => sec.css)
          .join('\n');

        const t0 = performance.now();
        const primaryActual = instantiateStyleBundle(
          primaryAll,
          flavor,
          accent,
          'https://example.com/',
          'example.com',
          false,
        );
        const overlayActual = instantiateStyleBundle(
          overlayAll,
          flavor,
          accent,
          'https://example.com/',
          'example.com',
          false,
        );
        const dt = performance.now() - t0;
        if (dt > maxInstMs) maxInstMs = dt;

        if (primaryActual !== primaryExpected) {
          throw new Error(
            `Byte-for-byte mismatch on ${target.slug} (${flavor}/${accent}): ` +
              `actual=${primaryActual.length}B vs expected=${primaryExpected.length}B`,
          );
        }
        if (overlayActual !== overlayExpected) {
          throw new Error(
            `Byte-for-byte mismatch on ${target.slug}-twitch (${flavor}/${accent}): ` +
              `actual=${overlayActual.length}B vs expected=${overlayExpected.length}B`,
          );
        }
        checks += 2;
      }
      stylesVerified += 2;
      continue;
    }

    const matchAllBundle = target.testUrl ? null : makeMatchAllBundle(bundle);
    const hostname = target.testUrl ? new URL(target.testUrl).hostname : 'example.com';
    const checkUrl = target.testUrl ?? 'https://example.com/';

    for (const [flavor, accent] of pairsToCheck) {
      const compiledSections = await compileOneVariant(
        target.slug,
        lessPath,
        lessRaw,
        defaultVars,
        flavor,
        accent,
      );
      const expected = target.testUrl
        ? compiledSections
            .filter((sec) => matchesSectionRules(sec.rules, checkUrl, hostname))
            .map((sec) => sec.css)
            .join('\n')
        : compiledSections.map((sec) => sec.css).join('\n');

      const t0 = performance.now();
      const actual = instantiateStyleBundle(
        matchAllBundle ?? bundle,
        flavor,
        accent,
        checkUrl,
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
        throw new Error(`Empty CSS output for ${target.slug} on ${checkUrl}`);
      }
      checks++;
    }
    stylesVerified++;
  }

  return { checks, stylesVerified, maxInstMs };
}

export type VerifyChunkRunner = (
  targets: readonly VerifyTarget[],
  stylesDir: string,
) => Promise<{ checks: number; stylesVerified: number; maxInstMs: number }>;

export async function runVerification(
  jobs: number,
  runVerifyWorkerChunk: VerifyChunkRunner,
  stylesDir: string = GENERATED_STYLES_DIR,
): Promise<void> {
  const verifyStartMs = Date.now();
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;
  const manifestBySlug = new Map(manifest.styles.map((s) => [s.slug, s]));

  // 1. Structural & OLED audit across ALL 130 generated bundles
  const files = fs
    .readdirSync(stylesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  let totalRaw = 0;
  let totalZip = 0;
  let v2Count = 0;
  let unified4Count = 0;
  let sharedBundleCount = 0;
  let totalSharedEntries = 0;
  let oledChecks = 0;
  let externalUrlBundlesChecked = 0;
  let allowlistedFirstPartyUrlHits = 0;
  const allowlistedBundlesSeen = new Set<string>();
  const darkFlavors: readonly FlavorId[] = ['frappe', 'macchiato', 'mocha'];

  for (const file of files) {
    const fullPath = path.join(stylesDir, file);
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
          throw new Error(
            `Unwrapped @-moz-document leaked in shared pool of ${file}`,
          );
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
            throw new Error(
              `Missing accentSlots[${flavor}][${accent}] in ${file}`,
            );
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
          if (
            new RegExp(
              `${delim === '`' ? '`' : '\\x00'}s\\d+${delim === '`' ? '`' : '\\x00'}`,
            ).test(expanded)
          ) {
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

    const allSectionBundle = makeMatchAllBundle(bundle);
    // Audit external URLs across ALL 4 flavors (latte + 3 dark flavors)
    for (const flavor of FLAVOR_IDS) {
      const stdCss = instantiateStyleBundle(
        allSectionBundle,
        flavor,
        'mauve',
        'https://example.com/',
        'example.com',
        false,
      );
      if (stdCss.includes('`s')) {
        throw new Error(
          `Unexpanded \`s token leaked into instantiated CSS in ${file} (${flavor})`,
        );
      }
      const allowedHits = auditBundleExternalUrls(bundle.id, flavor, stdCss);
      if (allowedHits.length > 0) {
        allowlistedFirstPartyUrlHits += allowedHits.length;
        allowlistedBundlesSeen.add(bundle.id);
      }

      if (darkFlavors.includes(flavor)) {
        const oledCss = instantiateStyleBundle(
          allSectionBundle,
          flavor,
          'mauve',
          'https://example.com/',
          'example.com',
          true,
        );
        if (oledCss.includes('`s')) {
          throw new Error(
            `Unexpanded \`s token leaked into instantiated CSS in ${file} (${flavor} OLED)`,
          );
        }
        const expectedOled = applyOledDeepening(stdCss, flavor);
        if (oledCss !== expectedOled) {
          throw new Error(`OLED deepening mismatch in ${file} (${flavor})`);
        }
        oledChecks++;
      }
    }
    externalUrlBundlesChecked++;
  }

  console.log(
    `[verify] Structural + OLED audit PASSED across all ${files.length} bundles ` +
      `(${v2Count} v2, ${unified4Count}/${files.length} unified 4-flavor, ` +
      `${sharedBundleCount} with shared pool [${totalSharedEntries} entries], ` +
      `${oledChecks}/${oledChecks} OLED exact, ` +
      `raw=${(totalRaw / 1024 / 1024).toFixed(2)} MiB, ` +
      `zipped=${(totalZip / 1024 / 1024).toFixed(2)} MiB / ${(totalZip / 1024).toFixed(1)} KiB)`,
  );
  console.log(
    `[verify] External-URL privacy audit PASSED across all ${externalUrlBundlesChecked}/${files.length} bundles x 4 flavors ` +
      `(0 third-party URLs; ${allowlistedFirstPartyUrlHits} allowlisted first-party hits across: ${[...allowlistedBundlesSeen].sort().join(', ')})`,
  );

  // 2. Parallel 100.000% byte-for-byte fresh `less.render()` verification across ALL 128 upstream bundles
  for (const target of FLAGSHIP_VERIFY_TARGETS) {
    if (!manifestBySlug.has(target.slug)) {
      throw new Error(`Missing manifest entry for verify target ${target.slug}`);
    }
  }
  const allTargets = buildAllVerifyTargets(manifest);

  let totalChecks = 0;
  let totalStylesVerified = 0;
  let maxInstMs = 0;

  const verifyWorkers = Math.min(jobs, allTargets.length);
  if (verifyWorkers <= 1) {
    const res = await verifyTargetSubset(allTargets, stylesDir);
    totalChecks += res.checks;
    totalStylesVerified += res.stylesVerified;
    maxInstMs = Math.max(maxInstMs, res.maxInstMs);
  } else {
    const weighted = allTargets
      .map((t) => {
        const lp = path.join(VENDOR_STYLES_DIR, t.slug, 'catppuccin.user.less');
        const sz = fs.statSync(lp).size;
        const mult = t.all14Accents ? 56 : t.multiAccent ? 8 : 2;
        return { target: t, weight: sz * mult };
      })
      .sort((a, b) => b.weight - a.weight);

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
      buckets
        .filter((b) => b.length > 0)
        .map((b) => runVerifyWorkerChunk(b, stylesDir)),
    );
    for (const r of results) {
      totalChecks += r.checks;
      totalStylesVerified += r.stylesVerified;
      if (r.maxInstMs > maxInstMs) maxInstMs = r.maxInstMs;
    }
  }

  // 3. Verify custom compiled bundles (`discord.json`, `gitlab.json`) across ALL 4x14 = 56 combos
  for (const spec of CUSTOM_BUNDLE_SPECS) {
    const bundle = JSON.parse(
      fs.readFileSync(path.join(stylesDir, `${spec.id}.json`), 'utf8'),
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
    totalStylesVerified++;
  }

  // 4. Verify `seventv` & `seventv-twitch` URL split routing cleanly
  const seventvBundle = JSON.parse(
    fs.readFileSync(path.join(stylesDir, 'seventv.json'), 'utf8'),
  ) as CompiledStyleBundle;
  const seventvTwitchBundle = JSON.parse(
    fs.readFileSync(path.join(stylesDir, 'seventv-twitch.json'), 'utf8'),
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

  if (totalStylesVerified !== files.length) {
    throw new Error(
      `Expected 100% bundle verification coverage (${files.length}), verified ${totalStylesVerified}`,
    );
  }

  const verifySec = ((Date.now() - verifyStartMs) / 1000).toFixed(1);
  console.log(
    `[verify] 100.000% byte-for-byte LESS + custom fidelity PASSED across ALL ` +
      `${totalStylesVerified}/${files.length} bundles (${totalChecks}/${totalChecks} checks) ` +
      `in ${verifySec}s (max runtime instantiate: ${maxInstMs.toFixed(2)}ms)!`,
  );
}
