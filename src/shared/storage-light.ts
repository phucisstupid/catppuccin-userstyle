/**
 * Lean, read-only settings loader, subscriber, hostname matcher, and effective
 * site-config resolver for MV3 content scripts (`content.js`, `file-icons.js`).
 *
 * Intentionally excludes `css-sanitize.ts`, JSON import/export, and the storage
 * write/echo queue (all persisted settings in `storage.local` and `REAPPLY_THEME`
 * payloads are already sanitized by the background worker via `storage.ts`),
 * keeping ~8 KiB of write/sanitization logic out of every http(s) content script.
 */

import { isFirefox, storageLocal } from './browser-api';
import {
  createDefaultSettings,
  DEFAULT_SETTINGS,
  isEngineMode,
  MAX_CUSTOM_ICON_DOMAINS,
  SETTINGS_VERSION,
  STORAGE_KEY,
} from './defaults';
import {
  cloneFileExplorerIconsConfig,
  createDefaultFileExplorerIconsConfig,
  FILE_EXPLORER_PROVIDER_IDS,
} from './file-icons';
import { isAccentId, isFlavorId, PALETTES } from './palette';
import {
  isPlainRecord,
  type EffectiveSiteConfig,
  type ExtensionSettings,
  type FileExplorerIconsConfig,
  type FileExplorerProviderId,
  type FlavorId,
  type SiteRule,
} from './types';

export const FORBIDDEN_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;
// Strict RFC 1035 label syntax: 1..63 alnum chars per label, no leading/trailing
// hyphens, no empty labels (`a..b.com`), compatible with MV3 match patterns.
const SAFE_HOSTNAME_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const OPAQUE_SCHEME_REGEX =
  /^(?:about|blob|chrome|chrome-extension|data|edge|file|ftp|javascript|mailto|moz-extension|opera|tel|urn|view-source|ws|wss):/;
const NUMERIC_PORT_REGEX = /^\d{1,5}$/;

// ---------------------------------------------------------------------------
// Hostname Normalization & Matching
// ---------------------------------------------------------------------------

/**
 * Returns `true` if `url` is an `http:` or `https:` URL that the extension can theme.
 */
export function isThemeableUrl(url: string | undefined): boolean {
  if (!url) return false;
  return url.startsWith('http://') || url.startsWith('https://');
}

/**
 * Normalize a raw hostname or URL into a clean lowercase hostname without trailing dot.
 * Returns `''` if invalid or non-web.
 */
export function normalizeHostname(input: string): string {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    return '';
  }

  let host = trimmed;
  if (trimmed.includes('://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      host = parsed.hostname.toLowerCase();
    } catch {
      return '';
    }
  } else {
    if (OPAQUE_SCHEME_REGEX.test(trimmed)) {
      return '';
    }
    // Strip accidental path, query, or fragment
    host = host.split(/[/?#]/, 1)[0] ?? '';
    const colonIdx = host.indexOf(':');
    if (colonIdx !== -1) {
      if (host.startsWith('[')) {
        return '';
      }
      const portPart = host.slice(colonIdx + 1);
      if (!NUMERIC_PORT_REGEX.test(portPart)) {
        return '';
      }
      const portNum = Number(portPart);
      if (portNum < 1 || portNum > 65535) {
        return '';
      }
      host = host.slice(0, colonIdx);
    }

    // Reject whitespace, userinfo, backslashes, or IPv6 brackets before WHATWG
    // URL parsing so bare inputs (`foo@bar.com`, `a b`, `[::1]`) never sneak
    // past as valid hosts.
    if (!host || /[\s@\\[\]]/.test(host)) {
      return '';
    }

    // Validate & canonicalize every bare hostname via WHATWG `URL`:
    // - Encodes bare IDN labels to ASCII punycode
    // - Rejects invalid numeric hosts (`999.999.999.999`, `foo.123`)
    // - Canonicalizes shorthand IPv4 (`127.1` -> `127.0.0.1`)
    // matching the `://`-prefixed path 100%.
    try {
      const parsed = new URL(`http://${host}`);
      if (parsed.username || parsed.password || parsed.port) {
        return '';
      }
      host = parsed.hostname.toLowerCase();
    } catch {
      return '';
    }
  }

  // Strip a single trailing FQDN root dot (reject double dots like `example.com..`)
  if (host.endsWith('.') && !host.endsWith('..')) {
    host = host.slice(0, -1);
  }

  if (!host || FORBIDDEN_OBJECT_KEYS.has(host) || host.length > 253) {
    return '';
  }
  if (!SAFE_HOSTNAME_REGEX.test(host)) {
    return '';
  }

  return host;
}

declare const __TARGET_BROWSER__: 'chrome' | 'firefox' | undefined;

/**
 * Browser-restricted web store / account hosts where the active browser blocks
 * content script injection by policy regardless of granted host permissions.
 */
const CHROMIUM_RESTRICTED_WEB_HOSTS = /*#__PURE__*/ new Set<string>([
  'chromewebstore.google.com',
  'chrome.google.com',
  'microsoftedge.microsoft.com',
  'addons.opera.com',
]);

const FIREFOX_RESTRICTED_WEB_HOSTS = /*#__PURE__*/ new Set<string>([
  'addons.mozilla.org',
  'accounts.firefox.com',
  'support.mozilla.org',
  'discovery.addons.mozilla.org',
  'sync.services.mozilla.com',
  'install.mozilla.org',
]);

/**
 * Returns `true` if `hostname` is a browser-restricted store/account host where
 * the active target browser blocks content-script injection by policy.
 */
export function isRestrictedWebHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (!normalized) {
    return false;
  }
  const restrictedHosts =
    typeof __TARGET_BROWSER__ === 'string'
      ? __TARGET_BROWSER__ === 'firefox'
        ? FIREFOX_RESTRICTED_WEB_HOSTS
        : CHROMIUM_RESTRICTED_WEB_HOSTS
      : isFirefox()
        ? FIREFOX_RESTRICTED_WEB_HOSTS
        : CHROMIUM_RESTRICTED_WEB_HOSTS;
  return restrictedHosts.has(normalized);
}

