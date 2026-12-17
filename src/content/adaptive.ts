/**
 * Smart Universal Adaptive Theming Engine — Layer B Incremental Harmonizer.
 *
 * Modular architecture:
 * - `./adaptive-color.ts`: pure CSS Color 4 (`oklch`, `oklab`, `display-p3`, `hsl`, `rgb`)
 *   parsing & WCAG AA color classification.
 * - `./adaptive-css.ts`: Layer A semantic CSS, per-side border-edge preservation
 *   (CSS triangle carets stay triangles!), and open Shadow DOM stylesheet builder.
 * - `./adaptive-dom.ts`: zero-allocation border detection, surface-role resolution,
 *   DOM sampling, and harmonizer attribute utilities.
 * - `./adaptive-shadow.ts`: open Shadow DOM stylesheet, orphan adoption, and
 *   per-root MutationObserver lifecycle manager.
 * - `./adaptive.ts` (this file): strictly `<= 4 ms`-budgeted read-then-write DOM
 *   harmonizer with deferred hidden-element tracking, in-place `scanGeneration`
 *   flavor switching, and debounced/throttled mutation rescanning.
 */

import type {
  EffectiveSiteConfig,
  FlavorPalette,
  RgbTuple,
} from '../shared/types';
import {
  BG_TIER_SET,
  classifyElementColors,
  getTintedDarkSurfaceRgb,
  TINT_HUE_SET,
  type BgTier,
  type BorderTier,
  type FgTier,
  type TintHue,
} from './adaptive-color';
import {
  ATTR_BG,
  ATTR_BORDER,
  ATTR_BORDER_EDGES,
  ATTR_FG,
  ATTR_TINT,
  buildAdaptiveShadowCss,
  MEDIA_SKIP_TAG_NAMES,
} from './adaptive-css';
import {
  clearHarmonizerAttrs,
  getParentOrShadowHost,
  HARMONIZER_ATTR_SELECTOR,
  hasAnyHarmonizerAttr,
  pushChildElementsReversed,
  sampleElementColors,
  shouldSkipElementStatic,
  stripHarmonizerAttributes,
  syncHarmonizerAttr,
  type OriginalColorSample,
} from './adaptive-dom';
import { AdaptiveMutationTracker } from './adaptive-mutations';
import { AdaptiveShadowManager } from './adaptive-shadow';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

export {
  classifyElementColors,
  compositeRgba,
  isLightPastelRgb,
  isNeutralRgb,
  mapRgbToTintHue,
  parseCssColor,
  pickReadableHueToken,
  type BgTier,
  type BorderTier,
  type ColorClassification,
  type ElementColorInput,
  type FgTier,
  type ParsedRgba,
  type SurfaceRole,
  type TintHue,
} from './adaptive-color';
export {
  ATTR_BG,
  ATTR_BORDER,
  ATTR_BORDER_EDGES,
  ATTR_FG,
  ATTR_TINT,
  buildAdaptiveCss,
  buildAdaptiveShadowCss,
  MEDIA_GUARD_SELECTOR,
  MEDIA_SKIP_TAG_NAMES,
} from './adaptive-css';

export interface AdaptiveHarmonizerOptions {
  readonly doc?: Document;
  readonly win?: Window;
  /** Maximum milliseconds allowed per idle slice (clamped <= 4ms). */
  readonly sliceBudgetMs?: number;
  /** Maximum elements processed per idle slice. */
  readonly maxBatchPerSlice?: number;
  /** Optional runtime liveness predicate for orphaned-script detection. */
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

const SLICE_BUDGET_MS = 4;
const MAX_BATCH_PER_SLICE = 64;
const READ_WRITE_CHUNK_SIZE = 16;
const MAX_RESAMPLE_PER_BUDGETED_CHUNK = 4;
const MAX_QUEUE_SIZE = 2400;
export const RESAMPLE_COOLDOWN_MS = 250;
const IDLE_TIMEOUT_MS = 120;
const HIDDEN_ANCESTOR_DEPTH = 3;

interface PendingWrite {
  readonly el: Element;
  readonly hadTagBefore: boolean;
  readonly bgTier: BgTier | null;
  readonly tintHue: TintHue | null;
  readonly fgTier: FgTier | null;
  readonly borderTier: BorderTier | null;
  readonly borderEdges: string | null;
}

interface ChunkCandidate {
  readonly el: Element;
  readonly tag: string;
  readonly insideCodeBlock: boolean;
  readonly alreadyTagged: boolean;
  needsResample: boolean;
  prevResolvedBg: RgbTuple | undefined;
  strippedInPhase2: boolean;
}

function hasIdleCallback(win: Window): boolean {
  return typeof win.requestIdleCallback === 'function';
}

export class AdaptiveHarmonizer {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly sliceBudgetMs: number;
  private readonly maxBatchPerSlice: number;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;
  private readonly shadows: AdaptiveShadowManager;
  private readonly mutations: AdaptiveMutationTracker;

