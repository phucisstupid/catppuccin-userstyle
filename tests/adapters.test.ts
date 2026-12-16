import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADAPTER_METADATA,
  CUSTOM_ADAPTERS,
  PRIMARY_SITE_COUNT,
  findAdapterForHost,
  findMatchingStylesForUrl,
  getAdapterById,
  getAdapterMetadataById,
  getCustomAdapterById,
  minifyCss,
  renderAdapterCss,
} from '../src/adapters/index';
import { createDefaultSettings } from '../src/shared/defaults';
import {
  CURATED_IFRAME_PATTERNS_BY_ADAPTER,
  computeCuratedFramesMatchPatterns,
} from '../src/shared/prepaint';
import {
  FLAVOR_IDS,
  getFlavorPalette,
  getPaletteCssVariables,
} from '../src/shared/palette';
import { resolveEffectiveConfig } from '../src/shared/storage';
import { instantiateStyleBundle } from '../src/shared/style-template';
import type {
  AdapterRenderContext,
  CompiledStyleBundle,
  FlavorId,
} from '../src/shared/types';

const EMITTED_CTP_VARS = new Set(
  Object.keys(getPaletteCssVariables('mocha', 'mauve')),
);

function makeRenderContext(
  hostname: string,
  flavor: FlavorId,
  accent: 'mauve' | 'blue' = flavor === 'latte' ? 'blue' : 'mauve',
): AdapterRenderContext {
  const settings = { ...createDefaultSettings(), flavor, accent };
  const effectiveConfig = resolveEffectiveConfig(
    settings,
    hostname,
    flavor !== 'latte',
  );
  const palette = getFlavorPalette(flavor, effectiveConfig.oledCrust);
  return {
    hostname,
    flavor,
    accent,
    isDark: effectiveConfig.isDark,
    oledCrust: effectiveConfig.oledCrust,
    palette,
    settings,
    effectiveConfig,
  };
}

function assertBalancedCssSyntax(css: string, label: string): void {
  let braceDepth = 0;
  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inComment = false;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    const next = css[i + 1];

    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === '/' && next === '*') {
      inComment = true;
      i++;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      expect(braceDepth, `${label}: unmatched closing brace at ${i}`).toBeGreaterThanOrEqual(0);
    } else if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      expect(parenDepth, `${label}: unmatched closing paren at ${i}`).toBeGreaterThanOrEqual(0);
    }
  }

  expect(inComment, `${label}: unclosed comment`).toBe(false);
  expect(inSingle, `${label}: unclosed single quote`).toBe(false);
  expect(inDouble, `${label}: unclosed double quote`).toBe(false);
  expect(braceDepth, `${label}: unbalanced braces`).toBe(0);
  expect(parenDepth, `${label}: unbalanced parens`).toBe(0);
}

