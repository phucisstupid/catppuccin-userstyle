import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADAPTER_METADATA } from '../src/adapters/metadata';
import {
  sanitizeCustomCss,
  stripRemoteCssImports,
  stripRemoteCssUrls,
} from '../src/shared/css-sanitize';
import {
  computeAdaptiveExcludeMatches,
  computePrepaintMatchPatterns,
} from '../src/shared/prepaint';
import {
  DEFAULT_SETTINGS,
  EXPORT_SCHEMA,
  MAX_CUSTOM_CSS_BYTES,
  MAX_IMPORT_JSON_BYTES,
  SETTINGS_VERSION,
  STORAGE_KEY,
  createDefaultSettings,
  createDefaultSiteRule,
} from '../src/shared/defaults';
import {
  MAX_SETTINGS_STORAGE_BYTES,
  cloneSettings,
  exportSettingsJson,
  extractHostnameFromUrl,
  findMatchingSiteRule,
  importSettingsJson,
  isThemeableUrl,
  loadSettings,
  migrateSettings,
  normalizeHostname,
  removeSiteRule,
  resetSettingsCache,
  resolveEffectiveConfig,
  sanitizeSiteRule,
  saveSettings,
  subscribeSettings,
  toggleSiteEnabled,
  updateSettings,
  upsertSiteRule,
} from '../src/shared/storage';
import type { ExtensionSettings, SiteRule } from '../src/shared/types';

// ---------------------------------------------------------------------------
// Minimal in-memory Chrome MV3 storage.local mock
// ---------------------------------------------------------------------------

interface MockStorageHarness {
  store: Record<string, unknown>;
  fireOnChanged(
    changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
    areaName?: string,
  ): void;
  cleanup(): void;
}

