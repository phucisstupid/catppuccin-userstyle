import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { foldDuplicateDarkLightRootBlocks } from '../scripts/compile-userstyles';
import {
  ALLOWED_FIRST_PARTY_URL_HOSTS_BY_BUNDLE,
  auditBundleExternalUrls,
  extractExternalCssUrls,
} from '../scripts/compiler/verify';
import { getAdapterMetadataById } from '../src/adapters/metadata';
import { ACCENT_IDS, FLAVOR_IDS, PALETTES, getFlavorPalette } from '../src/shared/palette';
import {
  applyOledDeepening,
  instantiateStyleBundle,
  matchesSectionRules,
  matchesStyleRule,
} from '../src/shared/style-template';
import type {
  AccentId,
  CompiledStyleBundle,
  FlavorId,
  StyleMatchRule,
  StyleMatchRuleType,
} from '../src/shared/types';

const ROOT = process.cwd();
const VENDOR_DIR = path.join(ROOT, 'vendor', 'catppuccin-userstyles');
const VENDOR_LIB_DIR = path.join(VENDOR_DIR, 'lib');
const VENDOR_STYLES_DIR = path.join(VENDOR_DIR, 'styles');
const VENDOR_EXT_DIR = path.join(VENDOR_DIR, 'external-css');
const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');
const LIB_URL_PREFIX = 'https://userstyles.catppuccin.com/lib';

// ---------------------------------------------------------------------------
// Independent Local LESS Compiler Helper for Byte-for-Byte Verification
// ---------------------------------------------------------------------------

interface LessFileLoadResult {
  contents: string;
  filename: string;
}

interface LessFileManagerInstance {
  supports(filename: string): boolean;
  supportsSync(): boolean;
  loadFileSync(filename: string): LessFileLoadResult;
  loadFile(filename: string): Promise<LessFileLoadResult>;
}

interface LessModule {
  FileManager: new () => LessFileManagerInstance;
  environment: { addFileManager(fm: LessFileManagerInstance): void };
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

interface UsercssMetaModule {
  parse(
    source: string,
    options?: { allowErrors?: boolean },
  ): {
    metadata: {
      vars?: Record<string, { default: string | number }>;
    };
  };
}

const require = createRequire(import.meta.url);
const less = require('less') as LessModule;
const usercssMeta = require('usercss-meta') as UsercssMetaModule;

const libFileSyncCache = new Map<string, string>();
const externalCssCache = new Map<string, string>();
const upstreamSourceCache = new Map<
  string,
  {
    readonly lessPath: string;
    readonly lessRaw: string;
    readonly defaultVars: Record<string, string | number>;
  }
>();

class TestLocalLibFileManager extends less.FileManager {
  override supports(filename: string): boolean {
    return filename.startsWith(LIB_URL_PREFIX);
  }
  override supportsSync(): boolean {
    return true;
  }
  override loadFileSync(filename: string): LessFileLoadResult {
    const localPath = path.join(VENDOR_LIB_DIR, filename.slice(LIB_URL_PREFIX.length));
    let contents = libFileSyncCache.get(localPath);
    if (contents === undefined) {
      contents = fs.readFileSync(localPath, 'utf8');
      libFileSyncCache.set(localPath, contents);
    }
    return { contents, filename: localPath };
  }
  override async loadFile(filename: string): Promise<LessFileLoadResult> {
    return this.loadFileSync(filename);
  }
}

less.environment.addFileManager(new TestLocalLibFileManager());

const externalIndex: Record<string, string> = JSON.parse(
  fs.readFileSync(path.join(VENDOR_EXT_DIR, 'index.json'), 'utf8'),
) as Record<string, string>;

function skipQuoted(str: string, start: number): number {
  const q = str[start];
  let i = start + 1;
  while (i < str.length) {
    if (str[i] === '\\') i += 2;
    else if (str[i] === q) return i + 1;
    else i++;
  }
  return str.length;
}

function minifyExternalCss(raw: string): string {
  let out = '';
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (ch === '/' && next === '*') {
      const end = raw.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(raw, i);
      out += raw.slice(i, end);
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < len && /\s/.test(raw[i]!)) i++;
      if (out.length > 0 && i < len) {
        const prev = out[out.length - 1]!;
        const after = raw[i]!;
        if (!'{};:,>~+'.includes(prev) && !'{};:,>~+'.includes(after)) {
          out += ' ';
        }
      }
      continue;
    }
    if (ch === '}' && out.endsWith(';')) {
      out = out.slice(0, -1);
    }
    out += ch;
    i++;
  }
  return out.trim();
}

function parseMozDocRules(header: string): StyleMatchRule[] {
  const rules: StyleMatchRule[] = [];
  const fnRe = /\b(domain|url-prefix|url|regexp)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(header)) !== null) {
    const type = match[1] as StyleMatchRuleType;
    let p = match.index + match[0].length;
    while (p < header.length && /\s/.test(header[p]!)) p++;
    let value = '';
    if (header[p] === '"' || header[p] === "'") {
      const q = header[p]!;
      p++;
      while (p < header.length) {
        const c = header[p]!;
        if (c === '\\' && p + 1 < header.length) {
          const nxt = header[p + 1]!;
          if (type === 'regexp') {
            if (nxt === '\\' || nxt === q) value += nxt;
            else value += `\\${nxt}`;
          } else {
            value += nxt;
          }
          p += 2;
        } else if (c === q) {
          p++;
          break;
        } else {
          value += c;
          p++;
        }
      }
    } else {
      const start = p;
      while (p < header.length && header[p] !== ')') p++;
      value = header.slice(start, p).trim();
    }
    if (value) rules.push({ type, value });
  }
  return rules;
}

