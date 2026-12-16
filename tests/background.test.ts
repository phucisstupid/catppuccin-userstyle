import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_METADATA, PRIMARY_SITE_COUNT } from '../src/adapters/metadata';
import {
  clearFallbackCssCache,
  clearStyleBundleCache,
  clearTabTitleCache,
  computeTabBadge,
  enrichPageDiagnostics,
  ensureSettingsInitialized,
  handleRuntimeMessage,
  registerBackgroundAdapters,
  setStyleBundleLoader,
} from '../src/background/index';
import type {
  BrowserMessageSender,
  BrowserTab,
  ScriptingCssInjection,
} from '../src/shared/browser-api';
import {
  STORAGE_KEY,
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';
import { PALETTES, getAccentForeground } from '../src/shared/palette';
import { exportSettingsJson, resetSettingsCache } from '../src/shared/storage';
import type {
  AccentId,
  CompiledStyleBundle,
  ExtensionSettings,
  PageDiagnostics,
  SiteAdapterMetadata,
} from '../src/shared/types';

interface MockChromeEnv {
  store: Record<string, unknown>;
  tabs: BrowserTab[];
  tabMessages: Array<{ tabId: number; message: unknown }>;
  insertedCss: ScriptingCssInjection[];
  removedCss: ScriptingCssInjection[];
  badgeCalls: {
    text: Array<{ text: string; tabId?: number }>;
    bg: Array<{ color: string | [number, number, number, number]; tabId?: number }>;
    fg: Array<{ color: string | [number, number, number, number]; tabId?: number }>;
    title: Array<{ title: string; tabId?: number }>;
  };
  tabMessageResponder: (tabId: number, message: unknown) => unknown;
  cleanup(): void;
}

function installMockChromeEnv(initialTabs: BrowserTab[] = []): MockChromeEnv {
  const store: Record<string, unknown> = {};
  const tabs: BrowserTab[] = [...initialTabs];
  const tabMessages: Array<{ tabId: number; message: unknown }> = [];
  const insertedCss: ScriptingCssInjection[] = [];
  const removedCss: ScriptingCssInjection[] = [];
  const badgeCalls: MockChromeEnv['badgeCalls'] = {
    text: [],
    bg: [],
    fg: [],
    title: [],
  };

  let tabMessageResponder: (tabId: number, message: unknown) => unknown = () => ({
    ok: true,
    diagnostics: null,
  });

  const prevChrome = (globalThis as Record<string, unknown>).chrome;
  const prevBrowser = (globalThis as Record<string, unknown>).browser;
  delete (globalThis as Record<string, unknown>).browser;

  (globalThis as Record<string, unknown>).chrome = {
    runtime: {
      id: 'catppuccin-test-id',
      lastError: undefined,
    },
    storage: {
      local: {
        get(
          keys: string | string[] | Record<string, unknown> | null,
          cb?: (items: Record<string, unknown>) => void,
        ) {
          const out: Record<string, unknown> = {};
          if (keys === null || keys === undefined) {
            Object.assign(out, store);
          } else if (typeof keys === 'string') {
            if (keys in store) out[keys] = store[keys];
          } else if (Array.isArray(keys)) {
            for (const k of keys) {
              if (k in store) out[k] = store[k];
            }
          } else {
            for (const [k, def] of Object.entries(keys)) {
              out[k] = k in store ? store[k] : def;
            }
          }
          if (cb) {
            cb(out);
            return undefined;
          }
          return Promise.resolve(out);
        },
        set(items: Record<string, unknown>, cb?: () => void) {
          Object.assign(store, items);
          if (cb) {
            cb();
            return undefined;
          }
          return Promise.resolve();
        },
        remove(keys: string | string[], cb?: () => void) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
          if (cb) {
            cb();
            return undefined;
          }
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    tabs: {
      query(
        info: { active?: boolean; currentWindow?: boolean },
        cb?: (res: BrowserTab[]) => void,
      ) {
        const filtered = tabs.filter((t) => {
          if (info.active !== undefined && Boolean(t.active) !== info.active) {
            return false;
          }
          return true;
        });
        if (cb) {
          cb(filtered);
          return undefined;
        }
        return Promise.resolve(filtered);
      },
      get(tabId: number, cb?: (tab: BrowserTab) => void) {
        const found = tabs.find((t) => t.id === tabId);
        if (!found) {
          throw new Error(`No tab with id ${tabId}`);
        }
        if (cb) {
          cb(found);
          return undefined;
        }
        return Promise.resolve(found);
      },
      sendMessage(
        tabId: number,
        message: unknown,
        cb?: (res: unknown) => void,
      ) {
        tabMessages.push({ tabId, message });
        const response = tabMessageResponder(tabId, message);
        if (cb) {
          cb(response);
          return undefined;
        }
        return Promise.resolve(response);
      },
    },
    scripting: {
      insertCSS(injection: ScriptingCssInjection, cb?: () => void) {
        insertedCss.push(injection);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      removeCSS(injection: ScriptingCssInjection, cb?: () => void) {
        removedCss.push(injection);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
    },
    action: {
      setBadgeText(details: { text: string; tabId?: number }, cb?: () => void) {
        badgeCalls.text.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      setBadgeBackgroundColor(
        details: { color: string | [number, number, number, number]; tabId?: number },
        cb?: () => void,
      ) {
        badgeCalls.bg.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      setBadgeTextColor(
        details: { color: string | [number, number, number, number]; tabId?: number },
        cb?: () => void,
      ) {
        badgeCalls.fg.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
      setTitle(details: { title: string; tabId?: number }, cb?: () => void) {
        badgeCalls.title.push(details);
        if (cb) {
          cb();
          return undefined;
        }
        return Promise.resolve();
      },
    },
  };

  const env: MockChromeEnv = {
    store,
    tabs,
    tabMessages,
    insertedCss,
    removedCss,
    badgeCalls,
    get tabMessageResponder() {
      return tabMessageResponder;
    },
    set tabMessageResponder(fn) {
      tabMessageResponder = fn;
    },
    cleanup() {
      if (prevChrome === undefined) {
        delete (globalThis as Record<string, unknown>).chrome;
      } else {
        (globalThis as Record<string, unknown>).chrome = prevChrome;
      }
      if (prevBrowser !== undefined) {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    },
  };

  return env;
}

describe('computeTabBadge', () => {
  it('returns inactive empty badge on non-themeable browser pages', () => {
    const settings = createDefaultSettings();
    const badge = computeTabBadge(settings, 'chrome://extensions', true);
    expect(badge.text).toBe('');
    expect(badge.title).toContain('Inactive');

    const emptyUrl = computeTabBadge(settings, undefined, true);
    expect(emptyUrl.text).toBe('');
  });

  it('keeps badge text empty when globally disabled or disabled on site while preserving tooltip title', () => {
    const globalOff: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: false,
    };
    const globalBadge = computeTabBadge(globalOff, 'https://github.com/catppuccin', true);
    expect(globalBadge.text).toBe('');
    expect(globalBadge.title).toContain('Disabled globally');

    const siteOff: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
      },
    };
    const siteBadge = computeTabBadge(siteOff, 'https://gist.github.com/test', true);
    expect(siteBadge.text).toBe('');
    expect(siteBadge.title).toContain('gist.github.com');
  });

  it('keeps toolbar badge text empty across all 4 flavors while preserving dynamic tooltip title and accent metadata', () => {
    for (const flavor of ['latte', 'frappe', 'macchiato', 'mocha'] as const) {
      const settings: ExtensionSettings = {
        ...createDefaultSettings(),
        flavor,
        accent: 'blue',
      };
      const badge = computeTabBadge(settings, 'https://github.com', true);
      const palette = PALETTES[flavor];
      expect(badge.text).toBe('');
      expect(badge.backgroundColor).toBe(palette.colors.blue.hex);
      expect(badge.textColor).toBe(getAccentForeground(palette, 'blue').hex);
      expect(badge.title).toContain(palette.name);
      expect(badge.title).toContain('github.com');
    }

    const diagnostics: PageDiagnostics = {
      hostname: 'github.com',
      enabled: true,
      activeEngine: 'curated',
      adapterId: 'github',
      adapterName: 'GitHub',
      flavor: 'latte',
      accent: 'mauve',
      injectionMs: 1.2,
      styleBytes: 4200,
      adaptiveNodesStyled: 0,
    };
    const withDiag = computeTabBadge(
      createDefaultSettings(),
      'https://github.com',
      true,
      diagnostics,
    );
    expect(withDiag.text).toBe('');
    expect(withDiag.title).toContain('GitHub');

    const adaptiveDiag: PageDiagnostics = {
      ...diagnostics,
      activeEngine: 'adaptive',
      adapterId: null,
      adapterName: null,
    };
    const withAdaptive = computeTabBadge(
      createDefaultSettings(),
      'https://example.com',
      true,
      adaptiveDiag,
    );
    expect(withAdaptive.text).toBe('');
    expect(withAdaptive.title).toContain('Adaptive');
  });
});

describe('background runtime message routing', () => {
  let env: MockChromeEnv;

  beforeEach(() => {
    resetSettingsCache();
    clearFallbackCssCache();
    clearStyleBundleCache();
    clearTabTitleCache();
    setStyleBundleLoader(null);
    registerBackgroundAdapters(ADAPTER_METADATA);
    env = installMockChromeEnv([
      { id: 1, url: 'https://github.com/catppuccin', active: true },
      { id: 2, url: 'https://gist.github.com/demo', active: false },
      { id: 3, url: 'https://example.com/', active: false },
      { id: 4, url: 'chrome://extensions', active: false },
    ]);
  });

  afterEach(() => {
    resetSettingsCache();
    clearFallbackCssCache();
    clearStyleBundleCache();
    clearTabTitleCache();
    setStyleBundleLoader(null);
    registerBackgroundAdapters(ADAPTER_METADATA);
    env.cleanup();
  });

  it('handles GET_SETTINGS and UPDATE_SETTINGS without redundant REAPPLY_THEME IPC or setBadgeText calls', async () => {
    const getRes = await handleRuntimeMessage({ type: 'GET_SETTINGS' }, {});
    expect(getRes.ok).toBe(true);
    if (getRes.ok && 'settings' in getRes) {
      expect(getRes.settings.flavor).toBe('mocha');
    }

    const updRes = await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'frappe', accent: 'teal' } },
      {},
    );
    expect(updRes.ok).toBe(true);
    if (updRes.ok && 'settings' in updRes) {
      expect(updRes.settings.flavor).toBe('frappe');
      expect(updRes.settings.accent).toBe('teal');
    }

    // Tabs receive new settings directly via chrome.storage.onChanged — ZERO duplicate REAPPLY_THEME IPC
    expect(env.tabMessages).toHaveLength(0);
    // Badge text is cleared globally on install/startup — ZERO per-tab setBadgeText IPC
    expect(env.badgeCalls.text).toHaveLength(0);
    // Titles updated once per tab (ids 1..4)
    expect(env.badgeCalls.title.map((c) => c.tabId).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
      1, 2, 3, 4,
    ]);

    // Repeating an identical update must deduplicate unchanged tab titles (0 additional setTitle calls)
    const titlesBefore = env.badgeCalls.title.length;
    await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'frappe', accent: 'teal' } },
      {},
    );
    expect(env.badgeCalls.title.length).toBe(titlesBefore);
  });

  it('handles TOGGLE_SITE by hostname and active tab, updating titles only for matching domain & subdomains', async () => {
    const res = await handleRuntimeMessage(
      { type: 'TOGGLE_SITE', hostname: 'github.com' },
      {},
    );
    expect(res.ok).toBe(true);
    if (res.ok && 'enabled' in res && 'hostname' in res) {
      expect(res.hostname).toBe('github.com');
      expect(res.enabled).toBe(false);
    }

    // Tabs react via chrome.storage.onChanged (no duplicate REAPPLY_THEME IPC)
    expect(env.tabMessages).toHaveLength(0);
    // Only github.com (tab 1) and gist.github.com (tab 2) have tooltip titles updated, not example.com (tab 3)
    const updatedTitleTabIds = env.badgeCalls.title
      .map((c) => c.tabId)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(updatedTitleTabIds).toEqual([1, 2]);

    // Toggling non-themeable tab returns an error cleanly
    const errRes = await handleRuntimeMessage({ type: 'TOGGLE_SITE', tabId: 4 }, {});
    expect(errRes.ok).toBe(false);
  });

  it('enriches PageDiagnostics with adapter metadata (adapterName, adapterUpstreamRef, adapterCaveat, matchedStyleNames)', () => {
    const raw: PageDiagnostics = {
      hostname: 'www.youtube.com',
      enabled: true,
      activeEngine: 'curated',
      adapterId: 'youtube',
      adapterName: null,
      matchedStyleIds: ['youtube'],
      flavor: 'mocha',
      accent: 'mauve',
      injectionMs: 1.5,
      styleBytes: 120_000,
      adaptiveNodesStyled: 0,
    };
    const enriched = enrichPageDiagnostics(raw);
    expect(enriched?.adapterName).toBe('YouTube');
    expect(enriched?.adapterUpstreamRef).toBe('PR #2341 + 2026 v2_0 Fix');
    expect(enriched?.matchedStyleNames).toEqual(['YouTube']);
  });

  it('handles EXPORT_SETTINGS and IMPORT_SETTINGS (both valid and invalid JSON)', async () => {
    const expRes = await handleRuntimeMessage({ type: 'EXPORT_SETTINGS' }, {});
    expect(expRes.ok).toBe(true);
    if (!expRes.ok || !('json' in expRes)) {
      throw new Error('Expected export response');
    }

    const customSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'latte',
      accent: 'sapphire',
      oledCrust: false,
    };
    const importPayload = exportSettingsJson(customSettings);

    const impOk = await handleRuntimeMessage(
      { type: 'IMPORT_SETTINGS', json: importPayload },
      {},
    );
    expect(impOk.ok).toBe(true);
    if (impOk.ok && 'settings' in impOk) {
      expect(impOk.settings.flavor).toBe('latte');
      expect(impOk.settings.accent).toBe('sapphire');
    }

    // Invalid JSON must fail cleanly and NOT overwrite stored settings
    const impBad = await handleRuntimeMessage(
      { type: 'IMPORT_SETTINGS', json: '{corrupted' },
      {},
    );
    expect(impBad.ok).toBe(false);

    const afterBad = await handleRuntimeMessage({ type: 'GET_SETTINGS' }, {});
    expect(afterBad.ok).toBe(true);
    if (afterBad.ok && 'settings' in afterBad) {
      expect(afterBad.settings.flavor).toBe('latte');
    }
  });

  it('handles GET_ADAPTERS via default 130-entry ADAPTER_METADATA wiring (129 primary sites + 1 overlay) with zero web tabs', async () => {
    // Even with zero open tabs, background returns all 130 catalog entries (129 primary + seventv-twitch overlay)
    env.tabs.length = 0;
    expect(PRIMARY_SITE_COUNT).toBe(129);
    const builtInRes = await handleRuntimeMessage({ type: 'GET_ADAPTERS' }, {});
    expect(builtInRes.ok).toBe(true);
    if (builtInRes.ok && 'adapters' in builtInRes) {
      expect(builtInRes.adapters).toHaveLength(130);
      const ids = builtInRes.adapters.map((a) => a.id);
      expect(ids).toContain('github');
      expect(ids).toContain('youtube');
      expect(ids).toContain('twitch');
      expect(ids).toContain('seventv-twitch');
      expect(ids).toContain('discord');
      expect(ids).toContain('gitlab');
    }

    const sampleAdapters: SiteAdapterMetadata[] = [
      {
        id: 'github',
        name: 'GitHub',
        category: 'code',
        hosts: ['github.com', 'gist.github.com'],
        description: 'Primer token theme for GitHub',
        supportsLight: true,
      },
    ];
    registerBackgroundAdapters(sampleAdapters);

    const res = await handleRuntimeMessage({ type: 'GET_ADAPTERS' }, {});
    expect(res.ok).toBe(true);
    if (res.ok && 'adapters' in res) {
      expect(res.adapters).toEqual(sampleAdapters);
    }
  });

  it('handles GET_STYLE_CSS with LRU caching, multi-style concatenation (twitch + seventv-twitch), and missing-style resilience', async () => {
    const makeMockBundle = (
      id: string,
      domain: string,
      mochaBase: string,
      latteBase: string,
    ): CompiledStyleBundle => ({
      version: 1,
      id,
      flavorGroup: { latte: 0, frappe: 0, macchiato: 0, mocha: 0 },
      groups: [
        {
          sections: [
            {
              rules: [{ type: 'domain', value: domain }],
              template: `.${id}{background:\x000\x00;color:\x001\x00}`,
            },
          ],
          flavorSlotCount: 1,
          flavorSlots: {
            latte: [latteBase],
            frappe: ['#303446'],
            macchiato: ['#24273a'],
            mocha: [mochaBase],
          },
          accentSlots: {
            latte: { mauve: ['#8839ef'], blue: ['#1e66f5'] } as unknown as Record<AccentId, readonly string[]>,
            frappe: { mauve: ['#ca9ee6'], blue: ['#8caaee'] } as unknown as Record<AccentId, readonly string[]>,
            macchiato: { mauve: ['#c6a0f6'], blue: ['#8aadf4'] } as unknown as Record<AccentId, readonly string[]>,
            mocha: { mauve: ['#cba6f7'], blue: ['#89b4fa'] } as unknown as Record<AccentId, readonly string[]>,
          },
        },
      ],
    });

    const bundles: Record<string, CompiledStyleBundle> = {
      twitch: makeMockBundle('twitch', 'twitch.tv', '#1e1e2e', '#eff1f5'),
      'seventv-twitch': makeMockBundle('seventv-twitch', 'twitch.tv', '#181825', '#e6e9ef'),
    };
    const loader = vi.fn(async (id: string) => bundles[id] ?? null);
    setStyleBundleLoader(loader);

    // 1. Multi-style concatenation (`twitch` + `seventv-twitch`)
    const firstRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['twitch', 'seventv-twitch', 'twitch'], // duplicate should dedupe
        url: 'https://www.twitch.tv/shroud',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(firstRes.ok).toBe(true);
    if (firstRes.ok && 'css' in firstRes) {
      expect(firstRes.css).toBe(
        '.twitch{background:#1e1e2e;color:#cba6f7}\n.seventv-twitch{background:#181825;color:#cba6f7}',
      );
      expect(firstRes.bytes).toBe(new TextEncoder().encode(firstRes.css).byteLength);
      expect(firstRes.renderMs).toBeGreaterThanOrEqual(0);
    }
    expect(loader).toHaveBeenCalledTimes(2);

    // 2. LRU cache hit — second request with different flavor/accent must NOT re-invoke loader
    const secondRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['twitch', 'seventv-twitch'],
        url: 'https://www.twitch.tv/shroud',
        flavor: 'latte',
        accent: 'blue',
      },
      {},
    );
    expect(secondRes.ok).toBe(true);
    if (secondRes.ok && 'css' in secondRes) {
      expect(secondRes.css).toBe(
        '.twitch{background:#eff1f5;color:#1e66f5}\n.seventv-twitch{background:#e6e9ef;color:#1e66f5}',
      );
    }
    expect(loader).toHaveBeenCalledTimes(2);

    // 2.5. Cross-URL Rendered-CSS LRU cache hit on identical section match (e.g. different path on same domain)
    const cachedSameRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['twitch', 'seventv-twitch'],
        url: 'https://www.twitch.tv/another-channel',
        flavor: 'latte',
        accent: 'blue',
      },
      {},
    );
    expect(cachedSameRes.ok).toBe(true);
    if (cachedSameRes.ok && 'css' in cachedSameRes) {
      expect(cachedSameRes.css).toBe(
        '.twitch{background:#eff1f5;color:#1e66f5}\n.seventv-twitch{background:#e6e9ef;color:#1e66f5}',
      );
      expect(cachedSameRes.renderMs).toBeLessThanOrEqual(1);
    }
    expect(loader).toHaveBeenCalledTimes(2);

    // 3. Missing / invalid style IDs degrade cleanly without crashing
    const missingRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['nonexistent-style', '../evil-path'],
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(missingRes).toMatchObject({ ok: true, css: '', bytes: 0 });
  });

  it('loads all 21 dotted style IDs cleanly via GET_STYLE_CSS while strictly rejecting traversal/malformed IDs before loader', async () => {
    const dottedIds = [
      'alacritty.org',
      'chess.com',
      'crates.io',
      'dev.to',
      'docs.deno.com',
      'docs.rs',
      'ghostty.org',
      'gleam.run',
      'go.dev',
      'ichi.moe',
      'keybr.com',
      'lobste.rs',
      'neovim.io',
      'paste.rs',
      'pronouns.cc',
      'pronouns.page',
      'react.dev',
      'rentry.co',
      'status.cafe',
      'web.dev',
      'wiki.nixos.org',
    ];

    const stylesDir = path.join(process.cwd(), 'generated', 'styles');
    const loader = vi.fn(async (id: string) => {
      const file = path.join(stylesDir, `${id}.json`);
      return fs.existsSync(file)
        ? (JSON.parse(fs.readFileSync(file, 'utf8')) as CompiledStyleBundle)
        : null;
    });
    setStyleBundleLoader(loader);

    for (const id of dottedIds) {
      const res = await handleRuntimeMessage(
        {
          type: 'GET_STYLE_CSS',
          styleIds: [id],
          url: `https://${id}/`,
          flavor: 'mocha',
          accent: 'mauve',
        },
        {},
      );
      expect(res.ok, `${id} ok`).toBe(true);
      if (res.ok && 'css' in res) {
        expect(res.css.length, `${id} rendered CSS non-empty`).toBeGreaterThan(50);
      }
    }
    expect(loader).toHaveBeenCalledTimes(dottedIds.length);

    // Path traversal / consecutive-dot / malformed IDs MUST be rejected BEFORE calling loader
    loader.mockClear();
    const badRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: [
          '../secret',
          'a..b',
          '.hidden',
          'trailing.',
          'a/b',
          'foo--bar',
          'a.-b',
          'a'.repeat(85),
        ],
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(badRes).toMatchObject({ ok: true, css: '', bytes: 0 });
    expect(loader).not.toHaveBeenCalled();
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

  it('initializes default settings on install and migrates existing settings on update', async () => {
    const initialized = await ensureSettingsInitialized();
    expect(initialized).toEqual(createDefaultSettings());
    expect(env.store[STORAGE_KEY]).toEqual(createDefaultSettings());

    // Simulate legacy/partial stored settings
    env.store[STORAGE_KEY] = { flavor: 'frappe', version: 0 };
    resetSettingsCache();
    const migrated = await ensureSettingsInitialized();
    expect(migrated.flavor).toBe('frappe');
    expect(migrated.version).toBe(1);
  });
});
