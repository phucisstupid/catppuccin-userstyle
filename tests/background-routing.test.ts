import fs from 'node:fs';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PRIMARY_SITE_COUNT } from '../src/adapters/metadata';
import {
  backgroundState,
  computeTabTitle,
  createBackgroundState,
  enrichPageDiagnostics,
  ensureSettingsInitialized,
  handleRuntimeMessage,
  isAuthorizedSender,
  registerBackgroundAdapters,
  setStyleBundleLoader,
} from '../src/background/testing';

import { handleRuntimeMessageInState } from '../src/background/message-router';
import { clearTabDiagnosticsCacheForTab, updateTitleForTabInState } from '../src/background/script-sync';

import { handleGetStyleCss } from '../src/background/style-cache';

import { isExtMessage } from '../src/shared/messaging';

import {
  getCommandShortcut,
  getStorageSession,
  hasHostPermissions,
  requestHostPermissions,
  runtimeApi,
  scriptingApi,
  type BrowserMessageSender,
  type BrowserTab,
} from '../src/shared/browser-api';
import {
  STORAGE_KEY,
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';
import { PALETTES } from '../src/shared/palette';
import { exportSettingsJson, resetSettingsCache } from '../src/shared/storage';
import type {
  AccentId,
  CompiledStyleBundle,
  ExtensionSettings,
  PageDiagnostics,
  SiteAdapterMetadata,
} from '../src/shared/types';
import {
  DEFAULT_BACKGROUND_TEST_TABS,
  OWN_EXT_SENDER,
  installMockChromeEnv,
  resetBackgroundTestState,
  type MockChromeEnv,
} from './helpers/background-harness';

describe('computeTabTitle', () => {
  it('returns inactive tooltip title on non-themeable browser pages', () => {
    const settings = createDefaultSettings();
    const title = computeTabTitle(settings, 'chrome://extensions');
    expect(title).toContain('Inactive');

    const emptyUrl = computeTabTitle(settings, undefined);
    expect(emptyUrl).toContain('Inactive');
  });

  it('reports disabled tooltip title when globally disabled or disabled on site', () => {
    const globalOff: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: false,
    };
    const globalTitle = computeTabTitle(globalOff, 'https://github.com/catppuccin');
    expect(globalTitle).toContain('Disabled globally');

    const siteOff: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
      },
    };
    const siteTitle = computeTabTitle(siteOff, 'https://gist.github.com/test');
    expect(siteTitle).toContain('Disabled on gist.github.com');
  });

  it('formats dynamic tooltip titles across all 4 flavors, page diagnostics, and neutral Auto (System) mode', () => {
    for (const flavor of ['latte', 'frappe', 'macchiato', 'mocha'] as const) {
      const settings: ExtensionSettings = {
        ...createDefaultSettings(),
        flavor,
        accent: 'blue',
      };
      const title = computeTabTitle(settings, 'https://github.com');
      const palette = PALETTES[flavor];
      expect(title).toContain(palette.name);
      expect(title).toContain('github.com');
    }

    // Neutral Auto (System) title when autoSystemTheme is active and no page diagnostics arrived yet
    const autoTitle = computeTabTitle(
      {
        ...createDefaultSettings(),
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'mocha',
        accent: 'blue',
      },
      'https://github.com',
    );
    expect(autoTitle).toContain('Auto (System)');
    expect(autoTitle).not.toContain('Mocha');
    expect(autoTitle).not.toContain('Latte');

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
    const withDiag = computeTabTitle(
      { ...createDefaultSettings(), autoSystemTheme: true },
      'https://github.com',
      diagnostics,
    );
    expect(withDiag).toContain('Latte');
    expect(withDiag).toContain('GitHub');

    const adaptiveDiag: PageDiagnostics = {
      ...diagnostics,
      activeEngine: 'adaptive',
      adapterId: null,
      adapterName: null,
    };
    const withAdaptive = computeTabTitle(
      createDefaultSettings(),
      'https://example.com',
      adaptiveDiag,
    );
    expect(withAdaptive).toContain('Adaptive');
  });
});

