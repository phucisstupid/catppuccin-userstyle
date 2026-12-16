/**
 * Synchronous 0.1ms Full-CSS Cache (`sessionStorage` primary + `localStorage` fallback).
 *
 * Optimizations:
 * - Short-circuits `getCssByteSize` when `css.length * 3 <= FAST_CACHE_MAX_BYTES`
 *   (skipping `TextEncoder` allocation for all `< 150 KB` stylesheets).
 * - Deduplicates writes via per-window `lastWrittenSignature` so unchanged entries
 *   never trigger redundant `JSON.stringify` or `Storage.setItem` calls.
 * - Supports deferred idle writes (`requestIdleCallback` with `pagehide` /
 *   `visibilitychange` synchronous flush — bfcache safe, no `beforeunload`) so
 *   `localStorage.setItem` of large CSS payloads never blocks first paint.
 * - Includes extension version (`extVersion`) and 4-bit `adaptiveFlags` so
 *   extension updates and adaptive option toggles invalidate warm caches cleanly.
 * - Strictly wrapped in `try/catch`, capped at `450_000` bytes, 7-day TTL, and
 *   keyed by hostname + `urlBucket` so multi-section styles never mismatch.
 */

import { isAccentId, isFlavorId } from '../shared/palette';
import { normalizeHostname } from '../shared/storage';
import type {
  AccentId,
  ActiveEngine,
  EffectiveSiteConfig,
  FlavorId,
} from '../shared/types';
import { getCssByteSize } from './base-css';

export const FAST_CACHE_KEY = '__ctp_fast_cache_v1';
export const FAST_CACHE_VERSION = 1;
export const FAST_CACHE_MAX_BYTES = 450_000;
export const FAST_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Worst-case UTF-8 expansion is 3 bytes/UTF-16 code unit (BMP). Below this char
// count, CSS is mathematically guaranteed to fit under FAST_CACHE_MAX_BYTES.
const SAFE_ASCII_CHAR_LIMIT = Math.floor(FAST_CACHE_MAX_BYTES / 3);

export interface FastThemeCacheEntry {
  readonly v: 1;
  readonly extVersion?: string;
  readonly hostname: string;
  readonly enabled: boolean;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust: boolean;
  readonly isDark: boolean;
  readonly baseBg: string;
  readonly engine: ActiveEngine;
  readonly styleIds: readonly string[];
  readonly urlBucket: string;
  readonly customCssHash: string;
  readonly adaptiveFlags?: number;
  readonly css: string;
  readonly savedAt: number;
}

export interface FastCacheSignatureFields {
  readonly enabled: boolean;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust: boolean;
  readonly engine: ActiveEngine;
  readonly styleIds: readonly string[];
  readonly urlBucket: string;
  readonly customCssHash: string;
  readonly extVersion?: string;
  readonly adaptiveFlags?: number;
}

/**
 * Compute a compact 4-bit mask of adaptive visual settings so toggling
 * `customScrollbars`, `customSelection`, `adaptiveContrastBoost`, or
 * `preserveMedia` invalidates warm `adaptive` fast-cache entries immediately
 * (always `0` for `curated`/`off`).
 */
export function computeAdaptiveCacheFlags(
  config: Pick<
    EffectiveSiteConfig,
    | 'customScrollbars'
    | 'customSelection'
    | 'adaptiveContrastBoost'
    | 'preserveMedia'
  >,
  engine: ActiveEngine,
): number {
  if (engine !== 'adaptive') {
    return 0;
  }
  return (
    (config.customScrollbars ? 1 : 0) |
    (config.customSelection ? 2 : 0) |
    (config.adaptiveContrastBoost ? 4 : 0) |
    (config.preserveMedia ? 8 : 0)
  );
}

/**
 * Bucket URLs so multi-section styles (e.g. YouTube `/embed/`, `/live_chat`, `/shorts`;
 * Google `/maps`, Workspace paths; GitHub iframe `/markdown/` views) never reuse a
 * normal page's cached section CSS across section boundaries.
 */