describe('130-entry curated catalog & custom adapter registry', () => {
  it('exposes 130 catalog entries (128 upstream + 2 custom = 129 primary sites + 1 overlay)', () => {
    expect(ADAPTER_METADATA).toHaveLength(130);
    expect(PRIMARY_SITE_COUNT).toBe(129);

    const upstreamEntries = ADAPTER_METADATA.filter((m) => m.source === 'upstream');
    const customEntries = ADAPTER_METADATA.filter((m) => m.source === 'custom');
    const overlayEntries = ADAPTER_METADATA.filter((m) => m.overlayOnly === true);
    const caveatEntries = ADAPTER_METADATA.filter((m) => Boolean(m.caveat));

    expect(upstreamEntries).toHaveLength(128);
    expect(customEntries.map((m) => m.id).sort()).toEqual(['discord', 'gitlab']);
    expect(overlayEntries.map((m) => m.id)).toEqual(['seventv-twitch']);
    expect(caveatEntries.map((m) => m.id).sort()).toEqual(['google', 'linkedin', 'tuta']);
    expect(getAdapterMetadataById('google-gemini')?.caveat).toBeUndefined();
    expect(getAdapterMetadataById('listenbrainz')?.caveat).toBeUndefined();
    expect(getAdapterMetadataById('spotify-web')?.caveat).toBeUndefined();

    // Every entry has unique id, light support, and lookup consistency
    expect(new Set(ADAPTER_METADATA.map((m) => m.id)).size).toBe(130);
    for (const meta of ADAPTER_METADATA) {
      expect(getAdapterMetadataById(meta.id)).toBe(meta);
      expect(meta.supportsLight).toBe(true);
    }

    // YouTube uses PR #2341 + 2026 v2_0 Fix; Gmail uses GM3 Fix with caveat resolved
    expect(getAdapterMetadataById('youtube')?.upstreamRef).toBe('PR #2341 + 2026 v2_0 Fix');
    expect(getAdapterMetadataById('gmail')?.upstreamRef).toBe('GM3 Fix');
    expect(getAdapterMetadataById('gmail')?.caveat).toBeUndefined();

    // Only discord & gitlab are inline custom adapters
    expect(CUSTOM_ADAPTERS.map((a) => a.id).sort()).toEqual(['discord', 'gitlab']);
    expect(getCustomAdapterById('discord')?.source).toBe('custom');
    expect(getCustomAdapterById('gitlab')?.source).toBe('custom');
    expect(getAdapterById('discord')).toBe(getCustomAdapterById('discord'));
    expect(getCustomAdapterById('github')).toBeUndefined();

    // Every key in CURATED_IFRAME_PATTERNS_BY_ADAPTER must exist in ADAPTER_METADATA
    const validIds = new Set(ADAPTER_METADATA.map((m) => m.id));
    const iframeAdapterIds = Object.keys(CURATED_IFRAME_PATTERNS_BY_ADAPTER);
    expect(iframeAdapterIds.length).toBeGreaterThan(0);
    for (const adapterId of iframeAdapterIds) {
      expect(
        validIds.has(adapterId),
        `Nonexistent adapter ID "${adapterId}" in CURATED_IFRAME_PATTERNS_BY_ADAPTER`,
      ).toBe(true);
    }

    // Default curated-frame patterns MUST be strictly the 11 dedicated iframe host/path patterns
    // (zero top-frame double-eval wildcards like *://github.com/* or *://*.google.com/*, zero unmatched hosts)
    const defaultCuratedFrames = computeCuratedFramesMatchPatterns(createDefaultSettings());
    expect(defaultCuratedFrames).toEqual([
      '*://discord.com/widget*',
      '*://discuss.dev.twitch.com/embed/topics*',
      '*://interactive-examples.mdn.mozilla.net/*',
      '*://notebooks.githubusercontent.com/*',
      '*://ogs.google.com/*',
      '*://open.spotify.com/embed/*',
      '*://viewscreen.githubusercontent.com/*',
      '*://youtube.com/embed/*',
      '*://*.youtube.com/embed/*',
      '*://youtube.com/live_chat*',
      '*://*.youtube.com/live_chat*',
    ].sort());

    // Behavioral proof: disabling every adapter in ADAPTER_METADATA yields 0 curated-frame match patterns
    const allDisabledSettings = {
      ...createDefaultSettings(),
      disabledAdapters: ADAPTER_METADATA.map((m) => m.id),
    };
    expect(computeCuratedFramesMatchPatterns(allDisabledSettings)).toEqual([]);

    // Disabling all Google adapters removes ogs.google.com cleanly
    const googleDisabled = {
      ...createDefaultSettings(),
      disabledAdapters: ['google', 'gmail', 'google-drive', 'google-gemini', 'google-photos'],
    };
    const nonGoogleFrames = computeCuratedFramesMatchPatterns(googleDisabled);
    expect(nonGoogleFrames.some((p) => p.includes('ogs.google.com'))).toBe(false);
    // Disabling youtube removes embed & live_chat; disabling mdn removes interactive-examples; disabling twitch removes discuss.dev.twitch.com
    const ymtDisabled = computeCuratedFramesMatchPatterns({
      ...createDefaultSettings(),
      disabledAdapters: ['youtube', 'mdn', 'twitch'],
    });
    for (const removed of [
      'youtube.com/embed',
      'youtube.com/live_chat',
      'interactive-examples.mdn.mozilla.net',
      'discuss.dev.twitch.com',
    ]) {
      expect(ymtDisabled.some((p) => p.includes(removed))).toBe(false);
    }
    for (const unmatched of [
      'render.githubusercontent.com',
      'contacts.google.com',
      'calendar.google.com',
      'docs.google.com',
    ]) {
      expect(defaultCuratedFrames.some((p) => p.includes(unmatched))).toBe(false);
    }
  });
});

