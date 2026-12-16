/**
 * Cached storage layer, settings validation & schema migration, JSON import/export
 * sanitization, and effective per-site configuration resolution with exact & parent
 * domain matching.
 */

import { storageLocal } from './browser-api';
import {
  sanitizeCustomCss,
  stripRemoteCssImports,
  stripRemoteCssUrls,
  truncateUtf8Bytes,
} from './css-sanitize';
import {
  createDefaultSettings,
  createDefaultSiteRule,
  DEFAULT_SETTINGS,
  EXPORT_SCHEMA,
  isEngineMode,
  MAX_IMPORT_JSON_BYTES,
  SETTINGS_VERSION,
  STORAGE_KEY,
} from './defaults';
import { isAccentId, isFlavorId } from './palette';
import { createSerialQueue } from './serial-queue';
import {
  cloneSettings,
  extractHostnameFromUrl,
  findMatchingSiteRule,
  FORBIDDEN_OBJECT_KEYS,
  isThemeableUrl,
  normalizeHostname,
  resolveEffectiveConfig,
  sanitizeDisabledAdapters,
  sanitizeFileExplorerIcons,
} from './storage-light';
import {
  isPlainRecord,
  type ExtensionSettings,
  type SiteRule,
} from './types';

export {
  cloneSettings,
  extractHostnameFromUrl,
  findMatchingSiteRule,
  isThemeableUrl,
  normalizeHostname,
  resolveEffectiveConfig,
  sanitizeCustomCss,
  sanitizeFileExplorerIcons,
  stripRemoteCssImports,
  stripRemoteCssUrls,
  truncateUtf8Bytes,
};

const TEXT_ENCODER = new TextEncoder();
export const MAX_SETTINGS_STORAGE_BYTES = MAX_IMPORT_JSON_BYTES;