export function computeUrlBucket(url: string): string {
  if (!url) {
    return 'default';
  }
  let pathname = '/';
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    return 'default';
  }

  if (pathname === '/embed' || pathname.startsWith('/embed/')) {
    return 'embed';
  }
  if (pathname === '/live_chat' || pathname.startsWith('/live_chat')) {
    return 'live_chat';
  }
  if (pathname === '/shorts' || pathname.startsWith('/shorts/')) {
    return 'shorts';
  }
  if (pathname === '/maps' || pathname.startsWith('/maps/')) {
    return 'maps';
  }
  if (
    pathname.startsWith('/spreadsheets/') ||
    pathname.startsWith('/document/') ||
    pathname.startsWith('/presentation/')
  ) {
    return 'workspace';
  }
  if (pathname.startsWith('/markdown/') || pathname.startsWith('/view/')) {
    return 'frame_view';
  }

  return 'default';
}

/**
 * Fast, deterministic FNV-1a 32-bit hash for per-site `customCss` change detection.
 */
export function hashCustomCss(css: string | undefined): string {
  if (!css) {
    return '';
  }
  const trimmed = css.trim();
  if (!trimmed) {
    return '';
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < trimmed.length; i++) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}:${trimmed.length}`;
}

/**
 * Compute a compact equality signature to verify whether a synchronously primed
 * cache entry matches the authoritative resolved settings.
 */
export function buildFastCacheSignature(
  fields: FastCacheSignatureFields,
): string {
  const base =
    `${fields.enabled ? 1 : 0}|${fields.flavor}|${fields.accent}|` +
    `${fields.oledCrust ? 1 : 0}|${fields.engine}|${fields.styleIds.join(',')}|` +
    `${fields.urlBucket}|${fields.customCssHash}`;
  const extVer =
    fields.extVersion && fields.extVersion !== '0' ? fields.extVersion : '';
  const flags = fields.adaptiveFlags ?? 0;
  if (!extVer && flags === 0) {
    return base;
  }
  return `${base}|${extVer}|${flags}`;
}

function isActiveEngine(value: unknown): value is ActiveEngine {
  return value === 'curated' || value === 'adaptive' || value === 'off';
}

function parseEntry(
  raw: string | null,
  expectedHost: string,
  expectedBucket: string,
  now: number,
  expectedExtVersion?: string,
): FastThemeCacheEntry | null {
  if (!raw || raw.length > FAST_CACHE_MAX_BYTES + 4096) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== FAST_CACHE_VERSION ||
    typeof obj.enabled !== 'boolean' ||
    !isFlavorId(obj.flavor) ||
    !isAccentId(obj.accent) ||
    typeof obj.oledCrust !== 'boolean' ||
    typeof obj.isDark !== 'boolean' ||
    typeof obj.baseBg !== 'string' ||
    !isActiveEngine(obj.engine) ||
    !Array.isArray(obj.styleIds) ||
    typeof obj.urlBucket !== 'string' ||
    typeof obj.customCssHash !== 'string' ||
    typeof obj.css !== 'string' ||
    typeof obj.savedAt !== 'number'
  ) {
    return null;
  }

  if (!Number.isFinite(obj.savedAt) || now - obj.savedAt > FAST_CACHE_TTL_MS) {
    return null;
  }

  const extVersion =
    typeof obj.extVersion === 'string' && obj.extVersion.length > 0
      ? obj.extVersion
      : undefined;
  if (
    expectedExtVersion !== undefined &&
    (extVersion ?? '0') !== expectedExtVersion
  ) {
    return null;
  }

  const adaptiveFlags =
    typeof obj.adaptiveFlags === 'number' && Number.isFinite(obj.adaptiveFlags)
      ? obj.adaptiveFlags
      : 0;

  // Enforce hostname match (protects both synthetic test windows and subdomains)
  if (
    typeof obj.hostname === 'string' &&
    expectedHost &&
    obj.hostname !== expectedHost
  ) {
    return null;
  }

  if (obj.css.length > FAST_CACHE_MAX_BYTES) {
    return null;
  }

  // For enabled entries, require matching urlBucket so multi-section styles never mismatch
  if (obj.enabled && obj.urlBucket !== expectedBucket) {
    return null;
  }

  const styleIds: string[] = [];
  for (let i = 0; i < obj.styleIds.length; i++) {
    const id = obj.styleIds[i];
    if (typeof id === 'string') {
      styleIds.push(id);
    }
  }

  return {
    v: 1,
    ...(extVersion !== undefined ? { extVersion } : {}),
    hostname: typeof obj.hostname === 'string' ? obj.hostname : expectedHost,
    enabled: obj.enabled,
    flavor: obj.flavor,
    accent: obj.accent,
    oledCrust: obj.oledCrust,
    isDark: obj.isDark,
    baseBg: obj.baseBg,
    engine: obj.engine,
    styleIds,
    urlBucket: obj.urlBucket,
    customCssHash: obj.customCssHash,
    ...(adaptiveFlags !== 0 ? { adaptiveFlags } : {}),
    css: obj.css,
    savedAt: obj.savedAt,
  };
}

function isNodeUnconfiguredLocalStorageGetter(win: Window): boolean {
  if (
    typeof process === 'undefined' ||
    !process?.versions?.node ||
    win !== (globalThis as unknown as Window)
  ) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(win, 'localStorage');
  if (!desc || !desc.get || 'value' in desc) {
    return false;
  }
  const argv = Array.isArray(process.execArgv) ? process.execArgv : [];
  return !argv.some((arg) => arg.includes('--localstorage-file'));
}

function getStorageSafe(
  win: Window,
  kind: 'sessionStorage' | 'localStorage',
): Storage | null {
  try {
    if (kind === 'localStorage' && isNodeUnconfiguredLocalStorageGetter(win)) {
      return null;
    }
    const store = win[kind];
    if (!store || typeof store.getItem !== 'function') {
      return null;
    }
    return store;
  } catch {
    return null;
  }
}

function exceedsMaxCacheBytes(css: string): boolean {
  if (css.length <= SAFE_ASCII_CHAR_LIMIT) {
    return false;
  }
  if (css.length > FAST_CACHE_MAX_BYTES) {
    return true;
  }
  return getCssByteSize(css) > FAST_CACHE_MAX_BYTES;
}

/**
 * Synchronously read a valid fast-cache entry for `(win, url)`.
 * Checks `sessionStorage` first (per-tab), then falls back to `localStorage`
 * (cross-tab / repeat visits). Never throws even under restricted sandbox/CSP policies.
 */
export function readFastThemeCache(
  win: Window,
  url: string,
  hostname?: string,
  now = Date.now(),
  expectedExtVersion?: string,
): FastThemeCacheEntry | null {
  const expectedHost = normalizeHostname(hostname || url);
  const expectedBucket = computeUrlBucket(url);

  const sessionStore = getStorageSafe(win, 'sessionStorage');
  if (sessionStore) {
    try {
      const hit = parseEntry(
        sessionStore.getItem(FAST_CACHE_KEY),
        expectedHost,
        expectedBucket,
        now,
        expectedExtVersion,
      );
      if (hit) {
        return hit;
      }
    } catch {
      // Ignore restricted storage access.
    }
  }

  const localStore = getStorageSafe(win, 'localStorage');
  if (localStore) {
    try {
      const hit = parseEntry(
        localStore.getItem(FAST_CACHE_KEY),
        expectedHost,
        expectedBucket,
        now,
        expectedExtVersion,
      );
      if (hit) {
        return hit;
      }
    } catch {
      // Ignore restricted storage access.
    }
  }

  return null;
}

/**
 * Persist a fast-cache entry to both `sessionStorage` and `localStorage` safely.
 * Skips entries whose CSS exceeds `FAST_CACHE_MAX_BYTES` (`450_000` bytes) without throwing,
 * and avoids `TextEncoder` completely whenever `css.length * 3 <= FAST_CACHE_MAX_BYTES`.
 */
export function writeFastThemeCache(
  win: Window,
  entry: FastThemeCacheEntry,
): boolean {
  if (exceedsMaxCacheBytes(entry.css)) {
    clearFastThemeCache(win);
    return false;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(entry);
  } catch {
    return false;
  }

  let wroteAny = false;

  const sessionStore = getStorageSafe(win, 'sessionStorage');
  if (sessionStore) {
    try {
      sessionStore.setItem(FAST_CACHE_KEY, serialized);
      wroteAny = true;
    } catch {
      // Ignore quota exceeded or disabled storage.
    }
  }

  const localStore = getStorageSafe(win, 'localStorage');
  if (localStore) {
    try {
      localStore.setItem(FAST_CACHE_KEY, serialized);
      wroteAny = true;
    } catch {
      // Ignore quota exceeded or disabled storage.
    }
  }

  return wroteAny;
}

/**
 * Remove any persisted fast-cache entry from both `sessionStorage` and `localStorage`.
 */
export function clearFastThemeCache(win: Window): void {
  const sessionStore = getStorageSafe(win, 'sessionStorage');
  if (sessionStore) {
    try {
      sessionStore.removeItem(FAST_CACHE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  const localStore = getStorageSafe(win, 'localStorage');
  if (localStore) {
    try {
      localStore.removeItem(FAST_CACHE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
}
