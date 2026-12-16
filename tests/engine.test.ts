// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTR_BG,
  ATTR_BORDER,
  ATTR_FG,
  ATTR_TINT,
  AdaptiveHarmonizer,
  buildAdaptiveCss,
  classifyElementColors,
  isLightPastelRgb,
  isNeutralRgb,
  mapRgbToTintHue,
  parseCssColor,
} from '../src/content/adaptive';
import {
  ContentThemeController,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
  STYLE_ELEMENT_ID,
  STYLE_MANAGED_ATTR,
  StyleInjector,
  buildInstantBackdropCss,
  composeThemeCss,
  composeUpstreamThemeCss,
  createContentController,
  detectPageNonce,
  resolveActiveEngine,
  shouldBootstrapFrame,
  type FallbackTransport,
} from '../src/content/index';
import {
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';
import {
  PALETTES,
  contrastRatio,
  getFlavorPalette,
  getPaletteCssVariables,
} from '../src/shared/palette';
import { resolveEffectiveConfig } from '../src/shared/storage';
import type {
  ExtensionSettings,
  SiteAdapter,
  SiteAdapterMetadata,
} from '../src/shared/types';

function assertBalancedBraces(css: string): void {
  let depth = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    expect(depth).toBeGreaterThanOrEqual(0);
  }
  expect(depth).toBe(0);
}

function resetDom(): void {
  document.documentElement.innerHTML = '<head></head><body></body>';
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name);
  }
}

