import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  backgroundState,
  clearFallbackCssCache,
  createBackgroundState,
  handleRuntimeMessage,
  initBackground,
  isAuthorizedSender,
} from '../src/background/testing';
import {
  MAX_FALLBACK_CSS_BYTES,
  clearFallbackCssForTab,
  handleInsertCssFallback,
  handleRemoveCssFallback,
} from '../src/background/csp-fallback';
import { handleRuntimeMessageInState } from '../src/background/message-router';

import { resetStyleCaches } from '../src/background/state';
import { handleGetStyleCss } from '../src/background/style-cache';
import {
  WARM_CACHE_MAX_CSS_BYTES,
  WARM_CACHE_PREFIX,
  handleGetWarmCache,
  handleSetWarmCache,
} from '../src/background/warm-cache';

import {
  WARM_CACHE_INDEX_KEY,
  WARM_CACHE_MAX_CSS_BYTES as SHARED_WARM_CACHE_MAX_CSS_BYTES,
  exceedsUtf8ByteLimit,
} from '../src/shared/warm-cache-utils';

import { isContentIncomingMessage } from '../src/shared/messaging-content';
import {
  runtimeApi,
  type BrowserMessageSender,
  type BrowserTab,
  type ScriptingCssInjection,
} from '../src/shared/browser-api';
import { STORAGE_KEY, createDefaultSettings } from '../src/shared/defaults';

import { resetSettingsCache } from '../src/shared/storage';

import {
  DEFAULT_BACKGROUND_TEST_TABS,
  installMockChromeEnv,
  resetBackgroundTestState,
  type MockChromeEnv,
} from './helpers/background-harness';

