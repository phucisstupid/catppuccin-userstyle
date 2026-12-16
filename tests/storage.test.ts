import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    // 2. sanitizeCustomCss strips remote @import rules (including comment-obfuscated / protocol-relative) while keeping local CSS
    const imported = importSettingsJson(
      JSON.stringify({
        flavor: 'mocha',
        siteRules: {
          'example.com': {
            enabled: true,
            mode: 'auto',
            customCss:
              '@import url("https://evil.example/track.css");\n@import "http://cdn.example/a.css";\n@import /*sneaky*/ url(//remote.example/x.css?a=1);\nbody { color: var(--ctp-text); }',
          },
        },
      }),
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      const cleaned = imported.settings.siteRules['example.com']?.customCss ?? '';
      expect(cleaned).not.toMatch(/evil\.example|cdn\.example|remote\.example/i);
      expect(cleaned).toContain('body { color: var(--ctp-text); }');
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
});
