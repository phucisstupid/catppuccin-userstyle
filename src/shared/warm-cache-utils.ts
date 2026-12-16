/**
 * Canonical warm theme cache constants and pure helpers shared across
 * content scripts, background worker, and runtime message validation.
 */

import type { ActiveEngine, EffectiveSiteConfig } from './types';

export const WARM_CACHE_PREFIX = 'ctp_warm_v2:';
export const WARM_CACHE_INDEX_KEY = 'ctp_warm_v2:__index';
export const WARM_CACHE_SETTINGS_KEY = 'ctp_warm_v2:__settings_key';
export const WARM_CACHE_VERSION = 2;
export const WARM_CACHE_MAX_CSS_BYTES = 450 * 1024; // 450 KiB (460,800 bytes)
export const WARM_CACHE_MAX_ENTRIES = 12;
export const WARM_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const TEXT_ENCODER = new TextEncoder();

/**
 * Check whether the UTF-8 byte length of `value` exceeds `maxBytes`.
 *
 * Uses exact UTF-16 length bounds to avoid `TextEncoder.encode()` allocations
 * on the common fast path:
 * - Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (`value.length * 3 <= maxBytes` -> guaranteed `false`).
 * - Every UTF-16 code unit encodes to at least 1 UTF-8 byte (`value.length > maxBytes` -> guaranteed `true`).
 */
export function exceedsUtf8ByteLimit(value: string, maxBytes: number): boolean {
  if (maxBytes < 0) {
    return true;
  }
  if (value.length * 3 <= maxBytes) {
    return false;
  }
  if (value.length > maxBytes) {
    return true;
  }
  return TEXT_ENCODER.encode(value).byteLength > maxBytes;
}

/**
 * Compute a compact 4-bit mask of visual style flags for warm-cache validation:
 * - Bit 0: `customScrollbars` (applies to both curated & adaptive)
 * - Bit 1: `customSelection` (applies to both curated & adaptive)
 * - Bit 2: `adaptiveContrastBoost` (adaptive only)
 * - Bit 3: `preserveMedia` (adaptive only)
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
  if (engine === 'off') {
    return 0;
  }
  const base =
    (config.customScrollbars ? 1 : 0) | (config.customSelection ? 2 : 0);
  if (engine !== 'adaptive') {
    return base;
  }
  return (
    base |
    (config.adaptiveContrastBoost ? 4 : 0) |
    (config.preserveMedia ? 8 : 0)
  );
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