  private active = false;
  private config: EffectiveSiteConfig | null = null;
  private palette: FlavorPalette | null = null;

  private scanGeneration = 0;
  private processedGen = new WeakMap<Element, number>();
  private queuedGen = new WeakMap<Element, number>();
  private deferredHidden = new WeakSet<Element>();
  private hiddenContainers = new WeakSet<Element>();
  private dirtyStyleResample = new WeakSet<Element>();
  private inCodeSet = new WeakSet<Element>();
  private resolvedBgCache = new WeakMap<Element, RgbTuple>();
  private originalSamples = new WeakMap<Element, OriginalColorSample>();

  private walkEls: Element[] = [];
  private walkInCode: boolean[] = [];
  private queue: Element[] = [];
  private queueInCode: boolean[] = [];
  private queueHead = 0;
  private deferredCandidates: ChunkCandidate[] = [];
  private queueOverflowed = false;
  private nodesStyled = 0;
  private totalProcessed = 0;

  private scheduledHandle: { kind: 'idle' | 'timeout'; id: number } | null =
    null;
  private domReadyHandler: (() => void) | null = null;

  constructor(options: AdaptiveHarmonizerOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.sliceBudgetMs = Math.min(
      SLICE_BUDGET_MS,
      Math.max(1, options.sliceBudgetMs ?? SLICE_BUDGET_MS),
    );
    this.maxBatchPerSlice = Math.max(
      1,
      options.maxBatchPerSlice ?? MAX_BATCH_PER_SLICE,
    );
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
    this.shadows = new AdaptiveShadowManager(this.doc, this.win);
    this.mutations = new AdaptiveMutationTracker({
      doc: this.doc,
      win: this.win,
      maxQueueSize: MAX_QUEUE_SIZE,
      resampleCooldownMs: RESAMPLE_COOLDOWN_MS,
      isRuntimeAlive: this.isRuntimeAlive,
      isActive: () => this.active,
      onOrphaned: () => this.detachAsOrphan(),
      onQueueOverflow: () => {
        this.queueOverflowed = true;
      },
      pruneDisconnectedShadows: () => this.shadows.pruneDisconnected(),
      isDeferredHidden: (el) => this.deferredHidden.has(el),
      isHiddenContainer: (el) => this.hiddenContainers.has(el),
      isDirtyStyleResample: (el) => this.dirtyStyleResample.has(el),
      isProcessedOrSampled: (el) =>
        this.processedGen.get(el) === this.scanGeneration ||
        this.originalSamples.has(el),
      markDirtyStyleResample: (el) => {
        this.dirtyStyleResample.add(el);
      },
      clearElementGen: (el) => {
        this.processedGen.delete(el);
        this.queuedGen.delete(el);
      },
      enqueueRescanTarget: (el) => {
        this.enqueueSubtree(el, false, true);
      },
    });
  }

  /**
   * Start Layer B incremental harmonization for the active document.
   */
  public start(config: EffectiveSiteConfig, palette: FlavorPalette): void {
    this.config = config;
    this.palette = palette;
    this.shadows.setCss(buildAdaptiveShadowCss(config));

    if (this.active) {
      this.rescanDocumentInPlace();
      return;
    }

    this.active = true;
    this.resetTrackingState();

    if (this.doc.readyState === 'loading') {
      this.domReadyHandler = () => {
        this.domReadyHandler = null;
        if (!this.active) return;
        if (!this.isRuntimeAlive()) {
          this.detachAsOrphan();
          return;
        }
        this.beginScanAndObserve();
      };
      this.doc.addEventListener('DOMContentLoaded', this.domReadyHandler, {
        once: true,
      });
    } else {
      this.beginScanAndObserve();
    }
  }