describe('findMatchingStylesForUrl & findAdapterForHost (130-entry fast URL matcher)', () => {
  it('matches major upstream & custom URLs accurately, including iframes, regexps, and multi-TLD Google', () => {
    const cases: Array<[string, string, 'upstream' | 'custom']> = [
      ['https://github.com/catppuccin/userstyles', 'github', 'upstream'],
      ['https://gist.github.com/octocat/123', 'github', 'upstream'],
      [
        'https://viewscreen.githubusercontent.com/markdown/mermaid?color_mode=dark',
        'github',
        'upstream',
      ],
      ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube', 'upstream'],
      ['https://www.reddit.com/r/unixporn/', 'reddit', 'upstream'],
      ['https://old.reddit.com/r/catppuccin/', 'reddit', 'upstream'],
      ['https://en.wikipedia.org/wiki/Catppuccin', 'wikipedia', 'upstream'],
      ['https://stackoverflow.com/questions/1', 'stack-overflow', 'upstream'],
      ['https://developer.mozilla.org/en-US/docs/Web/CSS', 'mdn', 'upstream'],
      ['https://news.ycombinator.com/news', 'hacker-news', 'upstream'],
      ['https://duckduckgo.com/?q=catppuccin', 'duckduckgo', 'upstream'],
      ['https://chatgpt.com/', 'chatgpt', 'upstream'],
      ['https://x.com/home', 'twitter', 'upstream'],
      ['https://www.google.com/search?q=catppuccin', 'google', 'upstream'],
      ['https://www.google.co.uk/search?q=catppuccin', 'google', 'upstream'],
      ['https://www.google.de/search?q=catppuccin', 'google', 'upstream'],
      ['https://drive.google.com/drive/my-drive', 'google-drive', 'upstream'],
      ['https://photos.google.com/', 'google-photos', 'upstream'],
      ['https://gemini.google.com/app', 'google-gemini', 'upstream'],
      ['https://mail.google.com/mail/u/0/#inbox', 'gmail', 'upstream'],
      ['http://localhost:8384/', 'syncthing', 'upstream'],
      ['http://127.0.0.1:9090/', 'invokeai', 'upstream'],
      ['https://discord.com/channels/@me', 'discord', 'custom'],
      ['https://ptb.discord.com/channels/@me', 'discord', 'custom'],
      ['https://gitlab.com/explore', 'gitlab', 'custom'],
    ];

    for (const [url, expectedId, expectedSource] of cases) {
      const res = findMatchingStylesForUrl(url);
      expect(res.primary?.id, `Expected "${url}" -> "${expectedId}"`).toBe(expectedId);
      expect(res.primary?.source, `Expected source "${expectedSource}" for ${url}`).toBe(
        expectedSource,
      );
      if (expectedSource === 'upstream') {
        expect(res.upstreamIds).toContain(expectedId);
        expect(res.customAdapter).toBeNull();
      } else {
        expect(res.customAdapter?.id).toBe(expectedId);
      }
    }
  });

  it('layers Twitch + 7TV overlay cleanly without hijacking primary, while 7tv.app stays primary seventv', () => {
    const twitchRes = findMatchingStylesForUrl('https://www.twitch.tv/shroud');
    expect(twitchRes.primary?.id).toBe('twitch');
    expect(twitchRes.overlays.map((o) => o.id)).toEqual(['seventv-twitch']);
    expect(twitchRes.upstreamIds).toEqual(['twitch', 'seventv-twitch']);

    // Disabling seventv-twitch keeps primary twitch intact
    const twitchOnly = findMatchingStylesForUrl('https://www.twitch.tv/shroud', ['seventv-twitch']);
    expect(twitchOnly.primary?.id).toBe('twitch');
    expect(twitchOnly.overlays).toEqual([]);
    expect(twitchOnly.upstreamIds).toEqual(['twitch']);

    // Disabling twitch still allows overlay-only tracking without promoting overlay to primary
    const overlayOnly = findMatchingStylesForUrl('https://www.twitch.tv/shroud', ['twitch']);
    expect(overlayOnly.primary).toBeNull();
    expect(overlayOnly.overlays.map((o) => o.id)).toEqual(['seventv-twitch']);

    // 7tv.app matches primary seventv with no overlays
    const stvRes = findMatchingStylesForUrl('https://7tv.app/emotes');
    expect(stvRes.primary?.id).toBe('seventv');
    expect(stvRes.overlays).toEqual([]);
    expect(stvRes.upstreamIds).toEqual(['seventv']);
  });

  it('excludes Google Docs/Sheets/Slides/Maps from Google Search and rejects non-matching/non-web inputs', () => {
    for (const excluded of [
      'https://docs.google.com/document/d/123',
      'https://sheets.google.com/spreadsheets/d/123',
      'https://slides.google.com/presentation/d/123',
      'https://maps.google.com/maps?q=tokyo',
      'https://earth.google.com/web/',
    ]) {
      const res = findMatchingStylesForUrl(excluded);
      expect(res.primary?.id, `${excluded} must NOT match google search`).not.toBe('google');
    }

    for (const nonMatch of [
      'https://mygithub.com/',
      'https://notreddit.com/',
      'https://example.com/',
      'chrome://extensions',
      'about:blank',
      '',
    ]) {
      expect(findMatchingStylesForUrl(nonMatch).primary).toBeNull();
    }

    // Case-insensitive disabledAdapters
    expect(findMatchingStylesForUrl('https://github.com/', ['GITHUB']).primary).toBeNull();
    expect(findAdapterForHost('github.com')?.id).toBe('github');
    expect(findAdapterForHost('about:blank')).toBeNull();
    expect(findAdapterForHost('javascript:alert(1)')).toBeNull();
  });

  it('meets < 0.2ms per lookup performance budget across 130 catalog entries', () => {
    const urls = [
      'https://github.com/catppuccin/userstyles',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.twitch.tv/shroud',
      'https://www.google.co.uk/search?q=catppuccin',
      'https://example.com/unadapted',
    ];
    // Warm up
    for (const u of urls) findMatchingStylesForUrl(u);

    const iterations = 200;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      findMatchingStylesForUrl(urls[i % urls.length]!);
    }
    const avgMs = (performance.now() - t0) / iterations;
    expect(avgMs).toBeLessThan(0.2);
  });
});

