// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createBackgroundState,
  syncFileIconsContentScript,
  syncPrepaintContentScript,
} from '../src/background/testing';
import { handleRuntimeMessageInState } from '../src/background/message-router';
import {
  WARM_CACHE_INDEX_KEY,
  WARM_CACHE_MAX_CSS_BYTES,
  WARM_CACHE_PREFIX,
  WARM_CACHE_SETTINGS_KEY,
} from '../src/background/warm-cache';
import { AdaptiveHarmonizer } from '../src/content/adaptive';
import {
  isHtmlThemeableDocument,
  isThemeableBrowserDocument,
} from '../src/content/diagnostics';
import {
  WarmCacheWriter,
  buildFastCacheSignature,
  clearFastThemeCache,
  computeAdaptiveCacheFlags,
  computeUrlBucket,
  hashCustomCss,
  readFastThemeCache,
  writeFastThemeCache,
  type FastThemeCacheEntry,
  type WarmCacheTransport,
} from '../src/content/fast-cache';
import {
  ContentThemeController,
  createContentController,
} from '../src/content/index';
import {
  PENDING_FAILSAFE_MS,
  ROOT_ATTR_DISABLED,
  ROOT_ATTR_FLAVOR,
  ROOT_ATTR_PENDING,
  STYLE_ELEMENT_ID,
  StyleInjector,
  createAdaptiveRuntime,
  mountAdaptiveRuntime,
} from '../src/content/testing';
import {
  WARM_CACHE_MAX_ENTRIES,
  WARM_CACHE_TTL_MS,
} from '../src/shared/warm-cache-utils';
import { getExtensionVersion } from '../src/shared/browser-api';
import { createDefaultSettings, createDefaultSiteRule, STORAGE_KEY } from '../src/shared/defaults';
import { getFlavorPalette } from '../src/shared/palette';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import {
  FILE_ICONS_SCRIPT_ID,
  PREPAINT_SCRIPT_ID,
  computeAdaptiveExcludeMatches,
  computeFileIconsExcludeMatches,
  computeFileIconsMatchPatterns,
  computePrepaintExcludeMatches,
  computePrepaintMatchPatterns,
  getPrepaintVariants,
  resolvePrepaintCssPath,
} from '../src/shared/prepaint';
import { resetSettingsCache, resolveEffectiveConfig } from '../src/shared/storage';
import type { ExtensionSettings } from '../src/shared/types';

const ROOT = process.cwd();
const CHROME_DIST = path.join(ROOT, 'dist', 'chrome');
const FIREFOX_DIST = path.join(ROOT, 'dist', 'firefox');

function resetDomAndStorage(): void {
  document.documentElement.innerHTML = '<head></head><body></body>';
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name);
  }
  void clearFastThemeCache(undefined, null);
  try {
    window.sessionStorage.clear();
    window.localStorage.clear();
  } catch {
    // ignore
  }
}

interface BackgroundWarmCacheHarness {
  readonly bgState: ReturnType<typeof createBackgroundState>;
  readonly sessionStore: Map<string, unknown>;
  readonly counts: { reads: number; writes: number; clears: number };
  makeTransport(pinnedUrl?: string): WarmCacheTransport;
  updateSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings>;
  flushQueue(): Promise<void>;
  cleanup(): void;
}

/**
 * Installs a mock MV3 chrome runtime + trusted `storage.session` and returns a
 * production-parity `WarmCacheTransport` routed strictly through the real
 * background `handleRuntimeMessageInState` (`GET_WARM_CACHE`, `SET_WARM_CACHE`,
 * `CLEAR_WARM_CACHE`, and `UPDATE_SETTINGS`).
 */
