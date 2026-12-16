/**
 * Engine Execution Runners (Warm-Cache Reconciliation, Adaptive Activation &
 * Curated Bundle Fetch) extracted from `ContentThemeController` (`src/content/index.ts`).
 */

import { getFlavorPalette } from '../shared/palette';
import type {
  ActiveEngine,
  EffectiveSiteConfig,
  PageDiagnostics,
} from '../shared/types';
import type { AdaptiveRuntimeBridge } from './adaptive-bridge';
import { buildInstantBackdropCss, composeThemeCss } from './base-css';
import type { CuratedStyleLoader } from './curated-loader';
import { nowMs, roundMs } from './diagnostics';
import {
  buildRootThemeMeta,
  type ResolvedThemePlan,
} from './engine-resolution';
import type { FastThemeCacheEntry, WarmCacheWriter } from './fast-cache';
import type { RootThemeMetadata, StyleInjector } from './injector';
import type {
  AdaptiveRuntimeSlot,
  EnsureAdaptiveRuntimeOptions,
} from './runtime-slots';

export interface ThemeRunnerHost {
  readonly topFrame: boolean;
  readonly injector: StyleInjector;
  readonly curatedLoader: CuratedStyleLoader;
  readonly cacheWriter: WarmCacheWriter;
  readonly adaptiveSlot: AdaptiveRuntimeSlot;
  isCurrentGeneration(generation: number): boolean;
  setPendingApply(generation: number, promise: Promise<PageDiagnostics> | null): void;
  setAdaptiveState(): void;
  setLastInjectionMs(ms: number): void;
  disableActiveEngines(): void;
  getDiagnostics(): PageDiagnostics;
}

/**
 * Dispatch a curated site plan: short-circuits same-section SPA navigations,
 * mounts zero-FOUC instant backdrop on cold loads, and triggers async bundle fetch.
 */
export function activateCuratedEngine(
  host: ThemeRunnerHost,
  params: {
    readonly generation: number;
    readonly startMs: number;
    readonly url: string;
    readonly hostname: string;
    readonly plan: ResolvedThemePlan;
    readonly primedEntry: FastThemeCacheEntry | null;
  },
): PageDiagnostics {
  const { plan } = params;
  host.adaptiveSlot.teardown();
  const rootMeta = buildRootThemeMeta(plan.effectiveConfig, 'curated');
  const styleStillHealthy =
    host.injector.isUsingCspFallback() || host.injector.getStyleBytes() > 0;

  if (
    plan.curatedRenderKey !== null &&
    styleStillHealthy &&
    host.curatedLoader.isMountedWithRenderKey(plan.curatedRenderKey)
  ) {
    host.injector.setPending(false);
    host.injector.stampRootAttributes(rootMeta);
    host.injector.ensureIntact();
    return host.getDiagnostics();
  }

  if (plan.styleIds.length > 0 && plan.curatedRenderKey !== null) {
    const alreadyHasStyledCss =
      host.curatedLoader.hasMountedStyleIds(plan.styleIdsKey) ||
      Boolean(params.primedEntry?.enabled && params.primedEntry.css.trim().length > 0);
    if (!alreadyHasStyledCss) {
      host.injector.setPending(true);
      host.injector.applyCss(buildInstantBackdropCss(plan.effectiveConfig), rootMeta);
    } else {
      host.injector.setPending(false);
      host.injector.stampRootAttributes(rootMeta);
    }

    host.setPendingApply(
      params.generation,
      runCuratedStyleFetchAsync(host, {
        generation: params.generation,
        startMs: params.startMs,
        url: params.url,
        hostname: params.hostname,
        plan,
        renderKey: plan.curatedRenderKey,
        rootMeta,
      }),
    );
    return host.getDiagnostics();
  }

  host.disableActiveEngines();
  host.setLastInjectionMs(roundMs(nowMs() - params.startMs));
  return host.getDiagnostics();
}

export type ActiveEngineRunnerState = {
  readonly activeEngine: ActiveEngine;
  readonly effectiveConfig: EffectiveSiteConfig;
};

/**
 * Reconcile a matching warm-cache hit without re-fetching curated CSS or
 * re-injecting Layer A CSS.
 */
export function reconcileWarmCacheHit(
  host: ThemeRunnerHost,
  plan: ResolvedThemePlan,
  generation: number,
): PageDiagnostics {
  if (plan.activeEngine === 'off') {
    host.curatedLoader.reset();
    host.adaptiveSlot.teardown();
    host.injector.setDisabled(true);
    return host.getDiagnostics();
  }
  host.injector.setDisabled(false);
  host.injector.setPending(false);
  host.injector.ensureIntact();

  if (plan.activeEngine === 'adaptive') {
    const palette = getFlavorPalette(
      plan.effectiveConfig.flavor,
      plan.effectiveConfig.oledCrust,
    );
    const runtime = host.adaptiveSlot.resolveRuntime();
    if (runtime) {
      host.adaptiveSlot.startOrUpdate(runtime, plan.effectiveConfig, palette);
    } else {
      host.setPendingApply(
        generation,
        host.adaptiveSlot.ensureLoaded().then((loaded) => {
          if (!host.isCurrentGeneration(generation)) {
            return host.getDiagnostics();
          }
          if (loaded) {
            host.adaptiveSlot.startOrUpdate(loaded, plan.effectiveConfig, palette);
          }
          host.setPendingApply(generation, null);
          return host.getDiagnostics();
        }),
      );
    }
    return host.getDiagnostics();
  }

  host.adaptiveSlot.teardown();
  if (plan.curatedRenderKey) {
    host.curatedLoader.markMounted(plan.curatedRenderKey, plan.styleIdsKey);
  }
  return host.getDiagnostics();
}

