/**
 * Lazy compiled style bundle LRU cache, cross-URL rendered CSS LRU cache,
 * and cached File Explorer Icons pack loader for the MV3 background worker.
 */

import { runtimeApi } from '../shared/browser-api';
import { isSafeStyleId } from '../shared/messaging';
import { normalizeHostname } from '../shared/storage';
import {
  computeBundleSectionMatchKey,
  instantiateStyleBundle,
} from '../shared/style-template';
import type {
  AccentId,
  CompiledStyleBundle,
  ExtResponseFor,
  FileIconsPack,
  FlavorId,
} from '../shared/types';
import type { BackgroundState } from './state';

const MAX_STYLE_BUNDLE_CACHE = 24;
const MAX_MISSING_STYLE_CACHE = 64;
const MAX_RENDERED_CSS_CACHE = 16;
const TEXT_ENCODER = new TextEncoder();

async function defaultLoadFileIconsPack(): Promise<FileIconsPack | null> {
  const url = runtimeApi.getURL('icons-pack/file-explorer-icons.json');
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as unknown;
    const version =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as FileIconsPack).version
        : undefined;
    if (
      (version === 1 || version === 2) &&
      typeof (parsed as FileIconsPack).icons === 'object' &&
      (parsed as FileIconsPack).icons !== null &&
      typeof (parsed as FileIconsPack).associations === 'object' &&
      (parsed as FileIconsPack).associations !== null
    ) {
      return parsed as FileIconsPack;
    }
    return null;
  } catch {
    return null;
  }
}

export async function loadFileIconsPackCached(
  state: BackgroundState,
): Promise<FileIconsPack | null> {
  if (state.cachedFileIconsPack) {
    return state.cachedFileIconsPack;
  }
  if (state.inflightFileIconsPackLoad) {
    return state.inflightFileIconsPackLoad;
  }

  const loader = state.customFileIconsPackLoader ?? defaultLoadFileIconsPack;
  const promise = Promise.resolve()
    .then(() => loader())
    .then((pack) => {
      if (pack) {
        state.cachedFileIconsPack = pack;
      }
      return pack;
    })
    .catch(() => null)
    .finally(() => {
      state.inflightFileIconsPackLoad = null;
    });

  state.inflightFileIconsPackLoad = promise;
  return promise;
}

async function defaultLoadStyleBundle(
  styleId: string,
): Promise<CompiledStyleBundle | null> {
  if (!isSafeStyleId(styleId)) {
    return null;
  }
  const url = runtimeApi.getURL(`styles/${styleId}.json`);
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const parsed = (await response.json()) as unknown;
    const version =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as CompiledStyleBundle).version
        : undefined;
    if (
      (version === 1 || version === 2) &&
      Array.isArray((parsed as CompiledStyleBundle).groups)
    ) {
      return parsed as CompiledStyleBundle;
    }
    return null;
  } catch {
    return null;
  }
}

async function loadStyleBundleCached(
  state: BackgroundState,
  styleId: string,
): Promise<CompiledStyleBundle | null> {
  if (!isSafeStyleId(styleId)) {
    return null;
  }

  const cached = state.styleBundleCache.get(styleId);
  if (cached) {
    // Refresh LRU recency
    state.styleBundleCache.delete(styleId);
    state.styleBundleCache.set(styleId, cached);
    return cached;
  }

  if (state.missingStyleIds.has(styleId)) {
    return null;
  }

  const inflight = state.inflightBundleLoads.get(styleId);
  if (inflight) {
    return inflight;
  }

  const loader = state.customStyleBundleLoader ?? defaultLoadStyleBundle;
  const promise = Promise.resolve()
    .then(() => loader(styleId))
    .then((bundle) => {
      if (bundle) {
        state.missingStyleIds.delete(styleId);
        if (state.styleBundleCache.size >= MAX_STYLE_BUNDLE_CACHE) {
          const oldestKey = state.styleBundleCache.keys().next().value;
          if (oldestKey !== undefined) {
            state.styleBundleCache.delete(oldestKey);
          }
        }
        state.styleBundleCache.set(styleId, bundle);
      } else {
        if (state.missingStyleIds.size >= MAX_MISSING_STYLE_CACHE) {
          const oldestMissing = state.missingStyleIds.values().next().value;
          if (oldestMissing !== undefined) {
            state.missingStyleIds.delete(oldestMissing);
          }
        }
        state.missingStyleIds.add(styleId);
      }
      return bundle;
    })
    .catch(() => null)
    .finally(() => {
      state.inflightBundleLoads.delete(styleId);
    });

  state.inflightBundleLoads.set(styleId, promise);
  return promise;
}