describe('Polished custom adapters (Discord & GitLab) CSS safety & !important specificity', () => {
  const FORBIDDEN_HASH_PATTERNS: Array<{ name: string; regex: RegExp }> = [
    { name: 'Emotion/MUI .css-* hash', regex: /\.css-[a-z0-9_-]+/i },
    { name: 'styled-components .sc-* hash', regex: /\.sc-[a-z0-9_-]+/i },
    { name: 'Meta/StyleX .x1* hash', regex: /\.x1[a-z0-9]{4,}/ },
    { name: 'React Native Web .r-* hash', regex: /\.r-[a-z0-9]{4,}/ },
  ];

  it('renders clean, balanced, hash-free, media-safe CSS with !important root vars across all 4 flavors', () => {
    for (const adapter of CUSTOM_ADAPTERS) {
      const host = adapter.hosts[0]!;

      for (const flavor of FLAVOR_IDS) {
        const ctx = makeRenderContext(host, flavor);
        const css = renderAdapterCss(adapter, ctx);
        const label = `${adapter.id}[${flavor}]`;

        expect(css.length, `${label}: non-empty`).toBeGreaterThan(500);
        expect(css.length, `${label}: compact (< 25 KB)`).toBeLessThan(25_000);
        assertBalancedCssSyntax(css, label);

        // Must enforce !important on root CSS custom properties to beat late-loaded chunks
        expect(css, `${label}: root CSS variables must use !important`).toMatch(
          /--[a-z0-9-]+:[^;}]*!important/i,
        );
        expect(css, `${label}: color-scheme must use !important`).toMatch(
          /color-scheme:(?:dark|light)\s*!important/i,
        );

        // Zero filter:invert and zero forbidden hashed selectors
        expect(css).not.toMatch(/filter\s*:\s*invert/i);
        for (const { name, regex } of FORBIDDEN_HASH_PATTERNS) {
          expect(css, `${label}: contains forbidden ${name}`).not.toMatch(regex);
        }

        // Every var(--ctp-*) referenced must exist in palette.ts
        const varMatches = css.match(/var\(\s*(--ctp-[a-z0-9-]+)/g) ?? [];
        expect(varMatches.length).toBeGreaterThan(10);
        for (const rawMatch of varMatches) {
          const varName = rawMatch.replace(/^var\(\s*/, '');
          expect(
            EMITTED_CTP_VARS.has(varName),
            `${label}: unemitted CSS variable "${varName}"`,
          ).toBe(true);
        }
      }
    }
  });

  it('minifies CSS cleanly while preserving strings and calc() expressions', () => {
    const sample = `
      /* comment */
      body {
        width: calc(100% - 12px);
        content: "hello { world }";
        color: var(--ctp-text);
      }
    `;
    const min = minifyCss(sample);
    expect(min).not.toContain('comment');
    expect(min).toContain('calc(100% - 12px)');
    expect(min).toContain('"hello { world }"');
    assertBalancedCssSyntax(min, 'minifyCss');
  });

  it('verifies Round 2 site-fidelity upgrades: 9 upstream PRs, hardened Gmail newsletters, Discord Visual Refresh & GitLab Pajamas 17/18', () => {
    const readCompiled = (id: string): CompiledStyleBundle =>
      JSON.parse(
        fs.readFileSync(
          path.join(process.cwd(), 'generated', 'styles', `${id}.json`),
          'utf8',
        ),
      ) as CompiledStyleBundle;

    // 1. Discord 2025/2026 Visual Refresh tokens
    const discordMocha = renderAdapterCss(
      getCustomAdapterById('discord')!,
      makeRenderContext('discord.com', 'mocha'),
    );
    for (const tok of [
      '--bg-mod-normal',
      '--background-code',
      '--background-surface-low',
      '--background-surface-lower',
      '--chat-background',
      '--text-feedback-positive',
      '--text-feedback-warning',
      '--text-feedback-critical',
      '--text-feedback-info',
      '--icon-primary',
      '--icon-secondary',
      '--icon-muted',
    ]) {
      expect(discordMocha, `discord missing ${tok}`).toContain(tok);
    }

    // 2. GitLab Pajamas 17/18 semantic tokens
    const gitlabMocha = renderAdapterCss(
      getCustomAdapterById('gitlab')!,
      makeRenderContext('gitlab.com', 'mocha'),
    );
    for (const tok of [
      '--gl-background-color-overlay',
      '--gl-status-info-background-color',
      '--gl-status-success-text-color',
      '--gl-status-warning-icon-color',
      '--gl-status-danger-background-color',
      '--gl-status-neutral-text-color',
    ]) {
      expect(gitlabMocha, `gitlab missing ${tok}`).toContain(tok);
    }

    // 3. All 9 upstream PR fixes + hardened Gmail across Mocha & Latte
    const checks: Array<{
      id: string;
      url: string;
      flavor: FlavorId;
      mustContain: readonly string[];
    }> = [
      {
        id: 'twitter',
        url: 'https://x.com/home',
        flavor: 'mocha',
        mustContain: ['[data-sonner-toast]'],
      },
      {
        id: 'google-drive',
        url: 'https://drive.google.com/drive/my-drive',
        flavor: 'mocha',
        mustContain: ['.a-WErN3d-OEtP0'],
      },
      {
        id: 'ollama',
        url: 'https://ollama.com/library',
        flavor: 'mocha',
        mustContain: ['--color-ink', '--color-paper'],
      },
      {
        id: 'duckduckgo',
        url: 'https://duckduckgo.com/?q=catppuccin',
        flavor: 'mocha',
        mustContain: ['--ds-'],
      },
      {
        id: 'wikipedia',
        url: 'https://en.wikipedia.org/wiki/Catppuccin',
        flavor: 'mocha',
        mustContain: ['.mw-mmv-pre-image'],
      },
      {
        id: 'google-gemini',
        url: 'https://gemini.google.com/app',
        flavor: 'mocha',
        mustContain: ['--lumi-sys-color--'],
      },
      {
        id: 'listenbrainz',
        url: 'https://listenbrainz.org/',
        flavor: 'mocha',
        mustContain: ['#1e1e2e'],
      },
      {
        id: 'spotify-web',
        url: 'https://open.spotify.com/',
        flavor: 'latte',
        mustContain: ['.encore-bright-accent-set', '#eff1f5'],
      },
      {
        id: 'google',
        url: 'https://ogs.google.com/u/0/widget/app',
        flavor: 'mocha',
        mustContain: ['.SSPGKf', '.EHzcec'],
      },
      {
        id: 'gmail',
        url: 'https://mail.google.com/mail/u/0/#inbox',
        flavor: 'mocha',
        mustContain: ['rgb(255,255,255)'],
      },
    ];

    for (const c of checks) {
      const host = new URL(c.url).hostname;
      const css = instantiateStyleBundle(
        readCompiled(c.id),
        c.flavor,
        c.flavor === 'latte' ? 'blue' : 'mauve',
        c.url,
        host,
      );
      expect(css.length, `${c.id} (${c.flavor}) non-empty`).toBeGreaterThan(500);
      for (const needle of c.mustContain) {
        expect(css, `${c.id} (${c.flavor}) missing "${needle}"`).toContain(needle);
      }
    }
  });
});
