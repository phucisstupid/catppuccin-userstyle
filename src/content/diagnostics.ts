/**
 * Frame detection, engine resolution, and page diagnostics helpers for
 * `ContentThemeController` (`src/content/index.ts`).
 */

import {
  hasCuratedMatchForUrl,
  type MatchedStyleIdsResult,
} from '../adapters/matcher';
import { createDefaultSettings } from '../shared/defaults';
import {
  normalizeHostname,
  resolveEffectiveConfig,
} from '../shared/storage-light';
import type {
  ActiveEngine,
  EffectiveSiteConfig,
  ExtensionSettings,
  PageDiagnostics,
} from '../shared/types';
import type { FileIconsRuntimeBridge } from './file-icons-bridge';

export interface EngineResolution {
  readonly activeEngine: ActiveEngine;
  readonly adapterId: string | null;
}

/**
 * Safely detect whether the current window is the top-level browsing context.
 */
export function isTopFrame(win?: Window): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) {
    return true;
  }
  try {
    return target === target.top;
  } catch {
    return false;
  }
}

/**
 * Fast pre-bootstrap guard for `all_frames: true` content scripts.
 * Top frames always bootstrap; subframes bail out in ~0.001ms with 0 IPC/storage/observers
 * unless their URL matches at least one curated style.
 */
export function shouldBootstrapFrame(
  url: string,
  topFrame: boolean,
  hasCuratedMatchFn: (url: string) => boolean = hasCuratedMatchForUrl,
): boolean {
  if (topFrame) {
    return true;
  }
  return url ? hasCuratedMatchFn(url) : false;
}

/**
 * Pure resolution from effective site config + optional curated match to active engine.
 */
export function resolveActiveEngine(
  config: EffectiveSiteConfig,
  matched: MatchedStyleIdsResult | { readonly id: string } | null,
  allowAdaptive = true,
): EngineResolution {
  let resolvedPrimaryId: string | null = null;
  let hasCuratedMatch = false;

  if (matched !== null) {
    if ('styleIds' in matched) {
      hasCuratedMatch = matched.styleIds.length > 0;
      resolvedPrimaryId = matched.primaryId ?? matched.styleIds[0] ?? null;
    } else {
      hasCuratedMatch = true;
      resolvedPrimaryId = matched.id;
    }
  }

  if (!config.enabled) {
    return { activeEngine: 'off', adapterId: null };
  }

  switch (config.mode) {
    case 'off':
      return { activeEngine: 'off', adapterId: null };
    case 'curated':
      return hasCuratedMatch
        ? { activeEngine: 'curated', adapterId: resolvedPrimaryId }
        : { activeEngine: 'off', adapterId: null };
    case 'adaptive':
      return allowAdaptive
        ? { activeEngine: 'adaptive', adapterId: null }
        : { activeEngine: 'off', adapterId: null };
    case 'auto':
    default:
      if (hasCuratedMatch) {
        return { activeEngine: 'curated', adapterId: resolvedPrimaryId };
      }
      if (config.adaptiveFallback && allowAdaptive) {
        return { activeEngine: 'adaptive', adapterId: null };
      }
      return { activeEngine: 'off', adapterId: null };
  }
}

export function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function roundMs(delta: number): number {
  if (!Number.isFinite(delta) || delta < 0) {
    return 0;
  }
  return Math.round(delta * 100) / 100;
}

export function buildEmptyOffDiagnostics(hostname: string): PageDiagnostics {
  return {
    hostname,
    enabled: false,
    activeEngine: 'off',
    adapterId: null,
    adapterName: null,
    matchedStyleIds: [],
    flavor: 'mocha',
    accent: 'mauve',
    injectionMs: 0,
    styleBytes: 0,
    adaptiveNodesStyled: 0,
    fileIconsCount: 0,
    fileIconsProvider: null,
  };
}

export function buildPageDiagnostics(params: {
  readonly hostname: string;
  readonly currentConfig: EffectiveSiteConfig | null;
  readonly currentSettings: ExtensionSettings | null;
  readonly prefersDark: boolean;
  readonly activeEngine: ActiveEngine;
  readonly activeAdapterId: string | null;
  readonly matchedStyleIds: readonly string[];
  readonly lastInjectionMs: number;
  readonly styleBytes: number;
  readonly adaptiveNodesStyled: number;
  readonly fileIconsBridge: FileIconsRuntimeBridge | null;
}): PageDiagnostics {
  const config =
    params.currentConfig ??
    resolveEffectiveConfig(
      params.currentSettings ?? createDefaultSettings(),
      params.hostname,
      params.prefersDark,
    );

  return {
    hostname: params.hostname,
    enabled: params.activeEngine !== 'off',
    activeEngine: params.activeEngine,
    adapterId: params.activeAdapterId,
    adapterName: null,
    matchedStyleIds: [...params.matchedStyleIds],
    flavor: config.flavor,
    accent: config.accent,
    injectionMs: params.lastInjectionMs,
    styleBytes: params.activeEngine === 'off' ? 0 : params.styleBytes,
    adaptiveNodesStyled:
      params.activeEngine === 'adaptive' ? params.adaptiveNodesStyled : 0,
    fileIconsCount: params.fileIconsBridge
      ? params.fileIconsBridge.getStyledCount()
      : 0,
    fileIconsProvider: params.fileIconsBridge
      ? params.fileIconsBridge.getActiveProvider()
      : null,
  };
}

export function resolveControllerUrl(
  win: Window,
  explicitUrl?: string,
  explicitHostname?: string,
): string {
  if (explicitUrl) {
    return explicitUrl;
  }
  const href = win.location?.href;
  if (
    typeof href === 'string' &&
    (href.startsWith('http://') || href.startsWith('https://'))
  ) {
    return href;
  }
  return explicitHostname ? `https://${explicitHostname}/` : '';
}

export function resolveControllerHostname(
  win: Window,
  url: string,
  explicitHostname?: string,
): string {
  if (explicitHostname) {
    return explicitHostname;
  }
  const fromUrl = url ? normalizeHostname(url) : '';
  if (fromUrl) {
    return fromUrl;
  }
  const rawHost =
    typeof win.location?.hostname === 'string' ? win.location.hostname : '';
  return normalizeHostname(rawHost);
}

export function isThemeableBrowserDocument(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof location === 'undefined'
  ) {
    return false;
  }
  return location.protocol === 'http:' || location.protocol === 'https:';
}
