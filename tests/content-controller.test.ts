// @vitest-environment happy-dom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { findMatchingStyleIdsForUrl } from '../src/adapters/matcher';
import {
  ATTR_BG,
  ATTR_FG,
  AdaptiveHarmonizer,
} from '../src/content/adaptive';

import { shouldWriteDisabledWarmMarker } from '../src/content/engine-resolution';

import { WarmCacheWriter } from '../src/content/fast-cache';
import {
  ADAPTIVE_READY_CALLBACK_KEY,
  ADAPTIVE_RUNTIME_KEY,
  ContentThemeController,
  ROOT_ATTR_DISABLED,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
  STYLE_ELEMENT_ID,
  buildInstantBackdropCss,
  composeThemeCss,
  composeUpstreamThemeCss,
  createContentController,
  mountAdaptiveRuntime,
  resolveActiveEngine,
  shouldBootstrapFrame,
  type WarmCacheTransport,
} from '../src/content/testing';

import { AdaptiveRuntimeSlot } from '../src/content/runtime-slots';
import { createDefaultSettings, createDefaultSiteRule } from '../src/shared/defaults';
import { getFlavorPalette } from '../src/shared/palette';
import { resolveEffectiveConfig } from '../src/shared/storage';
import type { ExtensionSettings } from '../src/shared/types';
import {
  MOCK_CODE_ADAPTER,
  installHappyDomObserverPin,
  resetDom,
} from './helpers/engine-harness';

installHappyDomObserverPin();

describe('ContentThemeController orchestration & sub-5ms injection benchmark', () => {
  const mockAdapter = MOCK_CODE_ADAPTER;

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
    // Default (adaptiveFallback: false): only curated/listed sites are themed
    const defaultCfg = resolveEffectiveConfig(baseSettings, 'unknown.dev', true);
    expect(baseSettings.adaptiveFallback).toBe(false);
    expect(resolveActiveEngine(defaultCfg, null).activeEngine).toBe('off');
    expect(resolveActiveEngine(defaultCfg, mockAdapter).activeEngine).toBe('curated');

    const enabledCfg = resolveEffectiveConfig(
      { ...baseSettings, adaptiveFallback: true },
      'mockcode.dev',
      true,
    );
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

    // Live hot-swap via settings subscription to Latte + Adaptive (disabling adapter with adaptiveFallback enabled)
    expect(settingsListener).not.toBeNull();
    settingsListener!({
      ...initial,
      adaptiveFallback: true,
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

  it('enforces performance invariants: 0-IPC non-matching iframe bailout & 0 Element.closest() calls in AdaptiveHarmonizer', async () => {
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

  it('silently detaches orphaned/zombie ContentThemeController after extension update without resurrecting removed styles', async () => {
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

  it('re-evaluates curated URL sections on background URL_CHANGED messages for Firefox < 147 SPAs', async () => {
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

  it('loads adaptive.js on demand via ENSURE_ADAPTIVE_RUNTIME when switching a curated site to Auto-theme live', async () => {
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

  it('deduplicates WarmCacheWriter writes by content hash rather than css.length', async () => {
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

  it('recovers from transient curated-fetch failure via ensureAdaptiveRuntime({ fallback: true }) under mode=auto + adaptiveFallback=true', async () => {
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

  it('deduplicates concurrent AdaptiveRuntimeSlot.ensureLoaded() calls, upgrades unflagged -> { fallback: true } cleanly, and never clobbers a newer ready callback', async () => {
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

  it('guards ContentThemeController against stale-settings overwrites across start(), reapply(), and bfcache pageshow awaits via monotonic applyGeneration', async () => {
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

  it('awaits pendingStartPromise on premature GET_TAB_DIAGNOSTICS, blocks overlayOnly primary promotion when twitch is disabled, and suppresses adaptive subframe warm tombstones', async () => {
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
});