  /**
   * Update flavor/contrast/media config while adaptive engine remains active.
   * Re-harmonizes in place via `scanGeneration++` without stripping existing
   * attributes up front (preventing below-the-fold native color flashes!).
   */
  public update(config: EffectiveSiteConfig, palette: FlavorPalette): void {
    const prev = this.config;
    const needsRescan =
      !prev ||
      prev.flavor !== config.flavor ||
      prev.oledCrust !== config.oledCrust ||
      prev.adaptiveContrastBoost !== config.adaptiveContrastBoost ||
      prev.preserveMedia !== config.preserveMedia;

    this.config = config;
    this.palette = palette;
    this.shadows.setCss(buildAdaptiveShadowCss(config));
    this.shadows.refreshStyles();

    if (!this.active) {
      this.start(config, palette);
      return;
    }

    if (needsRescan) {
      if (prev && !prev.preserveMedia && config.preserveMedia) {
        this.stripPreservedMediaInRoot(this.doc);
        this.shadows.forEachRoot((shadow) => {
          try {
            this.stripPreservedMediaInRoot(shadow);
          } catch {
            // Ignore detached shadow roots.
          }
        });
      }
      this.rescanDocumentInPlace();
    }
  }

  /**
   * Disconnect all local observers, timers, and shadow observers WITHOUT stripping
   * `data-ctp-*` attributes or shadow `<style>` elements (used when orphaned after
   * a Chrome MV3 extension update/reload so the newly injected instance owns the DOM).
   */
  public detachAsOrphan(): void {
    this.active = false;
    this.config = null;
    this.palette = null;

    this.cancelScheduledSlice();
    this.mutations.disconnect();
    this.shadows.detachAsOrphan();

    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }
    this.resetTrackingState();
  }

  /**
   * Cleanly stop all timers/observers and strip every `data-ctp-*` harmonizer attribute
   * (including inside open Shadow DOM roots).
   */
  public teardown(): void {
    this.active = false;
    this.config = null;
    this.palette = null;

    this.cancelScheduledSlice();
    this.mutations.disconnect();
    this.shadows.teardown();

    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }

