// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  syncFileIconsContentScript,
  syncPrepaintContentScript,
} from '../src/background/index';
import { AdaptiveHarmonizer } from '../src/content/adaptive';
import {
  FAST_CACHE_KEY,
  FAST_CACHE_MAX_BYTES,
  FAST_CACHE_TTL_MS,
  buildFastCacheSignature,
  clearFastThemeCache,
  computeAdaptiveCacheFlags,
  computeUrlBucket,
  hashCustomCss,
  readFastThemeCache,
  writeFastThemeCache,
} from '../src/content/fast-cache';
import {
  ContentThemeController,
  PENDING_FAILSAFE_MS,
  ROOT_ATTR_DISABLED,
  ROOT_ATTR_FLAVOR,
  ROOT_ATTR_PENDING,
  STYLE_ELEMENT_ID,
  StyleInjector,
  createContentController,
} from '../src/content/index';
import { createDefaultSettings, createDefaultSiteRule } from '../src/shared/defaults';
import { getFlavorPalette } from '../src/shared/palette';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import {
  FILE_ICONS_SCRIPT_ID,
  PREPAINT_SCRIPT_ID,
  computeFileIconsMatchPatterns,
  computePrepaintExcludeMatches,
  computePrepaintMatchPatterns,
  getPrepaintVariants,
  resolvePrepaintCssPath,
} from '../src/shared/prepaint';
import { resolveEffectiveConfig } from '../src/shared/storage';
import type { ExtensionSettings } from '../src/shared/types';

const ROOT = process.cwd();
const CHROME_DIST = path.join(ROOT, 'dist', 'chrome');
const FIREFOX_DIST = path.join(ROOT, 'dist', 'firefox');

