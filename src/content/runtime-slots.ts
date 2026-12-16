/**
 * Dynamic Runtime Bridge Coordinators (`adaptive.js` & `file-icons.js`) for
 * `ContentThemeController`.
 *
 * Keeps `content.js` decoupled from `adaptive.ts` and `file-explorer-icons.ts`
 * (zero static imports of either engine into `content.js`).
 */

import { isExtensionContext } from '../shared/browser-api';
import { requestEnsureAdaptiveRuntime } from '../shared/messaging-content';
import type {
  EffectiveSiteConfig,
  ExtResponseFor,
  FlavorPalette,
} from '../shared/types';
import {
  ADAPTIVE_READY_CALLBACK_KEY,
  ADAPTIVE_RUNTIME_KEY,
  type AdaptiveHarmonizerHandle,
  type AdaptiveRuntimeBridge,
} from './adaptive-bridge';
import {
  FILE_ICONS_CSP_FALLBACK_KEY,
  FILE_ICONS_RUNTIME_KEY,
  type FileIconsRuntimeBridge,
} from './file-icons-bridge';
import type { RuntimeLivenessCheck } from './runtime-liveness';

// ---------------------------------------------------------------------------
// Dynamic `adaptive.js` Runtime Slot (Zero Static Import of `adaptive.ts`)
// ---------------------------------------------------------------------------

export interface EnsureAdaptiveRuntimeOptions {
  readonly fallback?: boolean;
}

export class AdaptiveRuntimeSlot {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly sliceBudgetMs: number | undefined;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;
  private readonly explicitRuntime: AdaptiveRuntimeBridge | null | undefined;
  private readonly explicitEnsureFn:
    | ((
        options?: EnsureAdaptiveRuntimeOptions,
      ) => Promise<ExtResponseFor<'ENSURE_ADAPTIVE_RUNTIME'>>)
    | undefined;

  private harmonizer: AdaptiveHarmonizerHandle | null = null;
  private readyHandler: ((runtime: AdaptiveRuntimeBridge) => void) | null = null;
  private inflightLoad: Promise<AdaptiveRuntimeBridge | null> | null = null;
  private inflightLoadFallback = false;
  private loadEpoch = 0;

  constructor(options: {
    readonly doc: Document;
    readonly win: Window;
    readonly sliceBudgetMs?: number;
    readonly isRuntimeAlive: RuntimeLivenessCheck;
    readonly explicitRuntime?: AdaptiveRuntimeBridge | null;
    readonly explicitEnsureFn?: (
      options?: EnsureAdaptiveRuntimeOptions,
    ) => Promise<ExtResponseFor<'ENSURE_ADAPTIVE_RUNTIME'>>;
  }) {
    this.doc = options.doc;
    this.win = options.win;
    this.sliceBudgetMs = options.sliceBudgetMs;
    this.isRuntimeAlive = options.isRuntimeAlive;
    this.explicitRuntime = options.explicitRuntime;
    this.explicitEnsureFn = options.explicitEnsureFn;
  }

  public resolveRuntime(): AdaptiveRuntimeBridge | null {
    if (this.explicitRuntime !== undefined) {
      return this.explicitRuntime;
    }
    const bridge = this.win[ADAPTIVE_RUNTIME_KEY];
    return bridge && typeof bridge === 'object' ? bridge : null;
  }

  public getHarmonizer(): AdaptiveHarmonizerHandle | null {
    if (!this.harmonizer) {
      const runtime = this.resolveRuntime();
      if (runtime) {
        this.harmonizer = this.createHarmonizer(runtime);
      }
    }
    return this.harmonizer;
  }

  public startOrUpdate(
    runtime: AdaptiveRuntimeBridge,
    config: EffectiveSiteConfig,
    palette: FlavorPalette,
  ): void {
    const h =
      this.harmonizer ?? (this.harmonizer = this.createHarmonizer(runtime));
    if (h.isActive()) {
      h.update(config, palette);
    } else {
      h.start(config, palette);
    }
  }

