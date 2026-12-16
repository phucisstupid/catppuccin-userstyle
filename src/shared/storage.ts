/**
 * Cached storage layer, settings validation & schema migration, JSON import/export
 * sanitization, and effective per-site configuration resolution with exact & parent
 * domain matching.
 */

import { storageLocal } from './browser-api';
import {
  createDefaultSettings,
  createDefaultSiteRule,
  DEFAULT_SETTINGS,
  EXPORT_SCHEMA,
  isEngineMode,
  MAX_CUSTOM_CSS_BYTES,
  MAX_IMPORT_JSON_BYTES,
  SETTINGS_VERSION,
  STORAGE_KEY,
} from './defaults';
import {
  cloneFileExplorerIconsConfig,
  createDefaultFileExplorerIconsConfig,
  FILE_EXPLORER_PROVIDER_IDS,
} from './file-icons';
import { isAccentId, isFlavorId, PALETTES } from './palette';
import type {
  EffectiveSiteConfig,
  ExtensionSettings,
  FileExplorerIconsConfig,
  FileExplorerProviderId,
  FlavorId,
  SiteRule,
} from './types';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;
// Strict RFC 1035 label syntax: 1..63 alnum chars per label, no leading/trailing
// hyphens, no empty labels (`a..b.com`), compatible with MV3 match patterns.
const SAFE_HOSTNAME_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_ASCII_REGEX = /[^\x00-\x7f]/;
const OPAQUE_SCHEME_REGEX =
  /^(?:about|blob|chrome|chrome-extension|data|edge|file|ftp|javascript|mailto|moz-extension|opera|tel|urn|view-source|ws|wss):/;
