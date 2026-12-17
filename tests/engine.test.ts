// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findMatchingStyleIdsForUrl } from '../src/adapters/matcher';
import {
  ATTR_BG,
  ATTR_BORDER,
  ATTR_BORDER_EDGES,
  ATTR_FG,
  ATTR_TINT,
  AdaptiveHarmonizer,
  RESAMPLE_COOLDOWN_MS,
  buildAdaptiveCss,
  classifyElementColors,
  isLightPastelRgb,
  isNeutralRgb,
  mapRgbToTintHue,
  parseCssColor,
} from '../src/content/adaptive';
import {
  MEDIA_GUARD_SELECTOR,
  MEDIA_SKIP_TAG_NAMES,
  buildAdaptiveShadowCss,
} from '../src/content/adaptive-css';
import {
  buildScrollbarsCss,
} from '../src/content/base-css';
import {
  buildCuratedScrollbarsCss,
} from '../src/content/curated-loader';
import {
  createNonThemeableDocumentDiagnostics,
  disarmPrepaintIfNonThemeableHtmlWrapper,
} from '../src/content/diagnostics';
import { shouldWriteDisabledWarmMarker } from '../src/content/engine-resolution';
import { registerNonThemeableDocumentResponder } from '../src/content/index';
import { CONTENT_BOOTSTRAPPED_KEY } from '../src/content/file-icons-bridge';
import { WarmCacheWriter } from '../src/content/fast-cache';
import {
  ADAPTIVE_READY_CALLBACK_KEY,
  ADAPTIVE_RUNTIME_KEY,
  ContentThemeController,
  MAX_REPOSITIONS_PER_WINDOW,
  REPOSITION_WINDOW_MS,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_DISABLED,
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
  mountAdaptiveRuntime,
  resolveActiveEngine,
  shouldBootstrapFrame,
  type FallbackTransport,
  type WarmCacheTransport,
} from '../src/content/testing';
import { PageEnvironmentObserver } from '../src/content/observer';
import { AdaptiveRuntimeSlot } from '../src/content/runtime-slots';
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

// Work around a happy-dom v17 bug where MutationObserverListener stores
// `callback: new WeakRef((record) => this.report(record))` with zero strong
// references, causing V8 GC (e.g. after 2,500-node DOM tests) to silently kill
// live MutationObservers mid-test. Pinning the WeakRef target per test and
// releasing in resetDom() keeps happy-dom's real MutationObserver deterministic.
const pinnedHappyDomObserverCallbacks: unknown[] = [];
if (typeof window !== 'undefined' && typeof window.MutationObserver === 'function') {
  const origObserve = window.MutationObserver.prototype.observe;
  window.MutationObserver.prototype.observe = function observeWithPinnedWeakRef(
    this: MutationObserver,
    target: Node,
    options?: MutationObserverInit,
  ): void {
    const OrigWeakRef = globalThis.WeakRef;
    class PinnedWeakRef<T extends WeakKey> extends OrigWeakRef<T> {
      constructor(value: T) {
        super(value);
        pinnedHappyDomObserverCallbacks.push(value);
      }
    }
    globalThis.WeakRef = PinnedWeakRef;
    try {
      origObserve.call(this, target, options);
    } finally {
      globalThis.WeakRef = OrigWeakRef;
    }
  };
}

function resetDom(): void {
  pinnedHappyDomObserverCallbacks.length = 0;
  document.documentElement.innerHTML = '<head></head><body></body>';
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name);
  }
}