function createBackgroundWarmCacheHarness(
  initialSettings: ExtensionSettings = createDefaultSettings(),
): BackgroundWarmCacheHarness {
  resetSettingsCache();
  const prevChrome = (globalThis as Record<string, unknown>).chrome;
  const bgState = createBackgroundState();
  const sessionStore = new Map<string, unknown>();
  const localStore: Record<string, unknown> = { [STORAGE_KEY]: initialSettings };
  const counts = { reads: 0, writes: 0, clears: 0 };
  const extId = 'zero-flash-bg-ext';

  (globalThis as Record<string, unknown>).chrome = {
    runtime: {
      id: extId,
      getURL: (rel: string) => `chrome-extension://${extId}/${rel}`,
    },
    storage: {
      local: {
        get: async (key?: string | string[] | null) => {
          if (!key) return { ...localStore };
          const list = Array.isArray(key) ? key : [key];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (k in localStore) out[k] = localStore[k];
          }
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(localStore, items);
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            delete localStore[k];
          }
        },
      },
      session: {
        get: async (keys?: string | string[] | null) => {
          const out: Record<string, unknown> = {};
          if (!keys) {
            for (const [k, v] of sessionStore) out[k] = v;
          } else {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              if (sessionStore.has(k)) out[k] = sessionStore.get(k);
            }
          }
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            sessionStore.set(k, v);
          }
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            sessionStore.delete(k);
          }
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      query: async () => [],
      sendMessage: async () => ({ ok: true }),
    },
    action: {
      setBadgeText: async () => {},
      setTitle: async () => {},
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    scripting: {
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async () => {},
      updateContentScripts: async () => {},
      unregisterContentScripts: async () => {},
    },
  };

  let lastUrl = 'https://example.com/';

  return {
    bgState,
    sessionStore,
    counts,
    makeTransport(pinnedUrl?: string): WarmCacheTransport {
      return {
        async read({ url, urlBucket, expectedExtVersion }) {
          counts.reads++;
          const senderUrl = pinnedUrl ?? url;
          lastUrl = senderUrl;
          const res = await handleRuntimeMessageInState(
            bgState,
            {
              type: 'GET_WARM_CACHE',
              urlBucket,
              ...(expectedExtVersion !== undefined ? { expectedExtVersion } : {}),
            },
            { id: extId, url: senderUrl, tab: { id: 1, url: senderUrl } },
          );
          return res.ok && 'entry' in res ? res.entry : null;
        },
        async write({ url, urlBucket, entry }) {
          counts.writes++;
          const senderUrl = pinnedUrl ?? url;
          lastUrl = senderUrl;
          const res = await handleRuntimeMessageInState(
            bgState,
            { type: 'SET_WARM_CACHE', urlBucket, entry },
            { id: extId, url: senderUrl, tab: { id: 1, url: senderUrl } },
          );
          return res.ok && 'stored' in res && res.stored;
        },
        async clear(urlBucket?: string) {
          counts.clears++;
          const senderUrl = pinnedUrl ?? lastUrl;
          await handleRuntimeMessageInState(
            bgState,
            urlBucket !== undefined
              ? { type: 'CLEAR_WARM_CACHE', urlBucket }
              : { type: 'CLEAR_WARM_CACHE' },
            { id: extId, url: senderUrl, tab: { id: 1, url: senderUrl } },
          );
        },
      };
    },
    async updateSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
      const res = await handleRuntimeMessageInState(
        bgState,
        { type: 'UPDATE_SETTINGS', patch },
        { id: extId, url: `chrome-extension://${extId}/ui/options/options.html` },
      );
      if (!res.ok || !('settings' in res)) {
        throw new Error(`UPDATE_SETTINGS failed: ${JSON.stringify(res)}`);
      }
      await bgState.warmCacheQueue.idle();
      return res.settings;
    },
    async flushQueue(): Promise<void> {
      await bgState.warmCacheQueue.idle();
    },
    cleanup(): void {
      resetSettingsCache();
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = prevChrome;
      }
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
      expect(v.css).toContain('html:not([data-ctp-disabled="1"]):not([data-ctp-flavor])');
      expect(v.css).not.toContain(':root:not([data-ctp-disabled="1"]):not([data-ctp-flavor])');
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
      adaptiveFallback: true,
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

    // Localhost-only regexp adapters (syncthing, invokeai) emit localhost/127.0.0.1 — NEVER marketing/docs domains
    expect(scoped).toContain('*://localhost/*');
    expect(scoped).toContain('*://127.0.0.1/*');
    expect(scoped).not.toContain('*://syncthing.net/*');
    expect(scoped).not.toContain('*://invoke-ai.github.io/*');

    // Isolate syncthing + invokeai only -> emits localhost/127.0.0.1 and zero marketing domains
    const localOnlyPatterns = computePrepaintMatchPatterns(
      {
        ...defaults,
        adaptiveFallback: false,
        disabledAdapters: ADAPTER_METADATA.map((m) => m.id).filter(
          (id) => id !== 'syncthing' && id !== 'invokeai',
        ),
      },
      ADAPTER_METADATA,
    );
    expect(localOnlyPatterns).toContain('*://localhost/*');
    expect(localOnlyPatterns).toContain('*://127.0.0.1/*');
    expect(localOnlyPatterns).not.toContain('*://syncthing.net/*');
    expect(localOnlyPatterns).not.toContain('*://invoke-ai.github.io/*');

    // Google regexp adapter emits subdomain-scoped patterns ONLY — NEVER blanket *://*.google.com/*
    // so non-curated Google apps (docs/sheets/maps/calendar) get instant document_start ctp-adaptive
    // and zero unwanted prepaint when adaptiveFallback=false!
    for (const pattern of [
      '*://google.com/*',
      '*://www.google.com/*',
      '*://images.google.com/*',
      '*://ogs.google.com/*',
    ]) {
      expect(scoped, `prepaint pattern ${pattern}`).toContain(pattern);
    }
    expect(scoped).not.toContain('*://*.google.com/*');

    const adaptiveExcludes = computeAdaptiveExcludeMatches(
      { ...defaults, adaptiveFallback: true },
      ADAPTER_METADATA,
    );
    for (const pattern of [
      '*://google.com/*',
      '*://www.google.com/*',
      '*://images.google.com/*',
      '*://ogs.google.com/*',
    ]) {
      expect(adaptiveExcludes, `adaptive exclude ${pattern}`).toContain(pattern);
    }
    expect(adaptiveExcludes).not.toContain('*://*.google.com/*');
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

  it('buckets multi-section & anchored path-scoped URLs, enforces 450 KB oversize eviction, 7-day TTL index pruning, 12-entry LRU, and 0 host storage bytes via real background IPC', async () => {
    // Canonical 450 KiB warm-cache byte cap shared identically across content & background
    expect(WARM_CACHE_MAX_CSS_BYTES).toBe(450 * 1024);

    expect(computeUrlBucket('https://www.youtube.com/watch?v=123')).toBe('default');
    expect(computeUrlBucket('https://www.youtube.com/embed/123')).toBe('embed');
    expect(computeUrlBucket('https://www.youtube.com/live_chat?v=123')).toBe('live_chat');
    expect(computeUrlBucket('https://www.youtube.com/shorts/abc')).toBe('shorts');
    expect(computeUrlBucket('https://www.google.com/maps/@0,0')).toBe('maps');
    expect(computeUrlBucket('https://docs.google.com/document/d/1')).toBe('workspace');
    // Anchored @-moz-document regexp(...) prevents path suffix & query collisions
    expect(computeUrlBucket('https://rentry.co/abc/raw')).not.toBe(
      computeUrlBucket('https://rentry.co/abc/raw-extra'),
    );
    expect(computeUrlBucket('https://rentry.co/abc/raw')).not.toBe(
      computeUrlBucket('https://rentry.co/abc/raw?foo=1'),
    );
    expect(
      computeUrlBucket('https://crowdin.com/profile?ref=https://crowdin.com/translate/1'),
    ).toBe(computeUrlBucket('https://crowdin.com/profile'));
    expect(
      computeUrlBucket('https://crowdin.com/profile?ref=https://crowdin.com/translate/1'),
    ).not.toBe(computeUrlBucket('https://crowdin.com/translate/1'));
    // Escaped-scheme normalization avoids classifying domain-wide pinterest rules as path buckets
    expect(computeUrlBucket('https://www.pinterest.com/pin/12345/')).toBe('default');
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

    const harness = createBackgroundWarmCacheHarness({
      ...createDefaultSettings(),
      adaptiveFallback: true,
    });
    try {
      const transport = harness.makeTransport();
      const now = Date.now();
      const ok = await writeFastThemeCache(
        'https://www.youtube.com/watch?v=abc',
        {
          v: 2,
          hostname: 'www.youtube.com',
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
        },
        transport,
      );
      expect(ok).toBe(true);
      // Trusted background storage.session holds the entry; host storage stays 100% empty!
      expect(window.localStorage?.length ?? 0).toBe(0);
      expect(window.sessionStorage?.length ?? 0).toBe(0);

      const fromBg = await readFastThemeCache('https://www.youtube.com/watch?v=abc', {
        hostname: 'www.youtube.com',
        now: now + 1000,
        transport,
      });
      expect(fromBg?.css).toBe('.yt-mocha{background:#1e1e2e}');

      // Section bucket mismatch returns null (e.g. /embed/ won't reuse default watch CSS)
      expect(
        await readFastThemeCache('https://www.youtube.com/embed/abc', {
          hostname: 'www.youtube.com',
          now: now + 1000,
          transport,
        }),
      ).toBeNull();

      // Dynamic path bucketing separates path-scoped upstream matcher rules cleanly
      expect(computeUrlBucket('https://crowdin.com/translate/project/1')).not.toBe(
        computeUrlBucket('https://crowdin.com/profile'),
      );
      expect(computeUrlBucket('https://go.dev/tour/welcome/1')).not.toBe(
        computeUrlBucket('https://go.dev/doc/'),
      );

      // Oversized > 450_000 B CSS triggers CLEAR_WARM_CACHE and evicts the prior stale entry!
      const clearsBefore = harness.counts.clears;
      const huge = await writeFastThemeCache(
        'https://www.youtube.com/watch?v=abc',
        {
          v: 2,
          hostname: 'www.youtube.com',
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
          css: 'a'.repeat(WARM_CACHE_MAX_CSS_BYTES + 10),
          savedAt: now,
        },
        transport,
      );
      expect(huge).toBe(false);
      expect(harness.counts.clears).toBe(clearsBefore + 1);
      await harness.flushQueue();
      expect(
        await readFastThemeCache('https://www.youtube.com/watch?v=abc', {
          hostname: 'www.youtube.com',
          now: now + 1000,
          transport,
        }),
      ).toBeNull();

      // Expired > 7 days returns null AND prunes the expired key from WARM_CACHE_INDEX_KEY (zero ghost LRU slots!)
      const expKey = `${WARM_CACHE_PREFIX}https://expired.example:default`;
      await writeFastThemeCache(
        'https://expired.example/',
        {
          v: 2,
          hostname: 'expired.example',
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
          css: '.exp{}',
          savedAt: now,
        },
        transport,
      );
      expect(harness.sessionStore.get(WARM_CACHE_INDEX_KEY)).toContain(expKey);
      const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(now + WARM_CACHE_TTL_MS + 5_000);
      try {
        expect(
          await readFastThemeCache('https://expired.example/', {
            hostname: 'expired.example',
            transport,
          }),
        ).toBeNull();
        await harness.flushQueue();
        expect(harness.sessionStore.has(expKey)).toBe(false);
        expect(harness.sessionStore.get(WARM_CACHE_INDEX_KEY)).not.toContain(expKey);
      } finally {
        dateNowSpy.mockRestore();
      }

      // Strict 12-entry LRU eviction in trusted background storage.session
      for (let i = 0; i < WARM_CACHE_MAX_ENTRIES + 3; i++) {
        await writeFastThemeCache(
          `https://lru-${i}.example/`,
          {
            v: 2,
            hostname: `lru-${i}.example`,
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
            css: `.lru-${i}{}`,
            savedAt: now + i,
          },
          transport,
        );
      }
      const index = harness.sessionStore.get(WARM_CACHE_INDEX_KEY) as string[];
      expect(index).toHaveLength(WARM_CACHE_MAX_ENTRIES);
      expect(
        await readFastThemeCache('https://lru-0.example/', {
          hostname: 'lru-0.example',
          now: now + 100,
          transport,
        }),
      ).toBeNull();
      expect(
        await readFastThemeCache(`https://lru-${WARM_CACHE_MAX_ENTRIES + 2}.example/`, {
          hostname: `lru-${WARM_CACHE_MAX_ENTRIES + 2}.example`,
          now: now + 100,
          transport,
        }),
      ).not.toBeNull();
      await clearFastThemeCache(undefined, transport);
    } finally {
      harness.cleanup();
    }
  });

  it('mounts FULL CSS via production GET_WARM_CACHE transport BEFORE loadSettings() resolves and makes 0 GET_STYLE_CSS IPC calls on warm hit', async () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'mocha',
      accent: 'mauve',
      customScrollbars: false,
      customSelection: false,
    };
    const harness = createBackgroundWarmCacheHarness(settings);
    try {
      const fullCss = 'html[dark]{--yt-sys-color-baseline--base-background:#1e1e2e !important;}';

      // Page A (cold visit): fetches CSS and persists via SET_WARM_CACHE (0 host storage writes)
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
        warmCacheTransport: harness.makeTransport('https://www.youtube.com/'),
        disableObservers: true,
        disableOrderGuard: true,
      });
      await ctrlA.start();
      await ctrlA.flushPendingApply();
      await new Promise((r) => setTimeout(r, 15));
      await harness.flushQueue();
      expect(fetchPageA).toHaveBeenCalledTimes(1);
      expect(document.documentElement.hasAttribute(ROOT_ATTR_PENDING)).toBe(false);
      expect(window.localStorage?.length ?? 0).toBe(0);
      expect(window.sessionStorage?.length ?? 0).toBe(0);
      ctrlA.destroy();

      // Reset DOM (simulating full page navigation to Page B on same origin with persisted background storage.session)
      document.documentElement.innerHTML = '<head></head><body></body>';
      for (const attr of Array.from(document.documentElement.attributes)) {
        document.documentElement.removeAttribute(attr.name);
      }

      // Page B: hold loadSettings() open to PROVE GET_WARM_CACHE primes BEFORE loadSettings resolves!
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
        warmCacheTransport: harness.makeTransport('https://www.youtube.com/watch?v=aqz-KE-bpKQ'),
        disableObservers: true,
        disableOrderGuard: true,
      });

      const startPromise = ctrlB.start();
      // Flush GET_WARM_CACHE microtasks while loadSettings() is STILL pending
      for (let i = 0; i < 6; i++) await Promise.resolve();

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
    } finally {
      harness.cleanup();
    }
  });

  it('purges background warm cache on flavor change (Mocha -> Latte) with zero stale flash', async () => {
    const base: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      customScrollbars: false,
      customSelection: false,
    };
    const harness = createBackgroundWarmCacheHarness(base);
    try {
      const transport = harness.makeTransport();
      const mochaCss = '.gh-mocha{background:#1e1e2e}';
      const latteCss = '.gh-latte{background:#eff1f5}';
      const ghUrl = 'https://github.com/catppuccin/userstyle';

      await writeFastThemeCache(
        ghUrl,
        {
          v: 2,
          hostname: 'github.com',
          enabled: true,
          flavor: 'mocha',
          accent: 'mauve',
          oledCrust: false,
          isDark: true,
          baseBg: '#1e1e2e',
          engine: 'curated',
          styleIds: ['github'],
          urlBucket: computeUrlBucket(ghUrl),
          customCssHash: '',
          css: mochaCss,
          savedAt: Date.now(),
        },
        transport,
      );
      expect(harness.bgState.warmCacheMemory.size).toBe(1);
      expect(
        Array.from(harness.sessionStore.keys()).some((k) => k.startsWith(WARM_CACHE_PREFIX)),
      ).toBe(true);

      // Switching flavor (Mocha -> Latte) purges BOTH warmCacheMemory AND all cached entries/index in storage.session
      const latteSettings = await harness.updateSettings({ flavor: 'latte', accent: 'blue' });
      expect(latteSettings.flavor).toBe('latte');
      expect(harness.bgState.warmCacheMemory.size).toBe(0);
      expect(
        Array.from(harness.sessionStore.keys()).filter(
          (k) => k.startsWith(WARM_CACHE_PREFIX) && k !== WARM_CACHE_SETTINGS_KEY,
        ),
      ).toEqual([]);
      expect(harness.sessionStore.has(WARM_CACHE_SETTINGS_KEY)).toBe(true);

      // Next navigation to GitHub under Latte gets a clean cache miss (ZERO stale Mocha flash)
      const fetchSpy = vi.fn(async () => ({
        ok: true as const,
        css: latteCss,
        renderMs: 0.5,
        bytes: latteCss.length,
      }));
      const ctrl = createContentController({
        doc: document,
        win: window,
        url: ghUrl,
        isTopFrame: true,
        loadSettingsFn: async () => latteSettings,
        fetchStyleCssFn: fetchSpy,
        warmCacheTransport: harness.makeTransport(ghUrl),
        disableObservers: true,
        disableOrderGuard: true,
      });

      await ctrl.start();
      await ctrl.flushPendingApply();
      await new Promise((r) => setTimeout(r, 15));
      await harness.flushQueue();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(latteCss);
      expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');
      expect((await readFastThemeCache(ghUrl, { transport }))?.flavor).toBe('latte');
      ctrl.destroy();
    } finally {
      harness.cleanup();
    }
  });

  it('inherits origin :default disabled warm-cache marker across non-default path buckets before loadSettings resolves', async () => {
    const base: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      customScrollbars: false,
      customSelection: false,
    };
    const harness = createBackgroundWarmCacheHarness(base);
    try {
      const transport = harness.makeTransport();
      const ytWatchUrl = 'https://www.youtube.com/watch?v=1';
      const ytShortsUrl = 'https://www.youtube.com/shorts/abc';
      expect(computeUrlBucket(ytShortsUrl)).toBe('shorts');

      const ytDisabledSettings = await harness.updateSettings({
        siteRules: {
          'youtube.com': createDefaultSiteRule('youtube.com', { enabled: false }),
        },
      });
      expect(ytDisabledSettings.siteRules['youtube.com']?.enabled).toBe(false);

      await writeFastThemeCache(
        ytWatchUrl,
        {
          v: 2,
          extVersion: getExtensionVersion(),
          hostname: 'www.youtube.com',
          enabled: false,
          flavor: 'mocha',
          accent: 'mauve',
          oledCrust: false,
          isDark: true,
          baseBg: '#1e1e2e',
          engine: 'off',
          styleIds: [],
          urlBucket: 'default',
          customCssHash: '',
          css: '',
          savedAt: Date.now(),
        },
        transport,
      );
      const disabledFallback = await readFastThemeCache(ytShortsUrl, {
        hostname: 'www.youtube.com',
        expectedExtVersion: getExtensionVersion(),
        transport,
      });
      expect(disabledFallback?.enabled).toBe(false);
      expect(disabledFallback?.css).toBe('');

      // Next navigation on disabled /shorts/ path stamps data-ctp-disabled="1" BEFORE loadSettings resolves
      let resolveLater!: (s: ExtensionSettings) => void;
      const disabledCtrl = createContentController({
        doc: document,
        win: window,
        url: ytShortsUrl,
        isTopFrame: true,
        loadSettingsFn: () => new Promise((r) => { resolveLater = r; }),
        warmCacheTransport: harness.makeTransport(ytShortsUrl),
        disableObservers: true,
        disableOrderGuard: true,
      });
      const nextStart = disabledCtrl.start();
      await new Promise((r) => setTimeout(r, 10));
      expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
      resolveLater(ytDisabledSettings);
      await nextStart;
      disabledCtrl.destroy();
    } finally {
      harness.cleanup();
    }
  });

  it('normalizes disabled curated navigations to a single :default warm-cache key with 0 duplicate LRU entries', async () => {
    const base: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      customScrollbars: false,
      customSelection: false,
    };
    const harness = createBackgroundWarmCacheHarness(base);
    try {
      const disabledSettings = await harness.updateSettings({
        siteRules: {
          'youtube.com': createDefaultSiteRule('youtube.com', { enabled: false }),
          'github.com': createDefaultSiteRule('github.com', { enabled: false }),
        },
      });
      const ytSessionKeys = () =>
        Array.from(harness.sessionStore.keys()).filter((k) =>
          k.startsWith(`${WARM_CACHE_PREFIX}https://www.youtube.com:`),
        );
      const ghSessionKeys = () =>
        Array.from(harness.sessionStore.keys()).filter((k) =>
          k.startsWith(`${WARM_CACHE_PREFIX}https://github.com:`),
        );
      const resetDoc = () => {
        document.documentElement.innerHTML = '<head></head><body></body>';
        for (const attr of Array.from(document.documentElement.attributes)) {
          document.documentElement.removeAttribute(attr.name);
        }
      };

      // Disabled YouTube /shorts/abc writes ONLY ':default' (never ':shorts')
      resetDoc();
      const ytShortsCtrl = createContentController({
        doc: document,
        win: window,
        url: 'https://www.youtube.com/shorts/abc',
        isTopFrame: true,
        loadSettingsFn: async () => disabledSettings,
        warmCacheTransport: harness.makeTransport('https://www.youtube.com/shorts/abc'),
        disableObservers: true,
        disableOrderGuard: true,
      });
      await ytShortsCtrl.start();
      await new Promise((r) => setTimeout(r, 15));
      await harness.flushQueue();
      expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
      expect(ytSessionKeys()).toEqual([`${WARM_CACHE_PREFIX}https://www.youtube.com:default`]);
      ytShortsCtrl.destroy();

      // Navigating to / and /shorts/xyz hits ':default' with 0 duplicate writes
      for (const nextYtUrl of ['https://www.youtube.com/', 'https://www.youtube.com/shorts/xyz']) {
        resetDoc();
        const writesBefore = harness.counts.writes;
        const navCtrl = createContentController({
          doc: document,
          win: window,
          url: nextYtUrl,
          isTopFrame: true,
          loadSettingsFn: async () => {
            await new Promise((r) => setTimeout(r, 5));
            return disabledSettings;
          },
          warmCacheTransport: harness.makeTransport(nextYtUrl),
          disableObservers: true,
          disableOrderGuard: true,
        });
        await navCtrl.start();
        await new Promise((r) => setTimeout(r, 15));
        await harness.flushQueue();
        expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
        expect(harness.counts.writes).toBe(writesBefore);
        expect(ytSessionKeys()).toEqual([`${WARM_CACHE_PREFIX}https://www.youtube.com:default`]);
        navCtrl.destroy();
      }

      // Disabled GitHub repo URL writes ONLY ':default' and revisiting another path writes 0 duplicates
      resetDoc();
      const ghCtrl1 = createContentController({
        doc: document,
        win: window,
        url: 'https://github.com/catppuccin/userstyles',
        isTopFrame: true,
        loadSettingsFn: async () => disabledSettings,
        warmCacheTransport: harness.makeTransport('https://github.com/catppuccin/userstyles'),
        disableObservers: true,
        disableOrderGuard: true,
      });
      await ghCtrl1.start();
      await new Promise((r) => setTimeout(r, 15));
      await harness.flushQueue();
      expect(ghSessionKeys()).toEqual([`${WARM_CACHE_PREFIX}https://github.com:default`]);
      ghCtrl1.destroy();

      resetDoc();
      const ghWritesBefore = harness.counts.writes;
      const ghCtrl2 = createContentController({
        doc: document,
        win: window,
        url: 'https://github.com/catppuccin/userstyles/pulls',
        isTopFrame: true,
        loadSettingsFn: async () => {
          await new Promise((r) => setTimeout(r, 5));
          return disabledSettings;
        },
        warmCacheTransport: harness.makeTransport('https://github.com/catppuccin/userstyles/pulls'),
        disableObservers: true,
        disableOrderGuard: true,
      });
      await ghCtrl2.start();
      await new Promise((r) => setTimeout(r, 15));
      await harness.flushQueue();
      expect(harness.counts.writes).toBe(ghWritesBefore);
      expect(ghSessionKeys()).toEqual([`${WARM_CACHE_PREFIX}https://github.com:default`]);
      ghCtrl2.destroy();
    } finally {
      harness.cleanup();
    }
  });

  it('never blocks disabled or adaptive cold loads on a stalled warm-cache SW transport', async () => {
    const base: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      customScrollbars: false,
      customSelection: false,
    };
    const stalledTransport: WarmCacheTransport = {
      read: () => new Promise(() => { /* intentionally never resolves */ }),
      write: async () => true,
      clear: async () => {},
    };

    // Disabled site completes start() immediately despite stalled warm-cache transport
    const stalledDisabledCtrl = createContentController({
      doc: document,
      win: window,
      url: 'https://disabled-cold.example/',
      isTopFrame: true,
      loadSettingsFn: async () => ({
        ...base,
        siteRules: {
          'disabled-cold.example': createDefaultSiteRule('disabled-cold.example', {
            enabled: false,
          }),
        },
      }),
      warmCacheTransport: stalledTransport,
      disableObservers: true,
      disableOrderGuard: true,
    });
    const disabledResult = await Promise.race([
      stalledDisabledCtrl.start().then(() => 'completed'),
      new Promise<string>((r) => setTimeout(() => r('timed-out'), 80)),
    ]);
    expect(disabledResult).toBe('completed');
    expect(document.documentElement.getAttribute(ROOT_ATTR_DISABLED)).toBe('1');
    stalledDisabledCtrl.destroy();

    // Adaptive-only site completes start() immediately despite stalled warm-cache transport
    document.documentElement.innerHTML = '<head></head><body></body>';
    for (const attr of Array.from(document.documentElement.attributes)) {
      document.documentElement.removeAttribute(attr.name);
    }
    const stalledAdaptiveCtrl = createContentController({
      doc: document,
      win: window,
      url: 'https://adaptive-cold.example/',
      isTopFrame: true,
      loadSettingsFn: async () => base,
      adaptiveRuntime: createAdaptiveRuntime(),
      warmCacheTransport: stalledTransport,
      disableObservers: true,
      disableOrderGuard: true,
    });
    const adaptiveResult = await Promise.race([
      stalledAdaptiveCtrl.start().then(() => 'completed'),
      new Promise<string>((r) => setTimeout(() => r('timed-out'), 80)),
    ]);
    expect(adaptiveResult).toBe('completed');
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBeTruthy();
    stalledAdaptiveCtrl.destroy();
  });

  it('makes 0 GET_WARM_CACHE/SET_WARM_CACHE calls and never evicts curated LRU slots when globalEnabled=false or adaptiveFallback=false on unadapted hosts', async () => {
    const base = createDefaultSettings();
    const harness = createBackgroundWarmCacheHarness(base);
    try {
      const transport = harness.makeTransport();
      const now = Date.now();

      // Seed 12 curated LRU slots to full capacity
      for (let i = 0; i < WARM_CACHE_MAX_ENTRIES; i++) {
        await writeFastThemeCache(
          `https://curated-${i}.example/`,
          {
            v: 2,
            hostname: `curated-${i}.example`,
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
            css: `.curated-${i}{}`,
            savedAt: now + i,
          },
          transport,
        );
      }
      const seededIndex = [...((harness.sessionStore.get(WARM_CACHE_INDEX_KEY) as string[]) ?? [])];
      expect(seededIndex).toHaveLength(WARM_CACHE_MAX_ENTRIES);

      const readsBefore = harness.counts.reads;
      const writesBefore = harness.counts.writes;

      // 1. Visit unadapted hosts while adaptiveFallback=false -> 0 GET_WARM_CACHE, 0 SET_WARM_CACHE, 0 LRU evictions!
      const noAdaptiveSettings: ExtensionSettings = {
        ...base,
        globalEnabled: true,
        adaptiveFallback: false,
      };
      for (let i = 0; i < 4; i++) {
        const url = `https://unadapted-${i}.example/`;
        const ctrl = createContentController({
          doc: document,
          win: window,
          url,
          isTopFrame: true,
          loadSettingsFn: async () => noAdaptiveSettings,
          warmCacheTransport: harness.makeTransport(url),
          disableObservers: true,
          disableOrderGuard: true,
        });
        await ctrl.start();
        await ctrl.flushFastCacheWrite();
        ctrl.destroy();
      }

      // 2. Visit unadapted hosts while globalEnabled=false -> 0 GET_WARM_CACHE, 0 SET_WARM_CACHE, 0 LRU evictions!
      const globalOffSettings: ExtensionSettings = {
        ...base,
        globalEnabled: false,
        adaptiveFallback: true,
      };
      for (let i = 0; i < 3; i++) {
        const url = `https://global-off-${i}.example/`;
        const ctrl = createContentController({
          doc: document,
          win: window,
          url,
          isTopFrame: true,
          loadSettingsFn: async () => globalOffSettings,
          warmCacheTransport: harness.makeTransport(url),
          disableObservers: true,
          disableOrderGuard: true,
        });
        await ctrl.start();
        await ctrl.flushFastCacheWrite();
        ctrl.destroy();
      }
      await harness.flushQueue();

      expect(harness.counts.reads).toBe(readsBefore);
      expect(harness.counts.writes).toBe(writesBefore);
      expect(harness.sessionStore.get(WARM_CACHE_INDEX_KEY)).toEqual(seededIndex);
    } finally {
      harness.cleanup();
    }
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

    // Do NOT await start() since fetchStyleCssFn intentionally hangs; flush start() microtasks
    void hangingCtrl.start();
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
    }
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
    const base: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      customScrollbars: false,
      customSelection: false,
    };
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

  it('invalidates fast-cache on extVersion & 4-bit adaptiveFlags changes, ignores hostile host storage, avoids beforeunload, and re-syncs on bfcache pageshow', async () => {
    const harness = createBackgroundWarmCacheHarness({
      ...createDefaultSettings(),
      adaptiveFallback: true,
    });
    try {
      const transport = harness.makeTransport();

      // 1. extVersion mismatch invalidates cached entry immediately
      const baseSettings: ExtensionSettings = {
        ...createDefaultSettings(),
        adaptiveFallback: true,
      };
      const cfg = resolveEffectiveConfig(baseSettings, 'example.com', true);
      const adaptiveFlags = computeAdaptiveCacheFlags(cfg, 'adaptive');
      expect(adaptiveFlags).toBe(0b1111); // all 4 flags enabled by default
      expect(computeAdaptiveCacheFlags(cfg, 'curated')).toBe(0b0011); // scrollbars + selection apply to curated too

      await writeFastThemeCache(
        'https://example.com/',
        {
          v: 2,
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
        },
        transport,
      );
      expect(
        await readFastThemeCache('https://example.com/', {
          hostname: 'example.com',
          expectedExtVersion: '1.0.0',
          transport,
        }),
      ).not.toBeNull();
      expect(
        await readFastThemeCache('https://example.com/', {
          hostname: 'example.com',
          expectedExtVersion: '1.2.0',
          transport,
        }),
      ).toBeNull();

      // Toggling any of the 4 visual flags alters computeAdaptiveCacheFlags
      const toggledCfg = resolveEffectiveConfig(
        { ...baseSettings, customScrollbars: false },
        'example.com',
        true,
      );
      expect(computeAdaptiveCacheFlags(toggledCfg, 'adaptive')).not.toBe(adaptiveFlags);
      expect(computeAdaptiveCacheFlags(toggledCfg, 'curated')).toBe(0b0010);

      // 2. Hostile throwing host localStorage / sessionStorage NEVER affects fast-cache (0 host storage access!)
      const origLocalDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');
      const origSessionDesc = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new DOMException('Host localStorage blocked', 'SecurityError');
        },
      });
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        get() {
          throw new DOMException('Host sessionStorage blocked', 'SecurityError');
        },
      });
      try {
        const wrote = await writeFastThemeCache(
          'https://sandbox.example/',
          {
            v: 2,
            hostname: 'sandbox.example',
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
            css: 'html{background:#1e1e2e}',
            savedAt: Date.now(),
          },
          transport,
        );
        expect(wrote).toBe(true);
        const hit = await readFastThemeCache('https://sandbox.example/', {
          hostname: 'sandbox.example',
          transport,
        });
        expect(hit?.css).toBe('html{background:#1e1e2e}');
      } finally {
        if (origLocalDesc) Object.defineProperty(window, 'localStorage', origLocalDesc);
        if (origSessionDesc) Object.defineProperty(window, 'sessionStorage', origSessionDesc);
      }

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
        adaptiveRuntime: createAdaptiveRuntime(),
        warmCacheTransport: harness.makeTransport('https://example.com/'),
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
    } finally {
      harness.cleanup();
    }
  });

  it('uses atomic updateContentScripts() when script ID is already registered and preserves enabled child subdomains in excludeMatches', async () => {
    // 1. Disabled parent (example.com) + enabled child (docs.example.com) MUST NOT emit wildcard *://*.example.com/*
    const subSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'example.com': createDefaultSiteRule('example.com', { enabled: false }),
        'docs.example.com': createDefaultSiteRule('docs.example.com', { enabled: true }),
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
        'enterprise.github.com': createDefaultSiteRule('enterprise.github.com', { enabled: true }),
      },
    };
    const prepaintExcludes = computePrepaintExcludeMatches(subSettings);
    expect(prepaintExcludes).toContain('*://example.com/*');
    expect(prepaintExcludes).not.toContain('*://*.example.com/*');
    expect(prepaintExcludes).toContain('*://github.com/*');
    expect(prepaintExcludes).not.toContain('*://*.github.com/*');

    const iconExcludes = computeFileIconsExcludeMatches(subSettings);
    expect(iconExcludes).toContain('*://github.com/*');
    expect(iconExcludes).not.toContain('*://*.github.com/*');

    // 2. Atomic scripting.updateContentScripts() avoids unregister->register gap when ID is already registered
    const registered = new Map<string, Record<string, unknown>>([
      [PREPAINT_SCRIPT_ID, { id: PREPAINT_SCRIPT_ID, matches: ['http://*/*', 'https://*/*'], css: ['prepaint/mocha.css'] }],
      [FILE_ICONS_SCRIPT_ID, { id: FILE_ICONS_SCRIPT_ID, matches: ['*://github.com/*'], js: ['file-icons.js'] }],
    ]);
    const updateSpy = vi.fn(async (scripts: Array<Record<string, unknown>>) => {
      for (const s of scripts) registered.set(String(s.id), s);
    });
    const registerSpy = vi.fn(async () => {});
    const unregisterSpy = vi.fn(async () => {});
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'atomic-update-test' },
      scripting: {
        getRegisteredContentScripts: async (filter?: { ids?: string[] }) => {
          const ids = filter?.ids ?? Array.from(registered.keys());
          return ids.map((id) => registered.get(id)).filter(Boolean);
        },
        updateContentScripts: updateSpy,
        registerContentScripts: registerSpy,
        unregisterContentScripts: unregisterSpy,
      },
    };

    try {
      await syncPrepaintContentScript(subSettings);
      await syncFileIconsContentScript(subSettings);
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(registerSpy).not.toHaveBeenCalled();
      expect(unregisterSpy).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as Record<string, unknown>).chrome;
    }
  });

  it('hooks window.navigation navigatesuccess + hashchange SPA events cleanly and round-trips WarmCacheTransport', async () => {
    // 1. WarmCacheTransport hit/miss round-trip
    const backing = new Map<string, FastThemeCacheEntry>();
    const transport: WarmCacheTransport = {
      async read({ urlBucket }) {
        return backing.get(urlBucket) ?? null;
      },
      async write({ urlBucket, entry }) {
        backing.set(urlBucket, entry);
        return true;
      },
    };

    const miss = await readFastThemeCache('https://transport.example/', {
      hostname: 'transport.example',
      transport,
    });
    expect(miss).toBeNull();

    const stored = await writeFastThemeCache(
      'https://transport.example/',
      {
        v: 2,
        extVersion: '1.2.0',
        hostname: 'transport.example',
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
        css: '.warm-transport-hit{}',
        savedAt: Date.now(),
      },
      transport,
    );
    expect(stored).toBe(true);
    const hit = await readFastThemeCache('https://transport.example/', {
      hostname: 'transport.example',
      expectedExtVersion: '1.2.0',
      transport,
    });
    expect(hit?.css).toBe('.warm-transport-hit{}');

    // 2. Navigation API `navigatesuccess` + `hashchange` SPA hooks attach, recover, and detach cleanly
    const navListeners = new Set<EventListener>();
    const fakeNavigation = {
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (type === 'navigatesuccess') navListeners.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        if (type === 'navigatesuccess') navListeners.delete(fn);
      }),
    };
    const origNavDesc = Object.getOwnPropertyDescriptor(window, 'navigation');
    Object.defineProperty(window, 'navigation', {
      configurable: true,
      value: fakeNavigation,
    });

    try {
      const base: ExtensionSettings = {
        ...createDefaultSettings(),
        customScrollbars: false,
        customSelection: false,
      };
      const ctrl = createContentController({
        doc: document,
        win: window,
        url: 'https://github.com/catppuccin/userstyle',
        isTopFrame: true,
        loadSettingsFn: async () => base,
        fetchStyleCssFn: async () => ({
          ok: true,
          css: '.spa-nav-css{}',
          renderMs: 0.1,
          bytes: 14,
        }),
        disableFastCache: true,
        disableOrderGuard: true,
      });
      await ctrl.start();
      await ctrl.flushPendingApply();
      expect(fakeNavigation.addEventListener).toHaveBeenCalledWith(
        'navigatesuccess',
        expect.any(Function),
      );

      // Strip style & fire `navigatesuccess` -> synchronously recovers
      document.getElementById(STYLE_ELEMENT_ID)?.remove();
      for (const fn of navListeners) fn(new Event('navigatesuccess'));
      expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('.spa-nav-css{}');

      // Strip style & fire `hashchange` -> synchronously recovers
      document.getElementById(STYLE_ELEMENT_ID)?.remove();
      window.dispatchEvent(new Event('hashchange'));
      expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('.spa-nav-css{}');

      // Destroy detaches `navigatesuccess` listener cleanly
      ctrl.destroy();
      expect(fakeNavigation.removeEventListener).toHaveBeenCalledWith(
        'navigatesuccess',
        expect.any(Function),
      );
      expect(navListeners.size).toBe(0);
    } finally {
      if (origNavDesc) {
        Object.defineProperty(window, 'navigation', origNavDesc);
      } else {
        delete (window as unknown as Record<string, unknown>).navigation;
      }
    }
  });

  it('enforces curated-only warm-cache write policy: 0 writes on non-curated adaptive/disabled pages, writes on curated-in-adaptive and curated-disabled hosts', async () => {
    const writes: Array<{ hostname: string; engine: string; enabled: boolean }> = [];
    const spyTransport: WarmCacheTransport = {
      read: async () => null,
      write: async (params) => {
        writes.push({
          hostname: params.entry.hostname,
          engine: params.entry.engine,
          enabled: params.entry.enabled,
        });
        return true;
      },
      clear: async () => {},
    };

    const runCase = async (url: string, settings: ExtensionSettings): Promise<void> => {
      document.head.innerHTML = '';
      document.body.innerHTML = '<div style="background:#fff;color:#111">Hello</div>';
      for (const attr of Array.from(document.documentElement.attributes)) {
        document.documentElement.removeAttribute(attr.name);
      }
      mountAdaptiveRuntime(window);
      const ctrl = createContentController({
        doc: document,
        win: window,
        url,
        isTopFrame: true,
        loadSettingsFn: async () => settings,
        fetchStyleCssFn: async () => ({
          ok: true,
          css: '.curated{}',
          renderMs: 0.1,
          bytes: 10,
        }),
        warmCacheTransport: spyTransport,
        disableOrderGuard: true,
      });
      await ctrl.start();
      await ctrl.flushPendingApply();
      await new Promise((r) => setTimeout(r, 15));
      ctrl.destroy();
    };

    // 1. Non-curated site in adaptive mode -> 0 warm-cache writes
    await runCase('https://blog.noncurated.example/post-1', createDefaultSettings());
    expect(writes).toEqual([]);

    // 2. Non-curated site disabled -> 0 warm-cache writes
    await runCase('https://blog.noncurated.example/post-2', {
      ...createDefaultSettings(),
      siteRules: {
        'blog.noncurated.example': createDefaultSiteRule('blog.noncurated.example', {
          enabled: false,
          mode: 'off',
        }),
      },
    });
    expect(writes).toEqual([]);

    // 3. Curated host overridden to adaptive mode -> writes warm cache entry cleanly
    await runCase('https://github.com/catppuccin/userstyle', {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', {
          enabled: true,
          mode: 'adaptive',
        }),
      },
    });
    expect(writes).toEqual([
      { hostname: 'github.com', engine: 'adaptive', enabled: true },
    ]);

    // 4. Curated host explicitly disabled -> writes disabled warm marker cleanly
    writes.length = 0;
    await runCase('https://github.com/catppuccin/userstyle', {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', {
          enabled: false,
          mode: 'off',
        }),
      },
    });
    expect(writes).toEqual([
      { hostname: 'github.com', engine: 'off', enabled: false },
    ]);
  });

  it('respects parent-domain mode=adaptive inheritance, exact-host regexp scoping, and stricter child overrides in computeAdaptiveExcludeMatches()', () => {
    // Baseline sanity: exact-host regexp adapters (github.com, crowdin.com, status.cafe, mail.proton.me)
    // MUST NOT emit spurious *://*.<host>/* wildcards, while exact hosts & domain: subdomains ARE excluded!
    const allWebsitesDefaults: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
    };
    const baseline = computeAdaptiveExcludeMatches(allWebsitesDefaults, ADAPTER_METADATA);
    expect(baseline).toContain('*://github.com/*');
    expect(baseline).toContain('*://gist.github.com/*');
    expect(baseline).toContain('*://docs.github.com/*');
    expect(baseline).toContain('*://mail.google.com/*');
    expect(baseline).toContain('*://drive.google.com/*');
    expect(baseline).not.toContain('*://*.github.com/*');
    expect(baseline).not.toContain('*://*.crowdin.com/*');
    expect(baseline).not.toContain('*://*.status.cafe/*');
    expect(baseline).not.toContain('*://*.mail.proton.me/*');
    expect(baseline).not.toContain('*://*.notebooks.githubusercontent.com/*');

    // Same exact-host regexp discipline holds for curated-only computePrepaintMatchPatterns()
    const curatedPrepaint = computePrepaintMatchPatterns(
      { ...createDefaultSettings(), adaptiveFallback: false },
      ADAPTER_METADATA,
    );
    expect(curatedPrepaint).toContain('*://github.com/*');
    expect(curatedPrepaint).toContain('*://gist.github.com/*');
    expect(curatedPrepaint).toContain('*://docs.github.com/*');
    expect(curatedPrepaint).not.toContain('*://*.github.com/*');
    expect(curatedPrepaint).not.toContain('*://*.crowdin.com/*');
    expect(curatedPrepaint).not.toContain('*://*.status.cafe/*');
    expect(curatedPrepaint).not.toContain('*://*.mail.proton.me/*');

    // 1. github.com -> mode='adaptive': neither github.com, *.github.com, gist.github.com, nor docs.github.com excluded!
    const ghAdaptive = computeAdaptiveExcludeMatches(
      {
        ...allWebsitesDefaults,
        siteRules: {
          'github.com': createDefaultSiteRule('github.com', { enabled: true, mode: 'adaptive' }),
        },
      },
      ADAPTER_METADATA,
    );
    expect(ghAdaptive).not.toContain('*://github.com/*');
    expect(ghAdaptive).not.toContain('*://*.github.com/*');
    expect(ghAdaptive).not.toContain('*://gist.github.com/*');
    expect(ghAdaptive).not.toContain('*://docs.github.com/*');

    // 2. google.com -> mode='adaptive': mail.google.com & drive.google.com inherit adaptive (not excluded)
    const googleAdaptive = computeAdaptiveExcludeMatches(
      {
        ...allWebsitesDefaults,
        siteRules: {
          'google.com': createDefaultSiteRule('google.com', { enabled: true, mode: 'adaptive' }),
        },
      },
      ADAPTER_METADATA,
    );
    expect(googleAdaptive).not.toContain('*://google.com/*');
    expect(googleAdaptive).not.toContain('*://www.google.com/*');
    expect(googleAdaptive).not.toContain('*://mail.google.com/*');
    expect(googleAdaptive).not.toContain('*://drive.google.com/*');

    // 3. Mixed parent+child (google.com='adaptive' + mail.google.com='curated'):
    //    mail.google.com IS still excluded while drive.google.com remains included for document_start adaptive.js!
    const mixedGoogle = computeAdaptiveExcludeMatches(
      {
        ...allWebsitesDefaults,
        siteRules: {
          'google.com': createDefaultSiteRule('google.com', { enabled: true, mode: 'adaptive' }),
          'mail.google.com': createDefaultSiteRule('mail.google.com', {
            enabled: true,
            mode: 'curated',
          }),
        },
      },
      ADAPTER_METADATA,
    );
    expect(mixedGoogle).toContain('*://mail.google.com/*');
    expect(mixedGoogle).not.toContain('*://drive.google.com/*');
    expect(mixedGoogle).not.toContain('*://www.google.com/*');
  });

  it('preserves exact-host and MV3 path-prefix scoping for url-prefix/url adapters in BOTH computePrepaintMatchPatterns() and computeAdaptiveExcludeMatches()', () => {
    const prepaintMatches = computePrepaintMatchPatterns(
      { ...createDefaultSettings(), adaptiveFallback: false },
      ADAPTER_METADATA,
    );
    const adaptiveExcludes = computeAdaptiveExcludeMatches(
      { ...createDefaultSettings(), adaptiveFallback: true },
      ADAPTER_METADATA,
    );

    for (const [label, patterns] of [
      ['computePrepaintMatchPatterns', prepaintMatches],
      ['computeAdaptiveExcludeMatches', adaptiveExcludes],
    ] as const) {
      // Path-scoped url-prefix adapters emit exact path-prefix patterns — NOT whole-domain or *.subdomain wildcards!
      expect(patterns, `${label} includes nixos-manual path prefix`).toContain(
        '*://nixos.org/manual/*',
      );
      expect(patterns, `${label} must NOT widen nixos-manual to whole nixos.org`).not.toContain(
        '*://nixos.org/*',
      );
      expect(patterns, `${label} must NOT widen nixos-manual to *.nixos.org`).not.toContain(
        '*://*.nixos.org/*',
      );

      expect(patterns, `${label} includes snapchat-web path prefix`).toContain(
        '*://www.snapchat.com/web*',
      );
      expect(patterns, `${label} must NOT widen snapchat-web to whole www.snapchat.com`).not.toContain(
        '*://www.snapchat.com/*',
      );
      expect(patterns, `${label} must NOT widen snapchat-web to *.www.snapchat.com`).not.toContain(
        '*://*.www.snapchat.com/*',
      );

      expect(patterns, `${label} includes mdbook path prefix`).toContain(
        '*://lukaswirth.dev/tlborm/*',
      );
      expect(patterns, `${label} must NOT widen mdbook to whole lukaswirth.dev`).not.toContain(
        '*://lukaswirth.dev/*',
      );

      // Exact-host url-prefix adapters (`web.dev`, `poe.com`) stay exact-host without unrelated *.subdomain wildcards
      expect(patterns, `${label} includes exact web.dev`).toContain('*://web.dev/*');
      expect(patterns, `${label} must NOT emit *.web.dev wildcard`).not.toContain(
        '*://*.web.dev/*',
      );
      expect(patterns, `${label} includes exact poe.com`).toContain('*://poe.com/*');
      expect(patterns, `${label} must NOT emit *.poe.com wildcard`).not.toContain(
        '*://*.poe.com/*',
      );
    }
  });

  it('does not exclude localhost/127.0.0.1/0.0.0.0 from ctp-adaptive due to port-scoped adapters while retaining prepaint and explicit disable rules', () => {
    const defaultSettings = createDefaultSettings();
    const adaptiveExcludes = computeAdaptiveExcludeMatches(
      { ...defaultSettings, adaptiveFallback: true },
      ADAPTER_METADATA,
    );

    // Port-scoped adapters (syncthing :8384, invokeai :9090) MUST NOT exclude all ports of loopback hosts
    expect(adaptiveExcludes).not.toContain('*://localhost/*');
    expect(adaptiveExcludes).not.toContain('*://127.0.0.1/*');
    expect(adaptiveExcludes).not.toContain('*://0.0.0.0/*');
    // Unconstrained curated sites are still excluded normally
    expect(adaptiveExcludes).toContain('*://github.com/*');

    // When adaptiveFallback is disabled, computePrepaintMatchPatterns() still covers port-scoped hosts
    const curatedOnlyPrepaint = computePrepaintMatchPatterns(
      { ...defaultSettings, adaptiveFallback: false },
      ADAPTER_METADATA,
    );
    expect(curatedOnlyPrepaint).toContain('*://localhost/*');
    expect(curatedOnlyPrepaint).toContain('*://127.0.0.1/*');
    expect(curatedOnlyPrepaint).toContain('*://0.0.0.0/*');

    // Explicit disabled localhost rule STILL excludes *://localhost/* from ctp-adaptive
    const disabledLocalhostExcludes = computeAdaptiveExcludeMatches(
      {
        ...defaultSettings,
        siteRules: {
          localhost: createDefaultSiteRule('localhost', { enabled: false, mode: 'off' }),
        },
      },
      ADAPTER_METADATA,
    );
    expect(disabledLocalhostExcludes).toContain('*://localhost/*');
  });

  it('does not over-register ctp-prepaint for mode: auto/curated siteRules when adaptiveFallback is false', () => {
    const patterns = computePrepaintMatchPatterns(
      {
        ...createDefaultSettings(),
        adaptiveFallback: false,
        disabledAdapters: ['youtube'],
        siteRules: {
          'example.com': createDefaultSiteRule('example.com', { enabled: true, mode: 'auto' }),
          'unadapted.example': createDefaultSiteRule('unadapted.example', {
            enabled: true,
            mode: 'curated',
          }),
          'google.com': createDefaultSiteRule('google.com', { enabled: true, mode: 'auto' }),
          'youtube.com': createDefaultSiteRule('youtube.com', { enabled: true, mode: 'auto' }),
          'blog.example.org': createDefaultSiteRule('blog.example.org', {
            enabled: true,
            mode: 'adaptive',
          }),
        },
      },
      ADAPTER_METADATA,
    );

    // Unadapted auto/curated rules, disabled curated adapters, and blanket google.com wildcards MUST be excluded
    expect(patterns).not.toContain('*://example.com/*');
    expect(patterns).not.toContain('*://*.example.com/*');
    expect(patterns).not.toContain('*://unadapted.example/*');
    expect(patterns).not.toContain('*://*.unadapted.example/*');
    expect(patterns).not.toContain('*://youtube.com/*');
    expect(patterns).not.toContain('*://*.youtube.com/*');
    expect(patterns).not.toContain('*://*.google.com/*');

    // Scoped enabled Google adapters and explicit mode: 'adaptive' siteRules MUST still be included
    expect(patterns).toContain('*://www.google.com/*');
    expect(patterns).toContain('*://mail.google.com/*');
    expect(patterns).toContain('*://blog.example.org/*');
    expect(patterns).toContain('*://*.blog.example.org/*');

    // disabling primary `twitch` with `seventv-twitch` (overlayOnly) still enabled emits 0 twitch.tv patterns!
    const disabledTwitchPatterns = computePrepaintMatchPatterns(
      {
        ...createDefaultSettings(),
        adaptiveFallback: false,
        disabledAdapters: ['twitch'],
      },
      ADAPTER_METADATA,
    );
    expect(disabledTwitchPatterns.filter((p) => p.includes('twitch.tv'))).toEqual([]);
  });

  it('guards non-HTML HTTP(S) XML/RSS/Atom/SVG/media/PDF documents in isHtmlThemeableDocument() & isThemeableBrowserDocument() while preserving HTML/XHTML/plain/JSON', () => {
    const httpsLoc = { protocol: 'https:', href: 'https://github.com/org/repo/commits/main.atom' } as Location;
    const makeFakeDoc = (contentType: string, namespaceURI: string | null): Document =>
      ({
        contentType,
        documentElement: namespaceURI === null ? null : { namespaceURI },
      }) as unknown as Document;

    // Non-HTML documents MUST return false (never mutated or triggering CSP fallback!)
    const nonHtmlCases: ReadonlyArray<readonly [string, Document]> = [
      ['image/svg+xml', makeFakeDoc('image/svg+xml', 'http://www.w3.org/2000/svg')],
      ['SVG namespace with empty contentType', makeFakeDoc('', 'http://www.w3.org/2000/svg')],
      ['application/atom+xml', makeFakeDoc('application/atom+xml', 'http://www.w3.org/2005/Atom')],
      ['application/rss+xml', makeFakeDoc('application/rss+xml', null)],
      ['application/xml', makeFakeDoc('application/xml', null)],
      ['text/xml', makeFakeDoc('text/xml', null)],
      ['custom +xml', makeFakeDoc('application/mathml+xml', null)],
      ['application/pdf', makeFakeDoc('application/pdf', 'http://www.w3.org/1999/xhtml')],
      ['image/png viewer', makeFakeDoc('image/png', 'http://www.w3.org/1999/xhtml')],
      ['video/mp4 viewer', makeFakeDoc('video/mp4', 'http://www.w3.org/1999/xhtml')],
      ['audio/mpeg viewer', makeFakeDoc('audio/mpeg', 'http://www.w3.org/1999/xhtml')],
    ];
    for (const [label, fakeDoc] of nonHtmlCases) {
      expect(isHtmlThemeableDocument(fakeDoc), `isHtmlThemeableDocument(${label})`).toBe(false);
      expect(
        isThemeableBrowserDocument(fakeDoc, httpsLoc),
        `isThemeableBrowserDocument(${label})`,
      ).toBe(false);
    }

    // Standard HTML, XHTML, plain text, and HTML-wrapped JSON documents MUST remain themeable
    const htmlCases: ReadonlyArray<readonly [string, Document]> = [
      ['text/html', makeFakeDoc('text/html', 'http://www.w3.org/1999/xhtml')],
      ['application/xhtml+xml', makeFakeDoc('application/xhtml+xml', 'http://www.w3.org/1999/xhtml')],
      ['text/plain', makeFakeDoc('text/plain', 'http://www.w3.org/1999/xhtml')],
      ['application/json (browser HTML wrapper)', makeFakeDoc('application/json', 'http://www.w3.org/1999/xhtml')],
      ['default happy-dom document', document],
    ];
    for (const [label, fakeDoc] of htmlCases) {
      expect(isHtmlThemeableDocument(fakeDoc), `isHtmlThemeableDocument(${label})`).toBe(true);
      expect(
        isThemeableBrowserDocument(fakeDoc, httpsLoc),
        `isThemeableBrowserDocument(${label})`,
      ).toBe(true);
    }
  });

  it('defers WarmCacheWriter.lastWrittenKey until SET_WARM_CACHE confirms stored:true, retrying on stored:false/rejections for active & disabled writes and blocking cancelled stale writes', async () => {
    const deferredWrites: Array<{
      resolve: (stored: boolean) => void;
      reject: (err: Error) => void;
    }> = [];
    const transport: WarmCacheTransport = {
      read: async () => null,
      write: () =>
        new Promise<boolean>((resolve, reject) => {
          deferredWrites.push({ resolve, reject });
        }),
      clear: async () => {},
    };

    const writer = new WarmCacheWriter({
      doc: document,
      win: window,
      getTarget: () => transport,
      disabled: false,
    });

    const url = 'https://retry-warm.example/page';
    const config = resolveEffectiveConfig(createDefaultSettings(), 'retry-warm.example', true);
    const activeParams = {
      url,
      hostname: 'retry-warm.example',
      enabled: true,
      config,
      engine: 'adaptive' as const,
      styleIds: [] as readonly string[],
      urlBucket: 'default',
      customCssHash: '',
      css: 'html{background:#1e1e2e}',
    };
    const disabledParams = {
      ...activeParams,
      enabled: false,
      engine: 'off' as const,
      css: '',
    };

    try {
      // 1. Active CSS write: dedupes while in flight, retries after stored:false and after rejection,
      //    then dedupes once stored:true resolves!
      writer.enqueue(activeParams);
      const p1 = writer.flush();
      expect(deferredWrites).toHaveLength(1);

      // Duplicate enqueue while in flight is deduped via inFlightKey
      writer.enqueue(activeParams);
      expect(deferredWrites).toHaveLength(1);

      deferredWrites[0]!.resolve(false);
      expect(await p1).toBe(false);

      // stored:false MUST NOT commit lastWrittenKey -> subsequent enqueue retries cleanly
      writer.enqueue(activeParams);
      const p2 = writer.flush();
      expect(deferredWrites).toHaveLength(2);

      deferredWrites[1]!.reject(new Error('Simulated SW wakeup failure'));
      expect(await p2).toBe(false);

      // Rejection MUST NOT commit lastWrittenKey -> subsequent enqueue retries cleanly
      writer.enqueue(activeParams);
      const p3 = writer.flush();
      expect(deferredWrites).toHaveLength(3);

      deferredWrites[2]!.resolve(true);
      expect(await p3).toBe(true);

      // Now committed -> identical enqueue is cleanly deduplicated
      writer.enqueue(activeParams);
      expect(await writer.flush()).toBe(false);
      expect(deferredWrites).toHaveLength(3);

      // 2. Disabled/empty immediate write: dedupes while in flight, retries after stored:false,
      //    then dedupes once stored:true resolves!
      writer.enqueue(disabledParams);
      expect(deferredWrites).toHaveLength(4);
      writer.enqueue(disabledParams);
      expect(deferredWrites).toHaveLength(4);

      deferredWrites[3]!.resolve(false);
      await writer.flush();

      writer.enqueue(disabledParams);
      expect(deferredWrites).toHaveLength(5);
      deferredWrites[4]!.resolve(true);
      await writer.flush();

      writer.enqueue(disabledParams);
      expect(deferredWrites).toHaveLength(5);

      // 3. Stale write cancelled mid-flight MUST NOT commit lastWrittenKey even if it resolves stored:true!
      writer.cancel();
      writer.enqueue(activeParams);
      const staleP = writer.flush();
      expect(deferredWrites).toHaveLength(6);

      writer.cancel();
      deferredWrites[5]!.resolve(true);
      expect(await staleP).toBe(true);

      // Because cancel() bumped writeSeq, lastWrittenKey stayed empty -> next enqueue dispatches cleanly!
      writer.enqueue(activeParams);
      const freshP = writer.flush();
      expect(deferredWrites).toHaveLength(7);
      deferredWrites[6]!.resolve(true);
      expect(await freshP).toBe(true);
    } finally {
      writer.destroy();
    }
  });
});