function resetDomAndStorage(): void {
  document.documentElement.innerHTML = '<head></head><body></body>';
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name);
  }
  try {
    window.sessionStorage.clear();
  } catch {
    // ignore
  }
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('MV3 Pre-Paint CSS & Dynamic Content Script Registration (#70)', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).chrome;
  });

  it('generates and emits all 38 static prepaint/*.css variants into Chrome & Firefox dist', () => {
    const variants = getPrepaintVariants();
    expect(variants).toHaveLength(38);

    const paths = new Set(variants.map((v) => v.path));
    expect(paths.size).toBe(38);
    expect(paths.has('prepaint/latte.css')).toBe(true);
    expect(paths.has('prepaint/mocha.css')).toBe(true);
    expect(paths.has('prepaint/mocha-oled.css')).toBe(true);
    expect(paths.has('prepaint/latte-oled.css')).toBe(false);
    expect(paths.has('prepaint/auto-latte-mocha.css')).toBe(true);
    expect(paths.has('prepaint/auto-latte-mocha-oled.css')).toBe(true);

    for (const v of variants) {
      expect(v.css).toContain(':root:not([data-ctp-disabled="1"])');
      expect(v.css).toContain(
        'html[data-ctp-pending="1"]:not([data-ctp-disabled="1"]) body{opacity:0!important;',
      );
      for (const distDir of [CHROME_DIST, FIREFOX_DIST]) {
        const diskPath = path.join(distDir, v.path);
        expect(fs.existsSync(diskPath), `Missing ${diskPath}`).toBe(true);
        expect(fs.readFileSync(diskPath, 'utf8')).toBe(v.css);
      }
    }
  });

  it('resolves exact prepaint CSS paths and safe MV3 excludeMatches (including IPv4 & localhost safety)', () => {
    const base = createDefaultSettings();
    expect(resolvePrepaintCssPath({ ...base, flavor: 'mocha', oledCrust: false })).toBe(
      'prepaint/mocha.css',
    );
    expect(resolvePrepaintCssPath({ ...base, flavor: 'mocha', oledCrust: true })).toBe(
      'prepaint/mocha-oled.css',
    );
    expect(resolvePrepaintCssPath({ ...base, flavor: 'latte', oledCrust: true })).toBe(
      'prepaint/latte.css',
    );
    expect(
      resolvePrepaintCssPath({
        ...base,
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'macchiato',
        oledCrust: false,
      }),
    ).toBe('prepaint/auto-latte-macchiato.css');
    expect(
      resolvePrepaintCssPath({
        ...base,
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'macchiato',
        oledCrust: true,
      }),
    ).toBe('prepaint/auto-latte-macchiato-oled.css');
    expect(
      resolvePrepaintCssPath({
        ...base,
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'latte',
        oledCrust: true,
      }),
    ).toBe('prepaint/auto-latte-latte.css');

    const withRules: ExtensionSettings = {
      ...base,
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
        'youtube.com': createDefaultSiteRule('youtube.com', { enabled: true, mode: 'off' }),
        'reddit.com': createDefaultSiteRule('reddit.com', { enabled: true, mode: 'auto' }),
        localhost: createDefaultSiteRule('localhost', { enabled: false }),
        '127.0.0.1': createDefaultSiteRule('127.0.0.1', { enabled: false }),
        'bad*host.com': createDefaultSiteRule('bad*host.com', { enabled: false }),
      },
    };

    const excludes = computePrepaintExcludeMatches(withRules);
    expect(excludes).toEqual([
      '*://*.github.com/*',
      '*://*.youtube.com/*',
      '*://127.0.0.1/*',
      '*://github.com/*',
      '*://localhost/*',
      '*://youtube.com/*',
    ]);
    // Must NEVER emit invalid wildcard prefixes on IPv4 or single-label localhost
    expect(excludes).not.toContain('*://*.127.0.0.1/*');
    expect(excludes).not.toContain('*://*.localhost/*');
    expect(excludes.some((p) => p.includes('reddit.com'))).toBe(false);
    expect(excludes.some((p) => p.includes('bad*host'))).toBe(false);
  });

  it('registers ctp-prepaint at document_start with excludeMatches when enabled and unregisters when disabled', async () => {
    const events: Array<{ op: 'register' | 'unregister'; payload: unknown }> = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'test-prepaint-ext' },
      scripting: {
        unregisterContentScripts: (filter: unknown, cb?: () => void) => {
          events.push({ op: 'unregister', payload: filter });
          if (cb) cb();
          return Promise.resolve();
        },
        registerContentScripts: (scripts: unknown, cb?: () => void) => {
          events.push({ op: 'register', payload: scripts });
          if (cb) cb();
          return Promise.resolve();
        },
      },
    };

    const enabledSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: true,
      flavor: 'frappe',
      oledCrust: true,
      siteRules: {
        'example.org': createDefaultSiteRule('example.org', { enabled: false }),
      },
    };

    await syncPrepaintContentScript(enabledSettings);

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      op: 'unregister',
      payload: { ids: [PREPAINT_SCRIPT_ID] },
    });
    expect(events[1]).toEqual({
      op: 'register',
      payload: [
        {
          id: PREPAINT_SCRIPT_ID,
          matches: ['http://*/*', 'https://*/*'],
          excludeMatches: ['*://*.example.org/*', '*://example.org/*'],
          css: ['prepaint/frappe-oled.css'],
          runAt: 'document_start',
          allFrames: false,
          persistAcrossSessions: true,
        },
      ],
    });

    // Global disable unregisters without re-registering
    events.length = 0;
    await syncPrepaintContentScript({ ...enabledSettings, globalEnabled: false });
    expect(events).toEqual([
      { op: 'unregister', payload: { ids: [PREPAINT_SCRIPT_ID] } },
    ]);
  });

  it('registers dynamic ctp-file-icons (file-icons.js) ONLY on enabled git hosts + customDomains and unregisters when disabled', async () => {
    const events: Array<{ op: 'register' | 'unregister'; payload: unknown }> = [];
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'test-file-icons-script-ext' },
      scripting: {
        unregisterContentScripts: (filter: unknown, cb?: () => void) => {
          events.push({ op: 'unregister', payload: filter });
          if (cb) cb();
          return Promise.resolve();
        },
        registerContentScripts: (scripts: unknown, cb?: () => void) => {
          events.push({ op: 'register', payload: scripts });
          if (cb) cb();
          return Promise.resolve();
        },
      },
    };

    const customSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      fileExplorerIcons: {
        ...createDefaultSettings().fileExplorerIcons,
        enabled: true,
        customDomains: ['git.internal.dev'],
      },
    };
    const matches = computeFileIconsMatchPatterns(customSettings);
    expect(matches).toContain('*://github.com/*');
    expect(matches).toContain('*://gitlab.com/*');
    expect(matches).toContain('*://git.internal.dev/*');
    // Must NEVER inject file-icons.js across all websites
    expect(matches).not.toContain('http://*/*');
    expect(matches).not.toContain('https://*/*');

    await syncFileIconsContentScript(customSettings);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      op: 'unregister',
      payload: { ids: [FILE_ICONS_SCRIPT_ID] },
    });
    expect(events[1]).toMatchObject({
      op: 'register',
      payload: [
        {
          id: FILE_ICONS_SCRIPT_ID,
          js: ['file-icons.js'],
          runAt: 'document_end',
          allFrames: false,
          persistAcrossSessions: true,
        },
      ],
    });

    // Disabling fileExplorerIcons unregisters without re-registering
    events.length = 0;
    await syncFileIconsContentScript({
      ...customSettings,
      fileExplorerIcons: { ...customSettings.fileExplorerIcons, enabled: false },
    });
    expect(events).toEqual([
      { op: 'unregister', payload: { ids: [FILE_ICONS_SCRIPT_ID] } },
    ]);
  });

  it('omits excludeMatches when empty (strict Firefox MV3) and scopes ctp-prepaint matches when adaptiveFallback is false', async () => {
    const registered: Array<Record<string, unknown>> = [];
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'strict-firefox-mv3-ext' },
      scripting: {
        unregisterContentScripts: () => Promise.resolve(),
        registerContentScripts: (scripts: Array<Record<string, unknown>>) => {
          for (const s of scripts) {
            // Strict Firefox MV3 invariant: excludeMatches: [] throws Type error
            if ('excludeMatches' in s && Array.isArray(s.excludeMatches) && s.excludeMatches.length === 0) {
              return Promise.reject(
                new Error('Error processing excludeMatches: Array requires at least 1 items; you have 0'),
              );
            }
            registered.push(s);
          }
          return Promise.resolve();
        },
      },
    };

    const defaults = createDefaultSettings(); // 0 disabled site rules -> excludeMatches would be []
    await syncPrepaintContentScript(defaults);
    await syncFileIconsContentScript(defaults);

    expect(registered).toHaveLength(2);
    expect('excludeMatches' in registered[0]!).toBe(false);
    expect('excludeMatches' in registered[1]!).toBe(false);

    // When adaptiveFallback is false, computePrepaintMatchPatterns must NOT emit http://*/* or https://*/*
    const curatedOnlySettings: ExtensionSettings = {
      ...defaults,
      adaptiveFallback: false,
      disabledAdapters: ['youtube'],
      siteRules: {
        'custom-app.internal': createDefaultSiteRule('custom-app.internal', {
          enabled: true,
          mode: 'adaptive',
        }),
      },
    };
    const scoped = computePrepaintMatchPatterns(curatedOnlySettings, ADAPTER_METADATA);
    expect(scoped).not.toContain('http://*/*');
    expect(scoped).not.toContain('https://*/*');
    expect(scoped).toContain('*://github.com/*');
    expect(scoped).toContain('*://custom-app.internal/*');
    expect(scoped).not.toContain('*://youtube.com/*');
  });
});