    stripHarmonizerAttributes(this.doc);
    this.resetTrackingState();
  }

  /**
   * Synchronously process up to `maxElements` queued/pending elements (useful for tests).
   * Returns the number of elements processed (including any initial first-paint sync slice).
   */
  public flushSync(maxElements = MAX_QUEUE_SIZE): number {
    if (!this.active || !this.config || !this.palette) {
      return 0;
    }
    if (this.getPendingCount() === 0 && this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
    }
    let processed = 0;
    while (processed < maxElements) {
      const remaining = maxElements - processed;
      const chunkLimit = Math.min(READ_WRITE_CHUNK_SIZE, remaining);
      const readyCount = this.deferredCandidates.length + this.getQueueLength();
      if (readyCount < chunkLimit && this.walkEls.length > 0) {
        this.pumpWalkStack(chunkLimit - readyCount);
      }
      if (this.deferredCandidates.length === 0 && this.getQueueLength() === 0) {
        if (this.queueOverflowed && this.doc.body) {
          this.queueOverflowed = false;
          this.enqueueSubtree(this.doc.body, true);
          continue;
        }
        break;
      }
      processed += this.processChunk(chunkLimit);
    }
    return processed > 0 ? processed : this.totalProcessed;
  }

  public getStyledCount(): number {
    return this.nodesStyled;
  }

  public getTrackedShadowRootCount(): number {
    return this.shadows.getTrackedCount();
  }

  public isActive(): boolean {
    return this.active;
  }

  /**
   * Re-attach the DOM MutationObserver and harmonize a newly swapped `document.body`
   * (e.g. after GitHub Turbo or SPA full-body replacement), pruning detached shadow hosts.
   */
  public ensureIntact(): void {
    if (!this.active || !this.config || !this.palette) {
      return;
    }
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return;
    }
    this.shadows.pruneDisconnected();
    const target = this.doc.body ?? this.doc.documentElement;
    if (!target) {
      return;
    }
    if (!this.mutations.isObserving(target)) {
      this.mutations.attachObserver();
      this.enqueueSubtree(target, true);
      this.runBudgetedSlice(this.sliceBudgetMs);
    }
  }

  // -------------------------------------------------------------------------
  // Queue Reset & In-Place Generation Rescanning
  // -------------------------------------------------------------------------

  private getQueueLength(): number {
    return this.queue.length - this.queueHead;
  }

  private getPendingCount(): number {
    return (
      this.deferredCandidates.length +
      this.getQueueLength() +
      this.walkEls.length
    );
  }

  private clearWorkQueues(): void {
    this.walkEls = [];
    this.walkInCode = [];
    this.queue = [];
    this.queueInCode = [];
    this.queueHead = 0;
    this.deferredCandidates = [];
    this.queueOverflowed = false;
  }

  private resetTrackingState(): void {
    this.scanGeneration++;
    this.processedGen = new WeakMap<Element, number>();
    this.queuedGen = new WeakMap<Element, number>();
    this.deferredHidden = new WeakSet<Element>();
    this.hiddenContainers = new WeakSet<Element>();
    this.dirtyStyleResample = new WeakSet<Element>();
    this.inCodeSet = new WeakSet<Element>();
    this.resolvedBgCache = new WeakMap<Element, RgbTuple>();
    this.originalSamples = new WeakMap<Element, OriginalColorSample>();
    this.clearWorkQueues();
    this.mutations.resetState();
    this.nodesStyled = 0;
    this.totalProcessed = 0;
  }

  /**
   * Re-harmonize the active document in place on flavor/contrast change:
   * bumps `scanGeneration` WITHOUT stripping existing `data-ctp-*` attributes,
   * so below-the-fold content stays Catppuccin-themed via updated CSS tokens
   * until overwritten in place by the new generation.
   */
  private rescanDocumentInPlace(): void {
    this.cancelScheduledSlice();
    this.mutations.prepareForInPlaceRescan();
    this.shadows.pruneDisconnected();

    for (let i = 0; i < this.deferredCandidates.length; i++) {
      const c = this.deferredCandidates[i]!;
      if (c.strippedInPhase2 && c.alreadyTagged) {
        this.nodesStyled = Math.max(0, this.nodesStyled - 1);
      }
      if (c.needsResample && c.el.isConnected) {
        this.dirtyStyleResample.add(c.el);
      }
    }

    this.scanGeneration++;
    this.deferredHidden = new WeakSet<Element>();
    this.hiddenContainers = new WeakSet<Element>();
    this.resolvedBgCache = new WeakMap<Element, RgbTuple>();
    this.clearWorkQueues();
    this.totalProcessed = 0;

    this.beginScanAndObserve();
  }

  private beginScanAndObserve(): void {
    if (this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
      this.runBudgetedSlice(this.sliceBudgetMs);
      this.mutations.attachObserver();
    }
  }

  private stripPreservedMediaInRoot(root: Document | ShadowRoot): void {
    const mediaNodes = root.querySelectorAll(MEDIA_SKIP_TAG_NAMES.join(','));
    if (mediaNodes.length === 0) {
      return;
    }
    const seen = new Set<Element>();
    const stripOne = (el: Element): void => {
      if (seen.has(el)) return;
      seen.add(el);
      if (hasAnyHarmonizerAttr(el)) {
        clearHarmonizerAttrs(el);
        this.nodesStyled = Math.max(0, this.nodesStyled - 1);
      }
      this.originalSamples.delete(el);
      this.processedGen.delete(el);
      this.queuedGen.delete(el);
      this.resolvedBgCache.delete(el);
      this.dirtyStyleResample.delete(el);
    };

    for (let i = 0; i < mediaNodes.length; i++) {
      const media = mediaNodes[i];
      if (!media) continue;
      stripOne(media);
      const taggedDescendants = media.querySelectorAll(HARMONIZER_ATTR_SELECTOR);
      for (let j = 0; j < taggedDescendants.length; j++) {
        const desc = taggedDescendants[j];
        if (desc) stripOne(desc);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Incremental DFS Walk & Surface Context Resolution
  // -------------------------------------------------------------------------

  private isAncestorInCode(el: Element): boolean {
    let cur = getParentOrShadowHost(el);
    let hops = 0;
    while (cur && hops < 12) {
      if (this.inCodeSet.has(cur)) return true;
      const tag = cur.tagName.toUpperCase();
      if (tag === 'PRE' || tag === 'CODE') return true;
      if (tag === 'BODY' || tag === 'HTML') break;
      cur = getParentOrShadowHost(cur);
      hops++;
    }
    return false;
  }

  /**
   * Seed the incremental DFS stack in O(1) without walking the full DOM upfront.
   */
  public enqueueSubtree(
    root: Element,
    deferSchedule = false,
    forceRevisit = false,
  ): void {
    if (!this.active || !this.config) return;
    if (this.getPendingCount() >= MAX_QUEUE_SIZE) {
      this.queueOverflowed = true;
      return;
    }
    if (shouldSkipElementStatic(root, this.config.preserveMedia)) return;

    if (forceRevisit) {
      this.queuedGen.delete(root);
    }

    this.walkEls.push(root);
    this.walkInCode.push(this.isAncestorInCode(root));

    if (!deferSchedule && this.getPendingCount() > 0) {
      this.scheduleNextSlice();
    }
  }

  /**
   * Incrementally pop elements from the DFS stack into the read/write work queue
   * (including open Shadow DOM roots), bounded by `targetCount` and the slice clock.
   */
  private pumpWalkStack(
    targetCount: number,
    startMs?: number,
    budgetMs?: number,
  ): void {
    const config = this.config;
    if (!config) return;

    const preserveMedia = config.preserveMedia;
    const gen = this.scanGeneration;
    let enqueued = 0;

    while (
      this.walkEls.length > 0 &&
      enqueued < targetCount &&
      this.getQueueLength() < MAX_QUEUE_SIZE
    ) {
      if (
        startMs !== undefined &&
        budgetMs !== undefined &&
        enqueued > 0 &&
        (enqueued & 15) === 0 &&
        performance.now() - startMs >= budgetMs
      ) {
        break;
      }

      const el = this.walkEls.pop()!;
      const parentInCode = this.walkInCode.pop()!;
      if (shouldSkipElementStatic(el, preserveMedia)) continue;

      const tag = el.tagName.toUpperCase();
      const thisInCode = parentInCode || tag === 'PRE' || tag === 'CODE';
      if (thisInCode) {
        this.inCodeSet.add(el);
      }

      const dirty = this.dirtyStyleResample.has(el);
      const alreadyProcessed = !dirty && this.processedGen.get(el) === gen;
      const alreadyQueued = this.queuedGen.get(el) === gen;
      if (!alreadyProcessed && !alreadyQueued) {
        this.queuedGen.set(el, gen);
        this.queue.push(el);
        this.queueInCode.push(parentInCode);
        enqueued++;
      }

      // Open Shadow DOM traversal (managed `<style data-ctp-managed="1">` only)
      const shadow = el.shadowRoot;
      if (shadow && shadow.mode === 'open') {
        if (this.active) {
          this.shadows.ensureThemed(shadow, (records) => {
            this.mutations.handleMutationRecords(records);
          });
        }
        pushChildElementsReversed(
          shadow.children,
          thisInCode,
          this.walkEls,
          this.walkInCode,
        );
      }

      pushChildElementsReversed(
        el.children,
        thisInCode,
        this.walkEls,
        this.walkInCode,
      );
    }
  }

  private resolveEffectiveParentBg(
    el: Element,
    palette: FlavorPalette,
  ): RgbTuple {
    let cur = getParentOrShadowHost(el);
    let depth = 0;

    while (cur && depth < 8) {
      const cached = this.resolvedBgCache.get(cur);
      if (cached) return cached;

      const tier = cur.getAttribute(ATTR_BG);
      if (tier && BG_TIER_SET.has(tier)) {
        return palette.colors[tier as BgTier].rgb;
      }
      const tint = cur.getAttribute(ATTR_TINT);
      if (tint && TINT_HUE_SET.has(tint)) {
        return getTintedDarkSurfaceRgb(
          tint as TintHue,
          palette,
          palette.colors.base.rgb,
        );
      }
      cur = getParentOrShadowHost(cur);
      depth++;
    }

    return palette.colors.base.rgb;
  }

  private invalidateDescendantsForRevisit(container: Element): void {
    const stack: Element[] = [];
    const pushDirectChildren = (node: Element): void => {
      const shadow = node.shadowRoot;
      if (shadow) {
        const sc = shadow.children;
        for (let i = sc.length - 1; i >= 0; i--) {
          const child = sc[i];
          if (child) stack.push(child);
        }
      }
      const direct = node.children;
      for (let i = direct.length - 1; i >= 0; i--) {
        const child = direct[i];
        if (child) stack.push(child);
      }
    };

    pushDirectChildren(container);

    let cleared = 0;
    while (stack.length > 0 && cleared < MAX_QUEUE_SIZE) {
      const node = stack.pop()!;
      cleared++;
      this.processedGen.delete(node);
      this.queuedGen.delete(node);
      this.resolvedBgCache.delete(node);
      if (!hasAnyHarmonizerAttr(node)) {
        this.originalSamples.delete(node);
      }
      pushDirectChildren(node);
    }
  }

  private registerDeferredHidden(el: Element): void {
    this.deferredHidden.add(el);
    let ancestor = getParentOrShadowHost(el);
    let depth = 0;
    while (ancestor && depth < HIDDEN_ANCESTOR_DEPTH) {
      if (ancestor.tagName.toUpperCase() === 'HTML') break;
      this.hiddenContainers.add(ancestor);
      ancestor = getParentOrShadowHost(ancestor);
      depth++;
    }
  }

  // -------------------------------------------------------------------------
  // Budgeted Idle Slice Scheduling & 4-Phase Read-Then-Write Chunk Processing
  // -------------------------------------------------------------------------

  private scheduleNextSlice(): void {
    if (!this.active || this.scheduledHandle !== null) {
      return;
    }
    if (hasIdleCallback(this.win)) {
      const id = this.win.requestIdleCallback(
        () => {
          this.scheduledHandle = null;
          this.runBudgetedSlice(this.sliceBudgetMs);
        },
        { timeout: IDLE_TIMEOUT_MS },
      );
      this.scheduledHandle = { kind: 'idle', id };
    } else {
      const id = this.win.setTimeout(() => {
        this.scheduledHandle = null;
        this.runBudgetedSlice(this.sliceBudgetMs);
      }, 16);
      this.scheduledHandle = { kind: 'timeout', id };
    }
  }

  private cancelScheduledSlice(): void {
    if (!this.scheduledHandle) return;
    const { kind, id } = this.scheduledHandle;
    this.scheduledHandle = null;
    if (kind === 'idle') {
      if (typeof this.win.cancelIdleCallback === 'function') {
        this.win.cancelIdleCallback(id);
      }
    } else {
      this.win.clearTimeout(id);
    }
  }

  private runBudgetedSlice(budgetMs: number): void {
    if (!this.active || !this.config || !this.palette) return;
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return;
    }

    const startMs = performance.now();
    const effectiveBudget = Math.max(0.5, budgetMs - 0.6);
    let processed = 0;

    while (
      this.getPendingCount() > 0 &&
      processed < this.maxBatchPerSlice &&
      performance.now() - startMs < effectiveBudget
    ) {
      const remainingBatch = this.maxBatchPerSlice - processed;
      const chunkSize = Math.min(READ_WRITE_CHUNK_SIZE, remainingBatch);

      const readyCount = this.deferredCandidates.length + this.getQueueLength();
      if (readyCount < chunkSize && this.walkEls.length > 0) {
        this.pumpWalkStack(chunkSize - readyCount, startMs, effectiveBudget);
      }

      if (this.deferredCandidates.length === 0 && this.getQueueLength() === 0) {
        break;
      }

      processed += this.processChunk(chunkSize, startMs, effectiveBudget);
    }

    if (
      this.getPendingCount() === 0 &&
      this.queueOverflowed &&
      this.active &&
      this.doc.body
    ) {
      this.queueOverflowed = false;
      this.enqueueSubtree(this.doc.body, true);
    }

    if (this.getPendingCount() > 0 && this.active) {
      this.scheduleNextSlice();
    }
  }

  private maybeCompactQueue(): void {
    if (this.queueHead === 0) return;
    if (this.queueHead >= this.queue.length) {
      this.queue.length = 0;
      this.queueInCode.length = 0;
      this.queueHead = 0;
    } else if (
      this.queueHead > 256 &&
      this.queueHead * 2 >= this.queue.length
    ) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueInCode = this.queueInCode.slice(this.queueHead);
      this.queueHead = 0;
    }
  }

  /**
   * Phase 1: Dequeue up to `chunkLimit` candidates from the LIFO deferral buffer
   * and FIFO work queue without triggering `getComputedStyle` or DOM mutations.
   */
  private dequeueChunkCandidates(
    chunkLimit: number,
    resampleBudgetCap: number,
    gen: number,
    preserveMedia: boolean,
    palette: FlavorPalette,
  ): {
    readonly candidates: ChunkCandidate[];
    readonly hasAnyUnstrippedResample: boolean;
    readonly processedEarly: number;
  } {
    const candidates: ChunkCandidate[] = [];
    let hasAnyUnstrippedResample = false;
    let resampleTaggedCount = 0;
    let dequeued = 0;
    let processedEarly = 0;

    while (dequeued < chunkLimit && this.deferredCandidates.length > 0) {
      const deferred = this.deferredCandidates.pop()!;
      if (!deferred.el.isConnected) {
        if (deferred.strippedInPhase2 && deferred.alreadyTagged) {
          this.nodesStyled = Math.max(0, this.nodesStyled - 1);
        }
        this.dirtyStyleResample.delete(deferred.el);
        this.processedGen.set(deferred.el, gen);
        processedEarly++;
        this.totalProcessed++;
        dequeued++;
        continue;
      }

      const dirty = this.dirtyStyleResample.has(deferred.el);
      if (
        !deferred.needsResample &&
        !dirty &&
        this.processedGen.get(deferred.el) === gen
      ) {
        continue;
      }
      if (dirty) {
        this.dirtyStyleResample.delete(deferred.el);
        if (!deferred.needsResample) {
          deferred.needsResample = true;
          deferred.prevResolvedBg = this.resolvedBgCache.get(deferred.el);
        }
        this.originalSamples.delete(deferred.el);
        this.resolvedBgCache.delete(deferred.el);
      }
      if (deferred.needsResample && deferred.alreadyTagged && !deferred.strippedInPhase2) {
        hasAnyUnstrippedResample = true;
        resampleTaggedCount++;
      }
      candidates.push(deferred);
      dequeued++;
      if (resampleTaggedCount >= resampleBudgetCap) {
        break;
      }
    }

    while (
      dequeued < chunkLimit &&
      resampleTaggedCount < resampleBudgetCap &&
      this.queueHead < this.queue.length
    ) {
      const idx = this.queueHead++;
      const el = this.queue[idx]!;
      const insideCodeBlock = this.queueInCode[idx]!;

      const needsResample = this.dirtyStyleResample.has(el);
      if (!needsResample && this.processedGen.get(el) === gen) {
        continue;
      }

      dequeued++;

      if (!el.isConnected || shouldSkipElementStatic(el, preserveMedia)) {
        if (needsResample) this.dirtyStyleResample.delete(el);
        this.processedGen.set(el, gen);
        processedEarly++;
        this.totalProcessed++;
        continue;
      }

      const tag = el.tagName.toUpperCase();
      if (tag === 'HTML' || tag === 'BODY') {
        if (needsResample) this.dirtyStyleResample.delete(el);
        this.processedGen.set(el, gen);
        this.resolvedBgCache.set(el, palette.colors.base.rgb);
        processedEarly++;
        this.totalProcessed++;
        continue;
      }

      const alreadyTagged = hasAnyHarmonizerAttr(el);
      let prevResolvedBg: RgbTuple | undefined;
      if (needsResample) {
        this.dirtyStyleResample.delete(el);
        prevResolvedBg = this.resolvedBgCache.get(el);
        this.originalSamples.delete(el);
        this.resolvedBgCache.delete(el);
        if (alreadyTagged) {
          hasAnyUnstrippedResample = true;
          resampleTaggedCount++;
        }
      }

      candidates.push({
        el,
        tag,
        insideCodeBlock,
        alreadyTagged,
        needsResample,
        prevResolvedBg,
        strippedInPhase2: false,
      });
    }

    return { candidates, hasAnyUnstrippedResample, processedEarly };
  }

  /**
   * Phase 2: Strip stale harmonizer attributes in one write batch BEFORE any
   * `getComputedStyle` call so resampling sees true host styles without layout thrash.
   */
  private stripCandidatesForResample(candidates: readonly ChunkCandidate[]): void {
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      if (c.needsResample && c.alreadyTagged && !c.strippedInPhase2) {
        clearHarmonizerAttrs(c.el);
        c.strippedInPhase2 = true;
      }
    }
  }

  /**
   * Phase 3: Pure read & color classification pass (zero DOM mutations).
   */
  private sampleAndClassifyCandidates(
    candidates: readonly ChunkCandidate[],
    gen: number,
    config: EffectiveSiteConfig,
    palette: FlavorPalette,
    startMs?: number,
    budgetMs?: number,
  ): {
    readonly writes: PendingWrite[];
    readonly budgetDeferred: ChunkCandidate[];
    readonly processedInRead: number;
  } {
    const writes: PendingWrite[] = [];
    const budgetDeferred: ChunkCandidate[] = [];
    const contrastBoost = config.adaptiveContrastBoost;
    let processedInRead = 0;

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      if (
        !c.strippedInPhase2 &&
        startMs !== undefined &&
        budgetMs !== undefined &&
        i > 0 &&
        performance.now() - startMs >= budgetMs
      ) {
        // Park unstripped candidates in LIFO retry buffer; stripped candidates
        // (<= 4 per budgeted chunk) MUST finish Phase 3 + Phase 4 in this turn.
        budgetDeferred.push(c);
        continue;
      }

      processedInRead++;
      this.totalProcessed++;

      const { el, tag, insideCodeBlock, alreadyTagged, needsResample, prevResolvedBg } = c;
      let sample = this.originalSamples.get(el);
      let wasHidden = false;

      if (!sample) {
        let style: CSSStyleDeclaration;
        try {
          style = this.win.getComputedStyle(el);
        } catch {
          if (needsResample && alreadyTagged) {
            this.nodesStyled = Math.max(0, this.nodesStyled - 1);
          }
          this.processedGen.set(el, gen);
          continue;
        }

        if (style.display === 'none' || style.visibility === 'hidden') {
          if (needsResample && alreadyTagged) {
            this.nodesStyled = Math.max(0, this.nodesStyled - 1);
          }
          this.registerDeferredHidden(el);
          this.queuedGen.delete(el);
          continue;
        }

        wasHidden = this.deferredHidden.has(el);
        if (wasHidden) {
          this.deferredHidden.delete(el);
        }

        sample = sampleElementColors(el, style);
        this.originalSamples.set(el, sample);
      }

      this.processedGen.set(el, gen);

      const effectiveParentBgRgb = this.resolveEffectiveParentBg(el, palette);
      const isSyntaxToken = tag !== 'CODE' && tag !== 'PRE' && insideCodeBlock;
      const result = classifyElementColors({
        bg: sample.bg,
        fg: sample.fg,
        border: sample.detectedBorder?.color ?? null,
        hasVisibleBorder: sample.detectedBorder !== null,
        effectiveParentBgRgb,
        palette,
        contrastBoost,
        surfaceRole: sample.surfaceRole,
        isSyntaxToken,
        hasBgImageUrl: sample.hasBgImageUrl,
        hasBgGradient: sample.hasBgGradient,
        isLargeText: sample.isLargeText,
      });

      this.resolvedBgCache.set(el, result.resolvedSurfaceRgb);

      const surfaceChanged =
        needsResample &&
        prevResolvedBg !== undefined &&
        (prevResolvedBg[0] !== result.resolvedSurfaceRgb[0] ||
          prevResolvedBg[1] !== result.resolvedSurfaceRgb[1] ||
          prevResolvedBg[2] !== result.resolvedSurfaceRgb[2]);

      if (surfaceChanged || wasHidden) {
        this.invalidateDescendantsForRevisit(el);
        const childInCode = insideCodeBlock || tag === 'PRE' || tag === 'CODE';
        const shadow = el.shadowRoot;
        if (shadow) {
          pushChildElementsReversed(
            shadow.children,
            childInCode,
            this.walkEls,
            this.walkInCode,
          );
        }
        pushChildElementsReversed(
          el.children,
          childInCode,
          this.walkEls,
          this.walkInCode,
        );
      }

      if (
        result.bgTier ||
        result.tintHue ||
        result.fgTier ||
        result.borderTier ||
        alreadyTagged
      ) {
        writes.push({
          el,
          hadTagBefore: alreadyTagged,
          bgTier: result.bgTier,
          tintHue: result.tintHue,
          fgTier: result.fgTier,
          borderTier: result.borderTier,
          borderEdges:
            result.borderTier && sample.detectedBorder
              ? sample.detectedBorder.opaqueEdgesOnly
              : null,
        });
      }
    }

    return { writes, budgetDeferred, processedInRead };
  }

  /**
   * Phase 4: Apply computed `data-ctp-*` attributes in one write batch.
   */
  private applyPendingWrites(writes: readonly PendingWrite[]): void {
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i]!;
      syncHarmonizerAttr(w.el, ATTR_BG, w.bgTier);
      syncHarmonizerAttr(w.el, ATTR_TINT, w.tintHue);
      syncHarmonizerAttr(w.el, ATTR_FG, w.fgTier);
      syncHarmonizerAttr(w.el, ATTR_BORDER, w.borderTier);
      syncHarmonizerAttr(w.el, ATTR_BORDER_EDGES, w.borderEdges);

      const nowTagged =
        w.bgTier !== null ||
        w.tintHue !== null ||
        w.fgTier !== null ||
        w.borderTier !== null;

      if (nowTagged && !w.hadTagBefore) {
        this.nodesStyled++;
      } else if (!nowTagged && w.hadTagBefore) {
        this.nodesStyled = Math.max(0, this.nodesStyled - 1);
      }
    }
  }

  /**
   * Batched read-then-write chunk preventing style/layout thrashing.
   */
  private processChunk(
    chunkLimit: number,
    startMs?: number,
    budgetMs?: number,
  ): number {
    const config = this.config;
    const palette = this.palette;
    if (!config || !palette) return 0;

    const gen = this.scanGeneration;
    const resampleBudgetCap =
      startMs !== undefined && budgetMs !== undefined
        ? budgetMs - (performance.now() - startMs) < 1.5
          ? 1
          : MAX_RESAMPLE_PER_BUDGETED_CHUNK
        : chunkLimit;

    const { candidates, hasAnyUnstrippedResample, processedEarly } =
      this.dequeueChunkCandidates(
        chunkLimit,
        resampleBudgetCap,
        gen,
        config.preserveMedia,
        palette,
      );

    if (hasAnyUnstrippedResample) {
      this.stripCandidatesForResample(candidates);
    }

    const { writes, budgetDeferred, processedInRead } =
      this.sampleAndClassifyCandidates(
        candidates,
        gen,
        config,
        palette,
        startMs,
        budgetMs,
      );

    for (let r = budgetDeferred.length - 1; r >= 0; r--) {
      this.deferredCandidates.push(budgetDeferred[r]!);
    }

    this.maybeCompactQueue();
    this.applyPendingWrites(writes);

    return processedEarly + processedInRead;
  }
}