describe('StyleInjector (zero-FOUC, hot-swap, CSP fallback, teardown)', () => {
  beforeEach(() => {
    resetDom();
  });

  afterEach(() => {
    resetDom();
  });

  it('mounts <style id="ctp-ext-style"> onto document.documentElement at document_start BEFORE document.head exists', () => {
    // Simulate document_start where <head> and <body> do not exist yet
    while (document.documentElement.firstChild) {
      document.documentElement.removeChild(document.documentElement.firstChild);
    }
    expect(document.head).toBeNull();

    const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
    const css = ':root{--ctp-base:#1e1e2e;}body{background:var(--ctp-base);}';
    const res = injector.applyCss(css, {
      flavor: 'mocha',
      accent: 'mauve',
      engine: 'curated',
      isDark: true,
    });

    const styleEl = document.getElementById(STYLE_ELEMENT_ID);
    expect(styleEl).not.toBeNull();
    expect(styleEl?.tagName).toBe('STYLE');
    expect(styleEl?.getAttribute(STYLE_MANAGED_ATTR)).toBe('1');
    expect(styleEl?.parentNode).toBe(document.documentElement);
    expect(styleEl?.textContent).toBe(css);
    expect(res.changed).toBe(true);
    expect(res.blockedByCsp).toBe(false);
    expect(res.usingFallback).toBe(false);
    expect(res.bytes).toBe(new TextEncoder().encode(css).byteLength);

    // Root theme metadata attributes stamped
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');
    expect(document.documentElement.getAttribute(ROOT_ATTR_ACCENT)).toBe('mauve');
    expect(document.documentElement.getAttribute(ROOT_ATTR_ENGINE)).toBe('curated');
    expect(document.documentElement.getAttribute(ROOT_ATTR_DARK)).toBe('true');

    // Once <head> mounts and author styles appear, ensureIntact() places #ctp-ext-style at end of <head>
    const head = document.createElement('head');
    const authorStyle = document.createElement('style');
    authorStyle.textContent = 'body{background:#fff;}';
    head.appendChild(authorStyle);
    document.documentElement.insertBefore(head, document.documentElement.firstChild);

    injector.ensureIntact();
    expect(styleEl?.parentNode).toBe(document.head);
    expect(document.head?.lastElementChild).toBe(styleEl);

    injector.teardown();
  });

  it('copies existing page CSP nonce, hot-swaps in place, and tears down cleanly with zero residue', () => {
    const pageStyle = document.createElement('style');
    pageStyle.setAttribute('nonce', 'csp-nonce-xyz');
    document.head.appendChild(pageStyle);
    expect(detectPageNonce(document)).toBe('csp-nonce-xyz');

    const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
    const css1 = ':root{--ctp-base:#1e1e2e;}';
    const css2 = ':root{--ctp-base:#eff1f5;}';

    const first = injector.applyCss(css1, {
      flavor: 'mocha',
      accent: 'mauve',
      engine: 'curated',
      isDark: true,
    });
    expect(first.changed).toBe(true);

    const styleEl = document.getElementById(STYLE_ELEMENT_ID);
    expect(styleEl?.getAttribute('nonce')).toBe('csp-nonce-xyz');

    // Identical apply is a fast no-op
    const same = injector.applyCss(css1);
    expect(same.changed).toBe(false);

    // Hot-swap updates same <style> element without duplicates
    const second = injector.applyCss(css2, {
      flavor: 'latte',
      accent: 'blue',
      engine: 'adaptive',
      isDark: false,
    });
    expect(second.changed).toBe(true);
    expect(document.querySelectorAll(`#${STYLE_ELEMENT_ID}`)).toHaveLength(1);
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(css2);
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');
    expect(document.documentElement.getAttribute(ROOT_ATTR_DARK)).toBe('false');

    // Teardown removes <style> AND all data-ctp-* attributes
    injector.teardown();
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(document.querySelector(`[${STYLE_MANAGED_ATTR}]`)).toBeNull();
    expect(document.documentElement.hasAttribute(ROOT_ATTR_FLAVOR)).toBe(false);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_ACCENT)).toBe(false);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_ENGINE)).toBe(false);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_DARK)).toBe(false);
    expect(injector.getStyleBytes()).toBe(0);
  });

  it('triggers background CSP fallback when <style> sheet is blocked and cleans up via previousCss', async () => {
    const insertCalls: Array<{ css: string; previousCss?: string }> = [];
    const removeCalls: Array<{ previousCss?: string }> = [];

    const transport: FallbackTransport = {
      async insertCss(css, previousCss) {
        insertCalls.push({ css, previousCss });
        return { ok: true, bytes: new TextEncoder().encode(css).byteLength };
      },
      async removeCss(previousCss) {
        removeCalls.push({ previousCss });
        return { ok: true, removed: true };
      },
    };

    // Simulate a strict CSP blocking <style> by returning null for styleEl.sheet
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options);
        if (tagName.toLowerCase() === 'style') {
          Object.defineProperty(el, 'sheet', {
            configurable: true,
            get: () => null,
          });
        }
        return el;
      }) as typeof document.createElement);

    try {
      const injector = new StyleInjector({
        doc: document,
        fallbackTransport: transport,
        disableOrderGuard: true,
      });

      const css1 = ':root{--ctp-base:#1e1e2e;}';
      const css2 = ':root{--ctp-base:#24273a;}';

      const r1 = injector.applyCss(css1, {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });
      await injector.flushFallback();

      expect(r1.blockedByCsp).toBe(true);
      expect(r1.usingFallback).toBe(true);
      expect(injector.isUsingCspFallback()).toBe(true);
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
      expect(insertCalls).toEqual([{ css: css1, previousCss: undefined }]);

      // Subsequent hot-swap passes previousCss to fallback transport
      const r2 = injector.applyCss(css2);
      await injector.flushFallback();
      expect(r2.usingFallback).toBe(true);
      expect(insertCalls).toEqual([
        { css: css1, previousCss: undefined },
        { css: css2, previousCss: css1 },
      ]);

      // Teardown removes active fallback CSS
      injector.teardown();
      await injector.flushFallback();
      expect(removeCalls).toEqual([{ previousCss: css2 }]);
      expect(injector.getLastFallbackCss()).toBeNull();
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe('Adaptive theming engine (Layer A CSS + Layer B harmonizer)', () => {
  beforeEach(() => {
    resetDom();
  });

  afterEach(() => {
    resetDom();
  });

  it('emits valid, balanced Layer A CSS with zero filter:invert, media protection, and only known --ctp-* vars', () => {
    const settings = createDefaultSettings();
    const emittedVars = new Set(Object.keys(getPaletteCssVariables('mocha', 'mauve')));

    for (const flavor of ['latte', 'mocha'] as const) {
      const config = resolveEffectiveConfig(
        { ...settings, flavor },
        'example.com',
        flavor !== 'latte',
      );
      const css = buildAdaptiveCss(config);
      assertBalancedBraces(css);

      // Must NEVER use filter: invert hacks
      expect(css).not.toMatch(/filter\s*:\s*invert/i);
      // Must NOT slap flat mantle boxes onto nested <header>/<nav>/<footer>/<aside> landmarks
      expect(css).not.toMatch(/header[^\{]*aside[^\{]*\{[^}]*background-color\s*:\s*var\(--ctp-bg-mantle\)/i);
      // Must include data-ctp-tint rules for light-pastel callout rescue
      expect(css).toContain(`[${ATTR_TINT}="blue"]`);
      expect(css).toContain(`[${ATTR_TINT}="yellow"]`);
      expect(css).toContain(`[${ATTR_TINT}="red"]`);
      expect(css).toContain(`[${ATTR_TINT}="green"]`);
      // Must preserve media/SVG elements via :not(...) guards
      expect(css).toContain(':not(img):not(picture):not(video):not(canvas)');
      expect(css).toContain(':not(svg)');

      // Every var(--ctp-*) referenced must be emitted by palette.ts
      const refs = css.match(/var\((--ctp-[a-z0-9-]+)\)/g) ?? [];
      expect(refs.length).toBeGreaterThan(15);
      for (const ref of refs) {
        const varName = ref.slice(4, -1);
        expect(emittedVars.has(varName), `Unknown CSS var ${varName}`).toBe(true);
      }
    }
  });

  it('parses CSS colors accurately across rgb/rgba, CSS Color 4, srgb, hex, and named colors', () => {
    expect(parseCssColor('rgb(30, 30, 46)')).toEqual({ r: 30, g: 30, b: 46, a: 1 });
    expect(parseCssColor('rgba(255, 128, 0, 0.5)')).toEqual({ r: 255, g: 128, b: 0, a: 0.5 });
    expect(parseCssColor('rgb(255 0 128 / 50%)')).toEqual({ r: 255, g: 0, b: 128, a: 0.5 });
    expect(parseCssColor('color(srgb 1 0.5 0)')).toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseCssColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor('#1e1e2e')).toEqual({ r: 30, g: 30, b: 46, a: 1 });
    expect(parseCssColor('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseCssColor('none')).toBeNull();
    expect(parseCssColor('')).toBeNull();
  });

  it('harmonizes neutral light surfaces, preserves saturated brand accents, and enforces WCAG AA contrast', () => {
    const mocha = PALETTES.mocha;
    const latte = PALETTES.latte;

    expect(isNeutralRgb([255, 255, 255])).toBe(true);
    expect(isNeutralRgb([30, 34, 42])).toBe(true);
    expect(isNeutralRgb([37, 99, 235])).toBe(false);

    // 1. Classic light-mode card (#ffffff bg, #222222 text) in Mocha
    const lightCard = classifyElementColors({
      bg: { r: 255, g: 255, b: 255, a: 1 },
      fg: { r: 34, g: 34, b: 34, a: 1 },
      border: { r: 210, g: 214, b: 220, a: 1 },
      hasVisibleBorder: true,
      effectiveParentBgRgb: mocha.colors.base.rgb,
      palette: mocha,
      contrastBoost: true,
    });
    expect(lightCard.bgTier).toBe('base');
    expect(lightCard.fgTier).toBe('text');
    expect(lightCard.borderTier).not.toBeNull();
    expect(contrastRatio(mocha.colors.text.rgb, lightCard.resolvedSurfaceRgb)).toBeGreaterThanOrEqual(4.5);

    // 2. Deliberate saturated brand button (#2563eb bg, #ffffff text) stays intact!
    const brandButton = classifyElementColors({
      bg: { r: 37, g: 99, b: 235, a: 1 },
      fg: { r: 255, g: 255, b: 255, a: 1 },
      border: null,
      hasVisibleBorder: false,
      effectiveParentBgRgb: mocha.colors.base.rgb,
      palette: mocha,
      contrastBoost: true,
    });
    expect(brandButton.bgTier).toBeNull();
    expect(brandButton.fgTier).toBeNull();

    // 3. Low-contrast dark blue text (#102060) on Mocha dark surface gets remapped to readable Catppuccin hue
    const unreadableBlue = classifyElementColors({
      bg: null,
      fg: { r: 16, g: 32, b: 96, a: 1 },
      border: null,
      hasVisibleBorder: false,
      effectiveParentBgRgb: mocha.colors.base.rgb,
      palette: mocha,
      contrastBoost: true,
    });
    expect(unreadableBlue.fgTier).toBe('blue');
    expect(contrastRatio(mocha.colors.blue.rgb, mocha.colors.base.rgb)).toBeGreaterThanOrEqual(4.5);

    // 4. Dark-mode card (#121212 bg, #f5f5f5 text) harmonized into Latte light theme
    const darkCardOnLatte = classifyElementColors({
      bg: { r: 18, g: 18, b: 18, a: 1 },
      fg: { r: 245, g: 245, b: 245, a: 1 },
      border: null,
      hasVisibleBorder: false,
      effectiveParentBgRgb: latte.colors.base.rgb,
      palette: latte,
      contrastBoost: true,
    });
    expect(darkCardOnLatte.bgTier).toBe('base');
    expect(darkCardOnLatte.fgTier).toBe('text');

    // 5. Monotonic surface depth hierarchy on Mocha (light site): chrome -> mantle, elevated #f6f8fa -> surface0
    const chromeBar = classifyElementColors({
      bg: { r: 246, g: 248, b: 250, a: 1 }, // #f6f8fa
      fg: { r: 31, g: 35, b: 40, a: 1 },
      border: null,
      hasVisibleBorder: false,
      effectiveParentBgRgb: mocha.colors.base.rgb,
      palette: mocha,
      contrastBoost: true,
      surfaceRole: 'chrome',
    });
    expect(chromeBar.bgTier).toBe('mantle');

    const elevatedCard = classifyElementColors({
      bg: { r: 246, g: 248, b: 250, a: 1 }, // #f6f8fa
      fg: { r: 31, g: 35, b: 40, a: 1 },
      border: null,
      hasVisibleBorder: false,
      effectiveParentBgRgb: mocha.colors.base.rgb,
      palette: mocha,
      contrastBoost: true,
      surfaceRole: 'elevated',
    });
    expect(elevatedCard.bgTier).toBe('surface0');

    // 6. Light-pastel blowout rescue (#e8f0fe, #fef7e0, #fce8e6, #e6f4ea, #f3e8ff) on Mocha
    const pastelCases: Array<[[number, number, number], string]> = [
      [[232, 240, 254], 'blue'],   // #e8f0fe info banner
      [[254, 247, 224], 'yellow'], // #fef7e0 warning callout
      [[252, 232, 230], 'red'],    // #fce8e6 error alert
      [[230, 244, 234], 'green'],  // #e6f4ea success notice
      [[243, 232, 255], 'mauve'],  // #f3e8ff purple callout
    ];
    for (const [rgb, expectedHue] of pastelCases) {
      expect(isLightPastelRgb(rgb)).toBe(true);
      expect(mapRgbToTintHue(rgb)).toBe(expectedHue);
      const classified = classifyElementColors({
        bg: { r: rgb[0], g: rgb[1], b: rgb[2], a: 1 },
        fg: { r: 30, g: 30, b: 30, a: 1 },
        border: null,
        hasVisibleBorder: false,
        effectiveParentBgRgb: mocha.colors.base.rgb,
        palette: mocha,
        contrastBoost: true,
      });
      expect(classified.tintHue).toBe(expectedHue);
      expect(classified.bgTier).toBeNull();
      expect(classified.fgTier).not.toBeNull();
    }
    // Mid-luminance brand CTA button must NOT be misclassified as light pastel
    expect(isLightPastelRgb([26, 115, 232])).toBe(false);
    expect(isLightPastelRgb([22, 163, 74])).toBe(false);
  });

  it('harmonizes DOM cards while strictly preserving <img>, <video>, <canvas>, <svg>, and cleans up on teardown', () => {
    document.body.innerHTML = `
      <main>
        <header id="nav-bar" style="background-color: rgb(255, 255, 255); border-bottom: 1px solid rgb(208, 215, 222);">
          <span style="color: rgb(31, 35, 40);">Header</span>
        </header>
        <div id="card" style="background-color: rgb(255, 255, 255); color: rgb(24, 24, 24); border: 1px solid rgb(200, 200, 200);">
          <p id="para" style="color: rgb(30, 30, 30);">Sample light text</p>
          <div id="info-banner" style="background-color: rgb(232, 240, 254); color: rgb(26, 54, 93);">Info notice</div>
          <button id="brand-btn" style="background-color: rgb(37, 99, 235); color: rgb(255, 255, 255);">Primary</button>
          <table><tr><td id="row-cell" style="border-bottom: 1px solid rgb(216, 222, 228); color: rgb(31, 35, 40);">Cell</td></tr></table>
        </div>
        <img id="photo" src="data:image/png;base64,iVBORw0KGgo=" style="background-color: rgb(255, 255, 255);" />
        <video id="vid" style="background-color: rgb(255, 255, 255);"></video>
        <canvas id="cnv" style="background-color: rgb(255, 255, 255);"></canvas>
        <svg id="chart" xmlns="http://www.w3.org/2000/svg" style="background-color: rgb(255, 255, 255);">
          <path id="chart-path" d="M0 0h10v10z" style="color: rgb(0, 0, 0);" />
        </svg>
      </main>
    `;

    const settings = createDefaultSettings();
    const config = resolveEffectiveConfig(settings, 'example.com', true);
    const palette = getFlavorPalette('mocha');

    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(config, palette);
    const processed = harmonizer.flushSync();

    expect(processed).toBeGreaterThan(0);
    expect(harmonizer.getStyledCount()).toBeGreaterThan(0);

    // Card, paragraph, and single-sided border-bottom nav/table cell harmonized
    const navBar = document.getElementById('nav-bar')!;
    const rowCell = document.getElementById('row-cell')!;
    const card = document.getElementById('card')!;
    const para = document.getElementById('para')!;
    const infoBanner = document.getElementById('info-banner')!;
    const brandBtn = document.getElementById('brand-btn')!;
    expect(navBar.getAttribute(ATTR_BORDER)).toBeTruthy();
    expect(rowCell.getAttribute(ATTR_BORDER)).toBeTruthy();
    expect(card.getAttribute(ATTR_BG)).toBe('base');
    expect(card.getAttribute(ATTR_FG)).toBe('text');
    expect(card.getAttribute(ATTR_BORDER)).toBeTruthy();
    expect(para.getAttribute(ATTR_FG)).toBe('text');
    // Light-pastel info banner rescued with data-ctp-tint="blue"
    expect(infoBanner.getAttribute(ATTR_TINT)).toBe('blue');
    // Saturated brand button preserved
    expect(brandBtn.hasAttribute(ATTR_BG)).toBe(false);
    expect(brandBtn.hasAttribute(ATTR_TINT)).toBe(false);
    expect(brandBtn.hasAttribute(ATTR_FG)).toBe(false);

    // Media and SVG elements strictly untouched
    for (const id of ['photo', 'vid', 'cnv', 'chart', 'chart-path']) {
      const el = document.getElementById(id)!;
      expect(el.hasAttribute(ATTR_BG), `${id} should not get ${ATTR_BG}`).toBe(false);
      expect(el.hasAttribute(ATTR_FG), `${id} should not get ${ATTR_FG}`).toBe(false);
      expect(el.hasAttribute(ATTR_BORDER), `${id} should not get ${ATTR_BORDER}`).toBe(false);
      expect(el.hasAttribute(ATTR_TINT), `${id} should not get ${ATTR_TINT}`).toBe(false);
    }

    // Teardown strips every harmonizer attribute cleanly
    harmonizer.teardown();
    expect(harmonizer.isActive()).toBe(false);
    expect(harmonizer.getStyledCount()).toBe(0);
    expect(
      document.querySelectorAll(`[${ATTR_BG}],[${ATTR_FG}],[${ATTR_BORDER}],[${ATTR_TINT}]`),
    ).toHaveLength(0);
  });
});

describe('ContentThemeController orchestration & sub-5ms injection benchmark', () => {
  const mockAdapter: SiteAdapter = {
    id: 'mock-code',
    name: 'Mock Code',
    category: 'code',
    hosts: ['mockcode.dev'],
    description: 'Mock curated adapter for controller tests',
    supportsLight: true,
    css: 'body{background:var(--ctp-bg);color:var(--ctp-text-primary);}',
  };

  const mockMetadata: SiteAdapterMetadata[] = [
    {
      id: mockAdapter.id,
      name: mockAdapter.name,
      category: mockAdapter.category,
      hosts: mockAdapter.hosts,
      description: mockAdapter.description,
      supportsLight: mockAdapter.supportsLight,
    },
  ];

  beforeEach(() => {
    resetDom();
  });

  afterEach(() => {
    resetDom();
  });

  it('resolves engine modes accurately (curated, adaptive, auto, off)', () => {
    const baseSettings = createDefaultSettings();
    const enabledCfg = resolveEffectiveConfig(baseSettings, 'mockcode.dev', true);
    expect(resolveActiveEngine(enabledCfg, mockAdapter).activeEngine).toBe('curated');
    expect(resolveActiveEngine(enabledCfg, null).activeEngine).toBe('adaptive');

    const noAdaptiveCfg = resolveEffectiveConfig(
      { ...baseSettings, adaptiveFallback: false },
      'unknown.dev',
      true,
    );
    expect(resolveActiveEngine(noAdaptiveCfg, null).activeEngine).toBe('off');

    const curatedOnlyCfg = resolveEffectiveConfig(
      {
        ...baseSettings,
        siteRules: {
          'unknown.dev': createDefaultSiteRule('unknown.dev', { mode: 'curated' }),
        },
      },
      'unknown.dev',
      true,
    );
    expect(resolveActiveEngine(curatedOnlyCfg, null).activeEngine).toBe('off');

    const forcedAdaptiveCfg = resolveEffectiveConfig(
      {
        ...baseSettings,
        siteRules: {
          'mockcode.dev': createDefaultSiteRule('mockcode.dev', { mode: 'adaptive' }),
        },
      },
      'mockcode.dev',
      true,
    );
    expect(resolveActiveEngine(forcedAdaptiveCfg, mockAdapter).activeEngine).toBe('adaptive');
  });

  it('handles start, live hot-swap, runtime messages, and full clean teardown via ContentThemeController', async () => {
    let settingsListener: ((s: ExtensionSettings) => void) | null = null;
    const initial = createDefaultSettings();

    const controller = createContentController({
      doc: document,
      win: window,
      hostname: 'mockcode.dev',
      loadSettingsFn: async () => initial,
      subscribeSettingsFn: (fn) => {
        settingsListener = fn;
        return () => {
          settingsListener = null;
        };
      },
      onMessageFn: () => () => {},
      findAdapterFn: (host, disabled) =>
        host === 'mockcode.dev' && !disabled?.includes('mock-code') ? mockAdapter : null,
      renderAdapterCssFn: (adapter) => (typeof adapter.css === 'string' ? adapter.css : ''),
      getAdaptersMetadataFn: () => mockMetadata,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const diag1 = await controller.start();
    expect(diag1.enabled).toBe(true);
    expect(diag1.activeEngine).toBe('curated');
    expect(diag1.adapterId).toBe('mock-code');
    expect(diag1.flavor).toBe('mocha');
    expect(diag1.styleBytes).toBeGreaterThan(200);
    expect(document.getElementById(STYLE_ELEMENT_ID)).not.toBeNull();

    // Runtime message handling
    const diagRes = controller.handleMessage({ type: 'GET_TAB_DIAGNOSTICS' });
    expect(diagRes).toMatchObject({ ok: true, diagnostics: { adapterId: 'mock-code' } });

    const adaptersRes = controller.handleMessage({ type: 'GET_ADAPTERS' });
    expect(adaptersRes).toEqual({ ok: true, adapters: mockMetadata });

    expect(controller.handleMessage({ type: 'GET_SETTINGS' })).toBeUndefined();

    // Live hot-swap via settings subscription to Latte + Adaptive (disabling adapter)
    expect(settingsListener).not.toBeNull();
    settingsListener!({
      ...initial,
      flavor: 'latte',
      accent: 'blue',
      disabledAdapters: ['mock-code'],
    });
    const diag2 = controller.getDiagnostics();
    expect(diag2.activeEngine).toBe('adaptive');
    expect(diag2.flavor).toBe('latte');
    expect(diag2.accent).toBe('blue');
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    // Global disable tears down DOM completely
    settingsListener!({ ...initial, globalEnabled: false });
    const diag3 = controller.getDiagnostics();
    expect(diag3.enabled).toBe(false);
    expect(diag3.activeEngine).toBe('off');
    expect(diag3.styleBytes).toBe(0);
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(document.documentElement.hasAttribute(ROOT_ATTR_FLAVOR)).toBe(false);

    controller.destroy();
  });

  it('meets the sub-5ms injection speed benchmark for both curated and adaptive engines', () => {
    const settings = createDefaultSettings();
    const controller = new ContentThemeController({
      doc: document,
      win: window,
      hostname: 'mockcode.dev',
      findAdapterFn: () => mockAdapter,
      renderAdapterCssFn: (adapter) => (typeof adapter.css === 'string' ? adapter.css : ''),
      disableObservers: true,
      disableOrderGuard: true,
    });

    // Warm-up passes (JIT + caches)
    for (let i = 0; i < 3; i++) {
      controller.applySettings({
        ...settings,
        flavor: i % 2 === 0 ? 'mocha' : 'latte',
      });
    }

    const timings: number[] = [];
    const flavors = ['latte', 'frappe', 'macchiato', 'mocha'] as const;
    for (let i = 0; i < 24; i++) {
      const t0 = performance.now();
      controller.applySettings({
        ...settings,
        flavor: flavors[i % flavors.length]!,
        accent: i % 2 === 0 ? 'mauve' : 'blue',
      });
      timings.push(performance.now() - t0);
    }

    timings.sort((a, b) => a - b);
    const medianMs = timings[Math.floor(timings.length / 2)]!;
    const p95Ms = timings[Math.floor(timings.length * 0.95)]!;

    expect(medianMs).toBeLessThan(5);
    expect(p95Ms).toBeLessThan(5);

    // Benchmark Adaptive Engine Layer A injection too (no adapter matched)
    const adaptiveController = new ContentThemeController({
      doc: document,
      win: window,
      hostname: 'adaptive-bench.example',
      findAdapterFn: () => null,
      disableObservers: true,
      disableOrderGuard: true,
    });
    for (let i = 0; i < 3; i++) {
      adaptiveController.applySettings({
        ...settings,
        flavor: i % 2 === 0 ? 'mocha' : 'latte',
      });
    }
    const adaptiveTimings: number[] = [];
    for (let i = 0; i < 24; i++) {
      const t0 = performance.now();
      adaptiveController.applySettings({
        ...settings,
        flavor: flavors[i % flavors.length]!,
        accent: i % 2 === 0 ? 'lavender' : 'teal',
      });
      adaptiveTimings.push(performance.now() - t0);
    }
    adaptiveTimings.sort((a, b) => a - b);
    const adaptiveMedianMs = adaptiveTimings[Math.floor(adaptiveTimings.length / 2)]!;
    const adaptiveP95Ms = adaptiveTimings[Math.floor(adaptiveTimings.length * 0.95)]!;
    expect(adaptiveMedianMs).toBeLessThan(5);
    expect(adaptiveP95Ms).toBeLessThan(5);
    adaptiveController.destroy();

    // Also verify composeThemeCss keeps user customCss at the end of cascade
    const cfg = resolveEffectiveConfig(
      {
        ...settings,
        siteRules: {
          'mockcode.dev': createDefaultSiteRule('mockcode.dev', {
            customCss: '.custom-override{color:var(--ctp-peach);}',
          }),
        },
      },
      'mockcode.dev',
      true,
    );
    const composed = composeThemeCss(cfg, 'body{color:var(--ctp-text);}');
    expect(composed.endsWith('.custom-override{color:var(--ctp-peach);}')).toBe(true);

    controller.destroy();
  });

  it('stamps instant zero-FOUC backdrop, lazy-loads pure upstream CSS, handles generation races, and guards iframes', async () => {
    const baseSettings = createDefaultSettings();

    // 1. Instant backdrop + pure upstream composition (no competing base-css scrollbar/selection overrides)
    const backdrop = buildInstantBackdropCss(
      resolveEffectiveConfig(baseSettings, 'twitch.tv', true),
    );
    expect(backdrop).toBe(
      'html,body{background-color:#1e1e2e!important;color-scheme:dark!important;}html[data-ctp-pending="1"] body{opacity:0!important;}',
    );
    const pureUpstream = composeUpstreamThemeCss('.upstream-root{color:#cdd6f4}', '.user{margin:0}');
    expect(pureUpstream).toBe('.upstream-root{color:#cdd6f4}\n.user{margin:0}');
    expect(pureUpstream).not.toContain('::-webkit-scrollbar');
    expect(pureUpstream).not.toContain('--ctp-bg:');

    // 2. Race-protected async GET_STYLE_CSS on Twitch + 7TV overlay
    type Deferred = {
      resolve: (v: { ok: true; css: string; renderMs: number; bytes: number }) => void;
    };
    const pendingByFlavor = new Map<string, Deferred>();
    const requestedStyleIds: Array<readonly string[]> = [];

    const controller = createContentController({
      doc: document,
      win: window,
      url: 'https://www.twitch.tv/shroud',
      isTopFrame: true,
      fetchStyleCssFn: async (params) => {
        requestedStyleIds.push(params.styleIds);
        return new Promise((resolve) => {
          pendingByFlavor.set(params.flavor, { resolve });
        });
      },
      disableObservers: true,
      disableOrderGuard: true,
    });

    // Apply Mocha -> synchronously mounts instant backdrop BEFORE IPC settles
    controller.applySettings({ ...baseSettings, flavor: 'mocha', accent: 'mauve' });
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(
      'html,body{background-color:#1e1e2e!important;color-scheme:dark!important;}html[data-ctp-pending="1"] body{opacity:0!important;}',
    );
    expect(requestedStyleIds[0]).toEqual(['twitch', 'seventv-twitch']);

    // Rapid switch to Latte BEFORE Mocha resolves -> Latte resolves FIRST, then stale Mocha resolves!
    controller.applySettings({ ...baseSettings, flavor: 'latte', accent: 'blue' });
    pendingByFlavor.get('latte')!.resolve({
      ok: true,
      css: '.twitch-latte{background:#eff1f5}',
      renderMs: 0.4,
      bytes: 34,
    });
    await controller.flushPendingApply();
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(
      '.twitch-latte{background:#eff1f5}',
    );
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    // Now resolve the stale Mocha response — generation counter MUST discard it!
    pendingByFlavor.get('mocha')!.resolve({
      ok: true,
      css: '.twitch-mocha-stale{background:#1e1e2e}',
      renderMs: 0.5,
      bytes: 40,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(
      '.twitch-latte{background:#eff1f5}',
    );
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');
    expect(controller.getDiagnostics().matchedStyleIds).toEqual(['twitch', 'seventv-twitch']);
    controller.destroy();

    // 3. Subframe safety: Adaptive Engine MUST stay OFF in iframes, while Curated iframe matches DO run!
    resetDom();
    const unadaptedIframe = createContentController({
      doc: document,
      win: window,
      url: 'https://thirdparty-widget.example/embed',
      isTopFrame: false,
      disableObservers: true,
      disableOrderGuard: true,
    });
    const iframeOffDiag = unadaptedIframe.applySettings(baseSettings);
    expect(iframeOffDiag.activeEngine).toBe('off');
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    // Subframes must not answer GET_TAB_DIAGNOSTICS (prevents hijacking top-frame popup telemetry)
    expect(unadaptedIframe.handleMessage({ type: 'GET_TAB_DIAGNOSTICS' })).toBeUndefined();
    unadaptedIframe.destroy();

    resetDom();
    const curatedIframe = createContentController({
      doc: document,
      win: window,
      url: 'https://viewscreen.githubusercontent.com/markdown/mermaid?color_mode=dark',
      isTopFrame: false,
      fetchStyleCssFn: async (params) => ({
        ok: true,
        css: `.mermaid-iframe-${params.flavor}{background:#1e1e2e}`,
        renderMs: 0.3,
        bytes: 42,
      }),
      disableObservers: true,
      disableOrderGuard: true,
    });
    curatedIframe.applySettings(baseSettings);
    const iframeCuratedDiag = await curatedIframe.flushPendingApply();
    expect(iframeCuratedDiag.activeEngine).toBe('curated');
    expect(iframeCuratedDiag.adapterId).toBe('github');
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(
      '.mermaid-iframe-mocha{background:#1e1e2e}',
    );
    curatedIframe.destroy();
  });

  it('enforces Round 2 performance invariants: 0-IPC non-matching iframe bailout & 0 Element.closest() calls in AdaptiveHarmonizer', async () => {
    // 1. shouldBootstrapFrame: top-frames always bootstrap; non-matching iframes bail out synchronously
    expect(shouldBootstrapFrame('https://example.com/', true)).toBe(true);
    expect(shouldBootstrapFrame('https://ads.doubleclick.net/safeframe/ad.html', false)).toBe(false);
    expect(shouldBootstrapFrame('https://www.youtube.com/embed/dQw4w9WgXcQ', false)).toBe(true);
    expect(shouldBootstrapFrame('https://discord.com/widget', false)).toBe(true);
    expect(shouldBootstrapFrame('about:blank', false)).toBe(false);
    expect(shouldBootstrapFrame('chrome://extensions', false)).toBe(false);

    // Non-matching iframe controller.start() does ZERO loadSettings / storage work
    const loadSettingsSpy = vi.fn(async () => createDefaultSettings());
    const iframeCtrl = createContentController({
      doc: document,
      win: window,
      url: 'https://ads.doubleclick.net/safeframe/ad.html',
      isTopFrame: false,
      loadSettingsFn: loadSettingsSpy,
    });
    const diag = await iframeCtrl.start();
    expect(diag.activeEngine).toBe('off');
    expect(loadSettingsSpy).not.toHaveBeenCalled();
    iframeCtrl.destroy();

    // 2. AdaptiveHarmonizer uses top-down code-block tracking (0 Element.closest() calls!)
    resetDom();
    const wrap = document.createElement('div');
    wrap.style.backgroundColor = 'rgb(255, 255, 255)';
    for (let i = 0; i < 40; i++) {
      const span = document.createElement('span');
      span.style.color = 'rgb(30, 41, 59)';
      span.textContent = `item-${i}`;
      wrap.appendChild(span);
    }
    const code = document.createElement('code');
    const tok = document.createElement('span');
    // rgb(220, 38, 38) on Mocha #1e1e2e has contrast ~3.67: passes syntax threshold (3.2) when contrastBoost=false,
    // while failing normal text threshold (4.5) — proves top-down `inCodeBlock` tracking works with 0 `.closest()` calls!
    tok.style.color = 'rgb(220, 38, 38)';
    tok.textContent = 'const';
    code.appendChild(tok);
    const nonCodeRed = document.createElement('span');
    nonCodeRed.style.color = 'rgb(220, 38, 38)';
    nonCodeRed.textContent = 'alert';
    wrap.appendChild(code);
    wrap.appendChild(nonCodeRed);
    document.body.appendChild(wrap);

    const closestSpy = vi.spyOn(Element.prototype, 'closest');
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    const cfg = resolveEffectiveConfig(
      { ...createDefaultSettings(), adaptiveContrastBoost: false },
      'example.com',
      true,
    );
    harmonizer.start(cfg, getFlavorPalette('mocha'));
    harmonizer.flushSync(500);

    expect(closestSpy).not.toHaveBeenCalled();
    // Syntax token inside <code> preserved (3.67 >= 3.2), identical color outside <code> rescued (3.67 < 4.5)
    expect(tok.hasAttribute(ATTR_FG)).toBe(false);
    expect(nonCodeRed.hasAttribute(ATTR_FG)).toBe(true);
    expect(harmonizer.getStyledCount()).toBeGreaterThan(20);

    closestSpy.mockRestore();
    harmonizer.teardown();
  });

  it('parses CSS Color 4 / Tailwind v4 colors (oklch, oklab, hsl/hsla, display-p3, srgb-linear) and recovers AdaptiveHarmonizer on Turbo <body> swap', async () => {
    // 1. CSS Color 4 / Tailwind v4 parsing accuracy
    const whiteOklch = parseCssColor('oklch(1 0 0)');
    expect(whiteOklch).not.toBeNull();
    expect(whiteOklch!.r).toBeGreaterThanOrEqual(254);
    expect(whiteOklch!.g).toBeGreaterThanOrEqual(254);
    expect(whiteOklch!.b).toBeGreaterThanOrEqual(254);

    const gray50 = parseCssColor('oklch(0.985 0.002 247.8)');
    expect(gray50).not.toBeNull();
    expect(gray50!.r).toBeGreaterThan(240);

    const zinc900 = parseCssColor('oklch(0.21 0.006 285.8 / 80%)');
    expect(zinc900).not.toBeNull();
    expect(zinc900!.r).toBeLessThan(40);
    expect(zinc900!.a).toBeCloseTo(0.8, 2);

    const oklabDark = parseCssColor('oklab(0.25 0 0)');
    expect(oklabDark).not.toBeNull();
    expect(oklabDark!.r).toBeLessThan(50);

    const hslBlue = parseCssColor('hsl(220 90% 56% / 0.5)');
    expect(hslBlue).not.toBeNull();
    expect(hslBlue!.b).toBeGreaterThan(200);
    expect(hslBlue!.a).toBeCloseTo(0.5, 2);

    const hslaComma = parseCssColor('hsla(0, 100%, 50%, 0.75)');
    expect(hslaComma).toEqual({ r: 255, g: 0, b: 0, a: 0.75 });

    const p3White = parseCssColor('color(display-p3 1 1 1)');
    expect(p3White).toEqual({ r: 255, g: 255, b: 255, a: 1 });

    const srgbLinear = parseCssColor('color(srgb-linear 0.5 0.5 0.5)');
    expect(srgbLinear).not.toBeNull();
    expect(srgbLinear!.r).toBeGreaterThan(180); // gamma-encoded ~188

    // 2. End-to-end Tailwind v4 oklch harmonization + Turbo <body> swap recovery
    resetDom();
    document.body.innerHTML = `
      <div id="tw-card">Tailwind v4 card</div>
      <div id="tw-banner">Pastel notice</div>
      <button id="tw-cta">Primary CTA</button>
    `;

    // happy-dom's CSSStyleDeclaration strips CSS Color 4 oklch() from inline styles,
    // whereas real Chromium/Firefox return oklch() directly from getComputedStyle().
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const computedOverrides: Record<string, { bg: string; color: string }> = {
      'tw-card': {
        bg: 'oklch(0.985 0.002 247.8)',
        color: 'oklch(0.21 0.006 285.8)',
      },
      'tw-banner': {
        bg: 'oklch(0.93 0.03 255)',
        color: 'oklch(0.25 0.05 255)',
      },
      'tw-cta': {
        bg: 'oklch(0.55 0.22 260)',
        color: 'oklch(1 0 0)',
      },
    };
    const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation(((
      el: Element,
      pseudo?: string | null,
    ) => {
      const base = origGetComputedStyle(el, pseudo);
      const ov = computedOverrides[el.id];
      if (!ov) return base;
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'backgroundColor') return ov.bg;
          if (prop === 'color') return ov.color;
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    }) as typeof window.getComputedStyle);

    try {
      const cfg = resolveEffectiveConfig(createDefaultSettings(), 'tailwind.example', true);
      const palette = getFlavorPalette('mocha');
      const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
      harmonizer.start(cfg, palette);
      harmonizer.flushSync(100);

      expect(document.getElementById('tw-card')!.getAttribute(ATTR_BG)).toBeTruthy();
      expect(document.getElementById('tw-banner')!.getAttribute(ATTR_TINT)).toBe('blue');
      expect(document.getElementById('tw-cta')!.hasAttribute(ATTR_BG)).toBe(false);

      // Simulate Turbo replacing <body> wholesale
      const newBody = document.createElement('body');
      const postSwapCard = document.createElement('div');
      postSwapCard.id = 'post-swap-card';
      postSwapCard.style.backgroundColor = 'rgb(255, 255, 255)';
      postSwapCard.style.color = 'rgb(17, 24, 39)';
      newBody.appendChild(postSwapCard);
      document.documentElement.replaceChild(newBody, document.body);

      harmonizer.ensureIntact();
      harmonizer.flushSync(100);
      expect(document.getElementById('post-swap-card')!.getAttribute(ATTR_BG)).toBeTruthy();

      // Append a dynamic node to the NEW <body> to prove MutationObserver re-attached!
      const dynamicAfterSwap = document.createElement('div');
      dynamicAfterSwap.id = 'dynamic-after-swap';
      dynamicAfterSwap.style.backgroundColor = 'rgb(248, 250, 252)';
      dynamicAfterSwap.style.color = 'rgb(15, 23, 42)';
      document.body.appendChild(dynamicAfterSwap);
      await new Promise((r) => setTimeout(r, 25));
      harmonizer.flushSync(100);
      expect(document.getElementById('dynamic-after-swap')!.getAttribute(ATTR_BG)).toBeTruthy();

      harmonizer.teardown();
    } finally {
      gcsSpy.mockRestore();
    }
  });
});