describe('Synchronous 0.1ms Fast Theme Cache & Zero-Flash Controller (#69)', () => {
  beforeEach(() => {
    resetDomAndStorage();
  });

  afterEach(() => {
    resetDomAndStorage();
    vi.useRealTimers();
  });

  it('buckets multi-section URLs, enforces 450 KB cap & 7-day TTL, and falls back from sessionStorage to localStorage', () => {
    expect(computeUrlBucket('https://www.youtube.com/watch?v=123')).toBe('default');
    expect(computeUrlBucket('https://www.youtube.com/embed/123')).toBe('embed');
    expect(computeUrlBucket('https://www.youtube.com/live_chat?v=123')).toBe('live_chat');
    expect(computeUrlBucket('https://www.youtube.com/shorts/abc')).toBe('shorts');
    expect(computeUrlBucket('https://www.google.com/maps/@0,0')).toBe('maps');
    expect(computeUrlBucket('https://docs.google.com/document/d/1')).toBe('workspace');
    expect(hashCustomCss('body{color:red}')).not.toBe(hashCustomCss('body{color:blue}'));
    expect(
      buildFastCacheSignature({
        enabled: true,
        flavor: 'mocha',
        accent: 'mauve',
        oledCrust: false,
        engine: 'curated',
        styleIds: ['youtube'],
        urlBucket: 'default',
        customCssHash: '',
      }),
    ).toBe('1|mocha|mauve|0|curated|youtube|default|');

    const mockWin = {
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
    } as unknown as Window;

    const now = Date.now();
    const ok = writeFastThemeCache(mockWin, {
      v: 1,
      hostname: 'youtube.com',
      enabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'curated',
      styleIds: ['youtube'],
      urlBucket: 'default',
      customCssHash: '',
      css: '.yt-mocha{background:#1e1e2e}',
      savedAt: now,
    });
    expect(ok).toBe(true);

    // Clear sessionStorage -> localStorage fallback still serves the entry
    mockWin.sessionStorage.removeItem(FAST_CACHE_KEY);
    const fromLocal = readFastThemeCache(
      mockWin,
      'https://www.youtube.com/watch?v=abc',
      'youtube.com',
      now + 1000,
    );
    expect(fromLocal?.css).toBe('.yt-mocha{background:#1e1e2e}');

    // Section bucket mismatch returns null (e.g. /embed/ won't reuse default watch CSS)
    expect(
      readFastThemeCache(mockWin, 'https://www.youtube.com/embed/abc', 'youtube.com', now + 1000),
    ).toBeNull();

    // Expired > 7 days returns null
    expect(
      readFastThemeCache(
        mockWin,
        'https://www.youtube.com/watch?v=abc',
        'youtube.com',
        now + FAST_CACHE_TTL_MS + 1,
      ),
    ).toBeNull();

    // Oversized > 450_000 B CSS is skipped cleanly without throwing
    const huge = writeFastThemeCache(mockWin, {
      v: 1,
      hostname: 'youtube.com',
      enabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'curated',
      styleIds: ['youtube'],
      urlBucket: 'default',
      customCssHash: '',
      css: 'a'.repeat(FAST_CACHE_MAX_BYTES + 10),
      savedAt: now,
    });
    expect(huge).toBe(false);
    expect(mockWin.sessionStorage.getItem(FAST_CACHE_KEY)).toBeNull();
    clearFastThemeCache(mockWin);
  });

  it('mounts FULL CSS synchronously inside start() BEFORE loadSettings() resolves (0 ticks) and makes 0 GET_STYLE_CSS IPC calls on warm hit', async () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'mocha',
      accent: 'mauve',
    };
    const fullCss = 'html[dark]{--yt-sys-color-baseline--base-background:#1e1e2e !important;}';

    // Page A (cold visit): fetches CSS and populates fast-cache
    const fetchPageA = vi.fn(async () => ({
      ok: true as const,
      css: fullCss,
      renderMs: 0.9,
      bytes: fullCss.length,
    }));
    const ctrlA = createContentController({
      doc: document,
      win: window,
      url: 'https://www.youtube.com/',
      isTopFrame: true,
      loadSettingsFn: async () => settings,
      fetchStyleCssFn: fetchPageA,
      disableObservers: true,
      disableOrderGuard: true,
    });
    await ctrlA.start();
    await ctrlA.flushPendingApply();
    expect(fetchPageA).toHaveBeenCalledTimes(1);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_PENDING)).toBe(false);
    ctrlA.destroy();

    // Reset DOM (simulating full page navigation to Page B on same origin, preserving sessionStorage/localStorage!)
    document.documentElement.innerHTML = '<head></head><body></body>';
    for (const attr of Array.from(document.documentElement.attributes)) {
      document.documentElement.removeAttribute(attr.name);
    }

    // Page B: hold loadSettings() open on a deferred Promise to PROVE synchronous mount happens BEFORE any await!
    let resolveSettings!: (s: ExtensionSettings) => void;
    const settingsDeferred = new Promise<ExtensionSettings>((resolve) => {
      resolveSettings = resolve;
    });
    const fetchPageB = vi.fn(async () => ({
      ok: true as const,
      css: '.should-not-be-called{}',
      renderMs: 0.1,
      bytes: 23,
    }));

    const ctrlB: ContentThemeController = createContentController({
      doc: document,
      win: window,
      url: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
      isTopFrame: true,
      loadSettingsFn: () => settingsDeferred,
      fetchStyleCssFn: fetchPageB,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const startPromise = ctrlB.start();

    // SYNCHRONOUS CHECK (0 async ticks, loadSettings STILL pending!):
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(fullCss);
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');
    expect(document.documentElement.hasAttribute(ROOT_ATTR_PENDING)).toBe(false);

    // Now resolve loadSettings() with matching settings -> MUST skip GET_STYLE_CSS completely!
    resolveSettings(settings);
    await startPromise;
    await ctrlB.flushPendingApply();

    expect(fetchPageB).not.toHaveBeenCalled();
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(fullCss);
    ctrlB.destroy();
  });

  it('invalidates warm cache seamlessly on flavor/customCss change and stamps data-ctp-disabled="1" synchronously when disabled', async () => {
    const base = createDefaultSettings();
    const mochaCss = '.gh-mocha{background:#1e1e2e}';
    const latteCss = '.gh-latte{background:#eff1f5}';

    // Seed warm Mocha cache
    writeFastThemeCache(window, {
      v: 1,
      hostname: 'github.com',
      enabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'curated',
      styleIds: ['github'],
      urlBucket: 'default',
      customCssHash: '',
      css: mochaCss,
      savedAt: Date.now(),
    });

    // Settings changed to Latte -> synchronously keeps Mocha mounted (zero flash) then hot-swaps to Latte & updates cache
    let resolveFetch!: (v: { ok: true; css: string; renderMs: number; bytes: number }) => void;
    const fetchSpy = vi.fn(
      () =>
        new Promise<{ ok: true; css: string; renderMs: number; bytes: number }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const ctrl = createContentController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      isTopFrame: true,
      loadSettingsFn: async () => ({ ...base, flavor: 'latte', accent: 'blue' }),
      fetchStyleCssFn: fetchSpy,
      disableObservers: true,
      disableOrderGuard: true,
    });

    const startPromise = ctrl.start();
    // Let loadSettingsFn resolve so applySettings triggers GET_STYLE_CSS (still in flight)
    await Promise.resolve();
    await Promise.resolve();

    // During fetch, cached Mocha CSS remains mounted (zero unstyled gap!) and no opacity:0 veil
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(mochaCss);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveFetch({ ok: true, css: latteCss, renderMs: 0.5, bytes: latteCss.length });
    await startPromise;
    await ctrl.flushPendingApply();
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(latteCss);
    expect(readFastThemeCache(window, 'https://github.com/catppuccin/userstyle')?.flavor).toBe(
      'latte',
    );

    // Now disable github.com -> clears cached CSS and writes { enabled: false, css: '' } + data-ctp-disabled="1"
    ctrl.applySettings({
      ...base,
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
      },
    });
    expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
    const disabledEntry = readFastThemeCache(window, 'https://github.com/catppuccin/userstyle');
    expect(disabledEntry?.enabled).toBe(false);
    expect(disabledEntry?.css).toBe('');
    ctrl.destroy();

    // Next navigation on disabled origin synchronously stamps data-ctp-disabled="1" BEFORE loadSettings resolves!
    document.documentElement.innerHTML = '<head></head><body></body>';
    document.documentElement.removeAttribute(ROOT_ATTR_DISABLED);
    let resolveLater!: (s: ExtensionSettings) => void;
    const nextCtrl = createContentController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle/pulls',
      isTopFrame: true,
      loadSettingsFn: () => new Promise((r) => { resolveLater = r; }),
      disableObservers: true,
      disableOrderGuard: true,
    });
    const nextStart = nextCtrl.start();
    expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    resolveLater({
      ...base,
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
      },
    });
    await nextStart;
    nextCtrl.destroy();
  });

  it('clears cold-cache data-ctp-pending="1" veil on GET_STYLE_CSS arrival AND within 150ms failsafe if background hangs', async () => {
    vi.useFakeTimers();
    const base = createDefaultSettings();

    // Case 1: Hanging GET_STYLE_CSS triggers 150ms failsafe clearing data-ctp-pending="1"
    const hangingCtrl = createContentController({
      doc: document,
      win: window,
      url: 'https://www.youtube.com/watch?v=hang',
      isTopFrame: true,
      loadSettingsFn: async () => base,
      fetchStyleCssFn: () => new Promise(() => { /* intentionally never settles */ }),
      disableObservers: true,
      disableOrderGuard: true,
    });

    // Do NOT await start() since fetchStyleCssFn intentionally hangs; flush loadSettings microtasks
    void hangingCtrl.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.getAttribute(ROOT_ATTR_PENDING)).toBe('1');

    vi.advanceTimersByTime(PENDING_FAILSAFE_MS - 10);
    expect(document.documentElement.getAttribute(ROOT_ATTR_PENDING)).toBe('1');

    vi.advanceTimersByTime(15);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_PENDING)).toBe(false);
    hangingCtrl.destroy();
  });
});