const NUMERIC_PORT_REGEX = /^\d{1,5}$/;
const REMOTE_CSS_IMPORT_REGEX =
  /@import(?:\s|\/\*[\s\S]*?\*\/)+(?:url\(\s*(?:(['"])\s*(?:https?:)?\/\/[^'"]*\1|(?:https?:)?\/\/[^)\s]*)\s*\)|(['"])\s*(?:https?:)?\/\/[^'"]*\2)[^;]*(?:;|$)/gi;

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

    // Normalize bare internationalized (IDN) domain names to ASCII punycode
    if (NON_ASCII_REGEX.test(host)) {
      if (/[\s@\\]/.test(host)) {
        return '';
      }
      try {
        host = new URL(`http://${host}`).hostname.toLowerCase();
      } catch {
        return '';
      }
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
// Validation & Schema Migration
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function sanitizeCustomCss(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined;
  }
  const stripped = raw.replace(REMOTE_CSS_IMPORT_REGEX, '');
  const cleaned = stripped !== raw ? stripped.trim() : stripped;
  if (cleaned.length === 0) {
    return undefined;
  }
  // Truncate safely if an imported file exceeds the 64 KiB cap
  return cleaned.length > MAX_CUSTOM_CSS_BYTES
    ? cleaned.slice(0, MAX_CUSTOM_CSS_BYTES)
    : cleaned;
}

export function sanitizeSiteRule(
  rawHost: string,
  rawRule: unknown,
): SiteRule | null {
  const host = normalizeHostname(rawHost);
  if (!host || !isPlainRecord(rawRule)) {
    return null;
  }

  const rule: SiteRule = {
    hostname: host,
    enabled: readBoolean(rawRule.enabled, true),
    mode: isEngineMode(rawRule.mode) ? rawRule.mode : 'auto',
  };

  if (isFlavorId(rawRule.flavor)) {
    rule.flavor = rawRule.flavor;
  }
  if (isAccentId(rawRule.accent)) {
    rule.accent = rawRule.accent;
  }
  const customCss = sanitizeCustomCss(rawRule.customCss);
  if (customCss !== undefined) {
    rule.customCss = customCss;
  }

  return rule;
}

function sanitizeDisabledAdapters(raw: unknown): string[] {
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

function sanitizeSiteRules(raw: unknown): Record<string, SiteRule> {
  const rules: Record<string, SiteRule> = {};
  if (!isPlainRecord(raw)) {
    return rules;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    const targetHost =
      isPlainRecord(value) && typeof value.hostname === 'string' && value.hostname.trim()
        ? value.hostname
        : key;
    const sanitized = sanitizeSiteRule(targetHost, value);
    if (sanitized) {
      rules[sanitized.hostname] = sanitized;
    }
  }
  return rules;
}

const MAX_CUSTOM_ICON_DOMAINS = 128;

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

/**
 * Validate and migrate arbitrary persisted/imported data into a strict, safe
 * `ExtensionSettings` object at the current `SETTINGS_VERSION`.
 */
export function migrateSettings(raw: unknown): ExtensionSettings {
  if (!isPlainRecord(raw)) {
    return createDefaultSettings();
  }

  const migrated: ExtensionSettings = {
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
    siteRules: sanitizeSiteRules(raw.siteRules),
    fileExplorerIcons: sanitizeFileExplorerIcons(raw.fileExplorerIcons),
    version: SETTINGS_VERSION,
  };

  return migrated;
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

// ---------------------------------------------------------------------------
// Effective Configuration Resolution
// ---------------------------------------------------------------------------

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
// JSON Export / Import Sanitization
// ---------------------------------------------------------------------------

export interface SettingsExportEnvelope {
  readonly schema: typeof EXPORT_SCHEMA;
  readonly version: number;
  readonly exportedAt: string;
  readonly settings: ExtensionSettings;
}

export function exportSettingsJson(settings: ExtensionSettings): string {
  const sanitized = migrateSettings(settings);
  const envelope: SettingsExportEnvelope = {
    schema: EXPORT_SCHEMA,
    version: SETTINGS_VERSION,
    exportedAt: new Date().toISOString(),
    settings: sanitized,
  };
  return JSON.stringify(envelope, null, 2);
}

export type ImportSettingsResult =
  | { readonly ok: true; readonly settings: ExtensionSettings }
  | { readonly ok: false; readonly error: string };

/**
 * Safely parse and sanitize an imported JSON settings string.
 * Accepts both the versioned export envelope (`{ schema, settings }`)
 * and a raw `ExtensionSettings` object.
 */
export function importSettingsJson(json: string): ImportSettingsResult {
  if (typeof json !== 'string' || !json.trim()) {
    return { ok: false, error: 'Settings JSON is empty.' };
  }
  if (json.length > MAX_IMPORT_JSON_BYTES) {
    return {
      ok: false,
      error: `Settings JSON exceeds maximum allowed size (${MAX_IMPORT_JSON_BYTES} bytes).`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: 'Settings JSON must be a JSON object.' };
  }

  let candidate: unknown = parsed;
  if ('settings' in parsed) {
    if (
      'schema' in parsed &&
      parsed.schema !== undefined &&
      parsed.schema !== EXPORT_SCHEMA
    ) {
      return {
        ok: false,
        error: `Unsupported settings schema: "${String(parsed.schema)}".`,
      };
    }
    if (!isPlainRecord(parsed.settings)) {
      return {
        ok: false,
        error: 'Export envelope "settings" field must be an object.',
      };
    }
    candidate = parsed.settings;
  } else {
    // Reject arbitrary unrelated JSON objects that contain zero recognized setting keys
    const knownKeys = new Set(Object.keys(DEFAULT_SETTINGS));
    const hasAnyKnownKey = Object.keys(parsed).some((k) => knownKeys.has(k));
    if (!hasAnyKnownKey) {
      return {
        ok: false,
        error: 'JSON object does not contain any recognized Catppuccin settings.',
      };
    }
  }

  return {
    ok: true,
    settings: migrateSettings(candidate),
  };
}

// ---------------------------------------------------------------------------
// Cached Storage Access & Subscriptions
// ---------------------------------------------------------------------------

let cachedSettings: ExtensionSettings | null = null;
let inflightLoad: Promise<ExtensionSettings> | null = null;
let storageListenerAttached = false;
let mutationEpoch = 0;
const subscribers = new Set<(settings: ExtensionSettings) => void>();

function notifySubscribers(next: ExtensionSettings): void {
  for (const listener of subscribers) {
    try {
      listener(cloneSettings(next));
    } catch {
      // Isolate subscriber exceptions so all listeners receive updates.
    }
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached) return;
  storageListenerAttached = true;
  storageLocal.onChanged((changes, areaName) => {
    if (areaName !== 'local') return;
    const entry = changes[STORAGE_KEY];
    if (!entry) return;
    const next = migrateSettings(entry.newValue);
    mutationEpoch++;
    cachedSettings = next;
    notifySubscribers(next);
  });
}

/**
 * Load settings from `storage.local` with in-memory caching and automatic migration.
 */
export async function loadSettings(
  forceRefresh = false,
): Promise<ExtensionSettings> {
  ensureStorageListener();

  if (!forceRefresh && cachedSettings) {
    return cloneSettings(cachedSettings);
  }

  if (!forceRefresh && inflightLoad) {
    const loaded = await inflightLoad;
    return cloneSettings(loaded);
  }

  const loadEpoch = mutationEpoch;
  const loadPromise = (async () => {
    const rawMap = await storageLocal.get<Record<string, unknown>>(STORAGE_KEY);
    // Guard against stale storage.local.get responses overwriting a newer saveSettings()
    // or storage.onChanged mutation that arrived while the read was in flight.
    if (mutationEpoch !== loadEpoch && cachedSettings) {
      return cachedSettings;
    }
    const rawSettings = rawMap[STORAGE_KEY];
    const migrated = migrateSettings(rawSettings);
    if (mutationEpoch === loadEpoch) {
      cachedSettings = migrated;
    }
    return cachedSettings ?? migrated;
  })();

  inflightLoad = loadPromise;

  try {
    const loaded = await loadPromise;
    return cloneSettings(loaded);
  } finally {
    if (inflightLoad === loadPromise) {
      inflightLoad = null;
    }
  }
}

/**
 * Validate and persist a full settings object to `storage.local`.
 */
export async function saveSettings(
  settings: ExtensionSettings,
): Promise<ExtensionSettings> {
  ensureStorageListener();
  const sanitized = migrateSettings(settings);
  mutationEpoch++;
  cachedSettings = sanitized;
  await storageLocal.set({ [STORAGE_KEY]: sanitized });
  notifySubscribers(sanitized);
  return cloneSettings(sanitized);
}

/**
 * Merge a partial settings patch into stored settings (or replace entirely when `replace=true`).
 */
export async function updateSettings(
  patch: Partial<ExtensionSettings>,
  replace = false,
): Promise<ExtensionSettings> {
  const base = replace ? createDefaultSettings() : await loadSettings();
  const merged: ExtensionSettings = {
    ...base,
    ...patch,
    disabledAdapters:
      patch.disabledAdapters !== undefined
        ? patch.disabledAdapters
        : base.disabledAdapters,
    siteRules:
      patch.siteRules !== undefined ? patch.siteRules : base.siteRules,
    fileExplorerIcons:
      patch.fileExplorerIcons !== undefined
        ? patch.fileExplorerIcons
        : base.fileExplorerIcons,
    version: SETTINGS_VERSION,
  };
  return saveSettings(merged);
}

/**
 * Create or update a per-site rule for `hostname`.
 */
export async function upsertSiteRule(
  hostname: string,
  patch: Partial<Omit<SiteRule, 'hostname'>>,
): Promise<ExtensionSettings> {
  const host = normalizeHostname(hostname);
  if (!host) {
    throw new Error(`Invalid hostname for site rule: "${hostname}"`);
  }

  const current = await loadSettings();
  const existing = current.siteRules[host] ?? createDefaultSiteRule(host);
  const nextRule: SiteRule = {
    ...existing,
    ...patch,
    hostname: host,
  };

  // Clean explicit undefined optional overrides so removing a site-specific flavor falls back cleanly
  if (patch.flavor === undefined && 'flavor' in patch) {
    delete nextRule.flavor;
  }
  if (patch.accent === undefined && 'accent' in patch) {
    delete nextRule.accent;
  }
  if (
    ('customCss' in patch && (!patch.customCss || !patch.customCss.trim())) ||
    nextRule.customCss === ''
  ) {
    delete nextRule.customCss;
  }

  const nextRules: Record<string, SiteRule> = {
    ...current.siteRules,
    [host]: nextRule,
  };

  return saveSettings({
    ...current,
    siteRules: nextRules,
  });
}

/**
 * Remove a per-site rule for `hostname`.
 */
export async function removeSiteRule(
  hostname: string,
): Promise<ExtensionSettings> {
  const host = normalizeHostname(hostname);
  const current = await loadSettings();
  if (!host || !(host in current.siteRules)) {
    return current;
  }
  const nextRules = { ...current.siteRules };
  delete nextRules[host];
  return saveSettings({
    ...current,
    siteRules: nextRules,
  });
}

/**
 * Toggle theming enabled/disabled for a specific hostname (exact host rule).
 */
export async function toggleSiteEnabled(
  hostname: string,
  forcedState?: boolean,
): Promise<{
  readonly hostname: string;
  readonly enabled: boolean;
  readonly settings: ExtensionSettings;
}> {
  const host = normalizeHostname(hostname);
  if (!host) {
    throw new Error(`Cannot toggle theming for invalid hostname: "${hostname}"`);
  }

  const current = await loadSettings();
  const match = findMatchingSiteRule(current.siteRules, host);
  const currentlyEnabled = match
    ? match.rule.enabled && match.rule.mode !== 'off'
    : true;
  const nextEnabled =
    typeof forcedState === 'boolean' ? forcedState : !currentlyEnabled;

  const existingExact = current.siteRules[host];
  const nextMode =
    nextEnabled && existingExact?.mode === 'off'
      ? 'auto'
      : (existingExact?.mode ?? 'auto');

  const updated = await upsertSiteRule(host, {
    enabled: nextEnabled,
    mode: nextMode,
  });

  return {
    hostname: host,
    enabled: nextEnabled,
    settings: updated,
  };
}

/**
 * Subscribe to settings changes from either local saves or cross-context `storage.onChanged`.
 */
export function subscribeSettings(
  listener: (settings: ExtensionSettings) => void,
): () => void {
  ensureStorageListener();
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

/**
 * Reset in-memory storage cache (intended for test isolation).
 */
export function resetSettingsCache(): void {
  mutationEpoch++;
  cachedSettings = null;
  inflightLoad = null;
}