function unwrapAndNormalizeLessCss(
  rawCss: string,
): Array<{ rules: StyleMatchRule[]; css: string }> {
  const sections: Array<{ rules: StyleMatchRule[]; css: string }> = [];
  let i = 0;
  const len = rawCss.length;
  let globalBuf = '';

  while (i < len) {
    const idx = rawCss.indexOf('@-moz-document', i);
    if (idx === -1) {
      globalBuf += rawCss.slice(i);
      break;
    }
    globalBuf += rawCss.slice(i, idx);

    let p = idx + '@-moz-document'.length;
    let inS = false;
    let inD = false;
    while (p < len) {
      const c = rawCss[p]!;
      if (inS) {
        if (c === '\\') p += 2;
        else {
          if (c === "'") inS = false;
          p++;
        }
      } else if (inD) {
        if (c === '\\') p += 2;
        else {
          if (c === '"') inD = false;
          p++;
        }
      } else if (c === "'") {
        inS = true;
        p++;
      } else if (c === '"') {
        inD = true;
        p++;
      } else if (c === '{') {
        break;
      } else {
        p++;
      }
    }

    const header = rawCss.slice(idx + '@-moz-document'.length, p).trim();
    const rules = parseMozDocRules(header);

    let depth = 1;
    let j = p + 1;
    while (j < len && depth > 0) {
      const c = rawCss[j]!;
      if (c === '"' || c === "'") {
        j = skipQuoted(rawCss, j);
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      j++;
    }
    const body = rawCss.slice(p + 1, j - 1).trim();
    if (body) sections.push({ rules, css: body });
    i = j;
  }

  const trimmedGlobal = globalBuf.trim();
  if (trimmedGlobal) {
    sections.unshift({ rules: [], css: trimmedGlobal });
  }

  // Inline external @imports and fold identical prefers-color-scheme media blocks
  return sections.map((sec) => {
    const inlined = sec.css.replace(
      /@import\s+(?:url\(\s*)?(["'])(https?:\/\/[^"']+)\1\s*\)?\s*;/gi,
      (_m, _q, url: string) => {
        let cached = externalCssCache.get(url);
        if (cached === undefined) {
          const localRel = externalIndex[url];
          if (!localRel) throw new Error(`Missing vendored external CSS for ${url}`);
          cached = minifyExternalCss(
            fs.readFileSync(path.join(VENDOR_EXT_DIR, localRel), 'utf8'),
          );
          externalCssCache.set(url, cached);
        }
        return cached;
      },
    );

    // Fold adjacent identical @media (prefers-color-scheme: light/dark)
    const chunks: string[] = [];
    let pos = 0;
    let lastEmit = 0;
    const readMedia = (start: number) => {
      const m = inlined
        .slice(start, start + 48)
        .match(/^@media\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)\s*\{/);
      if (!m) return null;
      const bodyStart = start + m[0].length;
      let d = 1;
      let k = bodyStart;
      while (k < inlined.length && d > 0) {
        const ch = inlined[k]!;
        if (ch === '"' || ch === "'") {
          k = skipQuoted(inlined, k);
          continue;
        }
        if (ch === '{') d++;
        else if (ch === '}') d--;
        k++;
      }
      if (d !== 0) return null;
      return { scheme: m[1]!, body: inlined.slice(bodyStart, k - 1), end: k };
    };

    while (pos < inlined.length) {
      const next = inlined.indexOf('@media', pos);
      if (next === -1) break;
      const first = readMedia(next);
      if (first) {
        let p2 = first.end;
        while (p2 < inlined.length && /\s/.test(inlined[p2]!)) p2++;
        const second = readMedia(p2);
        if (second && second.scheme !== first.scheme && first.body === second.body) {
          chunks.push(inlined.slice(lastEmit, next), first.body);
          lastEmit = second.end;
          pos = second.end;
          continue;
        }
      }
      pos = next + 6;
    }
    const folded = lastEmit === 0 ? inlined : chunks.concat(inlined.slice(lastEmit)).join('');
    return { rules: sec.rules, css: foldDuplicateDarkLightRootBlocks(folded) };
  });
}

function getUpstreamSource(slug: string): {
  readonly lessPath: string;
  readonly lessRaw: string;
  readonly defaultVars: Record<string, string | number>;
} {
  let cached = upstreamSourceCache.get(slug);
  if (cached === undefined) {
    const lessPath = path.join(VENDOR_STYLES_DIR, slug, 'catppuccin.user.less');
    const lessRaw = fs.readFileSync(lessPath, 'utf8').replaceAll('\r\n', '\n');
    const { metadata } = usercssMeta.parse(lessRaw, { allowErrors: true });
    const defaultVars: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(metadata.vars ?? {})) {
      defaultVars[k] = v.default;
    }
    cached = { lessPath, lessRaw, defaultVars };
    upstreamSourceCache.set(slug, cached);
  }
  return cached;
}

async function compileFreshUpstream(
  slug: string,
  flavor: FlavorId,
  accent: AccentId,
  url: string,
  hostname: string,
): Promise<string> {
  const { lessPath, lessRaw, defaultVars } = getUpstreamSource(slug);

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

  const sections = unwrapAndNormalizeLessCss(out.css);
  return sections
    .filter((s) => matchesSectionRules(s.rules, url, hostname))
    .map((s) => s.css)
    .join('\n');
}

function readBundle(id: string): CompiledStyleBundle {
  return JSON.parse(
    fs.readFileSync(path.join(GENERATED_STYLES_DIR, `${id}.json`), 'utf8'),
  ) as CompiledStyleBundle;
}

describe('Upstream style-template rule matching', () => {
  it('evaluates domain, url-prefix, url, regexp, and empty rule lists accurately', () => {
    expect(
      matchesStyleRule({ type: 'domain', value: 'github.com' }, 'https://github.com/a', 'github.com'),
    ).toBe(true);
    expect(
      matchesStyleRule(
        { type: 'domain', value: 'github.com' },
        'https://gist.github.com/a',
        'gist.github.com',
      ),
    ).toBe(true);
    expect(
      matchesStyleRule(
        { type: 'domain', value: 'github.com' },
        'https://mygithub.com/a',
        'mygithub.com',
      ),
    ).toBe(false);

    expect(
      matchesStyleRule(
        { type: 'url-prefix', value: 'https://viewscreen.githubusercontent.com/markdown/mermaid' },
        'https://viewscreen.githubusercontent.com/markdown/mermaid?color_mode=dark',
        'viewscreen.githubusercontent.com',
      ),
    ).toBe(true);

    expect(
      matchesStyleRule(
        { type: 'url', value: 'https://example.com/exact' },
        'https://example.com/exact',
        'example.com',
      ),
    ).toBe(true);
    expect(
      matchesStyleRule(
        { type: 'url', value: 'https://example.com/exact' },
        'https://example.com/exact/extra',
        'example.com',
      ),
    ).toBe(false);

    expect(
      matchesStyleRule(
        { type: 'regexp', value: 'https?://(www\\.)?google\\.co\\.[a-z]{2}/.*' },
        'https://www.google.co.uk/search?q=catppuccin',
        'www.google.co.uk',
      ),
    ).toBe(true);
    expect(
      matchesStyleRule({ type: 'regexp', value: '[invalid((' }, 'https://example.com/', 'example.com'),
    ).toBe(false);

    expect(matchesSectionRules([], 'https://any.example/', 'any.example')).toBe(true);
  });
});

describe('Compiled style bundles structural audit (all 130 bundles: 128 upstream + discord/gitlab)', () => {
  it('parses all 130 bundles cleanly with 0 leaked @-moz-document, 0 remote @import, and complete 4x14 slot coverage', () => {
    const files = fs
      .readdirSync(GENERATED_STYLES_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();

    expect(files).toHaveLength(130);
    expect(files).toContain('discord.json');
    expect(files).toContain('gitlab.json');

    // Excluded broken/dangerous upstream styles must NEVER be compiled
    for (const excluded of [
      'lingva',
      'perplexity',
      'stylus',
      'boringproxy',
      'openmediavault',
      'homepage',
      'microsoft-word',
      'shinigami-eyes',
      'indie-wiki-buddy',
    ]) {
      expect(files).not.toContain(`${excluded}.json`);
    }

    for (const file of files) {
      const bundle = JSON.parse(
        fs.readFileSync(path.join(GENERATED_STYLES_DIR, file), 'utf8'),
      ) as CompiledStyleBundle;

      expect([1, 2]).toContain(bundle.version);
      expect(bundle.id, file).toBe(file.slice(0, -5));
      expect(bundle.groups.length, file).toBeGreaterThan(0);

      for (const flavor of FLAVOR_IDS) {
        const gIdx = bundle.flavorGroup[flavor];
        expect(typeof gIdx, `${file}: flavorGroup[${flavor}]`).toBe('number');
        const group = bundle.groups[gIdx]!;
        expect(group, `${file}: group ${gIdx}`).toBeDefined();
        expect(group.flavorSlots[flavor]?.length, `${file}: flavorSlots[${flavor}]`).toBe(
          group.flavorSlotCount,
        );
        if (group.accentSlots) {
          const accentMap = group.accentSlots[flavor];
          expect(accentMap, `${file}: accentSlots[${flavor}]`).toBeDefined();
          for (const accent of ACCENT_IDS) {
            expect(Array.isArray(accentMap?.[accent]), `${file}: ${flavor}/${accent}`).toBe(true);
          }
        }
      }

      for (const group of bundle.groups) {
        expect(group.sections.length, file).toBeGreaterThan(0);
        for (const sec of group.sections) {
          expect(sec.template, `${file}: leaked @-moz-document`).not.toContain('@-moz-document');
          expect(sec.template, `${file}: leaked remote @import`).not.toMatch(
            /@import\s+(?:url\()?["']?https?:/i,
          );
          for (const rule of sec.rules) {
            if (rule.type === 'regexp') {
              expect(() => new RegExp(`^(?:${rule.value})$`), `${file}: regex ${rule.value}`).not.toThrow();
            }
          }
        }
      }
    }
  });

  it('verifies YouTube PR #2341 + 2026 v2_0 Fix covers color-version tokens, wordmark SVG, feed nudge, drawer, channel metadata, watch rail, comments, expand button, and wash lights', () => {
    const meta = getAdapterMetadataById('youtube');
    expect(meta?.upstreamRef).toBe('PR #2341 + 2026 v2_0 Fix');

    const ytBundle = readBundle('youtube');
    const mochaCss = instantiateStyleBundle(
      ytBundle,
      'mocha',
      'mauve',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'www.youtube.com',
    );
    const latteCss = instantiateStyleBundle(
      ytBundle,
      'latte',
      'blue',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'www.youtube.com',
    );

    expect(mochaCss.length).toBeGreaterThan(120_000);
    expect(latteCss.length).toBeGreaterThan(120_000);

    // 2026 YouTube color-version="v2_0" baseline & decoded --t[16-hex] tokens (folded or paired :root[dark] / :root:not([dark]))
    expect(mochaCss).toMatch(/:root(?:\[dark\]|:is\(\[dark\],:not\(\[dark\]\)\))/);
    expect(mochaCss).toContain(':not([dark])');
    expect(mochaCss).toContain('[color-version]');
    expect(mochaCss).toContain('--yt-sys-color-baseline--base-background:#1e1e2e !important');
    expect(mochaCss).toContain('--yt-sys-color-baseline--text-primary:#cdd6f4 !important');
    expect(mochaCss).toContain('--yt-sys-color-baseline--call-to-action:#cba6f7 !important');
    expect(mochaCss).toContain('--tffc2fd3a644f6275:#cdd6f4 !important');
    expect(mochaCss).toContain('--t3e41d7b17b187f69:#1e1e2e !important');

    expect(latteCss).toContain('--yt-sys-color-baseline--base-background:#eff1f5 !important');
    expect(latteCss).toContain('--yt-sys-color-baseline--text-primary:#4c4f69 !important');
    expect(latteCss).toContain('--yt-sys-color-baseline--call-to-action:#1e66f5 !important');
    expect(latteCss).toContain('--tffc2fd3a644f6275:#4c4f69 !important');
    expect(latteCss).toContain('--t3e41d7b17b187f69:#eff1f5 !important');

    // Bug 1: Wordmark SVG stroke:none & fill:@text, and NO global --iron-icon-stroke-color on root
    expect(mochaCss).toContain('#youtube-paths path');
    expect(mochaCss).toContain('stroke:none !important');
    expect(mochaCss).not.toContain('--iron-icon-stroke-color:#cdd6f4 !important');

    // Bug 2: Feed Nudge Card
    expect(mochaCss).toContain('ytd-feed-nudge-renderer #content-wrapper.ytd-feed-nudge-renderer');
    expect(mochaCss).toContain('ytd-feed-nudge-renderer #title-container.ytd-feed-nudge-renderer');

    // Bug 3: Channel Header Metadata
    expect(mochaCss).toContain('yt-page-header-view-model');
    expect(mochaCss).toContain('yt-content-metadata-view-model');

    // Bug 4: Comments "Sort by", author handle, & 2026 Watch right rail
    expect(mochaCss).toContain('yt-dropdown-menu #icon-label.yt-dropdown-menu');
    expect(mochaCss).toContain('#author-text.yt-simple-endpoint.ytd-comment-view-model');
    expect(mochaCss).toContain('ytd-author-comment-badge-renderer');
    expect(mochaCss).toContain('.ytSideRailViewModelCollapsedContainer');
    expect(mochaCss).toContain('.ytSpecButtonShapeWithLabelLabel');

    // Bug 5: Description "more" / "Show less" button
    expect(mochaCss).toContain('tp-yt-paper-button#expand.ytd-text-inline-expander');
    expect(latteCss).toContain('--ytd-text-inline-expander-button-color:#4c4f69 !important');

    // Bug 6: Slide-Out Guide Drawer
    expect(mochaCss).toContain('tp-yt-app-drawer #contentContainer.tp-yt-app-drawer');
    expect(mochaCss).toContain('--app-drawer-content-container-background-color:#1e1e2e !important');
    expect(latteCss).toContain('--app-drawer-content-container-background-color:#eff1f5 !important');

    // Bug 7: White Wash Overlays zeroed
    expect(mochaCss).toContain('.contribYtLightShapeStaticWashLight');
    expect(mochaCss).toMatch(/\.contribYtLightShapeStaticWashLight[^{]*\{background:transparent !important\}/);
  });

  it('verifies Gmail GM3 Fix bundle covers GM3/DT tokens, unread/read/selected rows, reading pane media/newsletter safety, and Compose modal', () => {
    const meta = getAdapterMetadataById('gmail');
    expect(meta?.upstreamRef).toBe('GM3 Fix');
    expect(meta?.caveat).toBeUndefined();

    const gmailBundle = readBundle('gmail');
    const url = 'https://mail.google.com/mail/u/0/#inbox';
    const mochaCss = instantiateStyleBundle(gmailBundle, 'mocha', 'mauve', url, 'mail.google.com');
    const latteCss = instantiateStyleBundle(gmailBundle, 'latte', 'blue', url, 'mail.google.com');

    expect(mochaCss.length).toBeGreaterThan(25_000);
    expect(latteCss.length).toBeGreaterThan(25_000);

    // Modern GM3 & Workspace DT tokens with !important
    expect(mochaCss).toContain('--gm3-sys-color-background:#1e1e2e !important');
    expect(mochaCss).toContain('--gm3-sys-color-primary:#cba6f7 !important');
    expect(mochaCss).toContain('--gm3-sys-color-on-primary:#11111b !important');
    expect(mochaCss).toContain('--dt-surface:#1e1e2e !important');

    expect(latteCss).toContain('--gm3-sys-color-background:#eff1f5 !important');
    expect(latteCss).toContain('--gm3-sys-color-primary:#1e66f5 !important');
    expect(latteCss).toContain('--gm3-sys-color-on-primary:#eff1f5 !important');

    // Unread (.zE), Read (.yO), Selected (.x7), Reading pane (.a3s), Compose Send (.aoO.T-I-atl)
    expect(mochaCss).toContain('tr.zA.zE');
    expect(mochaCss).toContain('tr.zA.yO');
    expect(mochaCss).toContain('tr.zA.x7');
    expect(mochaCss).toContain('.a3s');
    expect(mochaCss).toContain('.aoO.T-I-atl');

    // Theme-only discipline (AGENTS.md): ZERO invented left side highlight bars on unread/selected rows
    expect(mochaCss).not.toMatch(/inset\s+[1-9]\d*px\s+0\s+0\s+0/i);
    expect(latteCss).not.toMatch(/inset\s+[1-9]\d*px\s+0\s+0\s+0/i);

    // Embedded email media safety & dark-mode white newsletter legibility (#4c4f69 ink)
    expect(mochaCss).toMatch(/\.a3s[^}]*img[^}]*filter:none\s*!important/);
    expect(mochaCss).toContain('#4c4f69');
  });

  it('verifies Chess.com 2026 Design System Fix bundle covers tokens, boards, pieces, logo polarity, clocks, eval bar, and Latte contrast', () => {
    const meta = getAdapterMetadataById('chess.com');
    expect(meta?.upstreamRef).toBe('2026 Design System Fix');
    expect(meta?.caveat).toBeUndefined();

    const chessBundle = readBundle('chess.com');
    const url = 'https://www.chess.com/play/online';
    const mochaCss = instantiateStyleBundle(chessBundle, 'mocha', 'mauve', url, 'www.chess.com');
    const latteCss = instantiateStyleBundle(chessBundle, 'latte', 'blue', url, 'www.chess.com');
    const oledCss = instantiateStyleBundle(
      chessBundle,
      'mocha',
      'mauve',
      url,
      'www.chess.com',
      true,
    );

    expect(mochaCss.length).toBeGreaterThan(200_000);
    expect(latteCss.length).toBeGreaterThan(200_000);

    // 2026 Design System semantic tokens & cross-polarity coverage (:root, .light-mode, .dark-mode)
    expect(mochaCss).toContain('--color-bg-primary:#1e1e2e');
    expect(mochaCss).toContain('--color-bg-surface:#1e1e2e');
    expect(mochaCss).toContain('--theme-background-color:#1e1e2e !important');
    expect(mochaCss).toContain('--color-green-300:#cba6f7');
    expect(mochaCss).toContain('--color-blue-200:#74c7ec');
    expect(mochaCss).toContain('--color-bg-white-eval:#cdd6f4');
    expect(mochaCss).toContain('.dark-mode');
    expect(mochaCss).toContain('.light-mode');

    // Latte surface separation on White clock/eval bar & WCAG-legible monetization blue gradient
    expect(latteCss).toContain('--color-bg-primary:#eff1f5');
    expect(latteCss).toContain('--color-bg-surface:#eff1f5');
    expect(latteCss).toContain('--color-bg-white-eval:#ccd0da');
    expect(latteCss).toContain('--color-text-draw-eval:#eff1f5');
    expect(latteCss).toContain('--color-blue-200:#1e66f5');
    expect(latteCss).toContain('--color-blue-300:#0b57ef');
    expect(latteCss).toContain('--color-blue-400:#0a4ed6');
    expect(latteCss).toContain('--color-green-300:#1e66f5');

    // OLED deepening exactness on surface tokens
    expect(oledCss).toContain('--color-bg-primary:#09090f');
    expect(oledCss).toContain('--color-bg-opaque:#050508');

    // Logo polarity swap (same-origin relative URLs only; 0 external URLs)
    expect(mochaCss).toContain('--logo-image:url(/bundles/web/images/logo/logo.svg) !important');
    expect(mochaCss).not.toContain('logo-black.svg');
    expect(latteCss).toContain(
      '--logo-image:url(/bundles/web/images/logo/logo-black.svg) !important',
    );
    expect(latteCss).not.toContain('/bundles/web/images/logo/logo.svg');

    // Modern boards, pieces, coordinates, hints, buttons, clocks & eval bar
    expect(mochaCss).toContain('wc-chess-board.board');
    expect(mochaCss).toContain('[id^="board-"].board');
    expect(mochaCss).toContain(':is(.piece, .promotion-piece, .vfx .element)');
    expect(mochaCss).toContain('.coordinate-light');
    expect(mochaCss).toContain('.coordinate-dark');
    expect(mochaCss).toContain('.dynamic.hint');
    expect(mochaCss).toContain('.dynamic.capture-hint');
    expect(mochaCss).toContain('[class*="cc-button-primary"]');
    expect(mochaCss).toContain('[class*="cc-button-secondary"]');
    expect(mochaCss).toContain('.clock-component.clock-white');
    expect(mochaCss).toContain('.evaluation-bar-white');

    // Theme-only discipline (AGENTS.md): no invented left side highlight bars
    expect(mochaCss).not.toMatch(/inset\s+[1-9]\d*px\s+0\s+0\s+0/i);
    expect(latteCss).not.toMatch(/inset\s+[1-9]\d*px\s+0\s+0\s+0/i);
  });

  it('verifies Google 2026 Tokens Fix bundle covers 2026 tokens, semantic footer, search bar, suggestions, AI Mode pill, and preserves PR #2365 iframe scheme', () => {
    const meta = getAdapterMetadataById('google');
    expect(meta?.upstreamRef).toBe('PR #2365 + 2026 Tokens Fix');
    expect(meta?.caveat).toBeTruthy();

    const googleBundle = readBundle('google');
    const url = 'https://www.google.com/search?q=catppuccin';
    const mochaCss = instantiateStyleBundle(googleBundle, 'mocha', 'mauve', url, 'www.google.com');
    const latteCss = instantiateStyleBundle(googleBundle, 'latte', 'blue', url, 'www.google.com');
    const oledCss = instantiateStyleBundle(
      googleBundle,
      'mocha',
      'mauve',
      url,
      'www.google.com',
      true,
    );
    const ogsCss = instantiateStyleBundle(
      googleBundle,
      'mocha',
      'mauve',
      'https://ogs.google.com/',
      'ogs.google.com',
    );

    expect(mochaCss).toContain('--xhUGwc:#1e1e2e !important');
    expect(mochaCss).toContain('--EoKObe:#1e1e2e !important');
    expect(mochaCss).toContain('--XKMDxc:#313244 !important');
    expect(mochaCss).toContain('--YLNNHc:#cdd6f4 !important');
    expect(mochaCss).toContain('--JKqx2:#89b4fa !important');
    expect(mochaCss).toContain('--Nsm0ce:#89b4fa !important');
    expect(mochaCss).toContain('--aim-button-gradient-start:#313244 !important');
    expect(mochaCss).toContain('--gm3-sys-color-secondary-fixed-rgb:203, 166, 247 !important');

    expect(latteCss).toContain('--xhUGwc:#eff1f5 !important');
    expect(latteCss).toContain('--XKMDxc:#ccd0da !important');
    expect(latteCss).toContain('--YLNNHc:#4c4f69 !important');
    expect(latteCss).toContain('--JKqx2:#1e66f5 !important');
    expect(latteCss).toContain('--gm3-sys-color-secondary-fixed-rgb:30, 102, 245 !important');

    expect(oledCss).toContain('--xhUGwc:#09090f !important');
    expect(oledCss).toContain('--EpFNW:#050508 !important');

    // 2026 semantic footer, search input, suggestions scoping (#2045), and AI chat normalization (PR #2260)
    expect(mochaCss).toContain('[role="contentinfo"]');
    expect(mochaCss).toContain('.Ij8KCd');
    expect(mochaCss).toContain('textarea[name="q"]');
    expect(mochaCss).toContain('.sbct.sbhl');
    expect(mochaCss).toContain('.in7vHe:not(.BgrTif)');

    // PR #2365 account/apps menu iframe scheme preserved
    expect(mochaCss).toContain('iframe{color-scheme:light dark !important}');
    expect(ogsCss).toContain('color-scheme:light dark !important');
  });

  it('verifies OLED crust deepening deepens dark base/mantle/crust cleanly without corrupting non-palette tokens', () => {
    const ghBundle = readBundle('github');
    const url = 'https://github.com/catppuccin/userstyles';

    const stdMocha = instantiateStyleBundle(ghBundle, 'mocha', 'mauve', url, 'github.com', false);
    const oledMocha = instantiateStyleBundle(ghBundle, 'mocha', 'mauve', url, 'github.com', true);
    const oledPalette = getFlavorPalette('mocha', true);

    expect(oledMocha).not.toBe(stdMocha);
    expect(oledMocha).toContain(oledPalette.colors.crust.hex);
    expect(oledMocha).toContain(oledPalette.colors.mantle.hex);
    expect(oledMocha).toContain(oledPalette.colors.base.hex);
    // Standard mocha text & mauve accent must remain intact
    expect(oledMocha).toContain(PALETTES.mocha.colors.text.hex);
    expect(oledMocha).toContain(PALETTES.mocha.colors.mauve.hex);

    // OLED deepening on Latte must be a strict byte-for-byte no-op
    const stdLatte = instantiateStyleBundle(ghBundle, 'latte', 'blue', url, 'github.com', false);
    const oledLatte = instantiateStyleBundle(ghBundle, 'latte', 'blue', url, 'github.com', true);
    expect(oledLatte).toBe(stdLatte);

    // Unit check: does not corrupt 8-digit hex suffixes or non-palette hexes
    const sample = 'a{color:#cba6f7;background:#11111b;border:#1e1e2e80;box-shadow:0 0 0 rgb(24, 24, 37)}';
    const deepened = applyOledDeepening(sample, 'mocha');
    expect(deepened).toBe(
      'a{color:#cba6f7;background:#000000;border:#09090f80;box-shadow:0 0 0 rgb(5, 5, 8)}',
    );
  });

  it('verifies lazy compiled discord.json and gitlab.json Schema v2 bundles across all 4 flavors + OLED', () => {
    for (const [id, url, host] of [
      ['discord', 'https://discord.com/channels/@me', 'discord.com'],
      ['gitlab', 'https://gitlab.com/catppuccin/userstyle', 'gitlab.com'],
    ] as const) {
      const bundle = readBundle(id);
      expect(bundle.version).toBe(2);
      expect(bundle.groups).toHaveLength(1);

      for (const flavor of FLAVOR_IDS) {
        const css = instantiateStyleBundle(bundle, flavor, 'mauve', url, host, false);
        expect(css.length, `${id} ${flavor}`).toBeGreaterThan(2_000);
        expect(css, `${id} ${flavor} self-contained palette tokens`).toContain('--ctp-base');
        expect(css, `${id} ${flavor} active base hex`).toContain(PALETTES[flavor].colors.base.hex);
      }

      const mochaStd = instantiateStyleBundle(bundle, 'mocha', 'mauve', url, host, false);
      const mochaOled = instantiateStyleBundle(bundle, 'mocha', 'mauve', url, host, true);
      expect(mochaOled).not.toBe(mochaStd);
      expect(mochaOled).toContain(getFlavorPalette('mocha', true).colors.base.hex);
    }
  });

  it('verifies shared string/rule-body pool (`s<idx>`) expansion & slot-level OLED equivalence across pooled bundles', () => {
    for (const [id, url, host] of [
      ['wikipedia', 'https://en.wikipedia.org/wiki/Catppuccin', 'en.wikipedia.org'],
      ['stack-overflow', 'https://stackoverflow.com/questions/1', 'stackoverflow.com'],
      ['google-photos', 'https://photos.google.com/', 'photos.google.com'],
      ['github', 'https://github.com/catppuccin/userstyles', 'github.com'],
      ['youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'www.youtube.com'],
    ] as const) {
      const bundle = readBundle(id);
      expect(bundle.shared?.length ?? 0, `${id} should use shared pool`).toBeGreaterThan(0);

      for (const flavor of ['frappe', 'macchiato', 'mocha'] as const) {
        const stdCss = instantiateStyleBundle(bundle, flavor, 'mauve', url, host, false);
        const fastOledCss = instantiateStyleBundle(bundle, flavor, 'mauve', url, host, true);
        const fullRegexOledCss = applyOledDeepening(stdCss, flavor);

        expect(stdCss, `${id} (${flavor}) no unexpanded \`s<idx>\` tokens`).not.toMatch(/`s\d+`/);
        expect(fastOledCss, `${id} (${flavor}) fast slot OLED === full applyOledDeepening()`).toBe(
          fullRegexOledCss,
        );
      }
    }
  });
});

describe('100.000% byte-for-byte LESS fidelity against fresh less.render()', () => {
  const KEY_STYLES: ReadonlyArray<{
    readonly bundleId: string;
    readonly vendorSlug: string;
    readonly url: string;
    readonly flavors: readonly FlavorId[];
    readonly accents: readonly AccentId[];
  }> = [
    {
      bundleId: 'youtube',
      vendorSlug: 'youtube',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      flavors: ['latte', 'frappe', 'macchiato', 'mocha'],
      accents: ['mauve', 'blue', 'red'],
    },
    {
      bundleId: 'github',
      vendorSlug: 'github',
      url: 'https://github.com/catppuccin/userstyles',
      flavors: ['latte', 'frappe', 'macchiato', 'mocha'],
      accents: ['mauve', 'blue', 'peach'],
    },
    {
      bundleId: 'reddit',
      vendorSlug: 'reddit',
      url: 'https://www.reddit.com/r/unixporn/',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'peach'],
    },
    {
      bundleId: 'wikipedia',
      vendorSlug: 'wikipedia',
      url: 'https://en.wikipedia.org/wiki/Catppuccin',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'sapphire'],
    },
    {
      bundleId: 'chatgpt',
      vendorSlug: 'chatgpt',
      url: 'https://chatgpt.com/',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'teal'],
    },
    {
      bundleId: 'twitter',
      vendorSlug: 'twitter',
      url: 'https://x.com/home',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'sky'],
    },
    {
      bundleId: 'twitch',
      vendorSlug: 'twitch',
      url: 'https://www.twitch.tv/directory',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'lavender'],
    },
    {
      bundleId: 'seventv-twitch',
      vendorSlug: 'seventv',
      url: 'https://www.twitch.tv/directory',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'blue'],
    },
    {
      bundleId: 'google',
      vendorSlug: 'google',
      url: 'https://www.google.com/search?q=catppuccin',
      flavors: ['latte', 'mocha'],
      accents: ['mauve', 'blue'],
    },
    {
      bundleId: 'gmail',
      vendorSlug: 'gmail',
      url: 'https://mail.google.com/mail/u/0/#inbox',
      flavors: ['latte', 'frappe', 'macchiato', 'mocha'],
      accents: ['mauve', 'blue', 'peach'],
    },
    {
      bundleId: 'chess.com',
      vendorSlug: 'chess.com',
      url: 'https://www.chess.com/play/online',
      flavors: ['latte', 'frappe', 'macchiato', 'mocha'],
      accents: ['mauve', 'blue', 'teal'],
    },
  ];

  it.each(KEY_STYLES.map((target) => [target.bundleId, target] as const))(
    'matches fresh less.render() 100.000% byte-for-byte on %s',
    async (_bundleId, target) => {
      const bundle = readBundle(target.bundleId);
      const hostname = new URL(target.url).hostname;

      for (const flavor of target.flavors) {
        for (const accent of target.accents) {
          const expected = await compileFreshUpstream(
            target.vendorSlug,
            flavor,
            accent,
            target.url,
            hostname,
          );
          const actual = instantiateStyleBundle(
            bundle,
            flavor,
            accent,
            target.url,
            hostname,
            false,
          );

          expect(actual.length, `${target.bundleId} (${flavor}/${accent}) non-empty`).toBeGreaterThan(
            100,
          );
          expect(
            actual,
            `${target.bundleId} (${flavor}/${accent}) must match fresh less.render() byte-for-byte`,
          ).toBe(expected);
        }
      }
    },
    30_000,
  );

  it('audits ALL 130/130 compiled bundles x 4 flavors for 0 third-party external URLs (removing giscus.catppuccin.com from github.json)', () => {
    const bundleFiles = fs
      .readdirSync(GENERATED_STYLES_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();
    expect(bundleFiles).toHaveLength(130);

    const bundlesWithAllowedUrls = new Set<string>();

    for (const file of bundleFiles) {
      const bundle = JSON.parse(
        fs.readFileSync(path.join(GENERATED_STYLES_DIR, file), 'utf8'),
      ) as CompiledStyleBundle;
      const matchAllBundle: CompiledStyleBundle = {
        ...bundle,
        groups: bundle.groups.map((g) => ({
          ...g,
          sections: g.sections.map((s) => ({ ...s, rules: [] })),
        })),
      };

      for (const flavor of FLAVOR_IDS) {
        const css = instantiateStyleBundle(
          matchAllBundle,
          flavor,
          'mauve',
          'https://example.com/',
          'example.com',
          false,
        );
        if (bundle.id === 'github') {
          expect(css).not.toContain('giscus.catppuccin.com');
        }
        const matchedAllowed = auditBundleExternalUrls(bundle.id, flavor, css);
        if (matchedAllowed.length > 0) {
          bundlesWithAllowedUrls.add(bundle.id);
        }
      }
    }

    expect(Array.from(bundlesWithAllowedUrls).sort()).toEqual(
      Object.keys(ALLOWED_FIRST_PARTY_URL_HOSTS_BY_BUNDLE).sort(),
    );
  }, 30_000);

  it('detects and rejects quoted & unquoted WHATWG tab/LF/CR CSS hex-escaped URLs in extractExternalCssUrls() and auditBundleExternalUrls()', () => {
    const vectors = [
      String.raw`a{background:url("ht\09 tps://evil.test/x.png");}`,
      String.raw`a{background:url(ht\09 tps://evil.test/x.png);}`,
      String.raw`a{background:url("ht\0a tps://evil.test/x.png");}`,
      String.raw`a{background:url(ht\0a tps://evil.test/x.png);}`,
      String.raw`a{background:url("ht\0d tps://evil.test/x.png");}`,
      String.raw`a{background:url(ht\0d tps://evil.test/x.png);}`,
      String.raw`a{background:image-set("ht\09 tps://evil.test/x.png" 1x);}`,
      String.raw`@font-face{src:src("ht\0a tps://evil.test/x.png");}`,
    ];
    for (const css of vectors) {
      const extracted = extractExternalCssUrls(css);
      expect(extracted.map((e) => e.url), `extract from ${css}`).toEqual([
        'https://evil.test/x.png',
      ]);
      expect(() => auditBundleExternalUrls('github', 'mocha', css)).toThrow(
        /Disallowed third-party external URL/,
      );
    }
  });

  it('catches CSS Syntax Level 3 unquoted <url-token>/<bad-url-token> and <bad-string-token> newline URL smuggling in extractExternalCssUrls() and auditBundleExternalUrls()', () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly css: string; readonly expectedUrl: string }> = [
      {
        label: 'unquoted url( /* ) comment-smuggling vector',
        css: '.a { x: url( /* ); } .b { background: url("https://evil.test/c.png"); } /* */);',
        expectedUrl: 'https://evil.test/c.png',
      },
      {
        label: 'unquoted url(a"b) bad-url quote-smuggling vector',
        css: '.a { x: url(a"b); } .b { background: url("https://evil.test/q.png"); } .c { content: "z"; }',
        expectedUrl: 'https://evil.test/q.png',
      },
      {
        label: '<bad-string-token> unescaped LF termination',
        css: '.a { content: "unclosed\n; } .b { background: url("https://evil.test/x.png"); } .c { content: "end"; }',
        expectedUrl: 'https://evil.test/x.png',
      },
      {
        label: '<bad-string-token> unescaped CR termination',
        css: '.a { content: "unclosed\r; } .b { background: url("https://evil.test/r.png"); } .c { content: "end"; }',
        expectedUrl: 'https://evil.test/r.png',
      },
      {
        label: '<bad-string-token> unescaped FF termination',
        css: '.a { content: "unclosed\f; } .b { background: url("https://evil.test/f.png"); } .c { content: "end"; }',
        expectedUrl: 'https://evil.test/f.png',
      },
    ];

    for (const c of cases) {
      const extracted = extractExternalCssUrls(c.css);
      expect(extracted.map((e) => e.url), c.label).toEqual([c.expectedUrl]);
      expect(() => auditBundleExternalUrls('github', 'mocha', c.css), c.label).toThrow(
        /Disallowed third-party external URL/,
      );
    }
  });
});