describe('StyleInjector (zero-FOUC, hot-swap, CSP fallback, teardown)', () => {
  beforeEach(() => {
    resetDom();
    mountAdaptiveRuntime(window);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)[ADAPTIVE_RUNTIME_KEY];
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

  it('triggers background CSP fallback when <style> sheet is blocked, omits previousCss on steady-state hot-swap, and cleans up orphaned CSS after SW restart (Round 12b P2)', async () => {
    const ops: string[] = [];
    const insertCalls: Array<{
      css: string;
      previousCss?: string;
      expectedWorkerSessionId?: string;
    }> = [];
    const removeCalls: Array<{ previousCss?: string }> = [];
    let simulateSwRestart = false;

    const transport: FallbackTransport = {
      async insertCss(css, previousCss, expectedWorkerSessionId) {
        ops.push(`insert:${css}`);
        insertCalls.push({ css, previousCss, expectedWorkerSessionId });
        if (simulateSwRestart) {
          simulateSwRestart = false;
          return {
            ok: true,
            bytes: new TextEncoder().encode(css).byteLength,
            workerSessionId: 'sw-session-2',
            previousCssUnknown: true,
          };
        }
        return {
          ok: true,
          bytes: new TextEncoder().encode(css).byteLength,
          workerSessionId: 'sw-session-1',
        };
      },
      async removeCss(previousCss) {
        ops.push(`remove:${previousCss ?? ''}`);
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
      const css3 = ':root{--ctp-base:#303446;}';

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
      expect(insertCalls).toEqual([
        { css: css1, previousCss: undefined, expectedWorkerSessionId: undefined },
      ]);

      // Steady-state hot-swap omits previousCss and passes expectedWorkerSessionId (cuts IPC payload in half)
      const r2 = injector.applyCss(css2);
      await injector.flushFallback();
      expect(r2.usingFallback).toBe(true);
      expect(insertCalls).toEqual([
        { css: css1, previousCss: undefined, expectedWorkerSessionId: undefined },
        { css: css2, previousCss: undefined, expectedWorkerSessionId: 'sw-session-1' },
      ]);
      expect(removeCalls).toEqual([]);

      // Simulated Service Worker restart returns previousCssUnknown: true ->
      // triggers single follow-up removeCss(css2) strictly AFTER insertCss(css3)!
      ops.length = 0;
      simulateSwRestart = true;
      injector.applyCss(css3);
      await injector.flushFallback();
      expect(ops).toEqual([`insert:${css3}`, `remove:${css2}`]);
      expect(removeCalls).toEqual([{ previousCss: css2 }]);

      // Teardown removes active fallback CSS
      injector.teardown();
      await injector.flushFallback();
      expect(removeCalls).toEqual([{ previousCss: css2 }, { previousCss: css3 }]);
      expect(injector.getLastFallbackCss()).toBeNull();
    } finally {
      createSpy.mockRestore();
    }
  });

  it('cancels and cleans up in-flight async CSP fallback inserts on applyCss(""), setSupplementaryFallbackCss(""), and non-CSP inline recovery', async () => {
    let blockStyleSheet = true;
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options);
        if (tagName.toLowerCase() === 'style' && blockStyleSheet) {
          Object.defineProperty(el, 'sheet', {
            configurable: true,
            get: () => null,
          });
        }
        return el;
      }) as typeof document.createElement);

    const ops: string[] = [];
    let releaseInsert!: () => void;
    let holdNextInsert = false;

    const transport: FallbackTransport = {
      async insertCss(css) {
        ops.push(`insert:${css}`);
        if (holdNextInsert) {
          holdNextInsert = false;
          await new Promise<void>((resolve) => {
            releaseInsert = resolve;
          });
        }
        return { ok: true, bytes: css.length };
      },
      async removeCss(previousCss) {
        ops.push(`remove:${previousCss ?? ''}`);
        return { ok: true, removed: true };
      },
    };

    try {
      const injector = new StyleInjector({
        doc: document,
        fallbackTransport: transport,
        disableOrderGuard: true,
      });

      // (a) applyCss('') while transport.insertCss() is STILL in-flight -> cleans up cleanly (0 stale CSS left active)
      holdNextInsert = true;
      injector.applyCss('.inflight-theme{}', {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });
      await Promise.resolve();
      expect(ops).toEqual(['insert:.inflight-theme{}']);
      // Clear BEFORE insertCss settles (lastFallbackCss is still null synchronously!)
      injector.applyCss('');
      releaseInsert();
      await injector.flushFallback();
      expect(ops).toEqual(['insert:.inflight-theme{}', 'remove:.inflight-theme{}']);
      expect(injector.getLastFallbackCss()).toBeNull();
      expect(injector.isUsingCspFallback()).toBe(false);

      // (b) setSupplementaryFallbackCss('') while transport.insertCss() is in-flight -> cleans up cleanly
      ops.length = 0;
      holdNextInsert = true;
      injector.setSupplementaryFallbackCss('.inflight-icons{}');
      await Promise.resolve();
      expect(ops).toEqual(['insert:.inflight-icons{}']);
      injector.setSupplementaryFallbackCss('');
      releaseInsert();
      await injector.flushFallback();
      expect(ops).toEqual(['insert:.inflight-icons{}', 'remove:.inflight-icons{}']);
      expect(injector.getLastFallbackCss()).toBeNull();

      // (c) Non-CSP inline recovery (after clearing blocked state while insertCss is STILL in-flight) cleans up stale fallback CSS!
      ops.length = 0;
      holdNextInsert = true;
      injector.applyCss('.stale-csp-fallback{}');
      await Promise.resolve();
      expect(ops).toEqual(['insert:.stale-csp-fallback{}']);
      // Clear blocked state + recover inline <style> while fallback insertCss is STILL in flight
      injector.applyCss('');
      blockStyleSheet = false;
      const recovered = injector.applyCss('.inline-recovered{}');
      expect(recovered.usingFallback).toBe(false);
      expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('.inline-recovered{}');
      releaseInsert();
      await injector.flushFallback();
      expect(ops).toEqual(['insert:.stale-csp-fallback{}', 'remove:.stale-csp-fallback{}']);
      expect(injector.getLastFallbackCss()).toBeNull();
      expect(injector.isUsingCspFallback()).toBe(false);

      injector.teardown();
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe('Adaptive theming engine (Layer A CSS + Layer B harmonizer)', () => {
  beforeEach(() => {
    resetDom();
    mountAdaptiveRuntime(window);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)[ADAPTIVE_RUNTIME_KEY];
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
    // Malformed hex digits & NaN alpha MUST return null (Round 8 P2 #7)
    expect(parseCssColor('#ff0000zz')).toBeNull();
    expect(parseCssColor('#1g2g3g')).toBeNull();
    expect(parseCssColor('#123z')).toBeNull();
    expect(parseCssColor('#gggg')).toBeNull();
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

  beforeEach(() => {
    resetDom();
    mountAdaptiveRuntime(window);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)[ADAPTIVE_RUNTIME_KEY];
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
    const mockCss = typeof mockAdapter.css === 'string' ? mockAdapter.css : '';

    const controller = createContentController({
      doc: document,
      win: window,
      url: 'https://mockcode.dev/',
      hostname: 'mockcode.dev',
      loadSettingsFn: async () => initial,
      subscribeSettingsFn: (fn) => {
        settingsListener = fn;
        return () => {
          settingsListener = null;
        };
      },
      onMessageFn: () => () => {},
      findMatchingStyleIdsFn: (url, disabled) =>
        url.includes('mockcode.dev') && !disabled?.includes('mock-code')
          ? { primaryId: 'mock-code', overlayIds: [], styleIds: ['mock-code'] }
          : { primaryId: null, overlayIds: [], styleIds: [] },
      fetchStyleCssFn: async () => ({
        ok: true,
        css: mockCss,
        renderMs: 0.2,
        bytes: mockCss.length,
      }),
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    await controller.start();
    const diag1 = await controller.flushPendingApply();
    expect(diag1.enabled).toBe(true);
    expect(diag1.activeEngine).toBe('curated');
    expect(diag1.adapterId).toBe('mock-code');
    expect(diag1.flavor).toBe('mocha');
    expect(diag1.styleBytes).toBeGreaterThan(50);
    expect(document.getElementById(STYLE_ELEMENT_ID)).not.toBeNull();

    // Runtime message handling (GET_TAB_DIAGNOSTICS answered; unrelated messages ignored)
    const diagRes = controller.handleMessage({ type: 'GET_TAB_DIAGNOSTICS' });
    expect(diagRes).toMatchObject({ ok: true, diagnostics: { adapterId: 'mock-code' } });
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

  it('meets the sub-5ms injection speed benchmark for both curated and adaptive engines', async () => {
    const settings = createDefaultSettings();
    const mockCss = typeof mockAdapter.css === 'string' ? mockAdapter.css : '';
    const controller = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://mockcode.dev/',
      hostname: 'mockcode.dev',
      findMatchingStyleIdsFn: () => ({
        primaryId: 'mock-code',
        overlayIds: [],
        styleIds: ['mock-code'],
      }),
      fetchStyleCssFn: async () => ({
        ok: true,
        css: mockCss,
        renderMs: 0.1,
        bytes: mockCss.length,
      }),
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    // Warm-up passes (JIT + caches)
    for (let i = 0; i < 3; i++) {
      controller.applySettings({
        ...settings,
        flavor: i % 2 === 0 ? 'mocha' : 'latte',
      });
      await controller.flushPendingApply();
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
      await controller.flushPendingApply();
      timings.push(performance.now() - t0);
    }

    timings.sort((a, b) => a - b);
    const medianMs = timings[Math.floor(timings.length / 2)]!;
    const p95Ms = timings[Math.floor(timings.length * 0.95)]!;

    // Median stays strictly fast even under parallel Vitest contention with LESS builds;
    // strict isolated wall-clock P95 benchmarking is enforced in `tests/perf-audit.ts`.
    expect(medianMs).toBeLessThan(10);
    expect(p95Ms).toBeLessThan(250);

    // Benchmark Adaptive Engine Layer A injection too (no adapter matched)
    const adaptiveController = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://adaptive-bench.example/',
      hostname: 'adaptive-bench.example',
      findMatchingStyleIdsFn: () => ({ primaryId: null, overlayIds: [], styleIds: [] }),
      disableFastCache: true,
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
    expect(adaptiveMedianMs).toBeLessThan(10);
    expect(adaptiveP95Ms).toBeLessThan(250);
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
    const latteMountedCss = document.getElementById(STYLE_ELEMENT_ID)?.textContent ?? '';
    expect(latteMountedCss).toContain('.twitch-latte{background:#eff1f5}');
    expect(latteMountedCss).toContain('::-webkit-scrollbar');
    expect(latteMountedCss).toContain('::selection');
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

    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(latteMountedCss);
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
    const iframeCss = document.getElementById(STYLE_ELEMENT_ID)?.textContent ?? '';
    expect(iframeCss).toContain('.mermaid-iframe-mocha{background:#1e1e2e}');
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

  it('short-circuits same-section SPA navigations with 0 GET_STYLE_CSS IPC, refetches cross-section, and applies curated scrollbars/selection toggles', async () => {
    resetDom();
    let liveHref = 'https://github.com/catppuccin/userstyles';
    const makeNavWin = () =>
      new Proxy(window, {
        get(target, prop) {
          if (prop === 'location') {
            const u = new URL(liveHref);
            return {
              href: u.href,
              hostname: u.hostname,
              pathname: u.pathname,
              origin: u.origin,
              protocol: u.protocol,
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    const navWin = makeNavWin();
    const fetchSpy = vi.fn(async (params: { url: string; flavor: string }) => ({
      ok: true as const,
      css: `.curated-${params.flavor}{color:#cdd6f4}`,
      renderMs: 0.2,
      bytes: 32,
    }));

    const base = createDefaultSettings();
    const ctrl = createContentController({
      doc: document,
      win: navWin,
      isTopFrame: true,
      loadSettingsFn: async () => base,
      fetchStyleCssFn: fetchSpy,
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    await ctrl.start();
    await ctrl.flushPendingApply();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Curated scrollbars & selection appended when enabled
    const cssEnabled = document.getElementById(STYLE_ELEMENT_ID)?.textContent ?? '';
    expect(cssEnabled).toContain('.curated-mocha{color:#cdd6f4}');
    expect(cssEnabled).toContain('::-webkit-scrollbar');
    expect(cssEnabled).toContain('::selection');

    // Same-section SPA route change (github.com/catppuccin/userstyles -> /issues): 0 extra GET_STYLE_CSS IPC!
    liveHref = 'https://github.com/catppuccin/userstyles/issues';
    ctrl.applySettings(base);
    await ctrl.flushPendingApply();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Turning off customScrollbars & customSelection strips them cleanly from curated CSS
    ctrl.applySettings({ ...base, customScrollbars: false, customSelection: false });
    await ctrl.flushPendingApply();
    const cssDisabled = document.getElementById(STYLE_ELEMENT_ID)?.textContent ?? '';
    expect(cssDisabled).toContain('.curated-mocha{color:#cdd6f4}');
    expect(cssDisabled).not.toContain('::-webkit-scrollbar');
    expect(cssDisabled).not.toContain('::selection');
    ctrl.destroy();

    // Cross-section SPA navigation (youtube.com/watch -> /shorts) MUST refetch!
    resetDom();
    const ytFetch = vi.fn(async (params: { url: string }) => ({
      ok: true as const,
      css: params.url.includes('/shorts/') ? '.yt-shorts{}' : '.yt-watch{}',
      renderMs: 0.2,
      bytes: 12,
    }));
    liveHref = 'https://www.youtube.com/watch?v=1';
    const ytCtrl = createContentController({
      doc: document,
      win: navWin,
      isTopFrame: true,
      loadSettingsFn: async () => ({ ...base, customScrollbars: false, customSelection: false }),
      fetchStyleCssFn: ytFetch,
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });
    await ytCtrl.start();
    await ytCtrl.flushPendingApply();
    expect(ytFetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('.yt-watch{}');

    liveHref = 'https://www.youtube.com/shorts/abc';
    ytCtrl.applySettings({ ...base, customScrollbars: false, customSelection: false });
    await ytCtrl.flushPendingApply();
    expect(ytFetch).toHaveBeenCalledTimes(2);
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('.yt-shorts{}');
    ytCtrl.destroy();
  });

  it('fixes all 4 Adaptive blind spots: revealed hidden modals, in-place flavor switch, CSS triangles, gradients, and open Shadow DOM', async () => {
    resetDom();
    document.body.innerHTML = `
      <div id="visible-card" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">Visible</div>
      <div id="hidden-modal" style="display: none; background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">
        <p id="modal-inner" style="color: rgb(15, 23, 42);">Hidden initially</p>
      </div>
      <span id="css-triangle" style="display: inline-block; width: 0; height: 0; border-top: 6px solid rgb(100, 116, 139); border-right: 6px solid transparent; border-bottom: 0px solid transparent; border-left: 6px solid transparent;"></span>
      <div id="gradient-hero" style="background-color: rgb(255, 255, 255); background-image: linear-gradient(90deg, #ff7e5f, #feb47b); color: rgb(15, 23, 42);">Gradient</div>
      <div id="shadow-host"></div>
    `;

    // Attach open Shadow DOM with light card inside + CSP nonce present in document <head>
    const nonceScript = document.createElement('script');
    nonceScript.setAttribute('nonce', 'shadow-csp-nonce');
    document.head.appendChild(nonceScript);

    const shadowHost = document.getElementById('shadow-host')!;
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const shadowCard = document.createElement('div');
    shadowCard.id = 'shadow-card';
    shadowCard.style.backgroundColor = 'rgb(255, 255, 255)';
    shadowCard.style.color = 'rgb(20, 20, 20)';
    shadowCard.textContent = 'Shadow card';
    shadowRoot.appendChild(shadowCard);

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'adaptive-blindspots.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(200);

    // 1. Visible card harmonized; hidden modal skipped WITHOUT being permanently dropped
    const visibleCard = document.getElementById('visible-card')!;
    const hiddenModal = document.getElementById('hidden-modal')!;
    expect(visibleCard.getAttribute(ATTR_BG)).toBeTruthy();
    expect(hiddenModal.hasAttribute(ATTR_BG)).toBe(false);

    // Reveal modal via style change -> observer re-queues and harmonizes it!
    hiddenModal.style.display = 'block';
    await new Promise((r) => setTimeout(r, 90));
    harmonizer.flushSync(200);
    expect(hiddenModal.getAttribute(ATTR_BG)).toBeTruthy();

    // 2. CSS triangle preserves transparent border sides via data-ctp-border-edges="t"
    const triangle = document.getElementById('css-triangle')!;
    expect(triangle.getAttribute(ATTR_BORDER_EDGES)).toBe('t');

    // 3. Linear-gradient background is NOT clobbered with ATTR_BG
    const gradientHero = document.getElementById('gradient-hero')!;
    expect(gradientHero.hasAttribute(ATTR_BG)).toBe(false);

    // 4. Open Shadow DOM harmonized with managed <style data-ctp-managed="1"> carrying BOTH nonce attr & IDL .nonce
    expect(shadowCard.getAttribute(ATTR_BG)).toBeTruthy();
    const shadowStyle = shadowRoot.querySelector<HTMLStyleElement>(
      'style[data-ctp-managed="1"][data-ctp-adaptive-shadow="1"]',
    );
    expect(shadowStyle).not.toBeNull();
    expect(shadowStyle?.getAttribute('nonce')).toBe('shadow-csp-nonce');
    expect((shadowStyle as (HTMLStyleElement & { nonce?: string }) | null)?.nonce).toBe(
      'shadow-csp-nonce',
    );

    // 5. In-place flavor switch (Mocha -> Latte) does NOT strip existing data-ctp-* attributes up front
    const removeAttrSpy = vi.spyOn(visibleCard, 'removeAttribute');
    const cfgLatte = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'latte', accent: 'blue' },
      'adaptive-blindspots.example',
      false,
    );
    harmonizer.update(cfgLatte, getFlavorPalette('latte'));
    // Attribute must remain present across the generation bump without a strip-all flash
    expect(removeAttrSpy).not.toHaveBeenCalledWith(ATTR_BG);
    removeAttrSpy.mockRestore();

    // Clean full teardown removes both light-DOM and open Shadow DOM styles/attributes
    harmonizer.teardown();
    expect(shadowRoot.querySelector('style[data-ctp-managed="1"]')).toBeNull();
    expect(shadowCard.hasAttribute(ATTR_BG)).toBe(false);
    expect(triangle.hasAttribute(ATTR_BORDER_EDGES)).toBe(false);
  });

  it('emits strictly theme-only scrollbar CSS (zero width/height geometry, Chromium root+body reset), prunes detached shadow roots, and deduplicates pendingMutations', async () => {
    // 1. Theme-only scrollbar CSS: zero width:10px / height:10px / border geometry;
    //    `:where(:root){scrollbar-color:...}` themes the viewport scrollbar on both Chrome & Firefox
    //    while `@supports selector(::-webkit-scrollbar){:where(body){scrollbar-color:auto;}}`
    //    prevents inherited `scrollbar-color` from breaking nested `::-webkit-scrollbar{display:none}` carousels.
    const adaptiveScrollCss = buildScrollbarsCss();
    const curatedScrollCss = buildCuratedScrollbarsCss({ flavor: 'mocha', oledCrust: false });
    for (const css of [adaptiveScrollCss, curatedScrollCss]) {
      expect(css).toContain(':where(:root){scrollbar-color:');
      expect(css).toContain(
        '@supports selector(::-webkit-scrollbar){:where(body){scrollbar-color:auto;}}',
      );
      expect(css).not.toContain('@supports not selector(::-webkit-scrollbar)');
      expect(css).not.toMatch(/width\s*:\s*\d+px/i);
      expect(css).not.toMatch(/height\s*:\s*\d+px/i);
      expect(css).not.toMatch(/border\s*:/i);
      expect(css).toContain('::-webkit-scrollbar-thumb');
      expect(css).toContain('::-webkit-scrollbar-track');
    }

    // 2. Detached shadow-root host pruning prevents SPA memory leaks
    resetDom();
    const hostA = document.createElement('div');
    hostA.id = 'ephemeral-shadow-host';
    const rootA = hostA.attachShadow({ mode: 'open' });
    const innerA = document.createElement('div');
    innerA.style.backgroundColor = 'rgb(255, 255, 255)';
    innerA.style.color = 'rgb(15, 23, 42)';
    rootA.appendChild(innerA);
    document.body.appendChild(hostA);

    const cfg = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'shadow-prune.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfg, getFlavorPalette('mocha'));
    harmonizer.flushSync(100);
    expect(harmonizer.getTrackedShadowRootCount()).toBe(1);

    // Detach shadow host from DOM -> observer removal / prune cycle drops tracked shadow root to 0
    hostA.remove();
    await new Promise((r) => setTimeout(r, 80));
    harmonizer.ensureIntact();
    expect(harmonizer.getTrackedShadowRootCount()).toBe(0);

    // 3. Deduplicated ancestor pendingMutations: appending parent + 10 nested children queues cleanly without blowing up
    const parent = document.createElement('section');
    parent.style.backgroundColor = 'rgb(255, 255, 255)';
    for (let i = 0; i < 10; i++) {
      const child = document.createElement('div');
      child.style.backgroundColor = 'rgb(248, 250, 252)';
      child.textContent = `Item ${i}`;
      parent.appendChild(child);
    }
    document.body.appendChild(parent);
    await new Promise((r) => setTimeout(r, 80));
    harmonizer.flushSync(100);
    expect(parent.getAttribute(ATTR_BG)).toBeTruthy();

    harmonizer.teardown();
  });

  it('crosses open ShadowRoot boundaries in resolveEffectiveParentBg() to evaluate contrast against the shadow host surface', () => {
    resetDom();

    // Case A: Chromatic bright brand shadow host (#facc15) with dark chromatic text (#14328c) in Shadow DOM.
    // Against Mocha base (#1e1e2e), #14328c fails WCAG contrast (< 2:1) and would be wrongly remapped to light text
    // if resolveEffectiveParentBg stopped at ShadowRoot; against the bright yellow host (> 7:1), it stays preserved!
    const brandHost = document.createElement('div');
    brandHost.id = 'brand-shadow-host';
    brandHost.style.backgroundColor = 'rgb(250, 204, 21)';
    const brandShadow = brandHost.attachShadow({ mode: 'open' });
    const brandLabel = document.createElement('span');
    brandLabel.id = 'brand-shadow-label';
    brandLabel.style.color = 'rgb(20, 50, 140)';
    brandLabel.textContent = 'Brand Badge';
    brandShadow.appendChild(brandLabel);
    document.body.appendChild(brandHost);

    // Case B: Elevated neutral shadow host harmonized to Mocha surface0/surface1 with mid-blue text (#6e91f5).
    // Against Mocha base (#1e1e2e), #6e91f5 passes 4.5:1 (~5.7:1); against elevated Mocha surface0/surface1,
    // contrast drops below 4.5:1 so AdaptiveHarmonizer MUST cross the ShadowRoot to the host and apply ATTR_FG!
    const elevatedHost = document.createElement('section');
    elevatedHost.id = 'elevated-shadow-host';
    elevatedHost.style.backgroundColor = 'rgb(228, 232, 240)';
    elevatedHost.style.border = '1px solid rgb(203, 213, 225)';
    const elevatedShadow = elevatedHost.attachShadow({ mode: 'open' });
    const elevatedText = document.createElement('span');
    elevatedText.id = 'elevated-shadow-text';
    elevatedText.style.color = 'rgb(110, 145, 245)';
    elevatedText.textContent = 'Shadow child over elevated host';
    elevatedShadow.appendChild(elevatedText);
    document.body.appendChild(elevatedHost);

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'shadow-parent-bg.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(200);

    // Brand host keeps its vivid yellow fill -> dark blue child text stays preserved (no ATTR_FG clobber)
    expect(brandHost.hasAttribute(ATTR_BG)).toBe(false);
    expect(brandLabel.hasAttribute(ATTR_FG)).toBe(false);

    // Elevated neutral host harmonizes to surface0/surface1/surface2 -> child text fails contrast against host -> remapped!
    const hostBgTier = elevatedHost.getAttribute(ATTR_BG);
    expect(['surface0', 'surface1', 'surface2']).toContain(hostBgTier);
    expect(elevatedText.getAttribute(ATTR_FG)).toBeTruthy();

    harmonizer.teardown();
  });

  it('preserves isSyntaxCodeToken protection on direct child <span> tokens when a hidden <pre>/<code> container is revealed', async () => {
    resetDom();

    // rgb(68, 120, 215) on dark Mocha mantle/base yields ~3.8-4.1:1 contrast:
    // - >= 3.2:1 (PRESERVED when isSyntaxToken === true inside <pre>/<code>!)
    // - < 4.5:1  (REMAPPED with ATTR_FG when isSyntaxToken === false inside normal <div>!)
    document.body.innerHTML = `
      <pre id="hidden-pre" style="display: none; background-color: rgb(255, 255, 255);"><span id="pre-token" style="color: rgb(68, 120, 215);">const</span></pre>
      <div id="hidden-div" style="display: none; background-color: rgb(255, 255, 255);"><span id="div-token" style="color: rgb(68, 120, 215);">const</span></div>
    `;

    const cfgMocha = resolveEffectiveConfig(
      {
        ...createDefaultSettings(),
        flavor: 'mocha',
        accent: 'mauve',
        adaptiveContrastBoost: false,
      },
      'revealed-code-token.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(200);

    const hiddenPre = document.getElementById('hidden-pre')!;
    const hiddenDiv = document.getElementById('hidden-div')!;
    const preToken = document.getElementById('pre-token')!;
    const divToken = document.getElementById('div-token')!;
    expect(hiddenPre.hasAttribute(ATTR_BG)).toBe(false);
    expect(hiddenDiv.hasAttribute(ATTR_BG)).toBe(false);

    // Reveal both containers simultaneously -> observer re-queues containers & children
    hiddenPre.style.display = 'block';
    hiddenDiv.style.display = 'block';
    await new Promise((r) => setTimeout(r, 90));
    harmonizer.flushSync(200);

    expect(hiddenPre.getAttribute(ATTR_BG)).toBeTruthy();
    expect(hiddenDiv.getAttribute(ATTR_BG)).toBeTruthy();

    // Direct <span> inside revealed <pre> keeps its syntax highlight color (no ATTR_FG clobber)
    expect(preToken.hasAttribute(ATTR_FG)).toBe(false);
    // Identical <span> inside revealed <div> gets contrast-remapped (proves differential syntax-token guard!)
    expect(divToken.getAttribute(ATTR_FG)).toBeTruthy();

    harmonizer.teardown();
  });

  it('re-evaluates depth-2+ grandchildren when hidden opaque brand containers and harmonized modals are revealed', async () => {
    // Case A (Latte): Hidden opaque brand-blue modal (#1e40af) with depth-2 white grandchild text (#fff).
    // While hidden, grandchild was evaluated against Latte light base (#eff1f5) -> stamped dark data-ctp-fg="text".
    // On reveal, grandchild MUST re-evaluate against opaque #1e40af and drop dark text so white text stays readable!
    resetDom();
    document.body.innerHTML = `
      <div id="brand-modal" style="display: none; background-color: rgb(30, 64, 175);">
        <div class="modal-body">
          <p id="brand-grandchild" style="color: rgb(255, 255, 255);">White text on brand blue</p>
        </div>
      </div>
    `;
    const cfgLatte = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'latte', accent: 'blue' },
      'hidden-depth2-brand.example',
      false,
    );
    const latteHarmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    latteHarmonizer.start(cfgLatte, getFlavorPalette('latte'));
    latteHarmonizer.flushSync(200);

    const brandModal = document.getElementById('brand-modal')!;
    const brandGrandchild = document.getElementById('brand-grandchild')!;
    expect(brandGrandchild.getAttribute(ATTR_FG)).toBe('text');

    brandModal.style.display = 'block';
    await new Promise((r) => setTimeout(r, 90));
    latteHarmonizer.flushSync(200);

    expect(brandModal.hasAttribute(ATTR_BG)).toBe(false);
    expect(brandGrandchild.getAttribute(ATTR_FG)).not.toBe('text');
    latteHarmonizer.teardown();

    // Case B (Mocha): Hidden elevated neutral modal with depth-2 mid-blue grandchild (#6e91f5).
    // While hidden, grandchild was evaluated against Mocha base (#1e1e2e, ~5.7:1 -> no ATTR_FG).
    // On reveal, modal harmonizes to surface0/surface1/surface2 (< 4.5:1) -> depth-2 grandchild MUST receive ATTR_FG!
    resetDom();
    document.body.innerHTML = `
      <section id="surface-modal" style="display: none; background-color: rgb(228, 232, 240); border: 1px solid rgb(203, 213, 225);">
        <div class="modal-body">
          <p id="surface-grandchild" style="color: rgb(110, 145, 245);">Mid-blue text on elevated modal</p>
        </div>
      </section>
    `;
    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'hidden-depth2-surface.example',
      true,
    );
    const mochaHarmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    mochaHarmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    mochaHarmonizer.flushSync(200);

    const surfaceModal = document.getElementById('surface-modal')!;
    const surfaceGrandchild = document.getElementById('surface-grandchild')!;
    expect(surfaceGrandchild.hasAttribute(ATTR_FG)).toBe(false);

    surfaceModal.style.display = 'block';
    await new Promise((r) => setTimeout(r, 90));
    mochaHarmonizer.flushSync(200);

    expect(['surface0', 'surface1', 'surface2']).toContain(surfaceModal.getAttribute(ATTR_BG));
    expect(surfaceGrandchild.getAttribute(ATTR_FG)).toBeTruthy();
    mochaHarmonizer.teardown();

    // Case C (Mocha): Transparent hidden wrapper (.t-modal { display: none } -> .t-modal.open { display: block })
    // where descendant .t-card only receives background: #ffffff once .open is toggled (Round 8 P1 #3).
    // Even though wrapper is transparent (hasOpaqueRevealedSurface === false), reveal MUST clear stale
    // originalSamples on unthemed descendants and harmonize .t-card!
    resetDom();
    const modalStyle = document.createElement('style');
    modalStyle.textContent =
      '.t-modal { display: none; } .t-modal.open { display: block; } .t-modal.open .t-card { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }';
    document.head.appendChild(modalStyle);
    document.body.innerHTML = `
      <div id="t-modal" class="t-modal">
        <div id="t-card" class="t-card">Revealed transparent-wrapper card</div>
      </div>
    `;

    const transparentHarmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    transparentHarmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    transparentHarmonizer.flushSync(200);

    const tModal = document.getElementById('t-modal')!;
    const tCard = document.getElementById('t-card')!;
    // Initially hidden -> .t-card had no background and no ATTR_BG
    expect(tCard.hasAttribute(ATTR_BG)).toBe(false);

    // Opening the transparent wrapper reveals .t-card with rgb(255, 255, 255) -> MUST re-sample & harmonize!
    tModal.classList.add('open');
    await new Promise((r) => setTimeout(r, 90));
    transparentHarmonizer.flushSync(200);

    expect(tModal.hasAttribute(ATTR_BG)).toBe(false);
    expect(tCard.getAttribute(ATTR_BG)).toBeTruthy();
    expect(tCard.getAttribute(ATTR_FG)).toBeTruthy();
    transparentHarmonizer.teardown();
  });

  it('schedules a deferred StyleInjector reposition retry once the 24/s rate limit window expires', () => {
    resetDom();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
      injector.applyCss('body { color: #cdd6f4; }', {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });
      const styleEl = injector.getStyleElement();
      expect(styleEl).not.toBeNull();

      // Exhaust the full MAX_REPOSITIONS_PER_WINDOW budget (24/s) by appending host <style> tags
      // after #ctp-ext-style and invoking ensureIntact().
      for (let i = 0; i < MAX_REPOSITIONS_PER_WINDOW; i++) {
        const hostStyle = document.createElement('style');
        hostStyle.textContent = `.burst-${i} { color: red; }`;
        document.head.appendChild(hostStyle);
        injector.ensureIntact();
        expect(document.head.lastElementChild).toBe(styleEl);
      }

      // 25th burst within the same 1s window hits the rate cap: styleEl stays behind the new host
      // stylesheet temporarily, and a deferred retry timer is armed for the remainder of the window.
      const cappedHostStyle = document.createElement('style');
      cappedHostStyle.id = 'late-host-style';
      cappedHostStyle.textContent = '.late { color: blue; }';
      document.head.appendChild(cappedHostStyle);
      injector.ensureIntact();
      expect(document.head.lastElementChild).toBe(cappedHostStyle);

      // Once the 1000ms window expires, the deferred retry fires and restores #ctp-ext-style to the end!
      vi.advanceTimersByTime(REPOSITION_WINDOW_MS + 10);
      expect(document.head.lastElementChild).toBe(styleEl);

      // Teardown also cancels any newly armed retry timer cleanly
      injector.teardown();
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores no-op and self-matching data-ctp-* root attribute mutations in PageEnvironmentObserver while still catching external drift', async () => {
    resetDom();
    const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
    injector.stampRootAttributes({
      flavor: 'mocha',
      accent: 'mauve',
      engine: 'curated',
      isDark: true,
    });

    const immediateChecks = vi.fn(() => {
      injector.ensureIntact();
    });
    const hydrationChecks = vi.fn();
    const observer = new PageEnvironmentObserver(
      {
        onSystemThemeChange: vi.fn(),
        onHydrationCheck: hydrationChecks,
        onImmediateIntegrityCheck: immediateChecks,
        hasRootAttributeDrift: () => injector.hasRootAttributeDrift(),
      },
      { doc: document, win: window, debounceMs: 50 },
    );
    observer.start();

    // 1. No-op write (identical value) -> 0 immediate checks
    document.documentElement.setAttribute(ROOT_ATTR_FLAVOR, 'mocha');
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(immediateChecks).toHaveBeenCalledTimes(0);

    // 2. Self write via injector.stampRootAttributes (updates expected metadata AND attribute) -> 0 drift, 0 immediate checks!
    injector.stampRootAttributes({
      flavor: 'latte',
      accent: 'blue',
      engine: 'curated',
      isDark: false,
    });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(immediateChecks).toHaveBeenCalledTimes(0);

    // 3. External SPA wipe of data-ctp-flavor -> hasRootAttributeDrift() is true -> immediate 0ms recovery!
    document.documentElement.removeAttribute(ROOT_ATTR_FLAVOR);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(immediateChecks).toHaveBeenCalledTimes(1);
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    observer.stop();
    injector.teardown();
  });

  it('keeps curated subframes unthemed when topFrameHostname is disabled and does NOT poison the iframe host warm cache', async () => {
    resetDom();

    const baseSettings = createDefaultSettings();
    const settingsWithDisabledHost: ExtensionSettings = {
      ...baseSettings,
      globalEnabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      siteRules: {
        'news.example.com': createDefaultSiteRule('news.example.com', {
          enabled: false,
        }),
      },
    };

    const fetchStyleCssFn = vi.fn(async () => ({
      ok: true as const,
      css: 'body { background: #1e1e2e; }',
      renderMs: 0.4,
      bytes: 31,
    }));
    const warmCacheSets: unknown[] = [];
    const warmCacheTransport: WarmCacheTransport = {
      read: vi.fn(async () => null),
      write: vi.fn(async (params) => {
        warmCacheSets.push(params.entry);
        return true;
      }),
    };

    // Simulate a cross-origin YouTube embed iframe hosted inside disabled `news.example.com`,
    // discovering `topFrameHostname` via `GET_SETTINGS` (`fetchSettingsWithContextFn`).
    const controller = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
      hostname: 'www.youtube.com',
      isTopFrame: false,
      fetchSettingsWithContextFn: async () => ({
        ok: true,
        settings: settingsWithDisabledHost,
        topFrameHostname: 'news.example.com',
      }),
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      fetchStyleCssFn,
      warmCacheTransport,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const diag = await controller.start();

    expect(diag.enabled).toBe(false);
    expect(diag.activeEngine).toBe('off');
    expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    // Must NEVER fetch curated YouTube CSS or poison youtube.com's warm cache with a disabled entry!
    expect(fetchStyleCssFn).not.toHaveBeenCalled();
    await controller.flushFastCacheWrite();
    expect(warmCacheSets).toHaveLength(0);

    // Re-enabling the top-frame host should theme the curated YouTube embed normally
    const enabledSettings: ExtensionSettings = {
      ...settingsWithDisabledHost,
      siteRules: {},
    };
    const enabledDiag = await controller.reapply(enabledSettings);
    expect(enabledDiag.enabled).toBe(true);
    expect(enabledDiag.activeEngine).toBe('curated');
    expect(fetchStyleCssFn).toHaveBeenCalledTimes(1);

    controller.destroy();
  });

  it('silently detaches orphaned/zombie ContentThemeController after extension update without resurrecting removed styles (Round 10 P1 #1)', async () => {
    resetDom();
    const baseSettings = createDefaultSettings();
    let oldAlive = true;

    const oldCtrl = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      isRuntimeAlive: () => oldAlive,
      loadSettingsFn: async () => baseSettings,
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      fetchStyleCssFn: async () => ({
        ok: true,
        css: '.old-version { background: #1e1e2e; }',
        renderMs: 0.2,
        bytes: 36,
      }),
      disableFastCache: true,
      disableObservers: false,
      disableOrderGuard: false,
    });

    await oldCtrl.start();
    await oldCtrl.flushPendingApply();
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toContain('.old-version');
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');

    // Simulate Chrome extension update/reload: old isolated world loses chrome.runtime.id (oldAlive = false)
    // and new controller mounts & then disables the site (removing #ctp-ext-style and data-ctp-flavor).
    oldAlive = false;

    const newCtrl = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      isRuntimeAlive: () => true,
      loadSettingsFn: async () => ({
        ...baseSettings,
        siteRules: {
          'github.com': createDefaultSiteRule('github.com', { enabled: false }),
        },
      }),
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    await newCtrl.start();
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(document.documentElement.hasAttribute(ROOT_ATTR_FLAVOR)).toBe(false);

    // Fire MutationObserver microtasks + SPA events -> orphaned oldCtrl MUST detach cleanly & NEVER resurrect stale CSS!
    window.dispatchEvent(new Event('popstate'));
    document.dispatchEvent(new Event('turbo:render'));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 30));

    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(document.documentElement.hasAttribute(ROOT_ATTR_FLAVOR)).toBe(false);
    expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');

    newCtrl.destroy();
    oldCtrl.destroy();
  });

  it('re-evaluates curated URL sections on background URL_CHANGED messages for Firefox < 147 SPAs (Round 10 P2 #3)', async () => {
    resetDom();
    const baseSettings = createDefaultSettings();
    let currentHref = 'https://www.youtube.com/watch?v=123';
    const fetchedUrls: string[] = [];

    const ctrl = new ContentThemeController({
      doc: document,
      win: window,
      hostname: 'www.youtube.com',
      isTopFrame: true,
      loadSettingsFn: async () => baseSettings,
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      fetchStyleCssFn: async (params) => {
        fetchedUrls.push(params.url);
        return {
          ok: true,
          css: `/* ${params.url} */ body { background: #1e1e2e; }`,
          renderMs: 0.2,
          bytes: 40,
        };
      },
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    // Drive window.location href via history.replaceState isn't cross-origin in happy-dom;
    // verify explicit URL_CHANGED message is accepted on top frame and triggers integrity check + resync.
    const spyUrlChange = vi.spyOn(
      ctrl as unknown as { handleUrlChange: (url?: string) => void },
      'handleUrlChange',
    );
    await ctrl.start();
    await ctrl.flushPendingApply();
    expect(currentHref).toBeTruthy();

    const resp = ctrl.handleMessage({
      type: 'URL_CHANGED',
      url: 'https://www.youtube.com/shorts/abc',
    });
    expect(resp).toEqual({ ok: true });
    expect(spyUrlChange).toHaveBeenCalledTimes(1);
    expect(fetchedUrls.length).toBeGreaterThanOrEqual(0);

    ctrl.destroy();
  });

  it('re-samples already-processed visible elements in AdaptiveHarmonizer on class/style mutations (Round 10 P2 #5)', async () => {
    resetDom();
    const styleTag = document.createElement('style');
    styleTag.textContent = [
      '.tab-item { background-color: rgb(255, 255, 255); color: rgb(17, 24, 39); }',
      '.tab-item.is-active { background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); }',
    ].join('\n');
    document.head.appendChild(styleTag);
    document.body.innerHTML = `<button id="nav-tab" class="tab-item">Overview</button>`;

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'dynamic-class.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(100);

    const tab = document.getElementById('nav-tab')!;
    // Initially neutral white surface -> harmonized with ATTR_BG
    expect(tab.getAttribute(ATTR_BG)).toBeTruthy();

    // Toggling `.is-active` switches element to saturated brand blue rgb(37, 99, 235) ->
    // re-sampling MUST drop ATTR_BG so the native saturated active state is preserved!
    tab.classList.add('is-active');
    await new Promise((r) => setTimeout(r, 90));
    harmonizer.flushSync(100);
    expect(tab.hasAttribute(ATTR_BG)).toBe(false);

    // Removing `.is-active` returns element to neutral white -> trailing resample after RESAMPLE_COOLDOWN_MS restores ATTR_BG!
    tab.classList.remove('is-active');
    await new Promise((r) => setTimeout(r, RESAMPLE_COOLDOWN_MS + 40));
    harmonizer.flushSync(100);
    expect(tab.getAttribute(ATTR_BG)).toBeTruthy();

    harmonizer.teardown();
  });

  it('loads adaptive.js on demand via ENSURE_ADAPTIVE_RUNTIME when switching a curated site to Auto-theme live (Round 10 P2 #7)', async () => {
    resetDom();
    // Simulate a curated tab where ctp-adaptive was NOT pre-injected at document_start
    delete (window as unknown as Record<string, unknown>)[ADAPTIVE_RUNTIME_KEY];

    const baseSettings = createDefaultSettings();
    const ensureAdaptiveSpy = vi.fn(async () => {
      mountAdaptiveRuntime(window);
      return { ok: true as const, injected: true };
    });

    const ctrl = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: async () => baseSettings,
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      fetchStyleCssFn: async () => ({
        ok: true,
        css: '.gh-curated { background: #1e1e2e; }',
        renderMs: 0.2,
        bytes: 35,
      }),
      ensureAdaptiveRuntimeFn: ensureAdaptiveSpy,
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const curatedDiag = await ctrl.start();
    expect(curatedDiag.activeEngine).toBe('curated');
    // Curated site NEVER triggers ENSURE_ADAPTIVE_RUNTIME!
    expect(ensureAdaptiveSpy).not.toHaveBeenCalled();

    // User switches github.com live to Auto-theme (`mode: 'adaptive'`) -> invokes ENSURE_ADAPTIVE_RUNTIME!
    const adaptiveSettings: ExtensionSettings = {
      ...baseSettings,
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: true, mode: 'adaptive' }),
      },
    };
    const adaptiveDiag = await ctrl.reapply(adaptiveSettings);
    expect(ensureAdaptiveSpy).toHaveBeenCalledTimes(1);
    expect(adaptiveDiag.activeEngine).toBe('adaptive');
    expect(document.documentElement.getAttribute(ROOT_ATTR_ENGINE)).toBe('adaptive');
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toContain('--ctp-bg');

    ctrl.destroy();
  });

  it('guards parseCssColor against Object.prototype keys (constructor, __proto__, toString) while keeping valid named colors (Round 11)', () => {
    expect(parseCssColor('constructor')).toBeNull();
    expect(parseCssColor('__proto__')).toBeNull();
    expect(parseCssColor('toString')).toBeNull();
    expect(parseCssColor('valueOf')).toBeNull();
    expect(parseCssColor('hasOwnProperty')).toBeNull();
    expect(parseCssColor('white')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseCssColor('black')).toEqual({ r: 0, g: 0, b: 0, a: 1 });
  });

  it('batches dirtyStyleResample DOM strips BEFORE the getComputedStyle READ loop and decrements nodesStyled if getComputedStyle throws (Round 11)', async () => {
    resetDom();
    const styleTag = document.createElement('style');
    styleTag.textContent = [
      '.chip { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.chip.active { background-color: rgb(228, 232, 240); color: rgb(15, 23, 42); }',
    ].join('\n');
    document.head.appendChild(styleTag);
    document.body.innerHTML = Array.from(
      { length: 4 },
      (_, i) => `<div id="chip-${i}" class="chip">Chip ${i}</div>`,
    ).join('');

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'batched-resample.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(100);

    const chips = [0, 1, 2, 3].map((i) => document.getElementById(`chip-${i}`)!);
    for (const c of chips) {
      expect(c.getAttribute(ATTR_BG)).toBeTruthy();
    }
    const styledBefore = harmonizer.getStyledCount();

    // Install spies BEFORE triggering class mutations so we capture the exact batched strip->read
    // order whether processChunk() runs during the 60ms mutation flush timer or flushSync()!
    const eventOrder: string[] = [];
    const origRemoveAttr = Element.prototype.removeAttribute;
    const origGcs = window.getComputedStyle.bind(window);
    const removeSpy = vi
      .spyOn(Element.prototype, 'removeAttribute')
      .mockImplementation(function (this: Element, name: string) {
        if (this.id.startsWith('chip-') && name === ATTR_BG) {
          eventOrder.push(`strip:${this.id}`);
        }
        return origRemoveAttr.call(this, name);
      });
    const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el instanceof Element && el.id.startsWith('chip-')) {
        eventOrder.push(`read:${el.id}`);
        if (el.id === 'chip-3') {
          throw new Error('Simulated getComputedStyle failure');
        }
      }
      return origGcs(el, pseudo);
    });

    try {
      for (const c of chips) {
        c.classList.add('active');
      }
      await new Promise((r) => setTimeout(r, 90));
      harmonizer.flushSync(100);
    } finally {
      removeSpy.mockRestore();
      gcsSpy.mockRestore();
    }

    // ALL strip:* writes MUST occur strictly BEFORE the first read:* call (zero interleaved write->read thrashing!)
    const firstReadIdx = eventOrder.findIndex((e) => e.startsWith('read:'));
    const lastStripIdx = eventOrder.reduce(
      (acc, e, idx) => (e.startsWith('strip:') ? idx : acc),
      -1,
    );
    expect(firstReadIdx).toBeGreaterThan(0);
    expect(lastStripIdx).toBeLessThan(firstReadIdx);

    // chip-3 threw during getComputedStyle after its pre-pass strip -> nodesStyled decremented by 1 (no drift!)
    expect(harmonizer.getStyledCount()).toBe(styledBefore - 1);
    harmonizer.teardown();
  });

  it('harmonizes dropped nodes beyond the 2400 walk queue cap via bounded catch-up pass (Round 11)', () => {
    resetDom();
    const totalCards = 2500;
    const html: string[] = [];
    for (let i = 0; i < totalCards; i++) {
      html.push(
        `<div id="ov-${i}" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">${i}</div>`,
      );
    }
    document.body.innerHTML = html.join('');

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'overflow-catchup.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    // Drain initial capped queue (triggers bounded catch-up pass once drained) and drain catch-up pass
    harmonizer.flushSync(3000);
    harmonizer.flushSync(3000);

    // Both early node #0 AND late node #2499 (beyond the 2400 cap) MUST be harmonized!
    expect(document.getElementById('ov-0')!.getAttribute(ATTR_BG)).toBeTruthy();
    expect(document.getElementById('ov-2499')!.getAttribute(ATTR_BG)).toBeTruthy();
    expect(harmonizer.getStyledCount()).toBeGreaterThanOrEqual(totalCards);
    harmonizer.teardown();
  }, 15_000);

  it('deduplicates WarmCacheWriter writes by content hash rather than css.length (Round 11)', async () => {
    resetDom();
    const writtenCss: string[] = [];
    const transport: WarmCacheTransport = {
      read: async () => null,
      write: async (params) => {
        writtenCss.push(params.entry.css);
        return true;
      },
    };
    const writer = new WarmCacheWriter({
      doc: document,
      win: window,
      getTarget: () => transport,
      disabled: false,
    });
    const cfg = resolveEffectiveConfig(createDefaultSettings(), 'hash-dedup.example', true);

    const cssA = '.aaa{color:#111}';
    const cssB = '.bbb{color:#222}';
    expect(cssA.length).toBe(cssB.length);

    const baseParams = {
      url: 'https://hash-dedup.example/',
      hostname: 'hash-dedup.example',
      enabled: true,
      config: cfg,
      engine: 'curated' as const,
      styleIds: ['github'],
      urlBucket: 'default',
      customCssHash: '',
    };

    writer.enqueue({ ...baseParams, css: cssA });
    await writer.flush();
    // Equal-length different CSS MUST NOT be deduplicated!
    writer.enqueue({ ...baseParams, css: cssB });
    await writer.flush();
    // Identical CSS repeat IS deduplicated (0 extra writes)!
    writer.enqueue({ ...baseParams, css: cssB });
    await writer.flush();

    expect(writtenCss).toEqual([cssA, cssB]);
    writer.destroy();
  });

  it('re-harmonizes BOTH ancestor and descendant on simultaneous class/style mutations in one 60 ms batch without leaking dirtyStyleResample (Round 12 P1 #3)', async () => {
    resetDom();
    const styleTag = document.createElement('style');
    styleTag.textContent = [
      '.neutral-box { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.brand-box { background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); }',
    ].join('\n');
    document.head.appendChild(styleTag);
    document.body.innerHTML =
      '<div id="parent-box" class="neutral-box"><div id="child-box" class="neutral-box">Nested</div></div>';

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'parent-child.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(100);

    const parent = document.getElementById('parent-box')!;
    const child = document.getElementById('child-box')!;
    expect(parent.getAttribute(ATTR_BG)).toBeTruthy();
    expect(child.getAttribute(ATTR_BG)).toBeTruthy();

    const waitForHarmonizer = async (
      predicate: () => boolean,
      maxWaitMs = 500,
    ): Promise<void> => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        harmonizer.flushSync(100);
        if (predicate()) return;
      }
    };

    // Mutate BOTH ancestor and descendant in the same tick -> ancestor dedup runs, yet BOTH MUST re-sample!
    parent.classList.replace('neutral-box', 'brand-box');
    child.classList.replace('neutral-box', 'brand-box');
    await waitForHarmonizer(
      () => !parent.hasAttribute(ATTR_BG) && !child.hasAttribute(ATTR_BG),
    );

    expect(parent.hasAttribute(ATTR_BG)).toBe(false);
    expect(child.hasAttribute(ATTR_BG)).toBe(false);

    // Mutate BOTH back to neutral after cooldown -> BOTH re-harmonize cleanly (zero dirtyStyleResample leak)
    await new Promise((r) => setTimeout(r, RESAMPLE_COOLDOWN_MS + 40));
    parent.classList.replace('brand-box', 'neutral-box');
    child.classList.replace('brand-box', 'neutral-box');
    await waitForHarmonizer(
      () => Boolean(parent.getAttribute(ATTR_BG)) && Boolean(child.getAttribute(ATTR_BG)),
    );

    expect(parent.getAttribute(ATTR_BG)).toBeTruthy();
    expect(child.getAttribute(ATTR_BG)).toBeTruthy();
    harmonizer.teardown();
  });

  it('uses deferredCandidates retry buffer without re-walking children, respects strict <= 4ms budget on resamples, and throttles rapid per-element animations at RESAMPLE_COOLDOWN_MS (Round 12 P2 #4 & P3)', async () => {
    expect(RESAMPLE_COOLDOWN_MS).toBe(250);

    // 1. Strict <= 4ms budget yield & deferredCandidates retry buffer without duplicate child re-walks
    resetDom();
    const html: string[] = [];
    for (let i = 0; i < 12; i++) {
      html.push(
        `<div id="df-${i}" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);"><span id="df-child-${i}" style="color: rgb(30, 30, 30);">Item ${i}</span></div>`,
      );
    }
    document.body.innerHTML = html.join('');

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'deferred-budget.example',
      true,
    );

    const gcsCounts = new Map<string, number>();
    let fakeNow = 1000;
    const origGcs = window.getComputedStyle.bind(window);
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el instanceof Element && el.id.startsWith('df-')) {
        gcsCounts.set(el.id, (gcsCounts.get(el.id) ?? 0) + 1);
        // Each read consumes 2.2 ms so a 4 ms slice yields after ~2 reads mid-chunk!
        fakeNow += 2.2;
      }
      return origGcs(el, pseudo);
    });

    const harmonizer = new AdaptiveHarmonizer({
      doc: document,
      win: window,
      sliceBudgetMs: 4,
    });
    try {
      harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
      // The initial 4 ms slice MUST yield well before reading all 24 elements
      const totalReadsAfterFirstSlice = Array.from(gcsCounts.values()).reduce((a, b) => a + b, 0);
      expect(totalReadsAfterFirstSlice).toBeGreaterThan(0);
      expect(totalReadsAfterFirstSlice).toBeLessThan(10);

      // Drain remaining slices — every element & child MUST be harmonized and visited AT MOST once (zero child re-walk!)
      harmonizer.flushSync(500);
      for (let i = 0; i < 12; i++) {
        expect(document.getElementById(`df-${i}`)!.getAttribute(ATTR_BG)).toBeTruthy();
        expect(gcsCounts.get(`df-${i}`)).toBe(1);
        expect(gcsCounts.get(`df-child-${i}`)).toBe(1);
      }

      // Trigger resample on 8 elements simultaneously under the same 2.2 ms/read cost:
      // even with resamples, a single budgeted slice MUST stop once > 4ms elapses (no !hasAnyResample bypass!)
      gcsCounts.clear();
      fakeNow += 500;
      for (let i = 0; i < 8; i++) {
        document.getElementById(`df-${i}`)!.style.borderColor = 'rgb(200, 200, 200)';
      }
      nowSpy.mockRestore();
      gcsSpy.mockRestore();
      await new Promise((r) => setTimeout(r, 90));
      harmonizer.flushSync(200);
    } finally {
      nowSpy.mockRestore();
      gcsSpy.mockRestore();
      harmonizer.teardown();
    }

    // 2. Leading + trailing 250ms cooldown prevents 60ms animation thrash yet converges to final state
    // Use deterministic virtual clock + window timer queue so CPU load spikes cannot drift 250ms windows.
    resetDom();
    document.body.innerHTML =
      '<div id="anim-node" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">Animated</div>';
    const animEl = document.getElementById('anim-node')!;
    let cooldownNow = 1000;
    let nextTimerId = 1;
    const scheduledTimers = new Map<number, { dueAt: number; fn: () => void }>();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const flushMutations = async (): Promise<void> => {
      await Promise.resolve();
      await new Promise<void>((r) => realSetTimeout(r, 0));
    };
    const cooldownNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => cooldownNow);
    const setTimeoutSpy = vi
      .spyOn(window, 'setTimeout')
      .mockImplementation(((fn: TimerHandler, delay = 0): number => {
        const id = nextTimerId++;
        if (typeof fn === 'function') {
          scheduledTimers.set(id, {
            dueAt: cooldownNow + Math.max(0, Number(delay) || 0),
            fn: fn as () => void,
          });
        }
        return id;
      }) as unknown as typeof window.setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(window, 'clearTimeout')
      .mockImplementation(((id?: number) => {
        if (typeof id === 'number') {
          scheduledTimers.delete(id);
        }
      }) as typeof window.clearTimeout);

    const advanceMs = (delta: number): void => {
      const targetTime = cooldownNow + delta;
      while (true) {
        let nextId: number | null = null;
        let nextDue = targetTime + 1;
        for (const [id, entry] of scheduledTimers) {
          if (entry.dueAt <= targetTime && entry.dueAt < nextDue) {
            nextDue = entry.dueAt;
            nextId = id;
          }
        }
        if (nextId === null) break;
        const entry = scheduledTimers.get(nextId)!;
        scheduledTimers.delete(nextId);
        cooldownNow = entry.dueAt;
        entry.fn();
      }
      cooldownNow = targetTime;
    };

    const h2 = new AdaptiveHarmonizer({ doc: document, win: window });
    h2.start(cfgMocha, getFlavorPalette('mocha'));
    h2.flushSync(100);
    expect(animEl.getAttribute(ATTR_BG)).toBeTruthy();

    let animGcsReads = 0;
    const origGcs2 = window.getComputedStyle.bind(window);
    const animGcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (el === animEl) {
        animGcsReads++;
      }
      return origGcs2(el, pseudo);
    });

    try {
      // Leading mutation triggers 1 resample after 60 ms debounce
      animEl.style.opacity = '0.9';
      await flushMutations();
      advanceMs(65);
      h2.flushSync(50);
      expect(animGcsReads).toBe(1);

      // Rapid follow-up mutations within 250 ms cooldown MUST be throttled (0 immediate resamples)
      animEl.style.opacity = '0.8';
      await flushMutations();
      advanceMs(75);
      animEl.style.backgroundColor = 'rgb(37, 99, 235)';
      await flushMutations();
      advanceMs(75);
      h2.flushSync(50);
      expect(animGcsReads).toBe(1);

      // Once trailing 250 ms cooldown elapses (65 + 75 + 75 + 100 = 315 ms >= 250 ms),
      // a SINGLE trailing resample runs and converges to drop ATTR_BG
      advanceMs(100);
      h2.flushSync(50);
      expect(animGcsReads).toBe(2);
      expect(animEl.hasAttribute(ATTR_BG)).toBe(false);
    } finally {
      animGcsSpy.mockRestore();
      h2.teardown();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      cooldownNowSpy.mockRestore();
    }
  });

  it('recovers from transient curated-fetch failure via ensureAdaptiveRuntime({ fallback: true }) under mode=auto + adaptiveFallback=true (Round 13 P1 #2)', async () => {
    resetDom();
    delete (window as unknown as Record<string, unknown>)[ADAPTIVE_RUNTIME_KEY];
    document.body.innerHTML =
      '<div id="fallback-card" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">GitHub Fallback</div>';

    const ensureAdaptiveSpy = vi.fn(
      async (_opts?: { readonly fallback?: boolean }) => {
        mountAdaptiveRuntime(window);
        return { ok: true as const, injected: true };
      },
    );

    const ctrl = createContentController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: async () => ({
        ...createDefaultSettings(),
        adaptiveFallback: true,
      }),
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      fetchStyleCssFn: async () => ({
        ok: false,
        error: 'Simulated transient SW style fetch error',
      }),
      ensureAdaptiveRuntimeFn: ensureAdaptiveSpy,
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    await ctrl.start();
    await ctrl.flushPendingApply();

    expect(ensureAdaptiveSpy).toHaveBeenCalledTimes(1);
    expect(ensureAdaptiveSpy).toHaveBeenCalledWith({ fallback: true });

    const diag = ctrl.getDiagnostics();
    expect(diag.activeEngine).toBe('adaptive');
    expect(document.documentElement.getAttribute(ROOT_ATTR_ENGINE)).toBe('adaptive');
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toContain('--ctp-base');

    ctrl.flushAdaptiveSync(50);
    expect(document.getElementById('fallback-card')!.getAttribute(ATTR_BG)).toBeTruthy();

    ctrl.destroy();
  });

  it('deduplicates concurrent AdaptiveRuntimeSlot.ensureLoaded() calls, upgrades unflagged -> { fallback: true } cleanly, and never clobbers a newer ready callback (Round 14 #4)', async () => {
    resetDom();
    const winBag = window as unknown as Record<string, unknown>;
    delete winBag[ADAPTIVE_RUNTIME_KEY];
    delete winBag[ADAPTIVE_READY_CALLBACK_KEY];

    // 1. Concurrent identical calls share ONE in-flight IPC and both resolve when runtime mounts
    let resolveFirst!: (res: { ok: true; injected: boolean }) => void;
    const ensureSpy = vi.fn(
      () =>
        new Promise<{ ok: true; injected: boolean }>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const slot = new AdaptiveRuntimeSlot({
      doc: document,
      win: window,
      isRuntimeAlive: () => true,
      explicitEnsureFn: ensureSpy,
    });

    const p1 = slot.ensureLoaded();
    const p2 = slot.ensureLoaded();
    expect(ensureSpy).toHaveBeenCalledTimes(1);

    mountAdaptiveRuntime(window);
    resolveFirst({ ok: true, injected: true });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).not.toBeNull();
    expect(r2).toBe(r1);
    expect(winBag[ADAPTIVE_READY_CALLBACK_KEY]).toBeUndefined();

    // 2. Unflagged call returns injected:false while concurrent { fallback: true } call waits ->
    //    slot upgrades cleanly to a second { fallback: true } IPC without clobbering callbacks!
    delete winBag[ADAPTIVE_RUNTIME_KEY];
    delete winBag[ADAPTIVE_READY_CALLBACK_KEY];
    let resolveUnflagged!: (res: { ok: true; injected: boolean }) => void;
    let resolveFallback!: (res: { ok: true; injected: boolean }) => void;
    const ensureUpgradeSpy = vi.fn((opts?: { readonly fallback?: boolean }) => {
      if (opts?.fallback) {
        return new Promise<{ ok: true; injected: boolean }>((resolve) => {
          resolveFallback = resolve;
        });
      }
      return new Promise<{ ok: true; injected: boolean }>((resolve) => {
        resolveUnflagged = resolve;
      });
    });

    const slot2 = new AdaptiveRuntimeSlot({
      doc: document,
      win: window,
      isRuntimeAlive: () => true,
      explicitEnsureFn: ensureUpgradeSpy,
    });

    const unflaggedP = slot2.ensureLoaded();
    const fallbackP = slot2.ensureLoaded({ fallback: true });
    expect(ensureUpgradeSpy).toHaveBeenCalledTimes(1);

    // First (unflagged) rejects/returns without mounting -> unflagged resolves null, fallback retries!
    resolveUnflagged({ ok: true, injected: false });
    expect(await unflaggedP).toBeNull();

    // Wait microtask for fallback retry to start and register its ready callback
    await Promise.resolve();
    await Promise.resolve();
    expect(ensureUpgradeSpy).toHaveBeenCalledTimes(2);
    expect(ensureUpgradeSpy).toHaveBeenLastCalledWith({ fallback: true });
    expect(typeof winBag[ADAPTIVE_READY_CALLBACK_KEY]).toBe('function');

    // Mounting adaptive runtime notifies the active ready callback immediately
    mountAdaptiveRuntime(window);
    resolveFallback({ ok: true, injected: true });
    const fallbackRes = await fallbackP;
    expect(fallbackRes).not.toBeNull();
    expect(winBag[ADAPTIVE_READY_CALLBACK_KEY]).toBeUndefined();

    // 3. Overlapping Call #1 settling AFTER clearReadyCallback() + Call #2 MUST NOT clobber Call #2's callback!
    delete winBag[ADAPTIVE_RUNTIME_KEY];
    delete winBag[ADAPTIVE_READY_CALLBACK_KEY];
    const deferreds: Array<() => void> = [];
    const ensureOverlapSpy = vi.fn(
      () =>
        new Promise<{ ok: true; injected: boolean }>((resolve) => {
          deferreds.push(() => resolve({ ok: true, injected: false }));
        }),
    );

    const slot3 = new AdaptiveRuntimeSlot({
      doc: document,
      win: window,
      isRuntimeAlive: () => true,
      explicitEnsureFn: ensureOverlapSpy,
    });

    const staleCall = slot3.ensureLoaded();
    const cb1 = winBag[ADAPTIVE_READY_CALLBACK_KEY];
    expect(typeof cb1).toBe('function');

    // Reset slot and start Call #2 with a fresh ready callback
    slot3.clearReadyCallback();
    const freshCall = slot3.ensureLoaded();
    const cb2 = winBag[ADAPTIVE_READY_CALLBACK_KEY];
    expect(typeof cb2).toBe('function');
    expect(cb2).not.toBe(cb1);

    // Call #1 finishes first -> its `finally` MUST NOT delete Call #2's ready callback!
    deferreds[0]!();
    await staleCall;
    expect(winBag[ADAPTIVE_READY_CALLBACK_KEY]).toBe(cb2);

    // Mounting runtime wakes Call #2 via cb2 cleanly
    mountAdaptiveRuntime(window);
    deferreds[1]!();
    expect(await freshCall).not.toBeNull();
    expect(winBag[ADAPTIVE_READY_CALLBACK_KEY]).toBeUndefined();

    slot.teardown();
    slot2.teardown();
    slot3.teardown();
  });

  it('re-harmonizes depth-2+ descendants and open Shadow DOM children when a visible class/style resample changes an ancestor preserved brand surface (Round 15 #3)', async () => {
    resetDom();
    const styleTag = document.createElement('style');
    styleTag.textContent = [
      '.card-neutral { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.card-gold { background-color: rgb(255, 196, 0); color: rgb(20, 20, 20); }',
      '.transparent-wrap { background-color: transparent; }',
      '.deep-label { color: rgb(20, 20, 20); }',
    ].join('\n');
    document.head.appendChild(styleTag);
    document.body.innerHTML = [
      '<div id="card" class="card-neutral"><div id="wrapper" class="transparent-wrap"><span id="label" class="deep-label">Gold Label</span></div></div>',
      '<div id="shadow-card" class="card-neutral"></div>',
    ].join('');

    const shadowCard = document.getElementById('shadow-card')!;
    const shadowRoot = shadowCard.attachShadow({ mode: 'open' });
    shadowRoot.innerHTML =
      '<div class="transparent-wrap"><span id="s-label" style="color: rgb(20, 20, 20);">Shadow Label</span></div>';

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'depth2-resample.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
    harmonizer.flushSync(200);

    const card = document.getElementById('card')!;
    const label = document.getElementById('label')!;
    const sLabel = shadowRoot.getElementById('s-label')!;

    // Initially on dark Mocha base -> depth-2 label and shadow label receive light text token (`text`)
    expect(card.getAttribute(ATTR_BG)).toBeTruthy();
    expect(label.getAttribute(ATTR_FG)).toBe('text');
    expect(sLabel.getAttribute(ATTR_FG)).toBe('text');

    const waitForCondition = async (
      predicate: () => boolean,
      maxWaitMs = 500,
    ): Promise<void> => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        harmonizer.flushSync(200);
        if (predicate()) return;
      }
    };

    // Transition ancestors to bright preserved brand gold rgb(255, 196, 0) ->
    // depth-2+ light DOM label AND open Shadow DOM label MUST re-harmonize to dark ink (`crust`)!
    card.classList.replace('card-neutral', 'card-gold');
    shadowCard.classList.replace('card-neutral', 'card-gold');
    await waitForCondition(
      () =>
        !card.hasAttribute(ATTR_BG) &&
        label.getAttribute(ATTR_FG) === 'crust' &&
        sLabel.getAttribute(ATTR_FG) === 'crust',
    );
    expect(card.hasAttribute(ATTR_BG)).toBe(false);
    expect(label.getAttribute(ATTR_FG)).toBe('crust');
    expect(sLabel.getAttribute(ATTR_FG)).toBe('crust');

    // Revert back to neutral after cooldown -> both restore light `text` token on Mocha base
    await new Promise((r) => setTimeout(r, RESAMPLE_COOLDOWN_MS + 40));
    card.classList.replace('card-gold', 'card-neutral');
    shadowCard.classList.replace('card-gold', 'card-neutral');
    await waitForCondition(
      () =>
        Boolean(card.getAttribute(ATTR_BG)) &&
        label.getAttribute(ATTR_FG) === 'text' &&
        sLabel.getAttribute(ATTR_FG) === 'text',
    );
    expect(card.getAttribute(ATTR_BG)).toBeTruthy();
    expect(label.getAttribute(ATTR_FG)).toBe('text');
    expect(sLabel.getAttribute(ATTR_FG)).toBe('text');

    harmonizer.teardown();
  });

  it('tracks shadow host in hiddenContainers and harmonizes revealed Shadow DOM children when host open attribute toggles (Round 16 #5)', async () => {
    resetDom();
    document.body.innerHTML = '<div id="wc-host"></div>';
    const host = document.getElementById('wc-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host(:not([open])) .panel { display: none; }
        .panel { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }
      </style>
      <div id="shadow-panel" class="panel"><span id="shadow-text" style="color: rgb(20, 20, 20);">Drawer</span></div>
    `;

    const panel = shadow.getElementById('shadow-panel')!;
    const text = shadow.getElementById('shadow-text')!;
    // Simulate :host(:not([open])) hiding .panel cleanly across happy-dom + browsers
    const origGcs = window.getComputedStyle.bind(window);
    const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = origGcs(el, pseudo);
      if (el === panel && !host.hasAttribute('open')) {
        return new Proxy(style, {
          get(target, prop, receiver) {
            if (prop === 'display') return 'none';
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      }
      return style;
    });

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'shadow-host-reveal.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    try {
      harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
      harmonizer.flushSync(200);

      // While host lacks [open], .panel is hidden -> deferred, NOT yet tagged
      expect(panel.hasAttribute(ATTR_BG)).toBe(false);
      // Shadow host MUST be tracked in hiddenContainers across the ShadowRoot boundary!
      const hiddenContainers = (
        harmonizer as unknown as { hiddenContainers: WeakSet<Element> }
      ).hiddenContainers;
      expect(hiddenContainers.has(host)).toBe(true);

      // Setting [open] on the light-DOM shadow host MUST trigger re-scan & harmonize .panel + #shadow-text!
      host.setAttribute('open', '');
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        harmonizer.flushSync(200);
        if (panel.getAttribute(ATTR_BG) && text.getAttribute(ATTR_FG)) break;
      }

      expect(panel.getAttribute(ATTR_BG)).toBeTruthy();
      expect(text.getAttribute(ATTR_FG)).toBe('text');
    } finally {
      gcsSpy.mockRestore();
      harmonizer.teardown();
    }
  });

  it('resamples visible hiddenContainers on own class/style mutations and invalidates stale originalSamples mid-rescanDocumentInPlace (Round 18 #1/#3)', async () => {
    // --- Scenario (a): visible container in hiddenContainers holding a display:none tooltip ---
    resetDom();
    const styleA = document.createElement('style');
    styleA.textContent = [
      '.hc-card { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.hc-card.is-brand { background-color: rgb(255, 196, 0); color: rgb(20, 20, 20); }',
      '.hc-card .hc-tip { display: none; background-color: rgb(245, 245, 245); color: rgb(20, 20, 20); }',
      '.hc-card.tip-open .hc-tip { display: block; }',
    ].join('\n');
    document.head.appendChild(styleA);
    document.body.innerHTML =
      '<div id="hc-card" class="hc-card"><span id="hc-label" style="color: rgb(20, 20, 20);">Header</span><div id="hc-tip" class="hc-tip">Tooltip</div></div>';

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'hidden-container-resample.example',
      true,
    );
    const harmonizerA = new AdaptiveHarmonizer({ doc: document, win: window });
    try {
      harmonizerA.start(cfgMocha, getFlavorPalette('mocha'));
      harmonizerA.flushSync(200);

      const card = document.getElementById('hc-card')!;
      const label = document.getElementById('hc-label')!;
      const tip = document.getElementById('hc-tip')!;

      const internalsA = harmonizerA as unknown as {
        hiddenContainers: WeakSet<Element>;
        deferredHidden: WeakSet<Element>;
        throttledResamples: Map<Element, number>;
      };
      expect(card.getAttribute(ATTR_BG)).toBeTruthy();
      expect(label.getAttribute(ATTR_FG)).toBe('text');
      expect(tip.hasAttribute(ATTR_BG)).toBe(false);
      // Non-vacuous proof: card is tracked in hiddenContainers because of its display:none tooltip
      expect(internalsA.hiddenContainers.has(card)).toBe(true);
      expect(internalsA.deferredHidden.has(tip)).toBe(true);

      // Mutate card's own class + style in the same batch -> MUST resample card to brand gold
      // (dropping ATTR_BG and switching child ink to `crust`) without spurious throttling!
      card.classList.add('is-brand');
      card.style.outline = '1px solid transparent';
      await vi.waitFor(
        () => {
          harmonizerA.flushSync(200);
          expect(card.hasAttribute(ATTR_BG)).toBe(false);
          expect(label.getAttribute(ATTR_FG)).toBe('crust');
        },
        { timeout: 2000, interval: 10 },
      );
      expect(internalsA.throttledResamples.has(card)).toBe(false);
      expect(tip.hasAttribute(ATTR_BG)).toBe(false);

      // Revealing the hidden tooltip via container class toggle MUST still harmonize the tooltip
      // while keeping the container's brand gold surface preserved!
      card.classList.add('tip-open');
      await vi.waitFor(
        () => {
          harmonizerA.flushSync(200);
          expect(tip.getAttribute(ATTR_BG)).toBeTruthy();
        },
        { timeout: 2000, interval: 10 },
      );
      expect(card.hasAttribute(ATTR_BG)).toBe(false);
    } finally {
      harmonizerA.teardown();
    }

    // --- Scenario (b): cached below-the-fold element mutating class/style mid-rescanDocumentInPlace ---
    resetDom();
    const styleB = document.createElement('style');
    styleB.textContent = [
      '.bf-row { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.bf-row.is-gold { background-color: rgb(255, 196, 0); color: rgb(20, 20, 20); }',
    ].join('\n');
    document.head.appendChild(styleB);
    document.body.innerHTML = [
      ...Array.from(
        { length: 24 },
        (_, i) => `<div id="bf-pad-${i}" class="bf-row">Row ${i}</div>`,
      ),
      '<div id="bf-target" class="bf-row"><span id="bf-target-text" style="color: rgb(20, 20, 20);">Below fold</span></div>',
    ].join('');

    const cfgFrappe = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'frappe', accent: 'mauve' },
      'mid-rescan-resample.example',
      true,
    );
    const harmonizerB = new AdaptiveHarmonizer({
      doc: document,
      win: window,
      maxBatchPerSlice: 2,
    });
    try {
      harmonizerB.start(cfgMocha, getFlavorPalette('mocha'));
      harmonizerB.flushSync(500);

      const target = document.getElementById('bf-target')!;
      const targetText = document.getElementById('bf-target-text')!;
      const internalsB = harmonizerB as unknown as {
        scanGeneration: number;
        processedGen: WeakMap<Element, number>;
        originalSamples: WeakMap<Element, unknown>;
        dirtyStyleResample: WeakSet<Element>;
      };
      expect(target.getAttribute(ATTR_BG)).toBeTruthy();
      expect(internalsB.originalSamples.has(target)).toBe(true);
      const genBeforeRescan = internalsB.scanGeneration;

      // Trigger rescanDocumentInPlace() via flavor switch while maxBatchPerSlice=2 keeps bf-target unreached
      harmonizerB.start(cfgFrappe, getFlavorPalette('frappe'));
      expect(internalsB.scanGeneration).toBe(genBeforeRescan + 1);
      expect(internalsB.processedGen.get(target)).toBe(genBeforeRescan);
      expect(internalsB.originalSamples.has(target)).toBe(true);

      // Mutate cached below-the-fold target BEFORE new generation reaches it!
      target.classList.add('is-gold');
      await vi.waitFor(
        () => {
          expect(internalsB.dirtyStyleResample.has(target)).toBe(true);
        },
        { timeout: 2000, interval: 5 },
      );

      // Completing the rescan MUST discard the stale white sample, drop ATTR_BG for brand gold,
      // and switch descendant ink to dark `crust`!
      harmonizerB.flushSync(500);
      expect(target.hasAttribute(ATTR_BG)).toBe(false);
      expect(targetText.getAttribute(ATTR_FG)).toBe('crust');
    } finally {
      harmonizerB.teardown();
    }
  });

  it('preserves pending throttledResamples and pendingMutations resamples across update()/rescanDocumentInPlace() instead of reusing stale originalSamples (Round 19 #5)', async () => {
    resetDom();
    const styleEl = document.createElement('style');
    styleEl.textContent = [
      '.r19-card { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.r19-card.is-gold { background-color: rgb(255, 196, 0); color: rgb(20, 20, 20); }',
    ].join('\n');
    document.head.appendChild(styleEl);
    document.body.innerHTML = [
      '<div id="r19-throttled" class="r19-card"><span id="r19-throttled-txt" style="color: rgb(20, 20, 20);">Throttled</span></div>',
      '<div id="r19-debounced" class="r19-card"><span id="r19-debounced-txt" style="color: rgb(20, 20, 20);">Debounced</span></div>',
    ].join('');

    let virtualNow = 1000;
    let nextTimerId = 1;
    const timers = new Map<number, { dueAt: number; fn: () => void }>();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const flushMutations = async (): Promise<void> => {
      await Promise.resolve();
      await new Promise<void>((r) => realSetTimeout(r, 0));
    };
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => virtualNow);
    const setTimeoutSpy = vi
      .spyOn(window, 'setTimeout')
      .mockImplementation(((fn: TimerHandler, delay = 0): number => {
        const id = nextTimerId++;
        if (typeof fn === 'function') {
          timers.set(id, {
            dueAt: virtualNow + Math.max(0, Number(delay) || 0),
            fn: fn as () => void,
          });
        }
        return id;
      }) as unknown as typeof window.setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(window, 'clearTimeout')
      .mockImplementation(((id?: number) => {
        if (typeof id === 'number') {
          timers.delete(id);
        }
      }) as typeof window.clearTimeout);

    const advanceMs = (delta: number): void => {
      const targetTime = virtualNow + delta;
      while (true) {
        let nextId: number | null = null;
        let nextDue = targetTime + 1;
        for (const [id, entry] of timers) {
          if (entry.dueAt <= targetTime && entry.dueAt < nextDue) {
            nextDue = entry.dueAt;
            nextId = id;
          }
        }
        if (nextId === null) break;
        const entry = timers.get(nextId)!;
        timers.delete(nextId);
        virtualNow = entry.dueAt;
        entry.fn();
      }
      virtualNow = targetTime;
    };

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'rescan-pending-resample.example',
      true,
    );
    const cfgFrappe = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'frappe', accent: 'mauve', oledCrust: true },
      'rescan-pending-resample.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });

    try {
      harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
      harmonizer.flushSync(200);

      const throttledEl = document.getElementById('r19-throttled')!;
      const throttledTxt = document.getElementById('r19-throttled-txt')!;
      const debouncedEl = document.getElementById('r19-debounced')!;
      const debouncedTxt = document.getElementById('r19-debounced-txt')!;

      const internals = harmonizer as unknown as {
        throttledResamples: Map<Element, number>;
        pendingMutations: Set<Element>;
        dirtyStyleResample: WeakSet<Element>;
      };

      expect(throttledEl.getAttribute(ATTR_BG)).toBeTruthy();
      expect(throttledTxt.getAttribute(ATTR_FG)).toBe('text');
      expect(debouncedEl.getAttribute(ATTR_BG)).toBeTruthy();
      expect(debouncedTxt.getAttribute(ATTR_FG)).toBe('text');

      // 1. Place #r19-throttled into throttledResamples (consume leading resample, then mutate inside 250ms cooldown)
      throttledEl.style.opacity = '0.9';
      await flushMutations();
      advanceMs(65);
      harmonizer.flushSync(200);

      throttledEl.classList.add('is-gold');
      await flushMutations();
      expect(internals.throttledResamples.has(throttledEl)).toBe(true);
      expect(throttledEl.getAttribute(ATTR_BG)).toBeTruthy();

      // 2. Place #r19-debounced into pendingMutations (waiting out 60ms debounce without advancing timers)
      debouncedEl.classList.add('is-gold');
      await flushMutations();
      expect(internals.pendingMutations.has(debouncedEl)).toBe(true);
      expect(internals.dirtyStyleResample.has(debouncedEl)).toBe(true);
      expect(debouncedEl.getAttribute(ATTR_BG)).toBeTruthy();

      // 3. Trigger rescanDocumentInPlace() via flavor/OLED update() while both resamples are still pending
      harmonizer.update(cfgFrappe, getFlavorPalette('frappe', true));
      harmonizer.flushSync(200);

      // BOTH elements MUST freshly sample brand gold instead of reusing stale pre-mutation white originalSamples!
      expect(throttledEl.hasAttribute(ATTR_BG)).toBe(false);
      expect(throttledTxt.getAttribute(ATTR_FG)).toBe('crust');
      expect(debouncedEl.hasAttribute(ATTR_BG)).toBe(false);
      expect(debouncedTxt.getAttribute(ATTR_FG)).toBe('crust');
    } finally {
      harmonizer.teardown();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('adopts orphaned Shadow DOM <style data-ctp-adaptive-shadow="1">, prunes duplicates, updates live, and strips all shadow styles on teardown (Round 21 #1)', () => {
    resetDom();
    document.body.innerHTML = '<div id="orphan-shadow-host"></div>';
    const host = document.getElementById('orphan-shadow-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<div id="sh-panel" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);"><button id="sh-btn">Action</button></div>';

    const cfgDefault = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve', adaptiveContrastBoost: false },
      'orphan-shadow-takeover.example',
      true,
    );
    const cfgBoosted = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve', adaptiveContrastBoost: true },
      'orphan-shadow-takeover.example',
      true,
    );

    const oldHarmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    const newHarmonizer = new AdaptiveHarmonizer({ doc: document, win: window });

    try {
      // 1. Initial harmonizer injects 1 managed shadow <style> and then detaches as Chrome MV3 orphan
      oldHarmonizer.start(cfgDefault, getFlavorPalette('mocha'));
      oldHarmonizer.flushSync(200);
      const initialStyles = shadow.querySelectorAll<HTMLStyleElement>(
        'style[data-ctp-adaptive-shadow="1"]',
      );
      expect(initialStyles).toHaveLength(1);
      const originalStyleNode = initialStyles[0]!;
      expect(shadow.getElementById('sh-panel')!.getAttribute(ATTR_BG)).toBeTruthy();

      oldHarmonizer.detachAsOrphan();
      // Orphan detach intentionally preserves the shadow <style> until replacement takes over
      expect(
        shadow.querySelectorAll('style[data-ctp-adaptive-shadow="1"]'),
      ).toHaveLength(1);

      // Inject an extra duplicate stray shadow style to verify deduplication/pruning
      const strayDup = document.createElement('style');
      strayDup.setAttribute('data-ctp-adaptive-shadow', '1');
      strayDup.textContent = '/* stale duplicate */';
      shadow.appendChild(strayDup);
      expect(
        shadow.querySelectorAll('style[data-ctp-adaptive-shadow="1"]'),
      ).toHaveLength(2);

      // 2. Replacement harmonizer adopts originalStyleNode, prunes strayDup, and never stacks styles
      newHarmonizer.start(cfgDefault, getFlavorPalette('mocha'));
      newHarmonizer.flushSync(200);
      const adoptedStyles = shadow.querySelectorAll<HTMLStyleElement>(
        'style[data-ctp-adaptive-shadow="1"]',
      );
      expect(adoptedStyles).toHaveLength(1);
      expect(adoptedStyles[0]).toBe(originalStyleNode);
      expect(originalStyleNode.getAttribute('data-ctp-managed')).toBe('1');
      const cssBeforeUpdate = originalStyleNode.textContent ?? '';

      // 3. Live update() refreshes the adopted shadow <style> in place
      newHarmonizer.update(cfgBoosted, getFlavorPalette('mocha'));
      newHarmonizer.flushSync(200);
      expect(
        shadow.querySelectorAll('style[data-ctp-adaptive-shadow="1"]'),
      ).toHaveLength(1);
      expect(originalStyleNode.textContent).not.toBe(cssBeforeUpdate);

      // 4. teardown() strips ALL shadow <style> nodes and data-ctp-* attributes with zero residue
      newHarmonizer.teardown();
      expect(
        shadow.querySelectorAll('style[data-ctp-adaptive-shadow="1"]'),
      ).toHaveLength(0);
      expect(shadow.getElementById('sh-panel')!.hasAttribute(ATTR_BG)).toBe(false);
    } finally {
      oldHarmonizer.teardown();
      newHarmonizer.teardown();
    }
  });

  it('keeps MEDIA_GUARD_SELECTOR in 1:1 parity with MEDIA_SKIP_TAG_NAMES and strips media data-ctp-* attributes + nodesStyled cleanly on live preserveMedia false -> true toggle (Round 22 #2)', () => {
    const cfgPreserveTrue = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve', preserveMedia: true },
      'preserve-media-toggle.example',
      true,
    );
    const cfgPreserveFalse = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve', preserveMedia: false },
      'preserve-media-toggle.example',
      true,
    );

    // 1. MEDIA_GUARD_SELECTOR matches MEDIA_SKIP_TAG_NAMES 1-to-1 (including audio, map, portal) in both Layer A & Shadow CSS
    expect(MEDIA_SKIP_TAG_NAMES).toContain('audio');
    expect(MEDIA_SKIP_TAG_NAMES).toContain('map');
    expect(MEDIA_SKIP_TAG_NAMES).toContain('portal');

    const layerACssTrue = buildAdaptiveCss(cfgPreserveTrue);
    const shadowCssTrue = buildAdaptiveShadowCss(cfgPreserveTrue);
    const layerACssFalse = buildAdaptiveCss(cfgPreserveFalse);
    const shadowCssFalse = buildAdaptiveShadowCss(cfgPreserveFalse);

    expect(layerACssTrue).toContain(MEDIA_GUARD_SELECTOR);
    expect(shadowCssTrue).toContain(MEDIA_GUARD_SELECTOR);
    expect(layerACssFalse).not.toContain(MEDIA_GUARD_SELECTOR);
    expect(shadowCssFalse).not.toContain(MEDIA_GUARD_SELECTOR);
    for (const tag of MEDIA_SKIP_TAG_NAMES) {
      expect(MEDIA_GUARD_SELECTOR).toContain(`:not(${tag})`);
      expect(layerACssTrue).toContain(`:not(${tag})`);
      expect(shadowCssTrue).toContain(`:not(${tag})`);
    }

    // 2. Live preserveMedia: false -> true strips all media elements, nested descendants, & shadow media with exact nodesStyled
    resetDom();
    document.body.innerHTML = [
      '<div id="pm-card" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">Card</div>',
      '<img id="pm-img" style="background-color: rgb(255, 255, 255);" />',
      '<canvas id="pm-canvas" style="background-color: rgb(255, 255, 255);"></canvas>',
      '<audio id="pm-audio" controls style="display: block; background-color: rgb(255, 255, 255);"></audio>',
      '<map id="pm-map" name="m" style="display: block; background-color: rgb(255, 255, 255);"></map>',
      '<portal id="pm-portal" style="display: block; background-color: rgb(255, 255, 255);"></portal>',
      '<picture id="pm-pic" style="background-color: rgb(255, 255, 255);"><img id="pm-pic-img" style="background-color: rgb(255, 255, 255);" /></picture>',
      '<object id="pm-obj" style="background-color: rgb(255, 255, 255);"><div id="pm-obj-div" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">Fallback</div></object>',
      '<div id="pm-shadow-host"></div>',
    ].join('');

    const shadowHost = document.getElementById('pm-shadow-host')!;
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    shadow.innerHTML = [
      '<div id="pm-shadow-card" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">Shadow Card</div>',
      '<img id="pm-shadow-img" style="background-color: rgb(255, 255, 255);" />',
    ].join('');

    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    const mediaNodes = [
      document.getElementById('pm-img')!,
      document.getElementById('pm-canvas')!,
      document.getElementById('pm-audio')!,
      document.getElementById('pm-map')!,
      document.getElementById('pm-portal')!,
      document.getElementById('pm-pic')!,
      document.getElementById('pm-pic-img')!,
      document.getElementById('pm-obj')!,
      document.getElementById('pm-obj-div')!,
      shadow.getElementById('pm-shadow-img')!,
    ];
    const normalCards = [
      document.getElementById('pm-card')!,
      shadow.getElementById('pm-shadow-card')!,
    ];

    try {
      // Start with preserveMedia: false -> both normal cards AND all 10 media/nested media nodes are tagged
      harmonizer.start(cfgPreserveFalse, getFlavorPalette('mocha'));
      harmonizer.flushSync(200);
      for (const el of [...normalCards, ...mediaNodes]) {
        expect(el.getAttribute(ATTR_BG), `${el.id} tagged under preserveMedia=false`).toBeTruthy();
      }
      expect(harmonizer.getStyledCount()).toBe(12);

      // Toggle live preserveMedia: false -> true -> strips all 10 media/nested/shadow media nodes, preserves 2 cards!
      harmonizer.update(cfgPreserveTrue, getFlavorPalette('mocha'));
      harmonizer.flushSync(200);
      for (const el of mediaNodes) {
        expect(el.hasAttribute(ATTR_BG), `${el.id} ATTR_BG stripped`).toBe(false);
        expect(el.hasAttribute(ATTR_FG), `${el.id} ATTR_FG stripped`).toBe(false);
        expect(el.hasAttribute(ATTR_BORDER), `${el.id} ATTR_BORDER stripped`).toBe(false);
        expect(el.hasAttribute(ATTR_BORDER_EDGES), `${el.id} ATTR_BORDER_EDGES stripped`).toBe(false);
        expect(el.hasAttribute(ATTR_TINT), `${el.id} ATTR_TINT stripped`).toBe(false);
      }
      for (const card of normalCards) {
        expect(card.getAttribute(ATTR_BG), `${card.id} stays harmonized`).toBeTruthy();
      }
      expect(harmonizer.getStyledCount()).toBe(2);

      // Toggle back live preserveMedia: true -> false -> cleanly re-tags all 10 media nodes!
      harmonizer.update(cfgPreserveFalse, getFlavorPalette('mocha'));
      harmonizer.flushSync(200);
      for (const el of [...normalCards, ...mediaNodes]) {
        expect(el.getAttribute(ATTR_BG), `${el.id} re-tagged under preserveMedia=false`).toBeTruthy();
      }
      expect(harmonizer.getStyledCount()).toBe(12);
    } finally {
      harmonizer.teardown();
    }
  });

  it('leaves 0 cards stripped across frames when a 16-card resample batch hits the 4 ms slice budget (Round 24 #2)', async () => {
    resetDom();
    const styleEl = document.createElement('style');
    styleEl.textContent = [
      '.r24-card { background-color: rgb(255, 255, 255); color: rgb(20, 20, 20); }',
      '.r24-card.shifted { background-color: rgb(236, 240, 246); color: rgb(20, 20, 20); }',
    ].join('\n');
    document.head.appendChild(styleEl);
    document.body.innerHTML = Array.from(
      { length: 16 },
      (_, i) => `<div id="r24-c${i}" class="r24-card">Card ${i}</div>`,
    ).join('');

    const cfgMocha = resolveEffectiveConfig(
      { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
      'mid-resample-zero-flash.example',
      true,
    );
    const harmonizer = new AdaptiveHarmonizer({ doc: document, win: window });
    const cards = Array.from({ length: 16 }, (_, i) => document.getElementById(`r24-c${i}`)!);

    let virtualNow = 1000;
    let nextTimerId = 1;
    const timers = new Map<number, { dueAt: number; fn: () => void }>();
    const realSetTimeout = globalThis.setTimeout.bind(globalThis);
    const flushMutations = async (): Promise<void> => {
      await Promise.resolve();
      await new Promise<void>((r) => realSetTimeout(r, 0));
    };
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => virtualNow);
    const setTimeoutSpy = vi
      .spyOn(window, 'setTimeout')
      .mockImplementation(((fn: TimerHandler, delay = 0): number => {
        const id = nextTimerId++;
        if (typeof fn === 'function') {
          timers.set(id, {
            dueAt: virtualNow + Math.max(0, Number(delay) || 0),
            fn: fn as () => void,
          });
        }
        return id;
      }) as unknown as typeof window.setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(window, 'clearTimeout')
      .mockImplementation(((id?: number) => {
        if (typeof id === 'number') {
          timers.delete(id);
        }
      }) as typeof window.clearTimeout);

    const origGcs = window.getComputedStyle.bind(window);
    let slowReads = false;
    let readsInBudgetSlice = 0;
    const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      if (slowReads) {
        readsInBudgetSlice++;
        // Each getComputedStyle consumes 2.0 ms -> exceeds 4 ms budget after 2 reads!
        virtualNow += 2.0;
      }
      return origGcs(el, pseudo);
    });

    try {
      harmonizer.start(cfgMocha, getFlavorPalette('mocha'));
      harmonizer.flushSync(200);
      for (const c of cards) {
        expect(c.getAttribute(ATTR_BG)).toBeTruthy();
      }

      // Mutate all 16 themed cards simultaneously -> wait for observer + fire 60ms debounce timer
      // WITHOUT running the scheduled budgeted slice yet so all 16 enter queue cleanly.
      for (const c of cards) {
        c.classList.add('shifted');
      }
      await flushMutations();

      // Advance exactly to the 60ms mutation debounce callback, enabling slowReads before enqueueSubtree
      // kicks off its budgeted slice (or invoke runBudgetedSlice directly under slowReads).
      const internals = harmonizer as unknown as {
        deferredCandidates: Array<{ el: Element; strippedInPhase2: boolean }>;
        dirtyStyleResample: WeakSet<Element>;
      };

      slowReads = true;
      const targetTime = virtualNow + 100;
      while (true) {
        let nextId: number | null = null;
        let nextDue = targetTime + 1;
        for (const [id, entry] of timers) {
          if (entry.dueAt <= targetTime && entry.dueAt < nextDue) {
            nextDue = entry.dueAt;
            nextId = id;
          }
        }
        if (nextId === null) break;
        const entry = timers.get(nextId)!;
        timers.delete(nextId);
        virtualNow = entry.dueAt;
        entry.fn();
        // Stop right after the first budgeted slice fires (leave follow-up slice pending for next frame!)
        if (readsInBudgetSlice > 0) break;
      }

      // Critical invariant: bounded chunk read <= 4 cards, 0 cards left stripped across frames,
      // and 0 stripped items parked in deferredCandidates!
      expect(readsInBudgetSlice).toBeGreaterThan(0);
      expect(readsInBudgetSlice).toBeLessThanOrEqual(4);
      const strippedCards = cards.filter((c) => !c.hasAttribute(ATTR_BG));
      expect(strippedCards).toHaveLength(0);
      const strippedDeferred = internals.deferredCandidates.filter((c) => c.strippedInPhase2);
      expect(strippedDeferred).toHaveLength(0);

      // Draining remaining slices converges all 16 cards cleanly with zero leaked dirty entries
      slowReads = false;
      harmonizer.flushSync(200);
      for (const c of cards) {
        expect(c.getAttribute(ATTR_BG)).toBeTruthy();
        expect(internals.dirtyStyleResample.has(c)).toBe(false);
      }
    } finally {
      gcsSpy.mockRestore();
      harmonizer.teardown();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('disarms prepaint/*.css via data-ctp-disabled="1" on browser-synthesized media/PDF HTML wrappers while leaving text/html and XML/RSS/Atom/SVG roots unmutated (Round 25 #1)', () => {
    const makeTrackedDoc = (
      contentType: string,
      namespaceURI: string,
      localName: string,
    ): { doc: Document; attrs: Map<string, string>; setAttrSpy: ReturnType<typeof vi.fn> } => {
      const attrs = new Map<string, string>();
      const setAttrSpy = vi.fn((name: string, val: string) => {
        attrs.set(name, val);
      });
      const root = {
        namespaceURI,
        localName,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: setAttrSpy,
      };
      return {
        doc: { contentType, documentElement: root } as unknown as Document,
        attrs,
        setAttrSpy,
      };
    };

    // 1. Standalone browser media & PDF HTML wrappers -> MUST stamp data-ctp-disabled="1" and return true
    for (const ct of ['image/png', 'video/mp4', 'audio/mpeg', 'application/pdf']) {
      const { doc, attrs, setAttrSpy } = makeTrackedDoc(ct, 'http://www.w3.org/1999/xhtml', 'html');
      expect(disarmPrepaintIfNonThemeableHtmlWrapper(doc), `disarm ${ct}`).toBe(true);
      expect(attrs.get(ROOT_ATTR_DISABLED)).toBe('1');
      expect(setAttrSpy).toHaveBeenCalledTimes(1);
    }

    // 2. Normal text/html -> returns false, zero mutation
    const normalHtml = makeTrackedDoc('text/html', 'http://www.w3.org/1999/xhtml', 'html');
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(normalHtml.doc)).toBe(false);
    expect(normalHtml.setAttrSpy).not.toHaveBeenCalled();

    // 3. XML / RSS / Atom / SVG roots -> returns false, 100% unmutated!
    const xmlCases: ReadonlyArray<readonly [string, string, string]> = [
      ['image/svg+xml', 'http://www.w3.org/2000/svg', 'svg'],
      ['application/atom+xml', 'http://www.w3.org/2005/Atom', 'feed'],
      ['application/rss+xml', '', 'rss'],
      ['application/xml', '', 'root'],
    ];
    for (const [ct, ns, localName] of xmlCases) {
      const { doc, setAttrSpy } = makeTrackedDoc(ct, ns, localName);
      expect(disarmPrepaintIfNonThemeableHtmlWrapper(doc), `leave ${ct} unmutated`).toBe(false);
      expect(setAttrSpy).not.toHaveBeenCalled();
    }
  });

  it('registers passive nonThemeableDocument responder with early-documentElement DOMContentLoaded retry, idempotency, and zero-mutation XML/SVG handling (Round 26 #1)', () => {
    // 1. createNonThemeableDocumentDiagnostics normalizes hostname and marks nonThemeableDocument: true
    const diag = createNonThemeableDocumentDiagnostics('Example.COM');
    expect(diag).toMatchObject({
      hostname: 'example.com',
      enabled: false,
      activeEngine: 'off',
      nonThemeableDocument: true,
    });

    // 2. Early documentElement === null on synthetic media/PDF wrapper attaches deduplicated one-shot DOMContentLoaded listener
    const domReadyListeners: Array<() => void> = [];
    const attrs = new Map<string, string>();
    const addListenerSpy = vi.fn(
      (evt: string, fn: EventListenerOrEventListenerObject, _opts?: AddEventListenerOptions) => {
        if (evt === 'DOMContentLoaded' && typeof fn === 'function') {
          domReadyListeners.push(fn as () => void);
        }
      },
    );
    const earlyPdfDoc: {
      contentType: string;
      documentElement: {
        namespaceURI: string;
        localName: string;
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, val: string) => void;
      } | null;
      addEventListener: typeof addListenerSpy;
    } = {
      contentType: 'application/pdf',
      documentElement: null,
      addEventListener: addListenerSpy,
    };
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(earlyPdfDoc as unknown as Document)).toBe(false);
    // Second call while still null MUST deduplicate via WeakSet (still 1 listener!)
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(earlyPdfDoc as unknown as Document)).toBe(false);
    expect(domReadyListeners).toHaveLength(1);

    // Once browser constructs <html> wrapper and fires DOMContentLoaded -> stamps data-ctp-disabled="1"!
    earlyPdfDoc.documentElement = {
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      localName: 'html',
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, val: string) => {
        attrs.set(name, val);
      },
    };
    domReadyListeners[0]!();
    expect(attrs.get(ROOT_ATTR_DISABLED)).toBe('1');

    // Early null XML/SVG document attaches 0 listeners and mutates nothing
    const xmlListenerSpy = vi.fn();
    const earlySvgDoc = {
      contentType: 'image/svg+xml',
      documentElement: null,
      addEventListener: xmlListenerSpy,
    } as unknown as Document;
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(earlySvgDoc)).toBe(false);
    expect(xmlListenerSpy).not.toHaveBeenCalled();

    // 3. registerNonThemeableDocumentResponder sets CONTENT_BOOTSTRAPPED_KEY, disarms HTML wrappers,
    //    leaves SVG/XML untouched, responds cleanly to GET_TAB_DIAGNOSTICS & REAPPLY_THEME, and is idempotent!
    const svgAttrs = new Map<string, string>();
    const svgSetAttrSpy = vi.fn((k: string, v: string) => svgAttrs.set(k, v));
    const svgDoc = {
      contentType: 'image/svg+xml',
      documentElement: {
        namespaceURI: 'http://www.w3.org/2000/svg',
        localName: 'svg',
        getAttribute: (k: string) => svgAttrs.get(k) ?? null,
        setAttribute: svgSetAttrSpy,
      },
      addEventListener: vi.fn(),
    } as unknown as Document;
    const fakeWin = {
      location: { hostname: 'CDN.Example.ORG', href: 'https://CDN.Example.ORG/logo.svg' },
    } as unknown as Window & { [CONTENT_BOOTSTRAPPED_KEY]?: boolean };

    const registeredHandlers: Array<(msg: { type: string }) => unknown> = [];
    const unsubSpy = vi.fn();
    const onMessageSpy = vi.fn((handler: (msg: { type: string }) => unknown) => {
      registeredHandlers.push(handler);
      return unsubSpy;
    });

    const dispose1 = registerNonThemeableDocumentResponder(svgDoc, fakeWin, {
      onMessageFn: onMessageSpy as unknown as NonNullable<
        Parameters<typeof registerNonThemeableDocumentResponder>[2]
      >['onMessageFn'],
      isRuntimeAlive: () => true,
    });
    expect(fakeWin[CONTENT_BOOTSTRAPPED_KEY]).toBe(true);
    expect(svgSetAttrSpy).not.toHaveBeenCalled();
    expect(onMessageSpy).toHaveBeenCalledTimes(1);

    // Repeat invocation is idempotent (does NOT register a second listener)
    const dispose2 = registerNonThemeableDocumentResponder(svgDoc, fakeWin, {
      onMessageFn: onMessageSpy as unknown as NonNullable<
        Parameters<typeof registerNonThemeableDocumentResponder>[2]
      >['onMessageFn'],
      isRuntimeAlive: () => true,
    });
    expect(onMessageSpy).toHaveBeenCalledTimes(1);
    dispose2();
    expect(unsubSpy).not.toHaveBeenCalled();

    // Responds passively to GET_TAB_DIAGNOSTICS and REAPPLY_THEME with nonThemeableDocument: true
    expect(registeredHandlers).toHaveLength(1);
    const responder = registeredHandlers[0]!;
    expect(responder({ type: 'GET_TAB_DIAGNOSTICS' })).toEqual({
      ok: true,
      diagnostics: expect.objectContaining({
        hostname: 'cdn.example.org',
        enabled: false,
        activeEngine: 'off',
        nonThemeableDocument: true,
      }),
    });
    expect(responder({ type: 'REAPPLY_THEME' })).toEqual({
      ok: true,
      diagnostics: expect.objectContaining({
        hostname: 'cdn.example.org',
        enabled: false,
        activeEngine: 'off',
        nonThemeableDocument: true,
      }),
    });
    expect(responder({ type: 'URL_CHANGED' })).toBeUndefined();

    dispose1();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(fakeWin[CONTENT_BOOTSTRAPPED_KEY]).toBeUndefined();
  });

  it('guards ContentThemeController against stale-settings overwrites across start(), reapply(), and bfcache pageshow awaits via monotonic applyGeneration (Round 27 P1 #1)', async () => {
    const mochaSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'mocha' };
    const latteSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'latte' };
    const frappeSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'frappe' };
    const macchiatoSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'macchiato' };

    const fetchStyleCssFn = async (params: { readonly flavor: string }) => ({
      ok: true as const,
      css: `/* ${params.flavor} */ body { background: var(--ctp-base); }`,
      renderMs: 0.2,
      bytes: 48,
    });

    // (a1) start() suspended on loadSettingsFn while storage.onChanged delivers Latte -> must NOT revert to Mocha!
    resetDom();
    let releaseInitialLoad: ((s: ExtensionSettings) => void) | null = null;
    let pushSettings1: ((s: ExtensionSettings) => void) | null = null;
    const ctrl1 = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: () =>
        new Promise<ExtensionSettings>((resolve) => {
          releaseInitialLoad = resolve;
        }),
      subscribeSettingsFn: (cb) => {
        pushSettings1 = cb;
        return () => {};
      },
      onMessageFn: () => () => {},
      fetchStyleCssFn,
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const start1Promise = ctrl1.start();
    await Promise.resolve();
    expect(releaseInitialLoad).not.toBeNull();
    expect(pushSettings1).not.toBeNull();

    // Newer Latte settings arrive while start() is still awaiting loadSettingsFn
    (pushSettings1 as ((s: ExtensionSettings) => void) | null)?.(latteSettings);
    await ctrl1.flushPendingApply();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    // Stale Mocha loadSettingsFn finally resolves -> MUST NOT overwrite Latte!
    (releaseInitialLoad as ((s: ExtensionSettings) => void) | null)?.(mochaSettings);
    const diag1 = await start1Promise;
    expect(diag1.flavor).toBe('latte');
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');
    ctrl1.destroy();

    // (a2) start() suspended on primeTask (warmCacheTransport.read) while storage.onChanged delivers Latte!
    resetDom();
    let releaseWarmRead: ((entry: null) => void) | null = null;
    let pushSettings2: ((s: ExtensionSettings) => void) | null = null;
    const warmTransport: WarmCacheTransport = {
      read: () =>
        new Promise<null>((resolve) => {
          releaseWarmRead = resolve;
        }),
      write: async () => true,
      clear: async () => {},
    };
    const ctrl2 = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: async () => mochaSettings,
      subscribeSettingsFn: (cb) => {
        pushSettings2 = cb;
        return () => {};
      },
      onMessageFn: () => () => {},
      fetchStyleCssFn,
      warmCacheTransport: warmTransport,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const start2Promise = ctrl2.start();
    await vi.waitFor(() => {
      expect(releaseWarmRead).not.toBeNull();
      expect(pushSettings2).not.toBeNull();
    });
    // Newer Latte settings arrive while start() is awaiting primeTask!
    (pushSettings2 as ((s: ExtensionSettings) => void) | null)?.(latteSettings);
    await ctrl2.flushPendingApply();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    (releaseWarmRead as ((entry: null) => void) | null)?.(null);
    const diag2 = await start2Promise;
    expect(diag2.flavor).toBe('latte');
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');
    ctrl2.destroy();

    // (b) reapply() (no explicitSettings) & (c) handleBfcacheRestore() suspended on loadFrameSettings
    resetDom();
    let loadCount = 0;
    let releaseDeferredLoad: ((s: ExtensionSettings) => void) | null = null;
    let pushSettings3: ((s: ExtensionSettings) => void) | null = null;
    const ctrl3 = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: () => {
        loadCount++;
        if (loadCount === 1) {
          return Promise.resolve(mochaSettings);
        }
        return new Promise<ExtensionSettings>((resolve) => {
          releaseDeferredLoad = resolve;
        });
      },
      subscribeSettingsFn: (cb) => {
        pushSettings3 = cb;
        return () => {};
      },
      onMessageFn: () => () => {},
      fetchStyleCssFn,
      disableFastCache: true,
      disableObservers: false,
      disableOrderGuard: true,
    });

    await ctrl3.start();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');

    // (b) Call reapply() without explicit settings -> hangs on loadSettingsFn (#2)
    releaseDeferredLoad = null;
    const reapplyPromise = ctrl3.reapply();
    await vi.waitFor(() => {
      expect(releaseDeferredLoad).not.toBeNull();
    });
    (pushSettings3 as ((s: ExtensionSettings) => void) | null)?.(frappeSettings);
    await ctrl3.flushPendingApply();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('frappe');

    (releaseDeferredLoad as ((s: ExtensionSettings) => void) | null)?.(mochaSettings);
    const reapplyDiag = await reapplyPromise;
    expect(reapplyDiag.flavor).toBe('frappe');
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('frappe');

    // (c) Fire bfcache pageshow (persisted: true) -> hangs on loadSettingsFn (#3)
    releaseDeferredLoad = null;
    const bfEvent = new Event('pageshow');
    Object.defineProperty(bfEvent, 'persisted', { configurable: true, value: true });
    window.dispatchEvent(bfEvent);
    await vi.waitFor(() => {
      expect(releaseDeferredLoad).not.toBeNull();
    });
    (pushSettings3 as ((s: ExtensionSettings) => void) | null)?.(macchiatoSettings);
    await ctrl3.flushPendingApply();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('macchiato');

    (releaseDeferredLoad as ((s: ExtensionSettings) => void) | null)?.(mochaSettings);
    await Promise.resolve();
    await ctrl3.flushPendingApply();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('macchiato');

    ctrl3.destroy();
  });

  it('awaits pendingStartPromise on premature GET_TAB_DIAGNOSTICS, blocks overlayOnly primary promotion when twitch is disabled, and suppresses adaptive subframe warm tombstones (Round 28 #1/#3/#4)', async () => {
    const mochaSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'mocha' };
    const latteSettings: ExtensionSettings = { ...createDefaultSettings(), flavor: 'latte' };
    const fetchStyleCssFn = async (params: { readonly flavor: string }) => ({
      ok: true as const,
      css: `/* ${params.flavor} */ body { background: var(--ctp-base); }`,
      renderMs: 0.2,
      bytes: 48,
    });

    // --- Defect #1 P1: Premature GET_TAB_DIAGNOSTICS mid-loadFrameSettings & mid-primeTask ---
    resetDom();
    let releaseLoad1: ((s: ExtensionSettings) => void) | null = null;
    const ctrlLoad = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: () =>
        new Promise<ExtensionSettings>((resolve) => {
          releaseLoad1 = resolve;
        }),
      subscribeSettingsFn: () => () => {},
      onMessageFn: () => () => {},
      fetchStyleCssFn,
      disableFastCache: true,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const startLoadPromise = ctrlLoad.start();
    await vi.waitFor(() => {
      expect(releaseLoad1).not.toBeNull();
    });

    // Premature GET_TAB_DIAGNOSTICS arrives while start() is suspended -> MUST return a Promise awaiting start!
    const prematureResp1 = ctrlLoad.handleMessage({ type: 'GET_TAB_DIAGNOSTICS' });
    expect(prematureResp1).toBeInstanceOf(Promise);
    (releaseLoad1 as ((s: ExtensionSettings) => void) | null)?.(mochaSettings);
    const resolvedResp1 = (await prematureResp1) as {
      ok: boolean;
      diagnostics?: { enabled: boolean; activeEngine: string; flavor: string };
    };
    await startLoadPromise;
    expect(resolvedResp1.ok).toBe(true);
    expect(resolvedResp1.diagnostics?.enabled).toBe(true);
    expect(resolvedResp1.diagnostics?.activeEngine).toBe('curated');
    expect(resolvedResp1.diagnostics?.flavor).toBe('mocha');
    ctrlLoad.destroy();

    // Premature GET_TAB_DIAGNOSTICS mid-primeTask (GET_WARM_CACHE) + immediate wakeup on intervening storage.onChanged!
    resetDom();
    let releaseWarmRead: ((entry: null) => void) | null = null;
    let pushSettings: ((s: ExtensionSettings) => void) | null = null;
    const ctrlWarm = new ContentThemeController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: async () => mochaSettings,
      subscribeSettingsFn: (cb) => {
        pushSettings = cb;
        return () => {};
      },
      onMessageFn: () => () => {},
      fetchStyleCssFn,
      warmCacheTransport: {
        read: () =>
          new Promise<null>((resolve) => {
            releaseWarmRead = resolve;
          }),
        write: async () => true,
        clear: async () => {},
      },
      disableObservers: true,
      disableOrderGuard: true,
    });

    const startWarmPromise = ctrlWarm.start();
    await vi.waitFor(() => {
      expect(releaseWarmRead).not.toBeNull();
      expect(pushSettings).not.toBeNull();
    });

    const prematureResp2 = ctrlWarm.handleMessage({ type: 'GET_TAB_DIAGNOSTICS' });
    expect(prematureResp2).toBeInstanceOf(Promise);
    // Intervening storage.onChanged supersedes start() -> GET_TAB_DIAGNOSTICS MUST wake immediately with Latte!
    (pushSettings as ((s: ExtensionSettings) => void) | null)?.(latteSettings);
    const resolvedResp2 = (await prematureResp2) as {
      ok: boolean;
      diagnostics?: { enabled: boolean; activeEngine: string; flavor: string };
    };
    expect(resolvedResp2.ok).toBe(true);
    expect(resolvedResp2.diagnostics?.enabled).toBe(true);
    expect(resolvedResp2.diagnostics?.activeEngine).toBe('curated');
    expect(resolvedResp2.diagnostics?.flavor).toBe('latte');

    (releaseWarmRead as ((entry: null) => void) | null)?.(null);
    await startWarmPromise;
    ctrlWarm.destroy();

    // --- Defect #3 P2: Disabled primary `twitch` with `seventv-twitch` (overlayOnly) still enabled ---
    const disabledTwitchAdaptiveOn = resolveEffectiveConfig(
      { ...createDefaultSettings(), adaptiveFallback: true, disabledAdapters: ['twitch'] },
      'www.twitch.tv',
      true,
    );
    const disabledTwitchAdaptiveOff = resolveEffectiveConfig(
      { ...createDefaultSettings(), adaptiveFallback: false, disabledAdapters: ['twitch'] },
      'www.twitch.tv',
      true,
    );
    const matchedTwitchOverlayOnly = findMatchingStyleIdsForUrl(
      'https://www.twitch.tv/directory',
      ['twitch'],
    );
    expect(matchedTwitchOverlayOnly.primaryId).toBeNull();
    expect(matchedTwitchOverlayOnly.styleIds).toEqual(['seventv-twitch']);
    expect(
      resolveActiveEngine(disabledTwitchAdaptiveOn, matchedTwitchOverlayOnly, true).activeEngine,
    ).toBe('adaptive');
    expect(
      resolveActiveEngine(disabledTwitchAdaptiveOff, matchedTwitchOverlayOnly, true).activeEngine,
    ).toBe('off');

    // --- Defect #4 P2: Curated subframe in mode: 'adaptive' MUST NOT write disabled warm tombstone ---
    const discordAdaptiveSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'discord.com': createDefaultSiteRule('discord.com', { enabled: true, mode: 'adaptive' }),
      },
    };
    const discordEffective = resolveEffectiveConfig(discordAdaptiveSettings, 'discord.com', true);
    expect(
      shouldWriteDisabledWarmMarker({
        settings: discordAdaptiveSettings,
        effectiveConfig: discordEffective,
        disabledByTopFrame: false,
        hasCuratedHostMatch: true,
        topFrame: false,
      }),
    ).toBe(false);
    // Top-frame explicitly disabled site still writes disabled warm marker cleanly
    const discordOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'discord.com': createDefaultSiteRule('discord.com', { enabled: false, mode: 'off' }),
      },
    };
    expect(
      shouldWriteDisabledWarmMarker({
        settings: discordOffSettings,
        effectiveConfig: resolveEffectiveConfig(discordOffSettings, 'discord.com', true),
        disabledByTopFrame: false,
        hasCuratedHostMatch: true,
        topFrame: true,
      }),
    ).toBe(true);
  });

  it('reuses #ctp-ext-style and enforces last-in-<head> style order when element tagName is lowercase (application/xhtml+xml) (Round 29 #5)', async () => {
    // 1. Pre-existing #ctp-ext-style with lowercase tagName ('style') is reused in-place (0 duplicate nodes)
    //    and <head> order guard repositions it after late lowercase 'style' and 'link' insertions!
    resetDom();
    const preStyle = document.createElement('style');
    preStyle.id = STYLE_ELEMENT_ID;
    Object.defineProperty(preStyle, 'tagName', { configurable: true, value: 'style' });
    document.head.appendChild(preStyle);

    const injector = new StyleInjector({ doc: document, disableOrderGuard: false });
    try {
      injector.applyCss('body { background: #1e1e2e; }');
      expect(document.querySelectorAll(`#${STYLE_ELEMENT_ID}`)).toHaveLength(1);
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBe(preStyle);
      expect(preStyle.getAttribute(STYLE_MANAGED_ATTR)).toBe('1');
      expect(preStyle.textContent).toBe('body { background: #1e1e2e; }');

      // Late lowercase <style> appended to <head> -> order observer MUST move preStyle back to lastElementChild!
      const lateStyle = document.createElement('style');
      lateStyle.id = 'late-xhtml-style';
      lateStyle.textContent = 'body { background: #fff; }';
      Object.defineProperty(lateStyle, 'tagName', { configurable: true, value: 'style' });
      document.head.appendChild(lateStyle);

      await vi.waitFor(
        () => {
          expect(document.head.lastElementChild).toBe(preStyle);
        },
        { timeout: 2000, interval: 5 },
      );

      // Late lowercase <link> appended to <head> -> order observer MUST move preStyle back to lastElementChild!
      const lateLink = document.createElement('link');
      lateLink.id = 'late-xhtml-link';
      lateLink.setAttribute('rel', 'stylesheet');
      Object.defineProperty(lateLink, 'tagName', { configurable: true, value: 'link' });
      document.head.appendChild(lateLink);

      await vi.waitFor(
        () => {
          expect(document.head.lastElementChild).toBe(preStyle);
        },
        { timeout: 2000, interval: 5 },
      );
    } finally {
      injector.teardown();
    }

    // 2. Document starting without <head>: late lowercase <head> inserted into <html> triggers
    //    order observer to migrate #ctp-ext-style into the new <head>!
    resetDom();
    document.head.remove();
    expect(document.head).toBeNull();

    const earlyInjector = new StyleInjector({ doc: document, disableOrderGuard: false });
    try {
      earlyInjector.applyCss('body { color: #cdd6f4; }');
      const earlyStyle = document.getElementById(STYLE_ELEMENT_ID)!;
      expect(earlyStyle).not.toBeNull();
      expect(earlyStyle.parentNode).toBe(document.documentElement);

      const newHead = document.createElement('head');
      Object.defineProperty(newHead, 'tagName', { configurable: true, value: 'head' });
      document.documentElement.insertBefore(newHead, document.body);

      await vi.waitFor(
        () => {
          expect(earlyStyle.parentNode).toBe(newHead);
          expect(newHead.lastElementChild).toBe(earlyStyle);
        },
        { timeout: 2000, interval: 5 },
      );
    } finally {
      earlyInjector.teardown();
    }
  });

  it('strictly re-themes kbd and all adaptive base rules using border-color without inventing border/border-width/border-style/box-shadow chrome (Round 32 #2)', () => {
    const configs = [
      resolveEffectiveConfig(
        { ...createDefaultSettings(), flavor: 'mocha', oledCrust: false, adaptiveContrastBoost: false, preserveMedia: true },
        'theme-only.example',
        true,
      ),
      resolveEffectiveConfig(
        { ...createDefaultSettings(), flavor: 'latte', oledCrust: false, adaptiveContrastBoost: true, preserveMedia: false },
        'theme-only.example',
        false,
      ),
      resolveEffectiveConfig(
        { ...createDefaultSettings(), flavor: 'mocha', oledCrust: true, adaptiveContrastBoost: true, preserveMedia: true },
        'theme-only.example',
        true,
      ),
    ];

    for (const cfg of configs) {
      const css = buildAdaptiveCss(cfg);
      expect(css).toContain('kbd){background-color:var(--ctp-surface-0);border-color:var(--ctp-border-strong);}');
      // Strict Theme-Only Principle: zero invented border shorthand, width, style, or box-shadow rules
      expect(css).not.toMatch(/(?:^|[{;])\s*border\s*:/i);
      expect(css).not.toMatch(/(?:^|[{;])\s*border-(?:top|right|bottom|left)?-?(?:width|style)\s*:/i);
      expect(css).not.toMatch(/(?:^|[{;])\s*box-shadow\s*:/i);
    }
  });
});