function installMockChromeStorage(): MockStorageHarness {
  const store: Record<string, unknown> = {};
  const listeners = new Set<
    (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
  >();

  const prevChrome = (globalThis as Record<string, unknown>).chrome;
  const prevBrowser = (globalThis as Record<string, unknown>).browser;

  delete (globalThis as Record<string, unknown>).browser;
  (globalThis as Record<string, unknown>).chrome = {
    runtime: { id: 'test-extension-id' },
    storage: {
      local: {
        get(
          keys: string | string[] | Record<string, unknown> | null,
          cb?: (items: Record<string, unknown>) => void,
        ) {
          let result: Record<string, unknown> = {};
          if (keys === null || keys === undefined) {
            result = { ...store };
          } else if (typeof keys === 'string') {
            if (keys in store) result[keys] = store[keys];
          } else if (Array.isArray(keys)) {
            for (const k of keys) {
              if (k in store) result[k] = store[k];
            }
          } else {
            for (const [k, def] of Object.entries(keys)) {
              result[k] = k in store ? store[k] : def;
            }
          }
          if (cb) {
            cb(result);
            return undefined;
          }
          return Promise.resolve(result);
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
        addListener(
          fn: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
            area: string,
          ) => void,
        ) {
          listeners.add(fn);
        },
        removeListener(
          fn: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
            area: string,
          ) => void,
        ) {
          listeners.delete(fn);
        },
      },
    },
  };

  return {
    store,
    fireOnChanged(changes, areaName = 'local') {
      for (const fn of listeners) {
        fn(changes, areaName);
      }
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
}

describe('defaults and cloning', () => {
  it('returns fresh deep copies from createDefaultSettings without mutating DEFAULT_SETTINGS', () => {
    const a = createDefaultSettings();
    const b = createDefaultSettings();

    expect(a).toEqual(DEFAULT_SETTINGS);
    expect(a.version).toBe(SETTINGS_VERSION);
    expect(a).not.toBe(b);

    a.disabledAdapters.push('github');
    a.siteRules['github.com'] = createDefaultSiteRule('github.com', { enabled: false });

    expect(b.disabledAdapters).toEqual([]);
    expect(b.siteRules).toEqual({});
    expect(DEFAULT_SETTINGS.disabledAdapters).toEqual([]);
    expect(DEFAULT_SETTINGS.siteRules).toEqual({});
  });

  it('creates site rules with optional overrides only when provided', () => {
    const minimal = createDefaultSiteRule('github.com');
    expect(minimal).toEqual({
      hostname: 'github.com',
      enabled: true,
      mode: 'auto',
    });
    expect('flavor' in minimal).toBe(false);
    expect('accent' in minimal).toBe(false);
    expect('customCss' in minimal).toBe(false);

    const rich = createDefaultSiteRule('github.com', {
      enabled: false,
      mode: 'curated',
      flavor: 'latte',
      accent: 'blue',
      customCss: 'body { opacity: 1; }',
    });
    expect(rich).toEqual({
      hostname: 'github.com',
      enabled: false,
      mode: 'curated',
      flavor: 'latte',
      accent: 'blue',
      customCss: 'body { opacity: 1; }',
    });
  });

  it('deep-clones settings including nested siteRules and disabledAdapters', () => {
    const original = createDefaultSettings();
    original.disabledAdapters.push('twitter');
    original.siteRules['github.com'] = createDefaultSiteRule('github.com', {
      flavor: 'frappe',
    });

    const cloned = cloneSettings(original);
    cloned.disabledAdapters.push('reddit');
    cloned.siteRules['github.com']!.flavor = 'mocha';

    expect(original.disabledAdapters).toEqual(['twitter']);
    expect(original.siteRules['github.com']?.flavor).toBe('frappe');
  });
});

describe('hostname normalization & URL filtering', () => {
  it('identifies themeable http/https URLs only', () => {
    expect(isThemeableUrl('https://github.com/catppuccin')).toBe(true);
    expect(isThemeableUrl('http://localhost:3000/app')).toBe(true);
    expect(isThemeableUrl('chrome://extensions')).toBe(false);
    expect(isThemeableUrl('about:debugging')).toBe(false);
    expect(isThemeableUrl('moz-extension://abc/options.html')).toBe(false);
    expect(isThemeableUrl('file:///Users/test/index.html')).toBe(false);
    expect(isThemeableUrl('')).toBe(false);
    expect(isThemeableUrl(undefined)).toBe(false);
  });

  it('normalizes raw hostnames and URLs safely', () => {
    expect(normalizeHostname('  GitHub.COM.  ')).toBe('github.com');
    expect(normalizeHostname('https://Gist.GitHub.com:443/user/id?a=1#top')).toBe(
      'gist.github.com',
    );
    expect(normalizeHostname('localhost:8080/dashboard')).toBe('localhost');
    expect(normalizeHostname('example.com/path/to/page')).toBe('example.com');
    expect(normalizeHostname('127.0.0.1:5173')).toBe('127.0.0.1');

    // Non-web schemes & invalid inputs
    expect(normalizeHostname('chrome://settings')).toBe('');
    expect(normalizeHostname('javascript:alert(1)')).toBe('');
    expect(normalizeHostname('about:blank')).toBe('');
    expect(normalizeHostname('data:text/html,hello')).toBe('');
    expect(normalizeHostname('mailto:user@example.com')).toBe('');
    expect(normalizeHostname('example.com:0')).toBe('');
    expect(normalizeHostname('example.com:70000')).toBe('');
    expect(normalizeHostname('example.com:abc')).toBe('');
    expect(normalizeHostname('file:///etc/hosts')).toBe('');
    expect(normalizeHostname('   ')).toBe('');
    expect(normalizeHostname('bad host name')).toBe('');
    expect(normalizeHostname('-invalid.com')).toBe('');
    expect(normalizeHostname('__proto__')).toBe('');
    expect(normalizeHostname('constructor')).toBe('');
    expect(normalizeHostname('prototype')).toBe('');
    expect(normalizeHostname(`${'a'.repeat(254)}.com`)).toBe('');
  });

  it('extracts hostnames only from themeable URLs', () => {
    expect(extractHostnameFromUrl('https://News.YCombinator.com/newest')).toBe(
      'news.ycombinator.com',
    );
    expect(extractHostnameFromUrl('chrome://extensions')).toBe('');
    expect(extractHostnameFromUrl(undefined)).toBe('');
  });
});

describe('site rule matching (exact and parent-domain)', () => {
  const rules: Record<string, SiteRule> = {
    'github.com': createDefaultSiteRule('github.com', { flavor: 'frappe' }),
    'docs.github.com': createDefaultSiteRule('docs.github.com', { flavor: 'latte' }),
    '127.0.0.1': createDefaultSiteRule('127.0.0.1', { enabled: false }),
    '0.0.1': createDefaultSiteRule('0.0.1', { flavor: 'macchiato' }),
    com: createDefaultSiteRule('com', { enabled: false }),
  };

  it('matches exact host before parent domain', () => {
    const exact = findMatchingSiteRule(rules, 'docs.github.com');
    expect(exact?.host).toBe('docs.github.com');
    expect(exact?.rule.flavor).toBe('latte');
  });

  it('falls back to parent domain for subdomains (gist.github.com -> github.com)', () => {
    const parent = findMatchingSiteRule(rules, 'gist.github.com');
    expect(parent?.host).toBe('github.com');
    expect(parent?.rule.flavor).toBe('frappe');

    const deep = findMatchingSiteRule(rules, 'raw.usercontent.github.com');
    expect(deep?.host).toBe('github.com');
  });

  it('does not match single-label TLDs, sibling suffix domains, or parent labels of IPv4', () => {
    expect(findMatchingSiteRule(rules, 'mygithub.com')).toBeNull();
    expect(findMatchingSiteRule(rules, 'unmatched.com')).toBeNull();
    expect(findMatchingSiteRule(rules, '10.0.0.1')).toBeNull();
    expect(findMatchingSiteRule(rules, '127.0.0.1')?.host).toBe('127.0.0.1');
    expect(findMatchingSiteRule(rules, 'localhost')).toBeNull();
  });
});

describe('schema migration and sanitization', () => {
  it('returns defaults for null, primitive, or array inputs', () => {
    expect(migrateSettings(null)).toEqual(createDefaultSettings());
    expect(migrateSettings(undefined)).toEqual(createDefaultSettings());
    expect(migrateSettings('invalid')).toEqual(createDefaultSettings());
    expect(migrateSettings([])).toEqual(createDefaultSettings());
  });

  it('sanitizes invalid fields, deduplicates disabledAdapters, caps customCss, and blocks prototype pollution', () => {
    const oversizedCss = 'a'.repeat(MAX_CUSTOM_CSS_BYTES + 500);
    const raw = JSON.parse(
      JSON.stringify({
        globalEnabled: 'yes',
        flavor: 'invalid-flavor',
        autoSystemTheme: true,
        lightFlavor: 'frappe',
        darkFlavor: 'bad',
        accent: 'neon',
        oledCrust: true,
        disabledAdapters: [' github ', 'github', '', 123, 'x'.repeat(65), 'reddit'],
        siteRules: {
          'GitHub.COM': {
            enabled: false,
            mode: 'curated',
            flavor: 'macchiato',
            accent: 'peach',
            customCss: oversizedCss,
          },
          'bad..host!!': { enabled: false, mode: 'off' },
          'example.org': {
            enabled: 'nope',
            mode: 'unknown',
            flavor: 'nope',
            accent: 'nope',
            customCss: '',
          },
        },
        version: 0,
      }),
    ) as Record<string, unknown>;

    // Inject __proto__ as an own property via JSON.parse
    const withProto = JSON.parse(
      '{"flavor":"latte","siteRules":{"__proto__":{"enabled":false},"constructor":{"enabled":false},"prototype":{"enabled":false},"valid.dev":{"enabled":true,"mode":"adaptive"}}}',
    );
    const protoSafe = migrateSettings(withProto);
    expect(Object.keys(protoSafe.siteRules)).toEqual(['valid.dev']);
    expect(({} as Record<string, unknown>).enabled).toBeUndefined();

    const migrated = migrateSettings(raw);
    expect(migrated.globalEnabled).toBe(DEFAULT_SETTINGS.globalEnabled);
    expect(migrated.flavor).toBe(DEFAULT_SETTINGS.flavor);
    expect(migrated.autoSystemTheme).toBe(true);
    expect(migrated.lightFlavor).toBe('frappe');
    expect(migrated.darkFlavor).toBe(DEFAULT_SETTINGS.darkFlavor);
    expect(migrated.accent).toBe(DEFAULT_SETTINGS.accent);
    expect(migrated.oledCrust).toBe(true);
    expect(migrated.disabledAdapters).toEqual(['github', 'reddit']);
    expect(migrated.version).toBe(SETTINGS_VERSION);

    expect(migrated.siteRules['github.com']?.enabled).toBe(false);
    expect(migrated.siteRules['github.com']?.mode).toBe('curated');
    expect(migrated.siteRules['github.com']?.flavor).toBe('macchiato');
    expect(migrated.siteRules['github.com']?.accent).toBe('peach');
    expect(migrated.siteRules['github.com']?.customCss?.length).toBe(MAX_CUSTOM_CSS_BYTES);

    expect(migrated.siteRules['example.org']).toEqual({
      hostname: 'example.org',
      enabled: true,
      mode: 'auto',
    });
    expect(Object.keys(migrated.siteRules)).toEqual(['github.com', 'example.org']);
  });

  it('returns null from sanitizeSiteRule for invalid host or non-object rule', () => {
    expect(sanitizeSiteRule('', { enabled: true })).toBeNull();
    expect(sanitizeSiteRule('github.com', null)).toBeNull();
    expect(sanitizeSiteRule('github.com', [])).toBeNull();
  });
});

describe('resolveEffectiveConfig', () => {
  it('disables theming when globalEnabled is false even if site rule is enabled', () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      globalEnabled: false,
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: true, mode: 'curated' }),
      },
    };
    const cfg = resolveEffectiveConfig(settings, 'github.com', true);
    expect(cfg.enabled).toBe(false);
    expect(cfg.matchedRuleHost).toBe('github.com');
  });

  it('disables theming when site rule is disabled or mode is off', () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', { enabled: false }),
        'reddit.com': createDefaultSiteRule('reddit.com', { enabled: true, mode: 'off' }),
      },
    };

    expect(resolveEffectiveConfig(settings, 'github.com', true).enabled).toBe(false);
    expect(resolveEffectiveConfig(settings, 'gist.github.com', true).enabled).toBe(false);
    expect(resolveEffectiveConfig(settings, 'reddit.com', true).enabled).toBe(false);
    expect(resolveEffectiveConfig(settings, 'example.com', true).enabled).toBe(true);
  });

  it('switches between lightFlavor and darkFlavor when autoSystemTheme is enabled', () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'frappe',
      autoSystemTheme: true,
      lightFlavor: 'latte',
      darkFlavor: 'macchiato',
      oledCrust: true,
    };

    const lightCfg = resolveEffectiveConfig(settings, 'example.com', false);
    expect(lightCfg.flavor).toBe('latte');
    expect(lightCfg.isDark).toBe(false);
    expect(lightCfg.oledCrust).toBe(false); // OLED crust never active on light flavor

    const darkCfg = resolveEffectiveConfig(settings, 'example.com', true);
    expect(darkCfg.flavor).toBe('macchiato');
    expect(darkCfg.isDark).toBe(true);
    expect(darkCfg.oledCrust).toBe(true);
  });

  it('applies per-site flavor, accent, mode, and customCss overrides over parent & global defaults', () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'mocha',
      accent: 'mauve',
      autoSystemTheme: true,
      lightFlavor: 'latte',
      darkFlavor: 'mocha',
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', {
          flavor: 'frappe',
          accent: 'peach',
          mode: 'curated',
          customCss: 'body { color: var(--ctp-text); }',
        }),
      },
    };

    const cfg = resolveEffectiveConfig(settings, 'gist.github.com', false);
    expect(cfg.enabled).toBe(true);
    expect(cfg.matchedRuleHost).toBe('github.com');
    expect(cfg.flavor).toBe('frappe');
    expect(cfg.isDark).toBe(true);
    expect(cfg.accent).toBe('peach');
    expect(cfg.mode).toBe('curated');
    expect(cfg.customCss).toBe('body { color: var(--ctp-text); }');
  });
});