// ---------------------------------------------------------------------------
// Validation & Schema Migration
// ---------------------------------------------------------------------------

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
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
  if (TEXT_ENCODER.encode(json).byteLength > MAX_IMPORT_JSON_BYTES) {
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

const MAX_PENDING_SELF_ECHOES = 32;
let cachedSettings: ExtensionSettings | null = null;
let inflightLoad: Promise<ExtensionSettings> | null = null;
let storageListenerAttached = false;
let mutationEpoch = 0;
const writeQueue = createSerialQueue();
let inLocalSetDepth = 0;
let pendingSetSerialized: string | null = null;
const pendingSelfEchoQueue: string[] = [];
const subscribers = new Set<(settings: ExtensionSettings) => void>();

function enqueueStorageWrite<T>(task: () => Promise<T>): Promise<T> {
  return writeQueue.enqueue(task);
}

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
    const nextJson = JSON.stringify(next);

    // Suppress synchronous/mid-await echo emitted by our own in-flight storageLocal.set()
    if (inLocalSetDepth > 0 && pendingSetSerialized === nextJson) {
      pendingSetSerialized = null;
      return;
    }

    // Suppress asynchronous storage.onChanged echoes of our own committed saves,
    // advancing past any coalesced or dropped earlier self-echoes cleanly.
    const selfEchoIdx = pendingSelfEchoQueue.indexOf(nextJson);
    if (selfEchoIdx !== -1) {
      pendingSelfEchoQueue.splice(0, selfEchoIdx + 1);
      return;
    }

    pendingSelfEchoQueue.length = 0;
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

async function writeSettingsUnlocked(
  settings: ExtensionSettings,
  forcePersist = false,
): Promise<ExtensionSettings> {
  ensureStorageListener();
  const sanitized = migrateSettings(settings);
  const serialized = JSON.stringify(sanitized);

  if (TEXT_ENCODER.encode(serialized).byteLength > MAX_SETTINGS_STORAGE_BYTES) {
    throw new Error('Settings exceed the 512 KB storage limit.');
  }

  // Skip no-op writes when cachedSettings already equals the sanitized payload;
  // Chrome & Firefox suppress storage.onChanged for deeply equal values, which
  // would otherwise leave an unmatched entry stranded in pendingSelfEchoQueue.
  if (
    !forcePersist &&
    cachedSettings !== null &&
    JSON.stringify(cachedSettings) === serialized
  ) {
    return cloneSettings(cachedSettings);
  }

  inLocalSetDepth++;
  pendingSetSerialized = serialized;
  let echoConsumedDuringSet = false;
  try {
    await storageLocal.set({ [STORAGE_KEY]: sanitized });
    echoConsumedDuringSet = pendingSetSerialized === null;
  } finally {
    inLocalSetDepth--;
    if (pendingSetSerialized === serialized) {
      pendingSetSerialized = null;
    }
  }

  // Commit in-memory cache ONLY AFTER storageLocal.set() succeeds.
  mutationEpoch++;
  cachedSettings = sanitized;
  if (!echoConsumedDuringSet) {
    pendingSelfEchoQueue.push(serialized);
    if (pendingSelfEchoQueue.length > MAX_PENDING_SELF_ECHOES) {
      pendingSelfEchoQueue.shift();
    }
  }
  notifySubscribers(sanitized);
  return cloneSettings(sanitized);
}

/**
 * Ensure persisted settings exist in `storage.local` and are migrated to the
 * latest schema version.
 *
 * Runs inside the serialized `enqueueStorageWrite()` queue to avoid read-modify-write
 * races against concurrent `UPDATE_SETTINGS` / `TOGGLE_SITE` writes, and skips
 * `storage.local.set()` when stored settings are already up-to-date.
 */
export function ensureSettingsInitialized(): Promise<ExtensionSettings> {
  return enqueueStorageWrite(async () => {
    ensureStorageListener();
    const rawMap = await storageLocal.get<Record<string, unknown>>(STORAGE_KEY);
    const existing = rawMap[STORAGE_KEY];
    if (!existing) {
      return writeSettingsUnlocked(createDefaultSettings(), true);
    }
    const migrated = migrateSettings(existing);
    if (isPlainRecord(existing)) {
      try {
        if (JSON.stringify(existing) === JSON.stringify(migrated)) {
          mutationEpoch++;
          cachedSettings = migrated;
          return cloneSettings(migrated);
        }
      } catch {
        // Non-serializable persisted value: rewrite cleanly below.
      }
    }
    return writeSettingsUnlocked(migrated, true);
  });
}

/**
 * Validate and persist a full settings object to `storage.local`.
 * Serialized through the in-process storage write queue to prevent lost updates.
 */
export function saveSettings(
  settings: ExtensionSettings,
): Promise<ExtensionSettings> {
  return enqueueStorageWrite(() => writeSettingsUnlocked(settings));
}

/**
 * Merge a partial settings patch into stored settings (or replace entirely when `replace=true`).
 * Serialized through the in-process storage write queue to prevent RMW races.
 */
export function updateSettings(
  patch: Partial<ExtensionSettings>,
  replace = false,
): Promise<ExtensionSettings> {
  return enqueueStorageWrite(async () => {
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
    return writeSettingsUnlocked(merged);
  });
}

async function upsertSiteRuleUnlocked(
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

  return writeSettingsUnlocked({
    ...current,
    siteRules: nextRules,
  });
}

/**
 * Create or update a per-site rule for `hostname`.
 */
export function upsertSiteRule(
  hostname: string,
  patch: Partial<Omit<SiteRule, 'hostname'>>,
): Promise<ExtensionSettings> {
  return enqueueStorageWrite(() => upsertSiteRuleUnlocked(hostname, patch));
}

/**
 * Atomically replace (or rename) a single per-site rule inside the serialized
 * write queue without overwriting unrelated site rules (e.g. concurrent `Alt+Shift+C`).
 */
export function replaceSiteRule(
  hostname: string,
  rule: SiteRule,
  previousHostname?: string,
): Promise<{
  readonly hostname: string;
  readonly settings: ExtensionSettings;
}> {
  return enqueueStorageWrite(async () => {
    const host = normalizeHostname(hostname);
    if (!host) {
      throw new Error(`Invalid hostname for site rule: "${hostname}"`);
    }
    const sanitized = sanitizeSiteRule(host, rule);
    if (!sanitized) {
      throw new Error(`Invalid site rule payload for "${hostname}"`);
    }
    const current = await loadSettings();
    const nextRules: Record<string, SiteRule> = { ...current.siteRules };
    if (previousHostname) {
      const prevHost = normalizeHostname(previousHostname);
      if (prevHost && prevHost !== host) {
        delete nextRules[prevHost];
      }
    }
    nextRules[host] = sanitized;
    const saved = await writeSettingsUnlocked({
      ...current,
      siteRules: nextRules,
    });
    return { hostname: host, settings: saved };
  });
}

/**
 * Remove a per-site rule for `hostname`.
 */
export function removeSiteRule(hostname: string): Promise<ExtensionSettings> {
  return enqueueStorageWrite(async () => {
    const host = normalizeHostname(hostname);
    const current = await loadSettings();
    if (!host || !(host in current.siteRules)) {
      return current;
    }
    const nextRules = { ...current.siteRules };
    delete nextRules[host];
    return writeSettingsUnlocked({
      ...current,
      siteRules: nextRules,
    });
  });
}

/**
 * Toggle theming enabled/disabled for a specific hostname (exact host rule).
 */
export function toggleSiteEnabled(
  hostname: string,
  forcedState?: boolean,
): Promise<{
  readonly hostname: string;
  readonly enabled: boolean;
  readonly settings: ExtensionSettings;
}> {
  return enqueueStorageWrite(async () => {
    const host = normalizeHostname(hostname);
    if (!host) {
      throw new Error(
        `Cannot toggle theming for invalid hostname: "${hostname}"`,
      );
    }

    const current = await loadSettings();
    const match = findMatchingSiteRule(current.siteRules, host);
    const currentlyEnabled = match
      ? match.rule.enabled && match.rule.mode !== 'off'
      : true;
    const nextEnabled =
      typeof forcedState === 'boolean' ? forcedState : !currentlyEnabled;

    const existingExact = current.siteRules[host];
    const inheritedRule = !existingExact && match ? match.rule : undefined;
    const nextMode = existingExact
      ? nextEnabled && existingExact.mode === 'off'
        ? 'auto'
        : existingExact.mode
      : inheritedRule && inheritedRule.mode !== 'off'
        ? inheritedRule.mode
        : 'auto';

    const patch: Partial<Omit<SiteRule, 'hostname'>> = {
      enabled: nextEnabled,
      mode: nextMode,
    };
    if (inheritedRule) {
      if (inheritedRule.flavor !== undefined) {
        patch.flavor = inheritedRule.flavor;
      }
      if (inheritedRule.accent !== undefined) {
        patch.accent = inheritedRule.accent;
      }
      if (inheritedRule.customCss !== undefined) {
        // Inherit parent customCss unless duplicating it would exceed the 512 KiB
        // total settings storage cap (prevents subdomain toggles from failing on
        // near-full storage or bloating storage.local unnecessarily).
        const candidate: ExtensionSettings = {
          ...current,
          siteRules: {
            ...current.siteRules,
            [host]: {
              hostname: host,
              enabled: nextEnabled,
              mode: nextMode,
              ...(patch.flavor !== undefined ? { flavor: patch.flavor } : {}),
              ...(patch.accent !== undefined ? { accent: patch.accent } : {}),
              customCss: inheritedRule.customCss,
            },
          },
        };
        if (
          TEXT_ENCODER.encode(JSON.stringify(candidate)).byteLength <=
          MAX_SETTINGS_STORAGE_BYTES
        ) {
          patch.customCss = inheritedRule.customCss;
        }
      }
    }

    const updated = await upsertSiteRuleUnlocked(host, patch);

    return {
      hostname: host,
      enabled: nextEnabled,
      settings: updated,
    };
  });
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
  inLocalSetDepth = 0;
  pendingSetSerialized = null;
  pendingSelfEchoQueue.length = 0;
}