export function applyAdaptiveWithRuntime(
  host: ThemeRunnerHost,
  runtime: AdaptiveRuntimeBridge,
  url: string,
  plan: ResolvedThemePlan,
  startMs: number,
): PageDiagnostics {
  const cfg = plan.effectiveConfig;
  host.setAdaptiveState();
  host.curatedLoader.reset();

  const palette = getFlavorPalette(cfg.flavor, cfg.oledCrust);
  const fullCss = composeThemeCss(cfg, runtime.buildAdaptiveCss(cfg));
  host.injector.setPending(false);
  host.injector.applyCss(fullCss, buildRootThemeMeta(cfg, 'adaptive'));
  if (plan.hasCuratedHostMatch) {
    host.cacheWriter.enqueue({
      url,
      hostname: cfg.hostname,
      enabled: true,
      config: cfg,
      engine: 'adaptive',
      styleIds: [],
      urlBucket: plan.urlBucket,
      customCssHash: plan.customCssHash,
      css: fullCss,
    });
  }
  host.setLastInjectionMs(roundMs(nowMs() - startMs));
  host.adaptiveSlot.startOrUpdate(runtime, cfg, palette);
  return host.getDiagnostics();
}

export async function runAdaptiveOnDemandAsync(
  host: ThemeRunnerHost,
  url: string,
  plan: ResolvedThemePlan,
  startMs: number,
  generation: number,
  options?: EnsureAdaptiveRuntimeOptions,
): Promise<PageDiagnostics> {
  try {
    const runtime = await host.adaptiveSlot.ensureLoaded(options);
    if (!host.isCurrentGeneration(generation)) {
      return host.getDiagnostics();
    }
    if (runtime) {
      return applyAdaptiveWithRuntime(host, runtime, url, plan, startMs);
    }
    host.injector.setPending(false);
    host.disableActiveEngines();
    host.setLastInjectionMs(roundMs(nowMs() - startMs));
    return host.getDiagnostics();
  } finally {
    host.setPendingApply(generation, null);
  }
}

export function activateAdaptiveEngine(
  host: ThemeRunnerHost,
  url: string,
  plan: ResolvedThemePlan,
  startMs: number,
  generation: number,
): PageDiagnostics {
  const runtime = host.adaptiveSlot.resolveRuntime();
  if (runtime) {
    return applyAdaptiveWithRuntime(host, runtime, url, plan, startMs);
  }

  const rootMeta = buildRootThemeMeta(plan.effectiveConfig, 'adaptive');
  const styleStillHealthy =
    host.injector.isUsingCspFallback() || host.injector.getStyleBytes() > 0;
  if (!styleStillHealthy) {
    host.injector.setPending(true);
    host.injector.applyCss(buildInstantBackdropCss(plan.effectiveConfig), rootMeta);
  } else {
    host.injector.stampRootAttributes(rootMeta);
  }

  host.setPendingApply(
    generation,
    runAdaptiveOnDemandAsync(host, url, plan, startMs, generation),
  );
  return host.getDiagnostics();
}

export async function runCuratedStyleFetchAsync(
  host: ThemeRunnerHost,
  params: {
    readonly generation: number;
    readonly startMs: number;
    readonly url: string;
    readonly hostname: string;
    readonly plan: ResolvedThemePlan;
    readonly renderKey: string;
    readonly rootMeta: RootThemeMetadata;
  },
): Promise<PageDiagnostics> {
  const { plan } = params;
  const result = await host.curatedLoader.fetchComposedCss(
    {
      styleIds: plan.styleIds,
      url: params.url,
      flavor: plan.effectiveConfig.flavor,
      accent: plan.effectiveConfig.accent,
      oledCrust: plan.effectiveConfig.oledCrust,
    },
    plan.effectiveConfig,
  );
  if (!host.isCurrentGeneration(params.generation)) {
    return host.getDiagnostics();
  }

  try {
    if (result.ok) {
      host.injector.applyCss(result.css, params.rootMeta);
      host.injector.setPending(false);
      host.curatedLoader.markMounted(params.renderKey, plan.styleIdsKey);
      host.cacheWriter.enqueue({
        url: params.url,
        hostname: params.hostname,
        enabled: true,
        config: plan.effectiveConfig,
        engine: 'curated',
        styleIds: plan.styleIds,
        urlBucket: plan.urlBucket,
        customCssHash: plan.customCssHash,
        css: result.css,
      });
      host.setLastInjectionMs(roundMs(nowMs() - params.startMs));
      return host.getDiagnostics();
    }

    host.injector.setPending(false);
    host.curatedLoader.reset();
    if (
      host.topFrame &&
      plan.effectiveConfig.mode === 'auto' &&
      plan.effectiveConfig.adaptiveFallback
    ) {
      const runtime = host.adaptiveSlot.resolveRuntime();
      if (runtime) {
        return applyAdaptiveWithRuntime(
          host,
          runtime,
          params.url,
          plan,
          params.startMs,
        );
      }
      return await runAdaptiveOnDemandAsync(
        host,
        params.url,
        plan,
        params.startMs,
        params.generation,
        { fallback: true },
      );
    }
    host.disableActiveEngines();
    host.setLastInjectionMs(roundMs(nowMs() - params.startMs));
    return host.getDiagnostics();
  } finally {
    host.setPendingApply(params.generation, null);
  }
}