describe('JSON export and import sanitization', () => {
  it('round-trips settings via exportSettingsJson and importSettingsJson', () => {
    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'macchiato',
      accent: 'teal',
      oledCrust: true,
      disabledAdapters: ['twitter', 'discord'],
      siteRules: {
        'github.com': createDefaultSiteRule('github.com', {
          flavor: 'latte',
          accent: 'blue',
          mode: 'curated',
          customCss: '.header { border-radius: 8px; }',
        }),
      },
    };

    const json = exportSettingsJson(settings);
    const parsedEnvelope = JSON.parse(json) as Record<string, unknown>;
    expect(parsedEnvelope.schema).toBe(EXPORT_SCHEMA);
    expect(parsedEnvelope.version).toBe(SETTINGS_VERSION);
    expect(typeof parsedEnvelope.exportedAt).toBe('string');

    const imported = importSettingsJson(json);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.settings).toEqual(settings);
    }
  });

  it('accepts a raw ExtensionSettings JSON object without an envelope', () => {
    const res = importSettingsJson(
      JSON.stringify({ flavor: 'latte', accent: 'sapphire', oledCrust: false }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.settings.flavor).toBe('latte');
      expect(res.settings.accent).toBe('sapphire');
      expect(res.settings.version).toBe(SETTINGS_VERSION);
    }
  });

  it('cleanly rejects empty, invalid JSON, oversized, wrong-schema, and unrelated JSON payloads', () => {
    expect(importSettingsJson('').ok).toBe(false);
    expect(importSettingsJson('   ').ok).toBe(false);
    expect(importSettingsJson('{not valid json').ok).toBe(false);
    expect(importSettingsJson('[]').ok).toBe(false);
    expect(importSettingsJson('"hello"').ok).toBe(false);
    expect(importSettingsJson('null').ok).toBe(false);
    expect(importSettingsJson('{"foo":"bar"}').ok).toBe(false);

    const wrongSchema = importSettingsJson(
      JSON.stringify({ schema: 'other-extension', settings: { flavor: 'mocha' } }),
    );
    expect(wrongSchema.ok).toBe(false);
    if (!wrongSchema.ok) {
      expect(wrongSchema.error).toContain('Unsupported settings schema');
    }

    const badEnvelopeSettings = importSettingsJson(
      JSON.stringify({ schema: EXPORT_SCHEMA, settings: 'not-an-object' }),
    );
    expect(badEnvelopeSettings.ok).toBe(false);

    const oversized = importSettingsJson(' '.repeat(MAX_IMPORT_JSON_BYTES + 10));
    expect(oversized.ok).toBe(false);

    // UTF-8 byte cap (NOT UTF-16 .length): 200,000 3-byte CJK chars = 200,000 UTF-16 units (< 512 KiB)
    // but 600,000+ UTF-8 bytes (> MAX_IMPORT_JSON_BYTES = 524,288 bytes) -> MUST be rejected!
    const multiBytePayload = JSON.stringify({
      flavor: 'mocha',
      siteRules: {
        'cjk.example': {
          enabled: true,
          mode: 'auto',
          customCss: `/* ${'漢'.repeat(200_000)} */`,
        },
      },
    });
    expect(multiBytePayload.length).toBeLessThan(MAX_IMPORT_JSON_BYTES);
    expect(new TextEncoder().encode(multiBytePayload).byteLength).toBeGreaterThan(
      MAX_IMPORT_JSON_BYTES,
    );
    const oversizedUtf8 = importSettingsJson(multiBytePayload);
    expect(oversizedUtf8.ok).toBe(false);
    if (!oversizedUtf8.ok) {
      expect(oversizedUtf8.error).toContain('exceeds maximum allowed size');
    }
  });
});

