/**
 * Zero-side-effect shared constants, runtime interface, and typed `Window`
 * augmentation between `content.js` and the dynamically registered `adaptive.js`
 * content script (`ctp-adaptive`).
 *
 * Kept strictly separate from `adaptive-entry.ts` and `adaptive.ts` so importing
 * these types/keys in `src/content/index.ts` NEVER pulls `AdaptiveHarmonizer`,
 * `adaptive-color.ts`, or `adaptive-css.ts` into `content.js`.
 */

import type { EffectiveSiteConfig, FlavorPalette } from '../shared/types';
import type { RuntimeLivenessCheck } from './runtime-liveness';

export const ADAPTIVE_RUNTIME_KEY = '__ctpAdaptiveRuntime' as const;
export const ADAPTIVE_READY_CALLBACK_KEY =
  '__ctpOnAdaptiveRuntimeReady' as const;

export interface AdaptiveHarmonizerCreateOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly sliceBudgetMs?: number;
  readonly maxBatchPerSlice?: number;
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

export interface AdaptiveHarmonizerHandle {
  start(config: EffectiveSiteConfig, palette: FlavorPalette): void;
  update(config: EffectiveSiteConfig, palette: FlavorPalette): void;
  teardown(): void;
  detachAsOrphan(): void;
  flushSync(maxElements?: number): number;
  getStyledCount(): number;
  isActive(): boolean;
  ensureIntact(): void;
}

export interface AdaptiveRuntimeBridge {
  createHarmonizer(
    options: AdaptiveHarmonizerCreateOptions,
  ): AdaptiveHarmonizerHandle;
  buildAdaptiveCss(config: EffectiveSiteConfig): string;
}

declare global {
  interface Window {
    __ctpAdaptiveRuntime?: AdaptiveRuntimeBridge;
    __ctpOnAdaptiveRuntimeReady?: (runtime: AdaptiveRuntimeBridge) => void;
  }
}