  public ensureIntact(
    config?: EffectiveSiteConfig,
    palette?: FlavorPalette,
  ): void {
    if (this.harmonizer?.isActive()) {
      this.harmonizer.ensureIntact();
      return;
    }
    if (config && palette) {
      const runtime = this.resolveRuntime();
      if (runtime) {
        this.startOrUpdate(runtime, config, palette);
      }
    }
  }

  public getStyledCount(): number {
    return this.harmonizer?.getStyledCount() ?? 0;
  }

  public teardown(): void {
    this.clearReadyCallback();
    if (this.harmonizer?.isActive()) {
      this.harmonizer.teardown();
    }
  }

  public detachAsOrphan(): void {
    this.clearReadyCallback();
    this.harmonizer?.detachAsOrphan();
  }

  public clearReadyCallback(): void {
    this.loadEpoch++;
    this.inflightLoad = null;
    this.inflightLoadFallback = false;
    if (this.readyHandler !== null) {
      if (this.win[ADAPTIVE_READY_CALLBACK_KEY] === this.readyHandler) {
        delete this.win[ADAPTIVE_READY_CALLBACK_KEY];
      }
      this.readyHandler = null;
    }
  }

  public async ensureLoaded(
    options?: EnsureAdaptiveRuntimeOptions,
  ): Promise<AdaptiveRuntimeBridge | null> {
    const immediate = this.resolveRuntime();
    if (immediate) {
      return immediate;
    }

    const ensureFn =
      this.explicitEnsureFn ??
      (isExtensionContext() ? requestEnsureAdaptiveRuntime : null);
    if (!ensureFn) {
      return null;
    }

    const wantFallback = Boolean(options?.fallback);
    const startEpoch = this.loadEpoch;

    while (this.inflightLoad !== null) {
      const active = this.inflightLoad;
      const activeHasFallback = this.inflightLoadFallback;
      const loaded = await active;
      if (loaded) {
        return loaded;
      }
      const nowMounted = this.resolveRuntime();
      if (nowMounted) {
        return nowMounted;
      }
      // If the awaited call already covered our permissions (or slot was reset
      // while waiting), return cleanly instead of issuing a duplicate IPC.
      if (!wantFallback || activeHasFallback || startEpoch !== this.loadEpoch) {
        return null;
      }
    }

    let resolveReady!: (runtime: AdaptiveRuntimeBridge | null) => void;
    const readyPromise = new Promise<AdaptiveRuntimeBridge | null>((resolve) => {
      resolveReady = resolve;
    });
    const onReady = (runtime: AdaptiveRuntimeBridge) => resolveReady(runtime);
    if (
      this.readyHandler !== null &&
      this.win[ADAPTIVE_READY_CALLBACK_KEY] === this.readyHandler
    ) {
      delete this.win[ADAPTIVE_READY_CALLBACK_KEY];
    }
    this.readyHandler = onReady;
    this.win[ADAPTIVE_READY_CALLBACK_KEY] = onReady;

    let loadPromise: Promise<AdaptiveRuntimeBridge | null> | null = null;
    loadPromise = (async (): Promise<AdaptiveRuntimeBridge | null> => {
      try {
        const injectTask = (options ? ensureFn(options) : ensureFn())
          .then(() => this.resolveRuntime())
          .catch(() => this.resolveRuntime());
        return await Promise.race([readyPromise, injectTask]);
      } finally {
        if (this.readyHandler === onReady) {
          if (this.win[ADAPTIVE_READY_CALLBACK_KEY] === onReady) {
            delete this.win[ADAPTIVE_READY_CALLBACK_KEY];
          }
          this.readyHandler = null;
        }
        if (this.inflightLoad === loadPromise) {
          this.inflightLoad = null;
          this.inflightLoadFallback = false;
        }
      }
    })();

    this.inflightLoad = loadPromise;
    this.inflightLoadFallback = wantFallback;
    return loadPromise;
  }