describe('background runtime message routing, auth & titles', () => {
  let env: MockChromeEnv;

  beforeEach(() => {
    resetBackgroundTestState();
    env = installMockChromeEnv(DEFAULT_BACKGROUND_TEST_TABS);
  });

  afterEach(() => {
    resetBackgroundTestState();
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
      OWN_EXT_SENDER,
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
      OWN_EXT_SENDER,
    );
    expect(env.badgeCalls.title.length).toBe(titlesBefore);
  });

  it('handles TOGGLE_SITE by hostname and active tab, updating titles only for matching domain & subdomains', async () => {
    const res = await handleRuntimeMessage(
      { type: 'TOGGLE_SITE', hostname: 'github.com' },
      OWN_EXT_SENDER,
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
    const errRes = await handleRuntimeMessage({ type: 'TOGGLE_SITE', tabId: 4 }, OWN_EXT_SENDER);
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
    const expRes = await handleRuntimeMessage({ type: 'EXPORT_SETTINGS' }, OWN_EXT_SENDER);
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
      OWN_EXT_SENDER,
    );
    expect(impOk.ok).toBe(true);
    if (impOk.ok && 'settings' in impOk) {
      expect(impOk.settings.flavor).toBe('latte');
      expect(impOk.settings.accent).toBe('sapphire');
    }

    // Invalid JSON must fail cleanly and NOT overwrite stored settings
    const impBad = await handleRuntimeMessage(
      { type: 'IMPORT_SETTINGS', json: '{corrupted' },
      OWN_EXT_SENDER,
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
    const builtInRes = await handleRuntimeMessage({ type: 'GET_ADAPTERS' }, OWN_EXT_SENDER);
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

    const res = await handleRuntimeMessage({ type: 'GET_ADAPTERS' }, OWN_EXT_SENDER);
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
      expect(cachedSameRes.renderMs).toBeGreaterThanOrEqual(0);
      expect(cachedSameRes.renderMs).toBeLessThan(25);
    }
    expect(loader).toHaveBeenCalledTimes(2);
    expect(backgroundState.renderedCssCache.size).toBeGreaterThan(0);

    // 3. Valid unknown style ID degrades cleanly; malformed/traversal IDs fail closed under unified isExtMessage() validation
    const missingRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['nonexistent-style'],
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(missingRes).toMatchObject({ ok: true, css: '', bytes: 0 });

    const mixedTraversalRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: ['nonexistent-style', '../evil-path'],
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(mixedTraversalRes).toEqual({ ok: false, error: 'Invalid GET_STYLE_CSS payload.' });

    // Direct handleGetStyleCss() retains defense-in-depth filtering of unsafe IDs
    const directRes = await handleGetStyleCss(backgroundState, {
      styleIds: ['nonexistent-style', '../evil-path'],
      url: 'https://example.com/',
      flavor: 'mocha',
      accent: 'mauve',
    });
    expect(directRes).toMatchObject({ ok: true, css: '', bytes: 0 });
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

    // Path traversal / consecutive-dot / malformed IDs MUST fail closed under unified isExtMessage() BEFORE loader
    loader.mockClear();
    const badIds = [
      '../secret',
      'a..b',
      '.hidden',
      'trailing.',
      'a/b',
      'foo--bar',
      'a.-b',
      'a'.repeat(85),
    ];
    const badRes = await handleRuntimeMessage(
      {
        type: 'GET_STYLE_CSS',
        styleIds: badIds,
        url: 'https://example.com/',
        flavor: 'mocha',
        accent: 'mauve',
      },
      {},
    );
    expect(badRes).toEqual({ ok: false, error: 'Invalid GET_STYLE_CSS payload.' });
    expect(loader).not.toHaveBeenCalled();

    // Direct handleGetStyleCss() also filters unsafe IDs defense-in-depth without invoking loader
    const directBadRes = await handleGetStyleCss(backgroundState, {
      styleIds: badIds,
      url: 'https://example.com/',
      flavor: 'mocha',
      accent: 'mauve',
    });
    expect(directBadRes).toMatchObject({ ok: true, css: '', bytes: 0 });
    expect(loader).not.toHaveBeenCalled();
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

  it('enforces least-privilege sender authorization on all privileged messages and strict payload validation in isExtMessage()', async () => {
    // Configure extension runtime.getURL so origin check runs against a real extension URL
    const chromeObj = (globalThis as Record<string, unknown>).chrome as {
      runtime: Record<string, unknown>;
    };
    chromeObj.runtime.getURL = (p: string) => `chrome-extension://catppuccin-test-id/${p}`;

    const contentSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      tab: { id: 1, url: 'https://github.com/catppuccin' },
      url: 'https://github.com/catppuccin',
      frameId: 0,
    };
    const externalWebSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      url: 'https://evil.example/page.html',
    };
    const foreignExtSender: BrowserMessageSender = {
      id: 'other-extension-id',
      url: 'chrome-extension://other-extension-id/popup.html',
    };
    const wrongIdSender: BrowserMessageSender = {
      id: 'spoofed-foreign-id',
      url: 'chrome-extension://catppuccin-test-id/ui/popup/popup.html',
    };
    const missingUrlSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
    };
    const ownPopupSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      url: 'chrome-extension://catppuccin-test-id/ui/popup/popup.html',
    };
    const optionsTabSender: BrowserMessageSender = {
      id: 'catppuccin-test-id',
      tab: {
        id: 5,
        url: 'chrome-extension://catppuccin-test-id/ui/options/options.html',
      },
      url: 'chrome-extension://catppuccin-test-id/ui/options/options.html',
    };

    const privilegedMessages = [
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
      { type: 'IMPORT_SETTINGS', json: '{}' },
      { type: 'EXPORT_SETTINGS' },
      { type: 'TOGGLE_SITE', hostname: 'github.com' },
      { type: 'GET_TAB_DIAGNOSTICS', tabId: 1 },
      { type: 'REAPPLY_THEME', tabId: 1 },
      { type: 'GET_ADAPTERS' },
    ] as const;

    for (const msg of privilegedMessages) {
      expect(isAuthorizedSender(msg.type, contentSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, externalWebSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, foreignExtSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, wrongIdSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, missingUrlSender)).toBe(false);
      expect(isAuthorizedSender(msg.type, ownPopupSender)).toBe(true);
      expect(isAuthorizedSender(msg.type, optionsTabSender)).toBe(true);

      const resFromContent = await handleRuntimeMessage(msg, contentSender);
      expect(resFromContent).toEqual({ ok: false, error: 'Unauthorized sender' });

      const resFromForeign = await handleRuntimeMessage(msg, foreignExtSender);
      expect(resFromForeign).toEqual({ ok: false, error: 'Unauthorized sender' });

      const resFromMissingUrl = await handleRuntimeMessage(msg, missingUrlSender);
      expect(resFromMissingUrl).toEqual({ ok: false, error: 'Unauthorized sender' });
    }

    // Options page hosted in a real tab (open_in_tab: true) MUST succeed on privileged saves!
    const optionsSave = await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' } },
      optionsTabSender,
    );
    expect(optionsSave.ok).toBe(true);

    // Content scripts ARE allowed read-only & own-frame messages
    expect(isAuthorizedSender('GET_SETTINGS', contentSender)).toBe(true);
    expect(isAuthorizedSender('GET_STYLE_CSS', contentSender)).toBe(true);
    expect(isAuthorizedSender('GET_FILE_ICONS_PACK', contentSender)).toBe(true);
    expect(isAuthorizedSender('INSERT_CSS_FALLBACK', contentSender)).toBe(true);
    expect(isAuthorizedSender('REMOVE_CSS_FALLBACK', contentSender)).toBe(true);

    const contentGetSettings = await handleRuntimeMessage({ type: 'GET_SETTINGS' }, contentSender);
    expect(contentGetSettings.ok).toBe(true);

    // Strict payload validation in isExtMessage()
    expect(isExtMessage(null)).toBe(false);
    expect(isExtMessage({ type: 'UNKNOWN_TYPE' })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: 'not-an-object' })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: [], replace: true })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' }, replace: 'yes' })).toBe(false);
    expect(isExtMessage({ type: 'UPDATE_SETTINGS', patch: { flavor: 'latte' }, replace: false })).toBe(true);
    expect(isExtMessage({ type: 'TOGGLE_SITE', tabId: -1 })).toBe(false);
    expect(isExtMessage({ type: 'TOGGLE_SITE', tabId: 1.5 })).toBe(false);
    expect(isExtMessage({ type: 'TOGGLE_SITE', hostname: 'github.com', enabled: false })).toBe(true);
    expect(isExtMessage({ type: 'IMPORT_SETTINGS', json: 123 })).toBe(false);
    expect(isExtMessage({ type: 'INSERT_CSS_FALLBACK', css: 'a{}', origin: 'INVALID' })).toBe(false);
    expect(isExtMessage({ type: 'INSERT_CSS_FALLBACK', css: 'a{}', origin: 'AUTHOR' })).toBe(true);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['github'],
        url: 'https://github.com/',
        flavor: 'invalid-flavor',
        accent: 'mauve',
      }),
    ).toBe(false);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['github'],
        url: 'https://github.com/',
        flavor: 'mocha',
        accent: 'not-an-accent',
      }),
    ).toBe(false);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['../secret'],
        url: 'https://github.com/',
        flavor: 'mocha',
        accent: 'mauve',
      }),
    ).toBe(false);
    expect(
      isExtMessage({
        type: 'GET_STYLE_CSS',
        styleIds: ['chess.com'],
        url: 'https://chess.com/',
        flavor: 'mocha',
        accent: 'mauve',
      }),
    ).toBe(true);
  });

  it('enforces strict receiver this-binding across browser-api.ts wrappers (zero Illegal invocation)', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const strictRuntime = {
      id: 'strict-this-id',
      getURL(p: string) {
        if (this !== strictRuntime) throw new TypeError('Illegal invocation');
        return `chrome-extension://strict-this-id/${p}`;
      },
      getManifest() {
        if (this !== strictRuntime) throw new TypeError('Illegal invocation');
        return { version: '1.2.0' };
      },
      openOptionsPage() {
        if (this !== strictRuntime) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
    };
    const strictSession = {
      get() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve({ ok: 1 });
      },
      set() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
      remove() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
      setAccessLevel() {
        if (this !== strictSession) throw new TypeError('Illegal invocation');
        return Promise.resolve();
      },
    };
    const strictPerms = {
      contains() {
        if (this !== strictPerms) throw new TypeError('Illegal invocation');
        return Promise.resolve(true);
      },
      request() {
        if (this !== strictPerms) throw new TypeError('Illegal invocation');
        return Promise.resolve(true);
      },
    };
    const strictCommands = {
      getAll() {
        if (this !== strictCommands) throw new TypeError('Illegal invocation');
        return Promise.resolve([{ name: 'toggle-site', shortcut: '⌥⇧C' }]);
      },
    };
    let executeScriptCalled = false;
    const strictScripting = {
      executeScript() {
        if (this !== strictScripting) throw new TypeError('Illegal invocation');
        executeScriptCalled = true;
        return Promise.resolve([]);
      },
    };
    (globalThis as Record<string, unknown>).chrome = {
      runtime: strictRuntime,
      storage: { session: strictSession },
      permissions: strictPerms,
      commands: strictCommands,
      scripting: strictScripting,
    };

    try {
      expect(runtimeApi.getURL('a')).toBe('chrome-extension://strict-this-id/a');
      expect(runtimeApi.getManifest().version).toBe('1.2.0');
      await runtimeApi.openOptionsPage();
      const sClient = getStorageSession();
      expect(sClient).not.toBeNull();
      expect(await sClient!.get('ok')).toEqual({ ok: 1 });
      await sClient!.set({ a: 1 });
      await sClient!.remove('a');
      await sClient!.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      expect(await hasHostPermissions()).toBe(true);
      expect(await requestHostPermissions()).toBe(true);
      expect(await getCommandShortcut('toggle-site')).toBe('⌥⇧C');
      await expect(
        scriptingApi.executeScript({ target: { tabId: 1 }, files: ['content.js'] }),
      ).resolves.toBeUndefined();
      expect(executeScriptCalled).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('keeps computeTabTitle() as Inactive (never Disabled) after receiving activeEngine=off diagnostics on enabled-but-unadapted tabs', () => {
    const offExampleDiag = {
      hostname: 'example.com',
      enabled: false,
      activeEngine: 'off' as const,
      adapterId: null,
      adapterName: null,
      flavor: 'mocha' as const,
      accent: 'mauve' as const,
      injectionMs: 0.2,
      styleBytes: 0,
      adaptiveNodesStyled: 0,
    };

    // 1. Site enabled + adaptiveFallback: false -> Inactive both before AND after diagnostics
    const adaptiveOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: false,
    };
    expect(computeTabTitle(adaptiveOffSettings, 'https://example.com/page', null)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );
    expect(computeTabTitle(adaptiveOffSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );

    // 2. Site enabled + mode: 'curated' on unadapted site -> Inactive both before AND after diagnostics
    const curatedOnlySiteSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'example.com': createDefaultSiteRule('example.com', { enabled: true, mode: 'curated' }),
      },
    };
    expect(computeTabTitle(curatedOnlySiteSettings, 'https://example.com/page', null)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );
    expect(computeTabTitle(curatedOnlySiteSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Inactive on example.com',
    );

    // 3. Disabled curated adapter + adaptiveFallback: false -> Inactive both before AND after diagnostics
    const disabledGhSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: false,
      disabledAdapters: ['github'],
    };
    const offGhDiag = { ...offExampleDiag, hostname: 'github.com' };
    expect(computeTabTitle(disabledGhSettings, 'https://github.com/org/repo', null)).toBe(
      'Catppuccin Web Theme — Inactive on github.com',
    );
    expect(computeTabTitle(disabledGhSettings, 'https://github.com/org/repo', offGhDiag)).toBe(
      'Catppuccin Web Theme — Inactive on github.com',
    );

    // 4. Actually disabled site rule -> Disabled; globally paused -> Paused
    const disabledSiteSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'example.com': createDefaultSiteRule('example.com', { enabled: false, mode: 'off' }),
      },
    };
    expect(computeTabTitle(disabledSiteSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Disabled on example.com',
    );
    const globalOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: false,
    };
    expect(computeTabTitle(globalOffSettings, 'https://example.com/page', offExampleDiag)).toBe(
      'Catppuccin Web Theme — Disabled globally',
    );
  });

  it('caches diagnostics-derived toolbar tooltips across tabs.onActivated/onUpdated and clears cleanly on navigation or tab removal', async () => {
    const titleCalls: Array<{ tabId: number; title: string }> = [];
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'r27-title-cache-ext', lastError: undefined },
      action: {
        setTitle: async (details: { tabId?: number; title: string }) => {
          if (typeof details.tabId === 'number') {
            titleCalls.push({ tabId: details.tabId, title: details.title });
          }
        },
        setBadgeText: async () => {},
      },
    };

    try {
      const bg = createBackgroundState();
      const autoSettings: ExtensionSettings = {
        ...createDefaultSettings(),
        autoSystemTheme: true,
        lightFlavor: 'latte',
        darkFlavor: 'mocha',
        accent: 'mauve',
      };
      const ghTab: BrowserTab = { id: 7, url: 'https://github.com/catppuccin/userstyle' };
      const ghLatteDiag = {
        hostname: 'github.com',
        enabled: true,
        activeEngine: 'curated' as const,
        adapterId: 'github',
        adapterName: 'GitHub',
        flavor: 'latte' as const,
        accent: 'mauve' as const,
        injectionMs: 0.8,
        styleBytes: 15000,
        adaptiveNodesStyled: 0,
      };

      // 1. Explicit diagnostics from GET_TAB_DIAGNOSTICS / REAPPLY_THEME sets resolved Latte • GitHub title & caches it
      await updateTitleForTabInState(bg, ghTab, autoSettings, ghLatteDiag);
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 7,
        title: 'Catppuccin Latte (Mauve) • GitHub — github.com',
      });

      // 2. Subsequent tabs.onActivated / tabs.onUpdated (diagnostics omitted) preserves exact title with 0 redundant IPC!
      const callsBeforeActivate = titleCalls.length;
      await updateTitleForTabInState(bg, ghTab, autoSettings);
      expect(titleCalls).toHaveLength(callsBeforeActivate);
      expect(bg.lastTitleByTab.get(7)).toBe('Catppuccin Latte (Mauve) • GitHub — github.com');

      // 3. Settings change (accent -> blue) invalidates non-nonThemeable cached diagnostics cleanly
      const blueAutoSettings: ExtensionSettings = { ...autoSettings, accent: 'blue' };
      await updateTitleForTabInState(bg, ghTab, blueAutoSettings);
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 7,
        title: 'Catppuccin Auto (System) (Blue) — github.com',
      });
      expect(bg.tabDiagnosticsCache.has(7)).toBe(false);

      // 4. nonThemeableDocument PDF tab preserves 'Inactive on example.com' across tabs.onActivated AND flavor changes
      const pdfTab: BrowserTab = { id: 8, url: 'https://example.com/report.pdf' };
      const pdfDiag = {
        hostname: 'example.com',
        enabled: false,
        activeEngine: 'off' as const,
        adapterId: null,
        adapterName: null,
        flavor: 'mocha' as const,
        accent: 'mauve' as const,
        injectionMs: 0,
        styleBytes: 0,
        adaptiveNodesStyled: 0,
        nonThemeableDocument: true,
      };
      const mochaSettings: ExtensionSettings = {
        ...createDefaultSettings(),
        adaptiveFallback: true,
      };
      const latteSettings: ExtensionSettings = { ...mochaSettings, flavor: 'latte' };

      await updateTitleForTabInState(bg, pdfTab, mochaSettings, pdfDiag);
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 8,
        title: 'Catppuccin Web Theme — Inactive on example.com',
      });

      // Preserved across tabs.onActivated AND flavor change (mocha -> latte)
      const callsBeforePdfChecks = titleCalls.length;
      await updateTitleForTabInState(bg, pdfTab, mochaSettings);
      await updateTitleForTabInState(bg, pdfTab, latteSettings);
      expect(titleCalls).toHaveLength(callsBeforePdfChecks);
      expect(bg.lastTitleByTab.get(8)).toBe('Catppuccin Web Theme — Inactive on example.com');

      // 5. Navigation to HTML URL OR clearTabDiagnosticsCacheForTab clears cache -> active theme tooltip restores!
      clearTabDiagnosticsCacheForTab(bg, 8);
      expect(bg.tabDiagnosticsCache.has(8)).toBe(false);
      await updateTitleForTabInState(
        bg,
        { id: 8, url: 'https://example.com/index.html' },
        latteSettings,
      );
      expect(titleCalls[titleCalls.length - 1]).toEqual({
        tabId: 8,
        title: 'Catppuccin Latte (Mauve) — example.com',
      });
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
    }
  });

  it('respects hostPermissionsGranted and browser-scoped restricted store hosts in computeTabTitle, toggle-site shortcut, and onPermissionsRemoved', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevBrowser = (globalThis as Record<string, unknown>).browser;
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: true,
      flavor: 'mocha',
      accent: 'mauve',
      autoSystemTheme: false,
    };
    const makeAdaptiveDiag = (hostname: string): PageDiagnostics => ({
      hostname,
      enabled: true,
      activeEngine: 'adaptive',
      adapterId: null,
      adapterName: null,
      flavor: 'mocha',
      accent: 'mauve',
      injectionMs: 1.0,
      styleBytes: 1200,
      adaptiveNodesStyled: 10,
    });

    try {
      // 1. Direct computeTabTitle checks on Chrome vs Firefox
      delete (globalThis as Record<string, unknown>).browser;
      (globalThis as Record<string, unknown>).chrome = { runtime: { id: 'r30-chrome-ext' } };

      // Ungranted host permissions (!diagnostics && !hostPermissionsGranted) -> 'Site access needed'
      expect(computeTabTitle(settings, 'https://example.com/', null, false)).toBe(
        'Catppuccin Web Theme — Site access needed',
      );
      // Active diagnostics take precedence cleanly
      expect(
        computeTabTitle(settings, 'https://example.com/', makeAdaptiveDiag('example.com'), false),
      ).toBe('Catppuccin Mocha (Mauve) • Adaptive — example.com');

      // Chrome: chromewebstore.google.com restricted when !diagnostics; active if diagnostics !== null; AMO unrestricted
      expect(
        computeTabTitle(
          settings,
          'https://chromewebstore.google.com/detail/catppuccin/abc',
          null,
          true,
        ),
      ).toBe('Catppuccin Web Theme — Inactive on chromewebstore.google.com');
      expect(
        computeTabTitle(
          settings,
          'https://chromewebstore.google.com/detail/catppuccin/abc',
          makeAdaptiveDiag('chromewebstore.google.com'),
          true,
        ),
      ).toBe('Catppuccin Mocha (Mauve) • Adaptive — chromewebstore.google.com');
      expect(
        computeTabTitle(settings, 'https://addons.mozilla.org/en-US/firefox/', null, true),
      ).toBe('Catppuccin Mocha (Mauve) — addons.mozilla.org');

      // Firefox: addons.mozilla.org restricted when !diagnostics; active if diagnostics !== null; CWS unrestricted
      (globalThis as Record<string, unknown>).browser = {
        runtime: {
          id: 'r30-firefox-ext',
          getBrowserInfo: async () => ({ name: 'Firefox' }),
        },
      };
      expect(
        computeTabTitle(settings, 'https://addons.mozilla.org/en-US/firefox/', null, true),
      ).toBe('Catppuccin Web Theme — Inactive on addons.mozilla.org');
      expect(
        computeTabTitle(
          settings,
          'https://addons.mozilla.org/en-US/firefox/',
          makeAdaptiveDiag('addons.mozilla.org'),
          true,
        ),
      ).toBe('Catppuccin Mocha (Mauve) • Adaptive — addons.mozilla.org');
      expect(
        computeTabTitle(
          settings,
          'https://chromewebstore.google.com/detail/catppuccin/abc',
          null,
          true,
        ),
      ).toBe('Catppuccin Mocha (Mauve) — chromewebstore.google.com');

      // 2. Chrome initBackground(): toggle-site shortcut ignores chromewebstore.google.com (0 siteRules persisted)
      //    while still toggling ordinary web hosts
      delete (globalThis as Record<string, unknown>).browser;
      resetSettingsCache();
      const chromeLocalStore: Record<string, unknown> = { [STORAGE_KEY]: settings };
      let chromeStorageSetCalls = 0;
      const chromeCommandListeners: Array<(command: string, tab?: BrowserTab) => void> = [];
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          id: 'r30-chrome-cmd-ext',
          getURL: (p: string) => `chrome-extension://r30-chrome-cmd-ext/${p}`,
          onInstalled: { addListener: () => {} },
          onStartup: { addListener: () => {} },
          onMessage: { addListener: () => {} },
        },
        storage: {
          local: {
            get: async () => ({ ...chromeLocalStore }),
            set: async (items: Record<string, unknown>) => {
              chromeStorageSetCalls++;
              Object.assign(chromeLocalStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        permissions: {
          contains: async () => true,
          onAdded: { addListener: () => {}, removeListener: () => {} },
          onRemoved: { addListener: () => {}, removeListener: () => {} },
        },
        tabs: {
          query: async () => [],
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
        },
        action: { setBadgeText: async () => {}, setTitle: async () => {} },
        commands: {
          onCommand: {
            addListener: (fn: (command: string, tab?: BrowserTab) => void) => {
              chromeCommandListeners.push(fn);
            },
          },
        },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };

      vi.resetModules();
      const freshChromeBg = await import('../src/background/testing');
      freshChromeBg.initBackground();
      expect(chromeCommandListeners.length).toBeGreaterThan(0);

      chromeCommandListeners[chromeCommandListeners.length - 1]!(
        'toggle-site',
        { id: 10, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(chromeStorageSetCalls).toBe(0);
      expect((chromeLocalStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});

      // Control: ordinary host toggles cleanly
      chromeCommandListeners[chromeCommandListeners.length - 1]!(
        'toggle-site',
        { id: 11, url: 'https://example.com/docs' },
      );
      await vi.waitFor(
        () => {
          expect(
            (chromeLocalStore[STORAGE_KEY] as ExtensionSettings).siteRules['example.com']?.enabled,
          ).toBe(false);
        },
        { timeout: 2000, interval: 5 },
      );

      // 3. Firefox initBackground(): toggle-site shortcut ignores addons.mozilla.org (0 siteRules persisted)
      //    AND onPermissionsRemoved clears tabDiagnosticsCache + refreshes open tab titles to 'Site access needed'!
      const ffLocalStore: Record<string, unknown> = { [STORAGE_KEY]: settings };
      let ffStorageSetCalls = 0;
      let ffHostPermsGranted = true;
      const ffOpenTabs: BrowserTab[] = [
        { id: 21, url: 'https://github.com/catppuccin/userstyle' },
      ];
      const ffTitleCalls: Array<{ tabId?: number; title: string }> = [];
      const ffCommandListeners: Array<(command: string, tab?: BrowserTab) => void> = [];
      const ffPermsRemovedListeners: Array<(perms: { origins?: string[] }) => void> = [];
      const ffApi = {
        runtime: {
          id: 'r30-firefox-cmd-ext',
          getURL: (p: string) => `moz-extension://r30-firefox-cmd-ext/${p}`,
          getBrowserInfo: async () => ({ name: 'Firefox' }),
          onInstalled: { addListener: () => {} },
          onStartup: { addListener: () => {} },
          onMessage: { addListener: () => {} },
        },
        storage: {
          local: {
            get: async () => ({ ...ffLocalStore }),
            set: async (items: Record<string, unknown>) => {
              ffStorageSetCalls++;
              Object.assign(ffLocalStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        permissions: {
          contains: async () => ffHostPermsGranted,
          onAdded: { addListener: () => {}, removeListener: () => {} },
          onRemoved: {
            addListener: (fn: (perms: { origins?: string[] }) => void) => {
              ffPermsRemovedListeners.push(fn);
            },
            removeListener: () => {},
          },
        },
        tabs: {
          query: async () => ffOpenTabs,
          onActivated: { addListener: () => {} },
          onRemoved: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
        },
        action: {
          setBadgeText: async () => {},
          setTitle: async (details: { tabId?: number; title: string }) => {
            ffTitleCalls.push(details);
          },
        },
        commands: {
          onCommand: {
            addListener: (fn: (command: string, tab?: BrowserTab) => void) => {
              ffCommandListeners.push(fn);
            },
          },
        },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };
      (globalThis as Record<string, unknown>).chrome = ffApi;
      (globalThis as Record<string, unknown>).browser = ffApi;

      vi.resetModules();
      const freshFfBg = await import('../src/background/testing');
      const freshFfScriptSync = await import('../src/background/script-sync');
      freshFfBg.initBackground();
      expect(ffCommandListeners.length).toBeGreaterThan(0);
      expect(ffPermsRemovedListeners.length).toBeGreaterThan(0);

      // toggle-site on addons.mozilla.org -> ignored (0 storage writes, 0 siteRules persisted)
      ffCommandListeners[ffCommandListeners.length - 1]!(
        'toggle-site',
        { id: 20, url: 'https://addons.mozilla.org/en-US/firefox/addon/catppuccin/' },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(ffStorageSetCalls).toBe(0);
      expect((ffLocalStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});

      // Seed active diagnostics cache for tab 21, then revoke host permissions via onPermissionsRemoved
      await freshFfScriptSync.updateTitleForTabInState(
        freshFfBg.backgroundState,
        ffOpenTabs[0]!,
        settings,
        {
          hostname: 'github.com',
          enabled: true,
          activeEngine: 'curated',
          adapterId: 'github',
          adapterName: 'GitHub',
          flavor: 'mocha',
          accent: 'mauve',
          injectionMs: 0.9,
          styleBytes: 12000,
          adaptiveNodesStyled: 0,
        },
      );
      expect(freshFfBg.backgroundState.tabDiagnosticsCache.has(21)).toBe(true);
      expect(ffTitleCalls[ffTitleCalls.length - 1]).toEqual({
        tabId: 21,
        title: 'Catppuccin Mocha (Mauve) • GitHub — github.com',
      });

      ffHostPermsGranted = false;
      ffPermsRemovedListeners[ffPermsRemovedListeners.length - 1]!({
        origins: ['http://*/*', 'https://*/*'],
      });

      await vi.waitFor(
        () => {
          expect(freshFfBg.backgroundState.tabDiagnosticsCache.size).toBe(0);
          expect(ffTitleCalls[ffTitleCalls.length - 1]).toEqual({
            tabId: 21,
            title: 'Catppuccin Web Theme — Site access needed',
          });
        },
        { timeout: 2000, interval: 5 },
      );
    } finally {
      resetSettingsCache();
      vi.resetModules();
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      if (prevBrowser === undefined) {
        delete (globalThis as Record<string, unknown>).browser;
      } else {
        (globalThis as Record<string, unknown>).browser = prevBrowser;
      }
    }
  });

  it('rejects TOGGLE_SITE on browser-restricted store hosts via explicit hostname or tabId with 0 storage writes', async () => {
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const prevBrowser = (globalThis as Record<string, unknown>).browser;
    const baseSettings = createDefaultSettings();

    try {
      // 1. Chrome: explicit hostname & tabId pointing to chromewebstore.google.com rejected with 0 writes
      delete (globalThis as Record<string, unknown>).browser;
      resetSettingsCache();
      const chromeStore: Record<string, unknown> = { [STORAGE_KEY]: baseSettings };
      let chromeSetCalls = 0;
      const chromeExtId = 'r32-chrome-toggle-ext';
      const chromePopupSender: BrowserMessageSender = {
        id: chromeExtId,
        url: `chrome-extension://${chromeExtId}/ui/popup/popup.html`,
      };
      (globalThis as Record<string, unknown>).chrome = {
        runtime: {
          id: chromeExtId,
          getURL: (p: string) => `chrome-extension://${chromeExtId}/${p}`,
          lastError: undefined,
        },
        storage: {
          local: {
            get: async () => ({ ...chromeStore }),
            set: async (items: Record<string, unknown>) => {
              chromeSetCalls++;
              Object.assign(chromeStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        tabs: {
          get: async (tabId: number) =>
            tabId === 81
              ? { id: 81, url: 'https://chromewebstore.google.com/detail/catppuccin/abc' }
              : undefined,
          query: async () => [],
        },
        action: { setBadgeText: async () => {}, setTitle: async () => {} },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };

      const chromeBg = createBackgroundState();
      expect(
        await handleRuntimeMessageInState(
          chromeBg,
          { type: 'TOGGLE_SITE', hostname: 'chromewebstore.google.com', enabled: false },
          chromePopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(
        await handleRuntimeMessageInState(
          chromeBg,
          { type: 'TOGGLE_SITE', tabId: 81, enabled: false },
          chromePopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(chromeSetCalls).toBe(0);
      expect((chromeStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});

      // 2. Firefox: explicit hostname & tabId pointing to addons.mozilla.org rejected with 0 writes
      resetSettingsCache();
      const ffStore: Record<string, unknown> = { [STORAGE_KEY]: baseSettings };
      let ffSetCalls = 0;
      const ffExtId = 'r32-firefox-toggle-ext';
      const ffPopupSender: BrowserMessageSender = {
        id: ffExtId,
        url: `moz-extension://${ffExtId}/ui/popup/popup.html`,
      };
      const ffApi = {
        runtime: {
          id: ffExtId,
          getURL: (p: string) => `moz-extension://${ffExtId}/${p}`,
          lastError: undefined,
          getBrowserInfo: async () => ({ name: 'Firefox' }),
        },
        storage: {
          local: {
            get: async () => ({ ...ffStore }),
            set: async (items: Record<string, unknown>) => {
              ffSetCalls++;
              Object.assign(ffStore, items);
            },
            remove: async () => {},
          },
          onChanged: { addListener: () => {}, removeListener: () => {} },
        },
        tabs: {
          get: async (tabId: number) =>
            tabId === 82
              ? { id: 82, url: 'https://addons.mozilla.org/en-US/firefox/addon/catppuccin/' }
              : undefined,
          query: async () => [],
        },
        action: { setBadgeText: async () => {}, setTitle: async () => {} },
        scripting: {
          getRegisteredContentScripts: async () => [],
          registerContentScripts: async () => {},
          updateContentScripts: async () => {},
          unregisterContentScripts: async () => {},
        },
      };
      (globalThis as Record<string, unknown>).chrome = ffApi;
      (globalThis as Record<string, unknown>).browser = ffApi;

      const ffBg = createBackgroundState();
      expect(
        await handleRuntimeMessageInState(
          ffBg,
          { type: 'TOGGLE_SITE', hostname: 'addons.mozilla.org', enabled: false },
          ffPopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(
        await handleRuntimeMessageInState(
          ffBg,
          { type: 'TOGGLE_SITE', tabId: 82, enabled: false },
          ffPopupSender,
        ),
      ).toEqual({ ok: false, error: 'Browser policy prevents theming this page.' });
      expect(ffSetCalls).toBe(0);
      expect((ffStore[STORAGE_KEY] as ExtensionSettings).siteRules).toEqual({});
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
});