/**
 * Extract normalized hostname from a tab URL. Returns `''` for chrome://, about:, etc.
 */
export function extractHostnameFromUrl(url: string | undefined): string {
  if (!isThemeableUrl(url)) {
    return '';
  }
  return normalizeHostname(url!);
}

/**
 * Find the most specific matching site rule for `hostname`.
 * Checks exact match first, then walks parent domains (e.g. `gist.github.com` -> `github.com`),
 * stopping before single-label TLDs and skipping numeric IPv4 addresses.
 */
export function findMatchingSiteRule(
  siteRules: Readonly<Record<string, SiteRule>>,
  hostname: string,
): { readonly host: string; readonly rule: SiteRule } | null {
  const normalized = normalizeHostname(hostname);
  if (!normalized) {
    return null;
  }

  const ownHas = Object.prototype.hasOwnProperty;

  // 1. Exact match
  if (ownHas.call(siteRules, normalized)) {
    const exact = siteRules[normalized];
    if (exact) {
      return { host: normalized, rule: exact };
    }
  }

  // Do not walk parent labels for IPv4 addresses or single-label hosts like `localhost`
  if (IPV4_REGEX.test(normalized) || !normalized.includes('.')) {
    return null;
  }

  // 2. Parent domain match (most specific to least specific, minimum 2 labels)
  const parts = normalized.split('.');
  for (let i = 1; i <= parts.length - 2; i++) {
    const candidate = parts.slice(i).join('.');
    if (ownHas.call(siteRules, candidate)) {
      const rule = siteRules[candidate];
      if (rule) {
        return { host: candidate, rule };
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Lightweight Coercion, Cloning & Effective Configuration Resolution
// ---------------------------------------------------------------------------

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function sanitizeDisabledAdapters(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 64 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function sanitizeFileExplorerIcons(
  raw: unknown,
): FileExplorerIconsConfig {
  const defaults = createDefaultFileExplorerIconsConfig();
  if (!isPlainRecord(raw)) {
    return defaults;
  }

  const providers = { ...defaults.providers } as Record<
    FileExplorerProviderId,
    boolean
  >;
  if (isPlainRecord(raw.providers)) {
    for (const id of FILE_EXPLORER_PROVIDER_IDS) {
      providers[id] = readBoolean(raw.providers[id], defaults.providers[id]);
    }
  }

  const customDomains: string[] = [];
  if (Array.isArray(raw.customDomains)) {
    const seen = new Set<string>();
    for (const entry of raw.customDomains) {
      if (typeof entry !== 'string') continue;
      const host = normalizeHostname(entry);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      customDomains.push(host);
      if (customDomains.length >= MAX_CUSTOM_ICON_DOMAINS) break;
    }
  }

  return {
    enabled: readBoolean(raw.enabled, defaults.enabled),
    providers,
    specificFolders: readBoolean(raw.specificFolders, defaults.specificFolders),
    monochrome: readBoolean(raw.monochrome, defaults.monochrome),
    customDomains,
  };
}

function coerceSiteRulesLight(raw: unknown): Record<string, SiteRule> {
  const rules: Record<string, SiteRule> = {};
  if (!isPlainRecord(raw)) {
    return rules;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !isPlainRecord(value)) continue;
    const targetHost =
      typeof value.hostname === 'string' && value.hostname.trim()
        ? value.hostname
        : key;
    const host = normalizeHostname(targetHost);
    if (!host) continue;

    const rule: SiteRule = {
      hostname: host,
      enabled: readBoolean(value.enabled, true),
      mode: isEngineMode(value.mode) ? value.mode : 'auto',
    };
    if (isFlavorId(value.flavor)) {
      rule.flavor = value.flavor;
    }
    if (isAccentId(value.accent)) {
      rule.accent = value.accent;
    }
    if (typeof value.customCss === 'string' && value.customCss.length > 0) {
      rule.customCss = value.customCss;
    }
    rules[host] = rule;
  }
  return rules;
}

/**
 * Shared 15-field `ExtensionSettings` coercion core parameterized by the
 * site-rules parser so `storage.ts` (full CSS sanitization) and `storage-light.ts`
 * (lean content-script reads) never drift on schema fields.
 */
export function coerceSettingsWithSiteRules(
  raw: unknown,
  parseSiteRules: (rawRules: unknown) => Record<string, SiteRule>,
): ExtensionSettings {
  if (!isPlainRecord(raw)) {
    return createDefaultSettings();
  }

  return {
    globalEnabled: readBoolean(raw.globalEnabled, DEFAULT_SETTINGS.globalEnabled),
    flavor: isFlavorId(raw.flavor) ? raw.flavor : DEFAULT_SETTINGS.flavor,
    autoSystemTheme: readBoolean(
      raw.autoSystemTheme,
      DEFAULT_SETTINGS.autoSystemTheme,
    ),
    lightFlavor: isFlavorId(raw.lightFlavor)
      ? raw.lightFlavor
      : DEFAULT_SETTINGS.lightFlavor,
    darkFlavor: isFlavorId(raw.darkFlavor)
      ? raw.darkFlavor
      : DEFAULT_SETTINGS.darkFlavor,
    accent: isAccentId(raw.accent) ? raw.accent : DEFAULT_SETTINGS.accent,
    oledCrust: readBoolean(raw.oledCrust, DEFAULT_SETTINGS.oledCrust),
    customScrollbars: readBoolean(
      raw.customScrollbars,
      DEFAULT_SETTINGS.customScrollbars,
    ),
    customSelection: readBoolean(
      raw.customSelection,
      DEFAULT_SETTINGS.customSelection,
    ),
    adaptiveFallback: readBoolean(
      raw.adaptiveFallback,
      DEFAULT_SETTINGS.adaptiveFallback,
    ),
    adaptiveContrastBoost: readBoolean(
      raw.adaptiveContrastBoost,
      DEFAULT_SETTINGS.adaptiveContrastBoost,
    ),
    preserveMedia: readBoolean(raw.preserveMedia, DEFAULT_SETTINGS.preserveMedia),
    disabledAdapters: sanitizeDisabledAdapters(raw.disabledAdapters),
    siteRules: parseSiteRules(raw.siteRules),
    fileExplorerIcons: sanitizeFileExplorerIcons(raw.fileExplorerIcons),
    version: SETTINGS_VERSION,
  };
}

/**
 * Validate and normalize already-sanitized persisted settings from `storage.local`
 * without pulling in the CSS lexical sanitizer (`css-sanitize.ts`).
 */
export function coerceContentSettings(raw: unknown): ExtensionSettings {
  return coerceSettingsWithSiteRules(raw, coerceSiteRulesLight);
}

export function cloneSettings(settings: ExtensionSettings): ExtensionSettings {
  const siteRules: Record<string, SiteRule> = {};
  for (const [host, rule] of Object.entries(settings.siteRules)) {
    siteRules[host] = { ...rule };
  }
  return {
    ...settings,
    disabledAdapters: [...settings.disabledAdapters],
    siteRules,
    fileExplorerIcons: cloneFileExplorerIconsConfig(settings.fileExplorerIcons),
  };
}

/**
 * Resolve the effective theme configuration for a given hostname and system
 * color-scheme preference (`prefersDark`), applying exact or parent domain
 * site rules over global defaults.
 */
export function resolveEffectiveConfig(
  settings: ExtensionSettings,
  hostname: string,
  prefersDark: boolean,
): EffectiveSiteConfig {
  const normalizedHost = normalizeHostname(hostname);
  const match = findMatchingSiteRule(settings.siteRules, normalizedHost);
  const rule = match?.rule ?? null;

  const baseFlavor: FlavorId = settings.autoSystemTheme
    ? prefersDark
      ? settings.darkFlavor
      : settings.lightFlavor
    : settings.flavor;

  const mode = rule?.mode ?? 'auto';
  const flavor: FlavorId = rule?.flavor ?? baseFlavor;
  const accent = rule?.accent ?? settings.accent;
  const isDark = PALETTES[flavor].dark;

  const enabled =
    settings.globalEnabled &&
    (rule ? rule.enabled : true) &&
    mode !== 'off';

  return {
    hostname: normalizedHost,
    enabled,
    mode,
    flavor,
    accent,
    isDark,
    oledCrust: settings.oledCrust && isDark,
    customScrollbars: settings.customScrollbars,
    customSelection: settings.customSelection,
    adaptiveFallback: settings.adaptiveFallback,
    adaptiveContrastBoost: settings.adaptiveContrastBoost,
    preserveMedia: settings.preserveMedia,
    customCss: rule?.customCss ?? '',
    matchedRuleHost: match?.host ?? null,
    disabledAdapters: settings.disabledAdapters,
    fileExplorerIcons: cloneFileExplorerIconsConfig(settings.fileExplorerIcons),
  };
}

// ---------------------------------------------------------------------------
// Lean Read-Only Content-Script Storage Cache & Subscription
// ---------------------------------------------------------------------------

let cachedContentSettings: ExtensionSettings | null = null;
let inflightContentLoad: Promise<ExtensionSettings> | null = null;
let contentStorageListenerAttached = false;
let contentEpoch = 0;
const contentSubscribers = new Set<(settings: ExtensionSettings) => void>();

function ensureContentStorageListener(): void {
  if (contentStorageListenerAttached) return;
  contentStorageListenerAttached = true;
  storageLocal.onChanged((changes, areaName) => {
    if (areaName !== 'local') return;
    const entry = changes[STORAGE_KEY];
    if (!entry) return;
    const next = coerceContentSettings(entry.newValue);
    contentEpoch++;
    cachedContentSettings = next;
    for (const listener of contentSubscribers) {
      try {
        listener(cloneSettings(next));
      } catch {
        // Isolate subscriber exceptions so all listeners receive updates.
      }
    }
  });
}

/**
 * Load already-sanitized settings from `storage.local` for read-only content
 * scripts without importing `css-sanitize.ts` or the write queue.
 */
export async function loadContentSettings(
  forceRefresh = false,
): Promise<ExtensionSettings> {
  ensureContentStorageListener();

  if (!forceRefresh && cachedContentSettings) {
    return cloneSettings(cachedContentSettings);
  }

  if (!forceRefresh && inflightContentLoad) {
    const loaded = await inflightContentLoad;
    return cloneSettings(loaded);
  }

  const loadEpoch = contentEpoch;
  const loadPromise = (async () => {
    const rawMap = await storageLocal.get<Record<string, unknown>>(STORAGE_KEY);
    if (contentEpoch !== loadEpoch && cachedContentSettings) {
      return cachedContentSettings;
    }
    const coerced = coerceContentSettings(rawMap[STORAGE_KEY]);
    if (contentEpoch === loadEpoch) {
      cachedContentSettings = coerced;
    }
    return cachedContentSettings ?? coerced;
  })();

  inflightContentLoad = loadPromise;

  try {
    const loaded = await loadPromise;
    return cloneSettings(loaded);
  } finally {
    if (inflightContentLoad === loadPromise) {
      inflightContentLoad = null;
    }
  }
}

/**
 * Subscribe to cross-context `storage.local` settings updates in read-only
 * content scripts.
 */
export function subscribeContentSettings(
  listener: (settings: ExtensionSettings) => void,
): () => void {
  ensureContentStorageListener();
  contentSubscribers.add(listener);
  return () => {
    contentSubscribers.delete(listener);
  };
}

/**
 * Reset in-memory content settings cache (intended for test isolation).
 */
export function resetContentSettingsCache(): void {
  contentEpoch++;
  cachedContentSettings = null;
  inflightContentLoad = null;
}