export async function handleGetStyleCss(
  state: BackgroundState,
  params: {
    readonly styleIds: readonly string[];
    readonly url: string;
    readonly flavor: FlavorId;
    readonly accent: AccentId;
    readonly oledCrust?: boolean;
  },
): Promise<ExtResponseFor<'GET_STYLE_CSS'>> {
  const startedAt = performance.now();
  const seen = new Set<string>();
  const uniqueIds: string[] = [];
  for (const rawId of params.styleIds) {
    if (typeof rawId !== 'string' || !rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    uniqueIds.push(rawId);
  }

  if (uniqueIds.length === 0) {
    return { ok: true, css: '', renderMs: 0, bytes: 0 };
  }

  const bundles = await Promise.all(
    uniqueIds.map((id) => loadStyleBundleCached(state, id)),
  );

  const hostname = normalizeHostname(params.url);
  const oledCrust = Boolean(params.oledCrust);
  const loadedBundles: CompiledStyleBundle[] = [];
  const sectionKeyParts: string[] = [];

  for (let i = 0; i < bundles.length; i++) {
    const bundle = bundles[i];
    if (!bundle) continue;
    const matchKey = computeBundleSectionMatchKey(
      bundle,
      params.flavor,
      params.url,
      hostname,
    );
    if (!matchKey) continue;
    loadedBundles.push(bundle);
    sectionKeyParts.push(`${bundle.id}:${matchKey}`);
  }

  if (loadedBundles.length === 0) {
    return {
      ok: true,
      css: '',
      renderMs: Number((performance.now() - startedAt).toFixed(3)),
      bytes: 0,
    };
  }

  const cacheKey = `${params.flavor}|${params.accent}|${oledCrust ? 1 : 0}|${sectionKeyParts.join('+')}`;
  const cachedRendered = state.renderedCssCache.get(cacheKey);
  if (cachedRendered) {
    state.renderedCssCache.delete(cacheKey);
    state.renderedCssCache.set(cacheKey, cachedRendered);
    return {
      ok: true,
      css: cachedRendered.css,
      renderMs: Number((performance.now() - startedAt).toFixed(3)),
      bytes: cachedRendered.bytes,
    };
  }

  const chunks: string[] = [];
  for (let i = 0; i < loadedBundles.length; i++) {
    const rendered = instantiateStyleBundle(
      loadedBundles[i]!,
      params.flavor,
      params.accent,
      params.url,
      hostname,
      oledCrust,
    );
    if (rendered) {
      chunks.push(rendered);
    }
  }

  const css = chunks.length <= 1 ? (chunks[0] ?? '') : chunks.join('\n');
  const bytes = TEXT_ENCODER.encode(css).byteLength;

  if (state.renderedCssCache.size >= MAX_RENDERED_CSS_CACHE) {
    const oldestKey = state.renderedCssCache.keys().next().value;
    if (oldestKey !== undefined) {
      state.renderedCssCache.delete(oldestKey);
    }
  }
  state.renderedCssCache.set(cacheKey, { css, bytes });

  const renderMs = Number((performance.now() - startedAt).toFixed(3));
  return { ok: true, css, renderMs, bytes };
}

export async function handleGetFileIconsPack(
  state: BackgroundState,
): Promise<ExtResponseFor<'GET_FILE_ICONS_PACK'>> {
  const pack = await loadFileIconsPackCached(state);
  if (!pack) {
    return {
      ok: false,
      error: 'File explorer icon pack is unavailable.',
    };
  }
  return { ok: true, pack };
}