describe('async storage operations and subscriptions', () => {
  let harness: MockStorageHarness;

  beforeEach(() => {
    resetSettingsCache();
    harness = installMockChromeStorage();
  });

  afterEach(() => {
    resetSettingsCache();
    harness.cleanup();
  });

  it('loads defaults when storage is empty, persists updates, and notifies subscribers', async () => {
    const listener = vi.fn();
    const unsub = subscribeSettings(listener);

    const initial = await loadSettings();
    expect(initial).toEqual(createDefaultSettings());

    const updated = await updateSettings({ flavor: 'frappe', accent: 'sky' });
    expect(updated.flavor).toBe('frappe');
    expect(updated.accent).toBe('sky');
    expect((harness.store[STORAGE_KEY] as ExtensionSettings).flavor).toBe('frappe');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]?.[0]?.flavor).toBe('frappe');

    // Replace mode resets unspecified fields back to defaults
    const replaced = await updateSettings({ flavor: 'latte' }, true);
    expect(replaced.flavor).toBe('latte');
    expect(replaced.accent).toBe(DEFAULT_SETTINGS.accent);

    unsub();
  });

  it('upserts, clears optional overrides, removes, and toggles site rules cleanly', async () => {
    await saveSettings(createDefaultSettings());

    const withRule = await upsertSiteRule('GitHub.com', {
      flavor: 'latte',
      accent: 'blue',
      customCss: 'body { background: var(--ctp-base); }',
    });
    expect(withRule.siteRules['github.com']).toEqual({
      hostname: 'github.com',
      enabled: true,
      mode: 'auto',
      flavor: 'latte',
      accent: 'blue',
      customCss: 'body { background: var(--ctp-base); }',
    });

    // Clearing optional overrides with explicit undefined / blank customCss
    const cleared = await upsertSiteRule('github.com', {
      flavor: undefined,
      accent: undefined,
      customCss: '   ',
    });
    expect(cleared.siteRules['github.com']).toEqual({
      hostname: 'github.com',
      enabled: true,
      mode: 'auto',
    });

    // Toggle off github.com, then toggle gist.github.com -> creates enabled exact override
    const offRes = await toggleSiteEnabled('github.com');
    expect(offRes.enabled).toBe(false);
    expect(offRes.settings.siteRules['github.com']?.enabled).toBe(false);

    const subOnRes = await toggleSiteEnabled('gist.github.com');
    expect(subOnRes.hostname).toBe('gist.github.com');
    expect(subOnRes.enabled).toBe(true);
    expect(subOnRes.settings.siteRules['gist.github.com']?.enabled).toBe(true);
    expect(subOnRes.settings.siteRules['github.com']?.enabled).toBe(false);

    // Removing rule restores default
    const afterRemove = await removeSiteRule('github.com');
    expect(afterRemove.siteRules['github.com']).toBeUndefined();
    expect(afterRemove.siteRules['gist.github.com']?.enabled).toBe(true);

    // Subdomain toggle inherits parent-domain flavor/accent/customCss/mode overrides (Round 6 P2-1)
    await saveSettings(createDefaultSettings());
    await upsertSiteRule('github.com', {
      enabled: true,
      mode: 'curated',
      flavor: 'frappe',
      accent: 'peach',
      customCss: '.gh-parent { border-radius: 6px; }',
    });
    const subInheritedOff = await toggleSiteEnabled('gist.github.com');
    expect(subInheritedOff.enabled).toBe(false);
    expect(subInheritedOff.settings.siteRules['gist.github.com']).toEqual({
      hostname: 'gist.github.com',
      enabled: false,
      mode: 'curated',
      flavor: 'frappe',
      accent: 'peach',
      customCss: '.gh-parent { border-radius: 6px; }',
    });

    // When parent rule has mode: 'off', enabling a subdomain falls back to mode: 'auto' while keeping overrides
    await saveSettings(createDefaultSettings());
    await upsertSiteRule('docs.dev', {
      enabled: false,
      mode: 'off',
      flavor: 'latte',
      accent: 'sapphire',
      customCss: '.docs-parent {}',
    });
    const subFromOffParent = await toggleSiteEnabled('api.docs.dev');
    expect(subFromOffParent.enabled).toBe(true);
    expect(subFromOffParent.settings.siteRules['api.docs.dev']).toEqual({
      hostname: 'api.docs.dev',
      enabled: true,
      mode: 'auto',
      flavor: 'latte',
      accent: 'sapphire',
      customCss: '.docs-parent {}',
    });
  });

  it('rejects invalid hostnames on upsertSiteRule and toggleSiteEnabled', async () => {
    await expect(upsertSiteRule('chrome://extensions', { enabled: false })).rejects.toThrow();
    await expect(toggleSiteEnabled('about:blank')).rejects.toThrow();
  });

  it('enforces RFC 1035 hostname validation, IDN punycode normalization, remote @import stripping, and loadSettings mutationEpoch guard', async () => {
    // 1. RFC 1035 label syntax rejects consecutive dots, leading/trailing hyphens, >63-char labels
    expect(normalizeHostname('a..b.com')).toBe('');
    expect(normalizeHostname('foo-.bar.com')).toBe('');
    expect(normalizeHostname('foo.-bar.com')).toBe('');
    expect(normalizeHostname('github.com..')).toBe('');
    expect(normalizeHostname(`${'a'.repeat(64)}.com`)).toBe('');
    expect(normalizeHostname('münchen.de')).toBe('xn--mnchen-3ya.de');

    // 2. sanitizeCustomCss strips remote @import rules (zero-whitespace quotes, CSS backslash escapes,
    // comment-obfuscated, protocol-relative) while preserving benign CSS escapes like content: "\2022"
    const imported = importSettingsJson(
      JSON.stringify({
        flavor: 'mocha',
        siteRules: {
          'example.com': {
            enabled: true,
            mode: 'auto',
            customCss: [
              '@import url("https://evil.example/track.css");',
              '@import url("https://evil.example/a)b.css");',
              "@import url('https://evil.example/a)b.css');",
              '@import url("//evil.example/a)b.css");',
              "@import url('https://evil.example/a\\29 b.css');",
              '@\\69mport \\75 rl("ht\\74 ps://escaped-url-paren.example/x)y.css");',
              '@import "ht\\\ntps://evil-nl.test/x.css";',
              '@import "ht\\\r\ntps://evil-crlf.test/x.css";',
              '@import url("ht\\\ntps://evil-url-nl.test/x.css");',
              '@import "ht\\\ftps://evil-ff.test/x.css";',
              '@import "ht\\09 tp://evil-tab.test/x.css";',
              '@import url("ht\\0a tp://evil-lf.test/x.css");',
              '@import url("ht\\0d tp://evil-cr.test/x.css");',
              '@import "\\01 http://evil-c0.test/x.css";',
              '@import "/\\09 /evil-proto-tab.test/x.css";',
              '@import "\\01 //evil-proto-c0.test/x.css";',
              '@import "http://cdn.example/a.css";',
              '@import"https://zero-space-dbl.test/a.css";',
              "@import'https://zero-space-sgl.test/b.css';",
              '@\\69mport "https://escaped-import.test/c.css";',
              '@import "ht\\74 ps://escaped-scheme.test/d.css";',
              '@import /*sneaky*/ url(//remote.example/x.css?a=1);',
              '.icon { background-image: url("data:image/svg+xml,%3Csvg/%3E"); }',
              '.bullet::before { content: "\\2022"; color: var(--ctp-text); }',
            ].join('\n'),
          },
        },
      }),
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      const cleaned = imported.settings.siteRules['example.com']?.customCss ?? '';
      expect(cleaned).not.toMatch(
        /evil\.example|evil-nl|evil-crlf|evil-url-nl|evil-ff|evil-tab|evil-lf|evil-cr|evil-c0|evil-proto-tab|evil-proto-c0|escaped-url-paren|cdn\.example|zero-space|escaped-import|escaped-scheme|remote\.example/i,
      );
      expect(cleaned).toContain('url("data:image/svg+xml,%3Csvg/%3E")');
      expect(cleaned).toContain('.bullet::before { content: "\\2022"; color: var(--ctp-text); }');
    }

    // 2b. Multi-byte UTF-8 64 KiB byte-cap truncation without split surrogate pairs
    const emojiCss = `/* ${'🎨'.repeat(20_000)} */`; // 80,000+ UTF-8 bytes
    const emojiImported = importSettingsJson(
      JSON.stringify({
        flavor: 'mocha',
        siteRules: {
          'utf8.example': {
            enabled: true,
            mode: 'auto',
            customCss: emojiCss,
          },
        },
      }),
    );
    expect(emojiImported.ok).toBe(true);
    if (emojiImported.ok) {
      const truncated = emojiImported.settings.siteRules['utf8.example']?.customCss ?? '';
      const utf8Bytes = new TextEncoder().encode(truncated).byteLength;
      expect(utf8Bytes).toBeLessThanOrEqual(MAX_CUSTOM_CSS_BYTES);
      expect(utf8Bytes).toBeGreaterThan(MAX_CUSTOM_CSS_BYTES - 16);
      // Verify no lone/unpaired high or low UTF-16 surrogates remain at boundary
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(truncated)).toBe(false);
    }

    // 3. loadSettings() mutationEpoch guard prevents slow storage.local.get from clobbering newer saveSettings()
    resetSettingsCache();
    let resolveSlowGet!: (items: Record<string, unknown>) => void;
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const localStore: Record<string, unknown> = {
      [STORAGE_KEY]: { ...createDefaultSettings(), flavor: 'mocha' },
    };
    let getCount = 0;
    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'epoch-test-ext' },
      storage: {
        local: {
          get: () => {
            getCount++;
            if (getCount === 1) {
              return new Promise<Record<string, unknown>>((resolve) => {
                resolveSlowGet = resolve;
              });
            }
            return Promise.resolve({ ...localStore });
          },
          set: (items: Record<string, unknown>) => {
            Object.assign(localStore, items);
            return Promise.resolve();
          },
          remove: () => Promise.resolve(),
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    };
    try {
      const slowLoad = loadSettings(true);
      await saveSettings({ ...createDefaultSettings(), flavor: 'latte' });
      resolveSlowGet({ [STORAGE_KEY]: { ...createDefaultSettings(), flavor: 'mocha' } });
      await slowLoad;
      const latest = await loadSettings(false);
      expect(latest.flavor).toBe('latte');
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      resetSettingsCache();
    }
  });

  it('serializes concurrent storage writes, keeps cachedSettings clean on failed set(), and eliminates duplicate echo notifications', async () => {
    vi.resetModules();
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const localStore: Record<string, unknown> = {
      [STORAGE_KEY]: createDefaultSettings(),
    };
    const changeListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
    > = [];
    let shouldFailSet = false;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'serial-storage-test' },
      storage: {
        local: {
          get: async () => {
            await new Promise((r) => setTimeout(r, 3));
            return { ...localStore };
          },
          set: async (items: Record<string, unknown>) => {
            await new Promise((r) => setTimeout(r, 4));
            if (shouldFailSet) {
              throw new Error('QuotaExceededError');
            }
            const oldVal = localStore[STORAGE_KEY];
            Object.assign(localStore, items);
            const newVal = localStore[STORAGE_KEY];
            // Emit real browser storage.onChanged echo back into storage.ts
            for (const fn of changeListeners) {
              fn({ [STORAGE_KEY]: { oldValue: oldVal, newValue: newVal } }, 'local');
            }
          },
          remove: async () => {},
        },
        onChanged: {
          addListener: (
            fn: (
              changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
              area: string,
            ) => void,
          ) => {
            changeListeners.push(fn);
          },
          removeListener: () => {},
        },
      },
    };

    const freshStorage = await import('../src/shared/storage');
    try {
      // 1. Concurrent read-modify-write calls MUST serialize so none clobber each other
      const [r1, r2, r3, r4] = await Promise.all([
        freshStorage.updateSettings({ flavor: 'latte' }),
        freshStorage.updateSettings({ accent: 'peach' }),
        freshStorage.upsertSiteRule('a.example', { mode: 'adaptive' }),
        freshStorage.upsertSiteRule('b.example', { enabled: false }),
      ]);
      expect(changeListeners).toHaveLength(1);
      expect(r1.flavor).toBe('latte');
      expect(r2.accent).toBe('peach');
      expect(r3.siteRules['a.example']?.mode).toBe('adaptive');
      expect(r4.siteRules['b.example']?.enabled).toBe(false);

      const finalState = await freshStorage.loadSettings(false);
      expect(finalState.flavor).toBe('latte');
      expect(finalState.accent).toBe('peach');
      expect(finalState.siteRules['a.example']?.mode).toBe('adaptive');
      expect(finalState.siteRules['b.example']?.enabled).toBe(false);

      // 2. Single save triggers subscriber EXACTLY ONCE (self-echo from storage.onChanged suppressed!)
      const seen: string[] = [];
      const unsub = freshStorage.subscribeSettings((s) => seen.push(s.flavor));
      await freshStorage.updateSettings({ flavor: 'frappe' });
      await new Promise((r) => setTimeout(r, 15));
      expect(seen).toEqual(['frappe']);

      // 3. Failed storageLocal.set() rejects cleanly WITHOUT dirtying cachedSettings or firing subscribers
      shouldFailSet = true;
      await expect(freshStorage.updateSettings({ flavor: 'macchiato' })).rejects.toThrow(
        'QuotaExceededError',
      );
      const afterFail = await freshStorage.loadSettings(false);
      expect(afterFail.flavor).toBe('frappe');
      expect(seen).toEqual(['frappe']);

      unsub();
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      freshStorage.resetSettingsCache();
      vi.resetModules();
    }
  });

  it('uses FIFO self-echo tracking so rapid consecutive writes A -> B with delayed storage.onChanged never revert cachedSettings while external changes still propagate', async () => {
    vi.resetModules();
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const localStore: Record<string, unknown> = {
      [STORAGE_KEY]: createDefaultSettings(),
    };
    const changeListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
    > = [];
    const deferredEchoes: Array<() => void> = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'fifo-echo-test' },
      storage: {
        local: {
          get: async () => ({ ...localStore }),
          set: async (items: Record<string, unknown>) => {
            const oldVal = localStore[STORAGE_KEY];
            Object.assign(localStore, items);
            const newVal = localStore[STORAGE_KEY];
            // Queue storage.onChanged delivery asynchronously (AFTER subsequent writes complete)
            deferredEchoes.push(() => {
              for (const fn of changeListeners) {
                fn({ [STORAGE_KEY]: { oldValue: oldVal, newValue: newVal } }, 'local');
              }
            });
          },
          remove: async () => {},
        },
        onChanged: {
          addListener: (
            fn: (
              changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
              area: string,
            ) => void,
          ) => {
            changeListeners.push(fn);
          },
          removeListener: () => {},
        },
      },
    };

    const freshStorage = await import('../src/shared/storage');
    try {
      const seenFlavors: string[] = [];
      const unsub = freshStorage.subscribeSettings((s) => seenFlavors.push(s.flavor));
      expect(changeListeners).toHaveLength(1);

      // Write A (latte) then Write B (frappe + sky) finish BEFORE either storage.onChanged echo fires
      await freshStorage.updateSettings({ flavor: 'latte' });
      await freshStorage.updateSettings({ flavor: 'frappe', accent: 'sky' });
      expect(seenFlavors).toEqual(['latte', 'frappe']);
      expect(deferredEchoes).toHaveLength(2);

      // Deliver delayed echo A first -> MUST be absorbed by FIFO queue without reverting cache to latte!
      deferredEchoes[0]!();
      expect((await freshStorage.loadSettings(false)).flavor).toBe('frappe');
      expect((await freshStorage.loadSettings(false)).accent).toBe('sky');
      expect(seenFlavors).toEqual(['latte', 'frappe']);

      // An intervening write C after delayed echo A MUST keep B's flavor & accent intact
      await freshStorage.updateSettings({ oledCrust: true });
      const afterC = await freshStorage.loadSettings(false);
      expect(afterC.flavor).toBe('frappe');
      expect(afterC.accent).toBe('sky');
      expect(afterC.oledCrust).toBe(true);

      // Deliver delayed echoes B and C -> both absorbed without duplicate notifications
      deferredEchoes[1]!();
      deferredEchoes[2]!();
      expect(seenFlavors).toEqual(['latte', 'frappe', 'frappe']);

      // Unrecognized external write (e.g. from another tab/context) MUST update cache & notify subscribers
      const externalSettings: ExtensionSettings = {
        ...afterC,
        flavor: 'macchiato',
      };
      localStore[STORAGE_KEY] = externalSettings;
      for (const fn of changeListeners) {
        fn({ [STORAGE_KEY]: { oldValue: afterC, newValue: externalSettings } }, 'local');
      }
      expect((await freshStorage.loadSettings(false)).flavor).toBe('macchiato');
      expect(seenFlavors).toEqual(['latte', 'frappe', 'frappe', 'macchiato']);

      unsub();
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      freshStorage.resetSettingsCache();
      vi.resetModules();
    }
  });

  it('ensureSettingsInitialized() skips redundant storageLocal.set() when already migrated and serializes cleanly with concurrent updateSettings()', async () => {
    vi.resetModules();
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const migratedAlready = createDefaultSettings();
    const localStore: Record<string, unknown> = {
      [STORAGE_KEY]: migratedAlready,
    };
    let setCalls = 0;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'init-serial-test' },
      storage: {
        local: {
          get: async () => {
            await new Promise((r) => setTimeout(r, 3));
            return { ...localStore };
          },
          set: async (items: Record<string, unknown>) => {
            setCalls++;
            await new Promise((r) => setTimeout(r, 3));
            Object.assign(localStore, items);
          },
          remove: async () => {},
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    };

    const freshStorage = await import('../src/shared/storage');
    try {
      // (a) Already-migrated settings -> 0 redundant storageLocal.set() calls!
      const init1 = await freshStorage.ensureSettingsInitialized();
      expect(init1).toEqual(migratedAlready);
      expect(setCalls).toBe(0);

      // (b) Unmigrated legacy storage + concurrent updateSettings({ flavor: 'latte' }) -> serialized with 0 lost updates!
      freshStorage.resetSettingsCache();
      localStore[STORAGE_KEY] = { flavor: 'frappe', version: 0 };
      setCalls = 0;
      const [initRes, updRes] = await Promise.all([
        freshStorage.ensureSettingsInitialized(),
        freshStorage.updateSettings({ flavor: 'latte', accent: 'blue' }),
      ]);
      expect(initRes.flavor).toBe('frappe');
      expect(updRes.flavor).toBe('latte');
      expect(updRes.accent).toBe('blue');
      const finalSettings = await freshStorage.loadSettings(true);
      expect(finalSettings.flavor).toBe('latte');
      expect(finalSettings.accent).toBe('blue');
      expect(setCalls).toBe(2);
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      freshStorage.resetSettingsCache();
      vi.resetModules();
    }
  });

  it('skips no-op saveSettings() storage writes and coalesces pendingSelfEchoQueue via indexOf/splice without reverting stale echoes', async () => {
    vi.resetModules();
    const prevChrome = (globalThis as Record<string, unknown>).chrome;
    const initial = createDefaultSettings();
    const localStore: Record<string, unknown> = { [STORAGE_KEY]: initial };
    const changeListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
    > = [];
    const deferredEchoes: Array<() => void> = [];
    let setCalls = 0;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: { id: 'noop-coalesce-test' },
      storage: {
        local: {
          get: async () => ({ ...localStore }),
          set: async (items: Record<string, unknown>) => {
            setCalls++;
            const oldVal = localStore[STORAGE_KEY];
            Object.assign(localStore, items);
            const newVal = localStore[STORAGE_KEY];
            deferredEchoes.push(() => {
              for (const fn of changeListeners) {
                fn({ [STORAGE_KEY]: { oldValue: oldVal, newValue: newVal } }, 'local');
              }
            });
          },
          remove: async () => {},
        },
        onChanged: {
          addListener: (
            fn: (
              changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
              area: string,
            ) => void,
          ) => {
            changeListeners.push(fn);
          },
          removeListener: () => {},
        },
      },
    };

    const freshStorage = await import('../src/shared/storage');
    try {
      const seen: string[] = [];
      const unsub = freshStorage.subscribeSettings((s) => seen.push(s.flavor));
      await freshStorage.loadSettings(true);
      expect(changeListeners).toHaveLength(1);

      // 1. No-op saveSettings() with identical settings skips storageLocal.set() completely (0 stranded echoes!)
      await freshStorage.saveSettings(initial);
      expect(setCalls).toBe(0);
      expect(deferredEchoes).toHaveLength(0);

      // 2. Rapid writes A (latte) -> B (frappe): if browser drops echo A and delivers ONLY echo B,
      // indexOf/splice coalesces [A, B] cleanly without reverting cachedSettings or firing stale notifications!
      await freshStorage.updateSettings({ flavor: 'latte' });
      await freshStorage.updateSettings({ flavor: 'frappe' });
      expect(setCalls).toBe(2);
      expect(deferredEchoes).toHaveLength(2);
      expect(seen).toEqual(['latte', 'frappe']);

      // Simulate browser dropping intermediate echo A and emitting ONLY echo B
      deferredEchoes[1]!();
      expect((await freshStorage.loadSettings(false)).flavor).toBe('frappe');
      expect(seen).toEqual(['latte', 'frappe']);

      // Subsequent unrecognized external change (macchiato) still propagates cleanly
      const ext: ExtensionSettings = { ...(await freshStorage.loadSettings(false)), flavor: 'macchiato' };
      localStore[STORAGE_KEY] = ext;
      for (const fn of changeListeners) {
        fn({ [STORAGE_KEY]: { oldValue: localStore[STORAGE_KEY], newValue: ext } }, 'local');
      }
      expect((await freshStorage.loadSettings(false)).flavor).toBe('macchiato');
      expect(seen).toEqual(['latte', 'frappe', 'macchiato']);

      unsub();
    } finally {
      (globalThis as Record<string, unknown>).chrome = prevChrome;
      freshStorage.resetSettingsCache();
      vi.resetModules();
    }
  });

  it('strips data:/blob: @import rules and neutralizes remote url() beacons while preserving inline data:, #fragment, and relative URLs (Round 10)', () => {
    const hostileCss = [
      '@import url("data:text/css,@import%20url(https://evil.example/x.css);");',
      '@import "blob:https://evil.example/uuid-1234";',
      '@font-face { font-family: Leak; src: url(//evil.test/font.woff2); }',
      'body { background-image: url(https://evil.test/beacon.png); }',
      '.track { background: url("http://evil.test/pixel.gif"); }',
      '.icon { background-image: url("data:image/svg+xml,%3Csvg%3E%3C/svg%3E"); }',
      '.clip { clip-path: url(#my-clip); }',
      '.rel { background-image: url(/assets/local.svg); }',
    ].join('\n');

    // Direct stripRemoteCssImports strips data:/blob: @import without touching data: property values
    const importsStripped = stripRemoteCssImports(hostileCss);
    expect(importsStripped).not.toContain('data:text/css');
    expect(importsStripped).not.toContain('blob:https://');
    expect(importsStripped).toContain('data:image/svg+xml,%3Csvg%3E%3C/svg%3E');

    // Direct stripRemoteCssUrls neutralizes remote http(s):// and // url() while preserving data:/#fragment/relative
    const urlsStripped = stripRemoteCssUrls(hostileCss);
    expect(urlsStripped).not.toContain('evil.test');
    expect(urlsStripped).toContain('data:image/svg+xml,%3Csvg%3E%3C/svg%3E');
    expect(urlsStripped).toContain('url(#my-clip)');
    expect(urlsStripped).toContain('url(/assets/local.svg)');

    // End-to-end sanitizeCustomCss & importSettingsJson strip BOTH remote @import (incl. data:/blob:) and remote url()
    const sanitized = sanitizeCustomCss(hostileCss) ?? '';
    expect(sanitized).not.toContain('evil.example');
    expect(sanitized).not.toContain('evil.test');
    expect(sanitized).not.toContain('data:text/css');
    expect(sanitized).not.toContain('blob:');
    expect(sanitized).toContain('data:image/svg+xml,%3Csvg%3E%3C/svg%3E');
    expect(sanitized).toContain('url(#my-clip)');
    expect(sanitized).toContain('url(/assets/local.svg)');

    const imported = importSettingsJson(
      JSON.stringify({
        ...createDefaultSettings(),
        siteRules: {
          'example.com': createDefaultSiteRule('example.com', { customCss: hostileCss }),
        },
      }),
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      const ruleCss = imported.settings.siteRules['example.com']?.customCss ?? '';
      expect(ruleCss).not.toContain('evil.example');
      expect(ruleCss).not.toContain('evil.test');
      expect(ruleCss).toContain('data:image/svg+xml,%3Csvg%3E%3C/svg%3E');
      expect(ruleCss).toContain('url(#my-clip)');
      expect(ruleCss).toContain('url(/assets/local.svg)');
    }
  });

  it('neutralizes remote string URLs inside image-set(), -webkit-image-set(), image(), src(), and CSS-escaped variants while preserving type(), data:, #fragment, and content strings (Round 11 P1 #1)', () => {
    const css = [
      '.a { background: image-set("https://evil.example/beacon.png" 1x, "data:image/svg+xml,%3Csvg/%3E" 2x); }',
      '.b { background: -webkit-image-set("https://evil.example/wk.png" 1x type("image/webp")); }',
      '.c { background: image("//evil.example/proto-rel.png", #1e1e2e); }',
      '@font-face { font-family: X; src: src("http://evil.example/font.woff2"); }',
      '.d { background: imag\\65 -set("https://evil.example/escaped.png" 1x); }',
      '.e { background: image-set("/assets/local.png" 1x, "#clip-id" 2x); }',
      '.f::after { content: "https://keep-text.example/literal"; }',
    ].join('\n');

    const sanitized = sanitizeCustomCss(css) ?? '';
    expect(sanitized).not.toContain('evil.example');
    expect(sanitized).toContain('data:image/svg+xml,%3Csvg/%3E');
    expect(sanitized).toContain('type("image/webp")');
    expect(sanitized).toContain('/assets/local.png');
    expect(sanitized).toContain('#clip-id');
    expect(sanitized).toContain('content: "https://keep-text.example/literal"');

    // Also verify end-to-end through importSettingsJson()
    const imported = importSettingsJson(
      JSON.stringify({
        ...createDefaultSettings(),
        siteRules: {
          'example.com': createDefaultSiteRule('example.com', { customCss: css }),
        },
      }),
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      const ruleCss = imported.settings.siteRules['example.com']?.customCss ?? '';
      expect(ruleCss).not.toContain('evil.example');
      expect(ruleCss).toContain('type("image/webp")');
      expect(ruleCss).toContain('content: "https://keep-text.example/literal"');
    }
  });

  it('neutralizes block-terminated @import {} chains, nested @media @import, and WHATWG backslash/cross-scheme URLs (Round 12 P1 #1)', () => {
    // Use String.raw so CSS backslash escapes are explicit: in CSS quoted strings,
    // `\\` decodes to one literal `\`, so `\\\\` decodes to protocol-relative `\\`
    // and `/\\` decodes to `/\`.
    const bypassCss = [
      '@import {} @import "https://evil.test/track.css";',
      '@import {} @import url("https://evil.test/track2.css");',
      '@media all { @import "https://evil.test/media-track.css"; .keep { color: var(--ctp-text); } }',
      String.raw`@import "https:\\\\evil.test/bs.css";`,
      String.raw`@import "\\\\evil.test/proto-bs.css";`,
      String.raw`@import "/\\evil.test/mixed-bs.css";`,
      String.raw`.u1 { background: url("https:\\\\evil.test/x.png"); }`,
      String.raw`.u2 { background: url("\\\\evil.test/y.png"); }`,
      String.raw`.u3 { background: url("/\\evil.test/z.png"); }`,
      '.u4 { background: url("http:evil.test/cross-scheme.png"); }',
      '.u5 { background: url("https:evil.test/cross-scheme2.png"); }',
      String.raw`.u6 { background: image-set("https:\\\\evil.test/is.png" 1x); }`,
      '.ok { background-image: url("data:image/svg+xml,%3Csvg/%3E"); clip-path: url(#safe); }',
    ].join('\n');

    const importsStripped = stripRemoteCssImports(bypassCss);
    expect(importsStripped).not.toContain('track.css');
    expect(importsStripped).not.toContain('track2.css');
    expect(importsStripped).not.toContain('media-track.css');
    expect(importsStripped).not.toContain('bs.css');
    expect(importsStripped).not.toContain('proto-bs.css');
    expect(importsStripped).not.toContain('mixed-bs.css');
    expect(importsStripped).toContain('.keep { color: var(--ctp-text); }');

    const sanitized = sanitizeCustomCss(bypassCss) ?? '';
    expect(sanitized).not.toContain('evil.test');
    expect(sanitized).toContain('.keep { color: var(--ctp-text); }');
    expect(sanitized).toContain('data:image/svg+xml,%3Csvg/%3E');
    expect(sanitized).toContain('url(#safe)');
  });

  it('enforces the 512 KiB MAX_SETTINGS_STORAGE_BYTES cap and omits huge inherited customCss on subdomain toggle instead of exceeding storage (Round 12 R1)', async () => {
    expect(MAX_SETTINGS_STORAGE_BYTES).toBe(MAX_IMPORT_JSON_BYTES);

    // Build a settings object near the 512 KiB storage cap using valid <= 64 KiB per-rule customCss blocks
    const bigCss = `/* ${'a'.repeat(58 * 1024)} */`;
    const base = createDefaultSettings();
    const rules: ExtensionSettings['siteRules'] = {};
    for (let i = 0; i < 8; i++) {
      rules[`bulk-${i}.example`] = createDefaultSiteRule(`bulk-${i}.example`, {
        customCss: bigCss,
      });
    }
    const nearCap: ExtensionSettings = { ...base, siteRules: rules };
    expect(new TextEncoder().encode(JSON.stringify(nearCap)).byteLength).toBeLessThan(
      MAX_SETTINGS_STORAGE_BYTES,
    );
    await saveSettings(nearCap);

    // Adding a 9th 58 KiB rule pushes total serialized settings > 512 KiB -> MUST reject cleanly
    await expect(
      upsertSiteRule('overflow.example', { customCss: bigCss }),
    ).rejects.toThrow(/512 KB storage limit/i);

    // Existing stored settings remain intact and uncorrupted
    const storedAfterReject = await loadSettings(false);
    expect(storedAfterReject.siteRules['overflow.example']).toBeUndefined();
    expect(Object.keys(storedAfterReject.siteRules)).toHaveLength(8);

    // Toggling a subdomain of bulk-0.example would exceed 512 KiB if it duplicated bulk-0's 58 KiB customCss;
    // toggleSiteEnabled() MUST succeed by omitting inherited customCss while preserving flavor/accent/enabled state!
    await upsertSiteRule('bulk-0.example', { flavor: 'frappe', accent: 'teal' });
    const subToggle = await toggleSiteEnabled('sub.bulk-0.example');
    expect(subToggle.hostname).toBe('sub.bulk-0.example');
    expect(subToggle.enabled).toBe(false);
    expect(subToggle.settings.siteRules['sub.bulk-0.example']?.flavor).toBe('frappe');
    expect(subToggle.settings.siteRules['sub.bulk-0.example']?.accent).toBe('teal');
    expect(subToggle.settings.siteRules['sub.bulk-0.example']?.customCss).toBeUndefined();
    expect(
      new TextEncoder().encode(JSON.stringify(subToggle.settings)).byteLength,
    ).toBeLessThanOrEqual(MAX_SETTINGS_STORAGE_BYTES);
  });

  it('neutralizes @import token-splicing bypasses in BOTH sanitizeCustomCss() and standalone stripRemoteCssImports() via fixed-point comment separation (Round 14 P1 #1)', () => {
    const payloads = [
      '@imp@import "https://a.test";ort "https://evil.test/spliced.css";',
      String.raw`@\69@import "https://a.test";mport "https://evil.test/esc-spliced.css";`,
      'u@import "https://a.test";rl("https://evil.test/x.png")',
      '@im@im@import "https://a.test";po@import "https://b.test";rt "https://evil.test/deep.css";',
      '@@import "https://a.test";import "https://evil.test/double-at.css";',
    ];

    for (const raw of payloads) {
      const strippedImports = stripRemoteCssImports(raw);
      // Fixed-point idempotency, inner @import removed, and non-ident-merging /**/ prevents token splicing
      expect(stripRemoteCssImports(strippedImports), `idempotent: ${raw}`).toBe(strippedImports);
      expect(strippedImports, `inserts non-merging comment separator: ${raw}`).toContain('/**/');
      expect(strippedImports.toLowerCase(), `no spliced @import token: ${raw}`).not.toMatch(
        /@(?:\\69\s*|i)mport\b/i,
      );
      expect(strippedImports, `no spliced url( function token: ${raw}`).not.toMatch(/\burl\s*\(/i);
      expect(strippedImports, `strips inner a.test @import: ${raw}`).not.toContain('a.test');

      // sanitizeCustomCss() keeps the same non-executable separation (zero spliced @import / url())
      const sanitized = sanitizeCustomCss(raw) ?? '';
      expect(sanitized, `sanitizeCustomCss strips a.test: ${raw}`).not.toContain('a.test');
      expect(sanitized.toLowerCase(), `sanitizeCustomCss no spliced @import: ${raw}`).not.toMatch(
        /@(?:\\69\s*|i)mport\b/i,
      );
      expect(sanitized, `sanitizeCustomCss no spliced url(: ${raw}`).not.toMatch(/\burl\s*\(/i);
    }

    // Standalone remote @import stripped cleanly returns undefined from sanitizeCustomCss()
    expect(sanitizeCustomCss('@import "https://evil.test/only.css";')).toBeUndefined();
    // Genuine chained @import after a spliced prefix is still stripped completely
    const chained = sanitizeCustomCss(
      '@imp@import "https://a.test";ort "x"; @import "https://evil.test/chained.css";',
    ) ?? '';
    expect(chained).not.toContain('a.test');
    expect(chained).not.toContain('evil.test');
  });

  it('tracks nested CSS Values 4 url-modifier parens and parses @import comments lexically without corrupting CSS or leaking remote URLs (Round 15 P1 #1 & #2)', () => {
    // 1. Nested <url-modifier> parentheses inside image-set() MUST NOT pop parenIsStringUrlFnStack
    const imgSetBypass =
      'body { background: image-set(url("data:," cross-origin(anonymous)) 1x, "https://evil.test/leak.png" 2x); }';
    const sanitizedImgSet = sanitizeCustomCss(imgSetBypass) ?? '';
    expect(sanitizedImgSet).not.toContain('evil.test');
    expect(sanitizedImgSet).toContain('url("data:," cross-origin(anonymous))');

    // 2. Standalone url() with nested <url-modifier> rewrites cleanly with balanced parentheses (no stray `)`)
    const modUrl = 'body { background: url("https://evil.test/a.png" cross-origin(anonymous)); }';
    const sanitizedMod = sanitizeCustomCss(modUrl) ?? '';
    expect(sanitizedMod).not.toContain('evil.test');
    expect(sanitizedMod).toContain('url("data:,")');
    expect(sanitizedMod).not.toContain('url("data:,"))');
    let parenBalance = 0;
    for (const ch of sanitizedMod) {
      if (ch === '(') parenBalance++;
      else if (ch === ')') parenBalance--;
      expect(parenBalance).toBeGreaterThanOrEqual(0);
    }
    expect(parenBalance).toBe(0);

    // 3. Lexical comment handling in isRemoteImportBody(): `/*` inside quoted URL paired with trailing `/*"*/`
    const commentBypassPayloads = [
      '@import "//*@evil.test/leak.css" /*"*/;',
      String.raw`@import "/\\/*@evil.test/leak.css" /*"*/;`,
      '@import url("//*@evil.test/leak.css") /*"*/;',
    ];
    for (const payload of commentBypassPayloads) {
      const stripped = stripRemoteCssImports(payload);
      expect(stripped, `stripRemoteCssImports neutralizes: ${payload}`).not.toContain('evil.test');
      expect(sanitizeCustomCss(payload), `sanitizeCustomCss drops standalone: ${payload}`).toBeUndefined();
    }

    // Safe local/relative @import rules still survive cleanly
    const safeLocalImport = '@import "/styles/local-theme.css"; .keep { color: var(--ctp-text); }';
    expect(stripRemoteCssImports(safeLocalImport)).toContain('@import "/styles/local-theme.css";');
    expect(sanitizeCustomCss(safeLocalImport)).toContain('@import "/styles/local-theme.css";');
  });

  it('neutralizes CSS Syntax Level 3 unquoted <url-token>/<bad-url-token> smuggling in both sanitizeCustomCss() and standalone stripRemoteCssImports() (Round 19 P1 #1)', () => {
    const importVectors = [
      '@import url( /* ); @import "https://evil.test/c.css"; */);',
      '@import url(a"b); @import "https://evil.test/after-quote.css"; .x { content: "z"; }',
      '.a { x: url( /* ); } @import "https://evil.test/pre-import.css"; /* */);',
      '.a { x: url(a"b); } @import "https://evil.test/pre-quote.css"; .c { content: "z"; }',
      String.raw`.a { x: \75rl( /* ); } @import "https://evil.test/esc-pre.css"; /* */);`,
    ];

    for (const raw of importVectors) {
      const stripped = stripRemoteCssImports(raw);
      expect(stripped, `stripRemoteCssImports removes evil.test: ${raw}`).not.toContain('evil.test');
      expect(stripRemoteCssImports(stripped), `stripRemoteCssImports idempotent: ${raw}`).toBe(
        stripped,
      );

      const sanitized = sanitizeCustomCss(raw) ?? '';
      expect(sanitized, `sanitizeCustomCss removes evil.test: ${raw}`).not.toContain('evil.test');
      expect(sanitizeCustomCss(sanitized) ?? '', `sanitizeCustomCss idempotent: ${raw}`).toBe(
        sanitized,
      );
    }

    const urlVector =
      '.a { x: url( /* ); } .b { background: url("https://evil.test/c.png"); } /* */);';
    const sanitizedUrl = sanitizeCustomCss(urlVector) ?? '';
    expect(sanitizedUrl).not.toContain('evil.test');
    expect(sanitizedUrl).toContain('url("data:,")');
    expect(sanitizeCustomCss(sanitizedUrl)).toBe(sanitizedUrl);
  });

  it('validates bare hostnames via WHATWG URL rules, canonicalizes shorthand IPv4, and prevents invalid MV3 match patterns (Round 24 #3)', () => {
    // Invalid bare numeric / malformed hostnames MUST return '' (matching ://-prefixed URL path!)
    for (const invalid of [
      '999.999.999.999',
      'https://999.999.999.999',
      'foo.123',
      'https://foo.123',
      '1.2.3.4.5',
      'foo@bar.com',
      '[::1]',
      'bad host.com',
      'evil.com\\path',
    ]) {
      expect(normalizeHostname(invalid), `reject invalid host "${invalid}"`).toBe('');
    }

    // Shorthand IPv4 canonicalizes cleanly to dotted-quad IPv4
    expect(normalizeHostname('127.1')).toBe('127.0.0.1');
    expect(normalizeHostname('http://127.1:8080/path')).toBe('127.0.0.1');
    expect(normalizeHostname('localhost')).toBe('localhost');
    expect(normalizeHostname('github.com')).toBe('github.com');

    // Even if malformed legacy siteRules keys exist in storage, prepaint & adaptive match patterns NEVER emit them!
    const poisonedSettings = {
      ...createDefaultSettings(),
      adaptiveFallback: false,
      siteRules: {
        '999.999.999.999': createDefaultSiteRule('999.999.999.999', {
          enabled: true,
          mode: 'adaptive',
        }),
        'foo.123': createDefaultSiteRule('foo.123', {
          enabled: false,
          mode: 'off',
        }),
      },
    };
    const prepaintPatterns = computePrepaintMatchPatterns(poisonedSettings, ADAPTER_METADATA);
    const adaptiveExcludes = computeAdaptiveExcludeMatches(poisonedSettings, ADAPTER_METADATA);
    for (const p of [...prepaintPatterns, ...adaptiveExcludes]) {
      expect(p).not.toContain('999.999.999.999');
      expect(p).not.toContain('foo.123');
    }
  });
});