  private createHarmonizer(
    runtime: AdaptiveRuntimeBridge,
  ): AdaptiveHarmonizerHandle {
    return runtime.createHarmonizer({
      doc: this.doc,
      win: this.win,
      sliceBudgetMs: this.sliceBudgetMs,
      isRuntimeAlive: this.isRuntimeAlive,
    });
  }
}

// ---------------------------------------------------------------------------
// Dynamic `file-icons.js` Bridge Coordinator (Coalesced Rescan + CSP Slot)
// ---------------------------------------------------------------------------

export class FileIconsBridgeCoordinator {
  private readonly win: Window;
  private readonly topFrame: boolean;
  private readonly explicitBridge: FileIconsRuntimeBridge | null | undefined;
  private readonly onCspFallbackCss: (css: string) => void;
  private readonly checkAlive: () => boolean;

  private cspFallbackHandler: ((css: string) => void) | null = null;
  private rescanHandle:
    | { readonly kind: 'raf'; readonly id: number }
    | { readonly kind: 'microtask' }
    | null = null;
  private rescanGen = 0;

  constructor(options: {
    readonly win: Window;
    readonly topFrame: boolean;
    readonly explicitBridge?: FileIconsRuntimeBridge | null;
    readonly onCspFallbackCss: (css: string) => void;
    readonly checkAlive: () => boolean;
  }) {
    this.win = options.win;
    this.topFrame = options.topFrame;
    this.explicitBridge = options.explicitBridge;
    this.onCspFallbackCss = options.onCspFallbackCss;
    this.checkAlive = options.checkAlive;
  }

  public getBridge(): FileIconsRuntimeBridge | null {
    if (!this.topFrame) {
      return null;
    }
    if (this.explicitBridge !== undefined) {
      return this.explicitBridge;
    }
    const bridge = this.win[FILE_ICONS_RUNTIME_KEY];
    return bridge && typeof bridge === 'object' ? bridge : null;
  }

  public attachCspBridge(): void {
    if (!this.topFrame || this.cspFallbackHandler !== null) {
      return;
    }
    const handler = (css: string) => this.onCspFallbackCss(css);
    this.cspFallbackHandler = handler;
    this.win[FILE_ICONS_CSP_FALLBACK_KEY] = handler;
  }

  public detachCspBridge(): void {
    if (this.cspFallbackHandler === null) {
      return;
    }
    if (this.win[FILE_ICONS_CSP_FALLBACK_KEY] === this.cspFallbackHandler) {
      delete this.win[FILE_ICONS_CSP_FALLBACK_KEY];
    }
    this.cspFallbackHandler = null;
  }

  public scheduleRescan(): void {
    if (this.rescanHandle !== null) {
      return;
    }
    const gen = ++this.rescanGen;
    const run = () => {
      if (gen !== this.rescanGen) {
        return;
      }
      this.rescanHandle = null;
      if (!this.checkAlive()) {
        return;
      }
      const bridge = this.getBridge();
      if (bridge && bridge.getActiveProvider() !== null) {
        bridge.ensureIntact?.();
        bridge.rescanSync();
      }
    };
    if (typeof this.win.requestAnimationFrame === 'function') {
      this.rescanHandle = {
        kind: 'raf',
        id: this.win.requestAnimationFrame(run),
      };
    } else {
      this.rescanHandle = { kind: 'microtask' };
      queueMicrotask(run);
    }
  }

  public cancelRescan(): void {
    this.rescanGen++;
    const handle = this.rescanHandle;
    if (!handle) {
      return;
    }
    this.rescanHandle = null;
    if (
      handle.kind === 'raf' &&
      typeof this.win.cancelAnimationFrame === 'function'
    ) {
      this.win.cancelAnimationFrame(handle.id);
    }
  }
}