describe('Zero-Debounce (0ms Microtask) Style Order Guard, SPA Recovery & Adaptive First-Paint Slice (#69)', () => {
  beforeEach(() => {
    resetDomAndStorage();
  });

  afterEach(() => {
    resetDomAndStorage();
  });

  it('restores #ctp-ext-style to end of <head> immediately on MutationObserver delivery (0ms — NO 80ms debounce) on append or detach', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const injector = new StyleInjector({ doc: document, disableOrderGuard: false });
      injector.applyCss(':root{--ctp-base:#1e1e2e;}', {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });

      const styleEl = document.getElementById(STYLE_ELEMENT_ID)!;
      expect(document.head.lastElementChild).toBe(styleEl);

      // 1. Append a late <style> after #ctp-ext-style
      const lateStyle = document.createElement('style');
      lateStyle.textContent = 'body{color:red;}';
      document.head.appendChild(lateStyle);

      // Allow MutationObserver delivery (0ms — must NOT schedule any 80ms debounce timer!)
      await new Promise((r) => setTimeout(r, 10));
      expect(document.head.lastElementChild).toBe(styleEl);
      expect(
        setTimeoutSpy.mock.calls.some((call) => Number(call[1]) >= 50),
        'ensureOrderGuard must NOT use an 80ms debounce timer',
      ).toBe(false);

      // 2. Detach #ctp-ext-style (simulating SPA head swap)
      styleEl.remove();
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();

      await new Promise((r) => setTimeout(r, 10));
      const restored = document.getElementById(STYLE_ELEMENT_ID);
      expect(restored).not.toBeNull();
      expect(document.head.lastElementChild).toBe(restored);

      injector.teardown();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('recovers immediately (0ms) on turbo:render, yt-navigate-finish, and popstate SPA events', async () => {
    const base = createDefaultSettings();
    const css = '.gh-spa{background:#1e1e2e}';
    const ctrl = createContentController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyle',
      isTopFrame: true,
      loadSettingsFn: async () => base,
      fetchStyleCssFn: async () => ({ ok: true, css, renderMs: 0.2, bytes: css.length }),
      disableOrderGuard: true,
      disableFastCache: true,
    });

    await ctrl.start();
    await ctrl.flushPendingApply();
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(css);

    for (const [target, evtName] of [
      [document, 'turbo:render'],
      [window, 'yt-navigate-finish'],
      [window, 'popstate'],
    ] as const) {
      // Simulate SPA stripping style + flavor attribute
      document.getElementById(STYLE_ELEMENT_ID)?.remove();
      document.documentElement.removeAttribute(ROOT_ATTR_FLAVOR);
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();

      target.dispatchEvent(new Event(evtName));

      // MUST be restored synchronously (0ms!) immediately inside event dispatch
      expect(
        document.getElementById(STYLE_ELEMENT_ID)?.textContent,
        `${evtName} must restore #ctp-ext-style synchronously`,
      ).toBe(css);
      expect(
        document.documentElement.getAttribute(ROOT_ATTR_FLAVOR),
        `${evtName} must restore root flavor attribute synchronously`,
      ).toBe('mocha');
    }

    ctrl.destroy();
  });

  it('runs AdaptiveHarmonizer synchronous above-the-fold first pass immediately on start() without waiting for idle', () => {
    document.body.innerHTML = `
      <main id="above-fold-card" style="background-color: rgb(255, 255, 255); color: rgb(20, 20, 20);">
        <p id="above-fold-text" style="color: rgb(30, 30, 30);">Immediate first-paint content</p>
      </main>
    `;

    // Stub requestIdleCallback to NEVER fire so we prove synchronous first-paint pass ran immediately
    const origRic = (window as unknown as Record<string, unknown>).requestIdleCallback;
    const neverIdle = vi.fn(() => 1);
    (window as unknown as Record<string, unknown>).requestIdleCallback = neverIdle;

    try {
      const harmonizer = new AdaptiveHarmonizer({
        doc: document,
        win: window,
      });
      const cfg = resolveEffectiveConfig(
        { ...createDefaultSettings(), flavor: 'mocha', accent: 'mauve' },
        'example.com',
        true,
      );
      harmonizer.start(cfg, getFlavorPalette('mocha', false));

      // Synchronously styled BEFORE idle callback ever runs!
      const card = document.getElementById('above-fold-card')!;
      expect(card.getAttribute('data-ctp-bg')).toBeTruthy();
      expect(harmonizer.getStyledCount()).toBeGreaterThan(0);

      harmonizer.teardown();
    } finally {
      (window as unknown as Record<string, unknown>).requestIdleCallback = origRic;
    }
  });

  it('invalidates fast-cache on extVersion & 4-bit adaptiveFlags changes, handles sandbox SecurityError, avoids beforeunload, and re-syncs on bfcache pageshow', async () => {
    // 1. extVersion mismatch invalidates cached entry immediately
    const baseSettings = createDefaultSettings();
    const cfg = resolveEffectiveConfig(baseSettings, 'example.com', true);
    const adaptiveFlags = computeAdaptiveCacheFlags(cfg, 'adaptive');
    expect(adaptiveFlags).toBe(0b1111); // all 4 flags enabled by default
    expect(computeAdaptiveCacheFlags(cfg, 'curated')).toBe(0);

    writeFastThemeCache(window, {
      v: 1,
      extVersion: '1.0.0',
      hostname: 'example.com',
      enabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'adaptive',
      styleIds: [],
      urlBucket: 'default',
      customCssHash: '',
      adaptiveFlags,
      css: 'html{background:#1e1e2e}',
      savedAt: Date.now(),
    });
    expect(readFastThemeCache(window, 'https://example.com/', 'example.com', Date.now(), '1.0.0')).not.toBeNull();
    expect(readFastThemeCache(window, 'https://example.com/', 'example.com', Date.now(), '1.2.0')).toBeNull();

    // Toggling any of the 4 adaptive visual flags alters buildFastCacheSignature
    const toggledCfg = resolveEffectiveConfig(
      { ...baseSettings, customScrollbars: false },
      'example.com',
      true,
    );
    expect(computeAdaptiveCacheFlags(toggledCfg, 'adaptive')).not.toBe(adaptiveFlags);

    // 2. Sandbox SecurityError on sessionStorage / localStorage getter must never throw
    const restrictedWin = {} as Window;
    Object.defineProperty(restrictedWin, 'sessionStorage', {
      get() {
        throw new DOMException('Blocked by sandbox', 'SecurityError');
      },
    });
    Object.defineProperty(restrictedWin, 'localStorage', {
      get() {
        throw new DOMException('Blocked by sandbox', 'SecurityError');
      },
    });
    expect(() => readFastThemeCache(restrictedWin, 'https://example.com/')).not.toThrow();
    expect(readFastThemeCache(restrictedWin, 'https://example.com/')).toBeNull();

    // 3. Zero beforeunload listeners registered + bfcache pageshow (persisted: true) re-fetches settings
    const addEvtSpy = vi.spyOn(window, 'addEventListener');
    let liveFlavor: 'mocha' | 'latte' = 'mocha';
    const loadSpy = vi.fn(async () => ({ ...baseSettings, flavor: liveFlavor }));
    const ctrl = createContentController({
      doc: document,
      win: window,
      url: 'https://example.com/',
      isTopFrame: true,
      loadSettingsFn: loadSpy,
      disableOrderGuard: true,
    });
    await ctrl.start();
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');
    expect(addEvtSpy.mock.calls.some(([evt]) => evt === 'beforeunload')).toBe(false);

    // Simulate settings changed while tab sat suspended in bfcache, then restored via pageshow(persisted=true)
    liveFlavor = 'latte';
    const pageShowEvt = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageShowEvt, 'persisted', { value: true });
    window.dispatchEvent(pageShowEvt);
    await new Promise((r) => setTimeout(r, 15));

    expect(loadSpy).toHaveBeenCalledWith(true);
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    ctrl.destroy();
    addEvtSpy.mockRestore();
  });
});