describe('background CSP fallback & strict messaging', () => {
  let env: MockChromeEnv;

  beforeEach(() => {
    resetBackgroundTestState();
    env = installMockChromeEnv(DEFAULT_BACKGROUND_TEST_TABS);
  });

  afterEach(() => {
    resetBackgroundTestState();
    env.cleanup();
  });

  it('handles INSERT_CSS_FALLBACK and REMOVE_CSS_FALLBACK including MV3 SW wake previousCss fallback', async () => {
    const sender: BrowserMessageSender = { tab: { id: 1 }, frameId: 0 };

    // Missing sender tab rejected
    const noTabRes = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: 'body{color:red;}' },
      {},
    );
    expect(noTabRes.ok).toBe(false);

    // 1. Initial insert
    const css1 = ':root{--ctp-base:#1e1e2e;}';
    const ins1 = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: css1, origin: 'AUTHOR' },
      sender,
    );
    expect(ins1).toEqual({
      ok: true,
      bytes: new TextEncoder().encode(css1).byteLength,
      workerSessionId: expect.any(String),
    });
    expect(env.insertedCss).toHaveLength(1);
    expect(env.insertedCss[0]).toEqual({
      target: { tabId: 1, frameIds: [0] },
      css: css1,
      origin: 'AUTHOR',
    });
    expect(env.removedCss).toHaveLength(0);

    // 2. Hot-swap while SW is warm: automatically removes css1 before inserting css2
    const css2 = ':root{--ctp-base:#eff1f5;}';
    const ins2 = await handleRuntimeMessage(
      { type: 'INSERT_CSS_FALLBACK', css: css2, origin: 'AUTHOR' },
      sender,
    );
    expect(ins2.ok).toBe(true);
    expect(env.removedCss).toHaveLength(1);
    expect(env.removedCss[0]?.css).toBe(css1);
    expect(env.insertedCss).toHaveLength(2);
    expect(env.insertedCss[1]?.css).toBe(css2);

    // 3. Simulate MV3 service worker sleep/restart by clearing in-memory cache
    clearFallbackCssCache();

    // Update after SW restart passes previousCss so old CSS is STILL cleanly removed
    const css3 = ':root{--ctp-base:#24273a;}';
    const ins3 = await handleRuntimeMessage(
      {
        type: 'INSERT_CSS_FALLBACK',
        css: css3,
        previousCss: css2,
        origin: 'AUTHOR',
      },
      sender,
    );
    expect(ins3.ok).toBe(true);
    expect(env.removedCss).toHaveLength(2);
    expect(env.removedCss[1]?.css).toBe(css2);
    expect(env.insertedCss[2]?.css).toBe(css3);

    // 4. Simulate SW sleep again, then REMOVE_CSS_FALLBACK with previousCss
    clearFallbackCssCache();
    const remWake = await handleRuntimeMessage(
      { type: 'REMOVE_CSS_FALLBACK', previousCss: css3, origin: 'AUTHOR' },
      sender,
    );
    expect(remWake).toEqual({ ok: true, removed: true });
    expect(env.removedCss).toHaveLength(3);
    expect(env.removedCss[2]?.css).toBe(css3);

    // 5. Removing again with neither tracked CSS nor previousCss is a clean no-op
    const remNoop = await handleRuntimeMessage(
      { type: 'REMOVE_CSS_FALLBACK' },
      sender,
    );
    expect(remNoop).toEqual({ ok: true, removed: false });
  });

  it('validates CSP fallback size before removing active CSS, serializes per-frame ops FIFO, and preserves tracking across SPA pushState URL changes', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const ops: string[] = [];
    let releaseFirstInsert!: () => void;
    let firstInsertDeferred = true;
    const updatedListeners: Array<
      (tabId: number, changeInfo: { status?: string; url?: string }, tab: BrowserTab) => void
    > = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: 'csp-r5-ext',
        getURL: (p: string) => `chrome-extension://csp-r5-ext/${p}`,
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: createDefaultSettings() }),
          set: async () => {},
          remove: async () => {},
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      tabs: {
        query: async () => [],
        onActivated: { addListener: () => {} },
        onRemoved: { addListener: () => {} },
        onUpdated: {
          addListener: (
            fn: (
              tabId: number,
              changeInfo: { status?: string; url?: string },
              tab: BrowserTab,
            ) => void,
          ) => {
            updatedListeners.push(fn);
          },
        },
      },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      commands: { onCommand: { addListener: () => {} } },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        updateContentScripts: async () => {},
        unregisterContentScripts: async () => {},
        insertCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`insert:start:${inj.css}`);
          if (firstInsertDeferred && inj.css === '.fifo-1{}') {
            firstInsertDeferred = false;
            await new Promise<void>((resolve) => {
              releaseFirstInsert = resolve;
            });
          }
          ops.push(`insert:end:${inj.css}`);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`remove:${inj.css}`);
        },
      },
    };

    try {
      const bg = createBackgroundState();
      const sender: BrowserMessageSender = {
        id: 'csp-r5-ext',
        tab: { id: 7, url: 'https://csp.example/' },
        frameId: 0,
      };

      // 1. Mount active fallback CSS, then send oversize (> 2 MiB) payload -> rejected WITHOUT removing active CSS!
      const initial = await handleInsertCssFallback(bg, { css: '.active-csp{}' }, sender);
      expect(initial).toEqual({ ok: true, bytes: 13, workerSessionId: bg.workerSessionId });
      ops.length = 0;

      const oversize = await handleInsertCssFallback(
        bg,
        { css: 'x'.repeat(MAX_FALLBACK_CSS_BYTES + 16) },
        sender,
      );
      expect(oversize.ok).toBe(false);
      expect(ops).toEqual([]); // removeCSS MUST NOT be called when oversize payload is rejected!
      expect(bg.fallbackCssByFrame.get('7:0')?.css).toBe('.active-csp{}');

      // 2. Per-frame FIFO serialization & zero-flash insert-before-remove hot-swap order:
      //    each replacement inserts the new CSS FIRST and removes the superseded CSS AFTER!
      ops.length = 0;
      const p1 = handleInsertCssFallback(bg, { css: '.fifo-1{}' }, sender);
      const p2 = handleInsertCssFallback(bg, { css: '.fifo-2{}' }, sender);
      // Let p1 enter slow insertCSS('.fifo-1{}') — active CSS MUST remain applied until insert finishes!
      await vi.waitFor(
        () => {
          expect(ops).toEqual(['insert:start:.fifo-1{}']);
        },
        { timeout: 2000, interval: 5 },
      );
      releaseFirstInsert();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(ops).toEqual([
        'insert:start:.fifo-1{}',
        'insert:end:.fifo-1{}',
        'remove:.active-csp{}',
        'insert:start:.fifo-2{}',
        'insert:end:.fifo-2{}',
        'remove:.fifo-1{}',
      ]);
      expect(bg.fallbackCssByFrame.get('7:0')?.css).toBe('.fifo-2{}');

      // 3. tabs.onUpdated: SPA pushState (changeInfo.url without status === 'loading') keeps fallback tracking intact,
      // while full document navigation (changeInfo.status === 'loading') clears fallback tracking!
      clearFallbackCssCache();
      initBackground();
      backgroundState.fallbackCssByFrame.set('7:0', {
        tabId: 7,
        frameId: 0,
        css: '.spa-kept{}',
        origin: 'AUTHOR',
      });
      const tab7: BrowserTab = { id: 7, url: 'https://csp.example/route-2' };
      for (const fn of updatedListeners) {
        fn(7, { url: 'https://csp.example/route-2' }, tab7);
      }
      expect(backgroundState.fallbackCssByFrame.get('7:0')?.css).toBe('.spa-kept{}');

      for (const fn of updatedListeners) {
        fn(7, { status: 'loading' }, tab7);
      }
      expect(backgroundState.fallbackCssByFrame.has('7:0')).toBe(false);

      // 4. Canonical warm-cache byte cap (450 KiB) & exact multi-byte UTF-8 boundary check
      expect(SHARED_WARM_CACHE_MAX_CSS_BYTES).toBe(450 * 1024);
      expect(WARM_CACHE_MAX_CSS_BYTES).toBe(SHARED_WARM_CACHE_MAX_CSS_BYTES);

      // ASCII fast-path and exact boundary
      expect(exceedsUtf8ByteLimit('a'.repeat(10), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('a'.repeat(30), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('a'.repeat(31), 30)).toBe(true);
      // 3-byte UTF-8 char ('漢'): 10 chars = 30 bytes (fits), 11 chars = 33 bytes (exceeds)
      expect(exceedsUtf8ByteLimit('漢'.repeat(10), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('漢'.repeat(11), 30)).toBe(true);
      // 4-byte UTF-8 surrogate pair ('🎨', UTF-16 length = 2): 7 emojis = 28 bytes (fits), 8 emojis = 32 bytes (exceeds)
      expect(exceedsUtf8ByteLimit('🎨'.repeat(7), 30)).toBe(false);
      expect(exceedsUtf8ByteLimit('🎨'.repeat(8), 30)).toBe(true);
    } finally {
      clearFallbackCssCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('re-inserts CSP fallback CSS for fresh/reloaded documents (previousCss undefined or new documentId), preserves warmCacheMemory on QuotaExceededError, and negatively caches missing style IDs', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    resetSettingsCache();
    const extId = 'r11-bg-ext';
    const insertCalls: string[] = [];
    const removeCalls: string[] = [];
    let failSessionSet = false;
    const sessionStore = new Map<string, unknown>();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: extId,
        getURL: (p: string) => `chrome-extension://${extId}/${p}`,
      },
      storage: {
        local: {
          get: async () => ({ [STORAGE_KEY]: createDefaultSettings() }),
          set: async () => {},
          remove: async () => {},
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            if (failSessionSet) {
              throw new Error('QUOTA_BYTES quota exceeded');
            }
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        insertCSS: async (inj: ScriptingCssInjection) => {
          insertCalls.push(inj.css);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          removeCalls.push(inj.css);
        },
      },
    };

    try {
      const bg = createBackgroundState();

      // 1. CSP fallback fresh-document & new-documentId re-insertion (Opus P1 #2)
      const doc1Sender: BrowserMessageSender = {
        id: extId,
        tab: { id: 9, url: 'https://strict-csp.example/' },
        frameId: 4,
        documentId: 'doc-1',
      };
      const first = await handleInsertCssFallback(bg, { css: '.theme-mocha{}' }, doc1Sender);
      expect(first).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toEqual(['.theme-mocha{}']);

      // Same document explicitly passing matching previousCss -> true no-op short-circuit!
      const sameDocNoop = await handleInsertCssFallback(
        bg,
        { css: '.theme-mocha{}', previousCss: '.theme-mocha{}' },
        doc1Sender,
      );
      expect(sameDocNoop).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toHaveLength(1);

      // Fresh/reloaded document with previousCss: undefined -> MUST execute insertCSS (never stay unstyled!)
      const freshReload = await handleInsertCssFallback(bg, { css: '.theme-mocha{}' }, doc1Sender);
      expect(freshReload).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toHaveLength(2);

      // Navigated subframe with a brand-new documentId -> MUST execute insertCSS even if previousCss passed!
      const doc2Sender: BrowserMessageSender = { ...doc1Sender, documentId: 'doc-2' };
      const newDocInsert = await handleInsertCssFallback(
        bg,
        { css: '.theme-mocha{}', previousCss: '.theme-mocha{}' },
        doc2Sender,
      );
      expect(newDocInsert).toEqual({ ok: true, bytes: 14, workerSessionId: bg.workerSessionId });
      expect(insertCalls).toHaveLength(3);
      expect(bg.fallbackCssByFrame.get('9:4')?.documentId).toBe('doc-2');
      expect(removeCalls.length).toBeGreaterThanOrEqual(0);

      // 2. Post-persistence warm-cache commit: QuotaExceededError leaves warmCacheMemory strictly clean (Neon P2 #4)
      failSessionSet = true;
      const quotaRes = await handleSetWarmCache(
        bg,
        {
          urlBucket: 'default',
          entry: {
            v: 2,
            extVersion: '1.2.0',
            hostname: 'quota.example',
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
            css: '.quota-fail{}',
            savedAt: Date.now(),
          },
        },
        { id: extId, url: 'https://quota.example/', tab: { id: 1, url: 'https://quota.example/' } },
      );
      expect(quotaRes).toEqual({ ok: true, stored: false });
      expect(bg.warmCacheMemory.size).toBe(0);
      expect(bg.lastSyncedWarmCacheKey).toBeNull();
      expect(sessionStore.size).toBe(0);

      // 3. Bounded negative style-bundle cache (Opus P2 #7): missing style ID loads ONCE, then short-circuits;
      //    resetStyleCaches(bg) clears missingStyleIds so subsequent loads retry cleanly!
      const loaderSpy = vi.fn(async () => null);
      bg.customStyleBundleLoader = loaderSpy;

      await handleGetStyleCss(bg, {
        styleIds: ['nonexistent-site'],
        url: 'https://nonexistent.example/',
        flavor: 'mocha',
        accent: 'mauve',
      });
      await handleGetStyleCss(bg, {
        styleIds: ['nonexistent-site'],
        url: 'https://nonexistent.example/page-2',
        flavor: 'latte',
        accent: 'blue',
      });
      expect(loaderSpy).toHaveBeenCalledTimes(1);
      expect(bg.missingStyleIds.has('nonexistent-site')).toBe(true);

      resetStyleCaches(bg);
      expect(bg.missingStyleIds.size).toBe(0);
      await handleGetStyleCss(bg, {
        styleIds: ['nonexistent-site'],
        url: 'https://nonexistent.example/',
        flavor: 'mocha',
        accent: 'mauve',
      });
      expect(loaderSpy).toHaveBeenCalledTimes(2);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('enforces strict fail-closed auth without runtime.getURL, workerSessionId zero-previousCss CSP swap + orphan cleanup, true storage.session LRU promotion, DOM-clobbering guard, and lean isContentIncomingMessage', async () => {
    const extId = 'r12-ext-id';
    const localStore: Record<string, unknown> = { [STORAGE_KEY]: createDefaultSettings() };
    const sessionStore = new Map<string, unknown>();
    let sessionSetCount = 0;
    const ops: string[] = [];

    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevBrowser = (globalThis as Record<string, unknown>).browser;
    resetSettingsCache();

    let runtimeGetUrl: ((p: string) => string) | undefined = (p: string) =>
      `chrome-extension://${extId}/${p}`;

    const mockChrome = {
      runtime: {
        id: extId,
        lastError: undefined,
        get getURL() {
          return runtimeGetUrl;
        },
      },
      storage: {
        local: {
          get: async () => ({ ...localStore }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
          },
        },
        session: {
          get: async (keys?: string | string[] | null) => {
            const out: Record<string, unknown> = {};
            if (!keys) {
              for (const [k, v] of sessionStore) out[k] = v;
            } else {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (sessionStore.has(k)) out[k] = sessionStore.get(k);
              }
            }
            return out;
          },
          set: async (items: Record<string, unknown>) => {
            sessionSetCount++;
            for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
          },
          remove: async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) sessionStore.delete(k);
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        insertCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`insert:${inj.css}`);
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          ops.push(`remove:${inj.css}`);
        },
      },
    };
    (globalThis as Record<string, unknown>).chrome = mockChrome;
    delete (globalThis as Record<string, unknown>).browser;

    try {
      // 1. Strict fail-closed isAuthorizedSender() when runtime.getURL is missing or non-extension (#345 A1/S1)
      runtimeGetUrl = undefined;
      expect(isAuthorizedSender('UPDATE_SETTINGS', {})).toBe(false);
      expect(
        isAuthorizedSender('UPDATE_SETTINGS', {
          id: extId,
          url: `chrome-extension://${extId}/ui/popup/popup.html`,
        }),
      ).toBe(false);
      const bgAuth = createBackgroundState();
      const unauthRes = await handleRuntimeMessageInState(
        bgAuth,
        { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
        {},
      );
      expect(unauthRes.ok).toBe(false);

      runtimeGetUrl = () => 'https://not-an-extension.example/';
      expect(isAuthorizedSender('UPDATE_SETTINGS', {})).toBe(false);
      runtimeGetUrl = (p: string) => `chrome-extension://${extId}/${p}`;

      // 2. workerSessionId steady-state zero-previousCss CSP swap, SW-restart previousCssUnknown: true,
      //    and post-restart orphan handleRemoveCssFallback leaving active tracked CSS intact (#345 P2)
      const bg1 = createBackgroundState();
      const cspSender: BrowserMessageSender = {
        id: extId,
        tab: { id: 12, url: 'https://strict-csp.example/' },
        frameId: 0,
        documentId: 'doc-csp-1',
      };
      const ins1 = await handleInsertCssFallback(bg1, { css: '.v1{}' }, cspSender);
      expect(ins1).toEqual({ ok: true, bytes: 5, workerSessionId: bg1.workerSessionId });

      // Steady-state unchanged CSS with matching expectedWorkerSessionId -> zero-IPC short-circuit
      ops.length = 0;
      const noopRes = await handleInsertCssFallback(
        bg1,
        { css: '.v1{}', expectedWorkerSessionId: bg1.workerSessionId },
        cspSender,
      );
      expect(noopRes).toEqual({ ok: true, bytes: 5, workerSessionId: bg1.workerSessionId });
      expect(ops).toEqual([]);

      // Steady-state update with matching expectedWorkerSessionId and NO previousCss -> swaps cleanly via tracked CSS
      const ins2 = await handleInsertCssFallback(
        bg1,
        { css: '.v2{}', expectedWorkerSessionId: bg1.workerSessionId },
        cspSender,
      );
      expect(ins2).toEqual({ ok: true, bytes: 5, workerSessionId: bg1.workerSessionId });
      expect(ops).toEqual(['insert:.v2{}', 'remove:.v1{}']);

      // Simulate Service Worker restart (fresh BackgroundState with new workerSessionId & empty map)
      const bgRestarted = createBackgroundState();
      expect(bgRestarted.workerSessionId).not.toBe(bg1.workerSessionId);
      ops.length = 0;
      const insAfterRestart = await handleInsertCssFallback(
        bgRestarted,
        { css: '.v3{}', expectedWorkerSessionId: bg1.workerSessionId },
        cspSender,
      );
      expect(insAfterRestart).toEqual({
        ok: true,
        bytes: 5,
        workerSessionId: bgRestarted.workerSessionId,
        previousCssUnknown: true,
      });
      expect(ops).toEqual(['insert:.v3{}']);

      // Follow-up orphan removal passes old '.v2{}' -> removes ONLY '.v2{}' while leaving tracked '.v3{}' intact!
      ops.length = 0;
      const orphanRem = await handleRemoveCssFallback(
        bgRestarted,
        { previousCss: '.v2{}', origin: 'AUTHOR' },
        cspSender,
      );
      expect(orphanRem).toEqual({ ok: true, removed: true });
      expect(ops).toEqual(['remove:.v2{}']);
      expect(bgRestarted.fallbackCssByFrame.get('12:0')?.css).toBe('.v3{}');

      // 3. True storage.session LRU hit-promotion surviving Service Worker restart (#345 P1)
      const bgWarm1 = createBackgroundState();
      const makeWarmEntry = (idx: number) => ({
        v: 2 as const,
        extVersion: '1.2.0',
        hostname: `site-${idx}.example`,
        enabled: true,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        oledCrust: false,
        isDark: true,
        baseBg: '#1e1e2e',
        engine: 'curated' as const,
        styleIds: ['github'],
        urlBucket: 'default',
        customCssHash: '',
        css: `.site-${idx}{color:#cdd6f4}`,
        savedAt: Date.now(),
      });
      for (let i = 0; i < 12; i++) {
        const res = await handleSetWarmCache(
          bgWarm1,
          { urlBucket: 'default', entry: makeWarmEntry(i) },
          { id: extId, url: `https://site-${i}.example/`, tab: { id: i + 1, url: `https://site-${i}.example/` } },
        );
        expect(res).toEqual({ ok: true, stored: true });
      }
      // Hit oldest origin (site-0) to promote it to MRU tail of WARM_CACHE_INDEX_KEY
      const hit0 = await handleGetWarmCache(
        bgWarm1,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        { id: extId, url: 'https://site-0.example/', tab: { id: 1, url: 'https://site-0.example/' } },
      );
      expect(hit0.ok && 'entry' in hit0 && hit0.entry?.hostname).toBe('site-0.example');
      await bgWarm1.warmCacheQueue.enqueue(async () => {});

      const promotedIndex = sessionStore.get(WARM_CACHE_INDEX_KEY) as string[];
      expect(promotedIndex).toHaveLength(12);
      expect(promotedIndex[promotedIndex.length - 1]).toBe(
        `${WARM_CACHE_PREFIX}https://site-0.example:default`,
      );

      // Re-hitting the current MRU tail must skip redundant storage.session.set writes
      const setsBeforeMruHit = sessionSetCount;
      await handleGetWarmCache(
        bgWarm1,
        { urlBucket: 'default', expectedExtVersion: '1.2.0' },
        { id: extId, url: 'https://site-0.example/', tab: { id: 1, url: 'https://site-0.example/' } },
      );
      await bgWarm1.warmCacheQueue.enqueue(async () => {});
      expect(sessionSetCount).toBe(setsBeforeMruHit);

      // Simulate Service Worker restart (fresh BackgroundState reading same storage.session),
      // then insert 13th origin (site-12) -> site-1 MUST be evicted while promoted site-0 SURVIVES!
      const bgWarm2 = createBackgroundState();
      const res12 = await handleSetWarmCache(
        bgWarm2,
        { urlBucket: 'default', entry: makeWarmEntry(12) },
        { id: extId, url: 'https://site-12.example/', tab: { id: 99, url: 'https://site-12.example/' } },
      );
      expect(res12).toEqual({ ok: true, stored: true });
      expect(sessionStore.has(`${WARM_CACHE_PREFIX}https://site-1.example:default`)).toBe(false);
      expect(sessionStore.has(`${WARM_CACHE_PREFIX}https://site-0.example:default`)).toBe(true);
      expect(sessionStore.has(`${WARM_CACHE_PREFIX}https://site-12.example:default`)).toBe(true);

      // 4. DOM-clobbering guard in browser-api.ts (#345 Q2/R2):
      //    <form id="browser"><input name="runtime"></form> on globalThis.browser MUST be ignored!
      (globalThis as Record<string, unknown>).browser = {
        nodeType: 1,
        tagName: 'FORM',
        runtime: { nodeType: 1, tagName: 'INPUT', id: 'spoofed-input-id' },
      };
      expect(runtimeApi.getURL('ui/popup/popup.html')).toBe(
        `chrome-extension://${extId}/ui/popup/popup.html`,
      );
      // Even a non-DOM spoofed object without string runtime.id is ignored in favor of chrome
      (globalThis as Record<string, unknown>).browser = { runtime: { id: 123 } };
      expect(runtimeApi.getURL('test.css')).toBe(`chrome-extension://${extId}/test.css`);
      delete (globalThis as Record<string, unknown>).browser;

      // 5. Lean content incoming validator isContentIncomingMessage() (#345 P4)
      expect(isContentIncomingMessage({ type: 'REAPPLY_THEME' })).toBe(true);
      expect(isContentIncomingMessage({ type: 'REAPPLY_THEME', tabId: 3, settings: { flavor: 'mocha' } })).toBe(true);
      expect(isContentIncomingMessage({ type: 'GET_TAB_DIAGNOSTICS', tabId: 0 })).toBe(true);
      expect(isContentIncomingMessage({ type: 'URL_CHANGED', url: 'https://github.com/org/repo' })).toBe(true);
      // Background-only & malformed messages MUST be rejected
      expect(isContentIncomingMessage({ type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } })).toBe(false);
      expect(isContentIncomingMessage({ type: 'IMPORT_SETTINGS', json: '{}' })).toBe(false);
      expect(isContentIncomingMessage({ type: 'TOGGLE_SITE', hostname: 'github.com' })).toBe(false);
      expect(isContentIncomingMessage({ type: 'GET_STYLE_CSS', styleIds: ['github'], url: 'https://github.com/', flavor: 'mocha', accent: 'mauve' })).toBe(false);
      expect(isContentIncomingMessage({ type: 'SET_WARM_CACHE', urlBucket: 'default', entry: {} })).toBe(false);
      expect(isContentIncomingMessage({ type: 'URL_CHANGED', url: 'x'.repeat(9000) })).toBe(false);
      expect(isContentIncomingMessage({ type: 'REAPPLY_THEME', tabId: -1 })).toBe(false);
      expect(isContentIncomingMessage(null)).toBe(false);
    } finally {
      resetSettingsCache();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      if (prevBrowser === undefined) {
        delete (globalThis as Record<string, unknown>).browser;
      } else {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    }
  });

  it('signals previousCssUnknown: true after same-worker-session clearFallbackCssForTab() and removes only the orphaned backdrop on follow-up REMOVE_CSS_FALLBACK', async () => {
    const extId = 'r22-csp-clear-ext';
    const tabSender: BrowserMessageSender = {
      id: extId,
      frameId: 0,
      documentId: 'doc-live-42',
      url: 'https://strict-csp.example/app',
      tab: { id: 42, url: 'https://strict-csp.example/app' },
    };
    const ops: Array<{ op: 'insert' | 'remove'; css: string }> = [];
    const prevChrome = (globalThis as Record<string, unknown>).chrome;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: extId, lastError: undefined },
      scripting: {
        insertCSS: async (inj: ScriptingCssInjection) => {
          ops.push({ op: 'insert', css: inj.css ?? '' });
        },
        removeCSS: async (inj: ScriptingCssInjection) => {
          ops.push({ op: 'remove', css: inj.css ?? '' });
        },
      },
    };

    try {
      const bg = createBackgroundState();
      const backdrop = '.ctp-backdrop{background:#1e1e2e}';
      const fullTheme = '.ctp-full{background:#1e1e2e;color:#cdd6f4}';
      const nextTheme = '.ctp-next{background:#eff1f5;color:#4c4f69}';

      // 1. Initial document_start instant backdrop insert
      const r1 = await handleInsertCssFallback(bg, { css: backdrop }, tabSender);
      expect(r1.ok).toBe(true);
      expect('workerSessionId' in r1 && r1.workerSessionId).toBe(bg.workerSessionId);
      expect('previousCssUnknown' in r1 ? r1.previousCssUnknown : undefined).toBeUndefined();

      // 2. Simulate tabs.onUpdated(status: 'loading') clearing fallbackCssByFrame within the SAME worker session
      clearFallbackCssForTab(bg, 42);
      expect(bg.fallbackCssByFrame.size).toBe(0);

      // 3. Steady-state hot-swap omits previousCss & sends same workerSessionId -> MUST signal previousCssUnknown: true!
      const r2 = await handleInsertCssFallback(
        bg,
        { css: fullTheme, expectedWorkerSessionId: bg.workerSessionId },
        tabSender,
      );
      expect(r2.ok).toBe(true);
      expect('workerSessionId' in r2 && r2.workerSessionId).toBe(bg.workerSessionId);
      expect('previousCssUnknown' in r2 && r2.previousCssUnknown).toBe(true);

      // 4. Content script follows up with REMOVE_CSS_FALLBACK(previousCss: backdrop) -> removes ONLY backdrop & preserves fullTheme tracking!
      const remRes = await handleRemoveCssFallback(bg, { previousCss: backdrop }, tabSender);
      expect(remRes).toEqual({ ok: true, removed: true });
      expect(ops).toEqual([
        { op: 'insert', css: backdrop },
        { op: 'insert', css: fullTheme },
        { op: 'remove', css: backdrop },
      ]);
      expect(bg.fallbackCssByFrame.get('42:0')?.css).toBe(fullTheme);

      // 5. Next steady-state hot-swap removes fullTheme inline cleanly with previousCssUnknown omitted
      const r3 = await handleInsertCssFallback(
        bg,
        { css: nextTheme, expectedWorkerSessionId: bg.workerSessionId },
        tabSender,
      );
      expect(r3.ok).toBe(true);
      expect('previousCssUnknown' in r3 ? r3.previousCssUnknown : undefined).toBeUndefined();
      expect(ops.slice(3)).toEqual([
        { op: 'insert', css: nextTheme },
        { op: 'remove', css: fullTheme },
      ]);
      expect(bg.fallbackCssByFrame.get('42:0')?.css).toBe(nextTheme);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('rejects oversize previousCss (> 2 MiB ASCII and multi-byte UTF-8) in BOTH handleInsertCssFallback() and handleRemoveCssFallback() before sanitization or scripting calls', async () => {
    const extId = 'r24-prev-css-cap-ext';
    const tabSender: BrowserMessageSender = {
      id: extId,
      frameId: 0,
      documentId: 'doc-cap-99',
      url: 'https://csp.example/',
      tab: { id: 99, url: 'https://csp.example/' },
    };
    const insertSpy = vi.fn(async () => {});
    const removeSpy = vi.fn(async () => {});
    const prevChrome = (globalThis as Record<string, unknown>).chrome;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: extId, lastError: undefined },
      scripting: {
        insertCSS: insertSpy,
        removeCSS: removeSpy,
      },
    };

    try {
      const bg = createBackgroundState();
      const oversizeAsciiPrev = 'a'.repeat(MAX_FALLBACK_CSS_BYTES + 1);
      // Multi-byte UTF-8 string whose UTF-16 length is < 2 MiB (~700k chars) but UTF-8 byte length is > 2 MiB (3 bytes/char)!
      const oversizeUtf8Prev = '€'.repeat(Math.floor(MAX_FALLBACK_CSS_BYTES / 3) + 100);
      expect(oversizeUtf8Prev.length).toBeLessThan(MAX_FALLBACK_CSS_BYTES);
      expect(new TextEncoder().encode(oversizeUtf8Prev).byteLength).toBeGreaterThan(
        MAX_FALLBACK_CSS_BYTES,
      );

      for (const [label, payload] of [
        ['ASCII > 2 MiB', oversizeAsciiPrev],
        ['UTF-8 > 2 MiB', oversizeUtf8Prev],
      ] as const) {
        const insRes = await handleInsertCssFallback(
          bg,
          { css: '.ok{color:#cdd6f4}', previousCss: payload },
          tabSender,
        );
        expect(insRes.ok, `handleInsertCssFallback rejects ${label}`).toBe(false);
        expect('error' in insRes && insRes.error).toMatch(/maximum allowed size/i);

        const remRes = await handleRemoveCssFallback(bg, { previousCss: payload }, tabSender);
        expect(remRes.ok, `handleRemoveCssFallback rejects ${label}`).toBe(false);
        expect('error' in remRes && remRes.error).toMatch(/maximum allowed size/i);
      }

      expect(insertSpy).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(bg.fallbackCssByFrame.size).toBe(0);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });
});
