/**
 * Scoped MutationObserver, debounced mutation coalescing, and cooldown-throttled
 * class/style resampling tracker for `AdaptiveHarmonizer`.
 */

import {
  getParentOrShadowHost,
  VISIBILITY_ATTRIBUTES,
} from './adaptive-dom';
import {
  getMutationObserverCtor,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

const MUTATION_DEBOUNCE_MS = 60;
const MUTATION_ANCESTOR_DEDUP_DEPTH = 16;

export interface AdaptiveMutationHost {
  readonly doc: Document;
  readonly win: Window;
  readonly maxQueueSize: number;
  readonly resampleCooldownMs: number;
  readonly isRuntimeAlive: RuntimeLivenessCheck;
  isActive(): boolean;
  onOrphaned(): void;
  onQueueOverflow(): void;
  pruneDisconnectedShadows(): void;
  isDeferredHidden(el: Element): boolean;
  isHiddenContainer(el: Element): boolean;
  isDirtyStyleResample(el: Element): boolean;
  isProcessedOrSampled(el: Element): boolean;
  markDirtyStyleResample(el: Element): void;
  clearElementGen(el: Element): void;
  enqueueRescanTarget(el: Element): void;
}

export class AdaptiveMutationTracker {
  private readonly host: AdaptiveMutationHost;

  private observer: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private pendingMutations = new Set<Element>();
  private mutationDebounceTimer: number | null = null;
  private throttledResamples = new Map<Element, number>();
  private resampleThrottleTimer: number | null = null;
  private resampleThrottleDueAt = Number.POSITIVE_INFINITY;
  private lastResampleAt = new WeakMap<Element, number>();

  constructor(host: AdaptiveMutationHost) {
    this.host = host;
  }

  public attachObserver(): void {
    const ObserverCtor = getMutationObserverCtor(this.host.win);
    if (!ObserverCtor) return;

    const target = this.host.doc.body ?? this.host.doc.documentElement;
    if (!target) return;

    if (this.observer) {
      if (this.observedBody === target && target.isConnected) return;
      this.observer.disconnect();
      this.observer = null;
    }
    this.observedBody = target;

    this.observer = new ObserverCtor((records) => {
      this.handleMutationRecords(records);
    });

    // Watch childList + visibility attributes only (NEVER `data-ctp-*` so zero self-triggering).
    this.observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: VISIBILITY_ATTRIBUTES,
    });
  }

  public isObserving(target: Element): boolean {
    return this.observer !== null && this.observedBody === target;
  }

  public handleMutationRecords(records: MutationRecord[]): void {
    if (!this.host.isActive()) return;
    if (!this.host.isRuntimeAlive()) {
      this.host.onOrphaned();
      return;
    }

    let sawRemovals = false;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      if (rec.type === 'attributes') {
        this.handleAttributeMutation(rec);
        continue;
      }

      if (rec.removedNodes.length > 0) {
        sawRemovals = true;
      }
      const added = rec.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (node && node.nodeType === 1) {
          this.queuePendingMutation(node as Element);
        }
      }
    }

    if (sawRemovals) {
      this.host.pruneDisconnectedShadows();
    }

    if (this.pendingMutations.size === 0) return;

    if (this.mutationDebounceTimer === null) {
      this.mutationDebounceTimer = this.host.win.setTimeout(() => {
        this.mutationDebounceTimer = null;
        if (!this.host.isActive()) {
          this.pendingMutations.clear();
          return;
        }
        if (!this.host.isRuntimeAlive()) {
          this.host.onOrphaned();
          return;
        }
        this.host.pruneDisconnectedShadows();
        const batch = Array.from(this.pendingMutations);
        this.pendingMutations.clear();
        for (let i = 0; i < batch.length; i++) {
          const el = batch[i];
          if (el && el.isConnected) {
            if (this.host.isDirtyStyleResample(el)) {
              this.host.clearElementGen(el);
            }
            this.host.enqueueRescanTarget(el);
          }
        }
      }, MUTATION_DEBOUNCE_MS);
    }
  }

  /**
   * Prepare for an in-place flavor/config rescan: promote any connected elements
   * awaiting resample cooldown into `dirtyStyleResample`, cancel timers, and
   * reset cooldown timestamps.
   */
  public prepareForInPlaceRescan(): void {
    if (this.mutationDebounceTimer !== null) {
      this.host.win.clearTimeout(this.mutationDebounceTimer);
      this.mutationDebounceTimer = null;
    }
    for (const el of this.throttledResamples.keys()) {
      if (el.isConnected) {
        this.host.markDirtyStyleResample(el);
      }
    }
    this.cancelThrottledResamples();
    this.lastResampleAt = new WeakMap<Element, number>();
    this.pendingMutations.clear();
  }

  public resetState(): void {
    this.lastResampleAt = new WeakMap<Element, number>();
    this.pendingMutations.clear();
    this.cancelThrottledResamples();
  }

  public disconnect(): void {
    if (this.mutationDebounceTimer !== null) {
      this.host.win.clearTimeout(this.mutationDebounceTimer);
      this.mutationDebounceTimer = null;
    }
    this.cancelThrottledResamples();
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    this.observedBody = null;
    this.pendingMutations.clear();
  }

  private queuePendingMutation(el: Element): void {
    if (this.pendingMutations.has(el)) return;
    if (this.pendingMutations.size >= this.host.maxQueueSize) {
      this.host.onQueueOverflow();
      return;
    }
    let ancestor = getParentOrShadowHost(el);
    let depth = 0;
    while (ancestor && depth < MUTATION_ANCESTOR_DEDUP_DEPTH) {
      if (this.pendingMutations.has(ancestor)) return;
      ancestor = getParentOrShadowHost(ancestor);
      depth++;
    }
    this.pendingMutations.add(el);
  }

  private handleAttributeMutation(rec: MutationRecord): void {
    const target = rec.target as Element;
    if (target.nodeType !== 1) return;

    if (this.host.isDeferredHidden(target)) {
      this.queuePendingMutation(target);
      return;
    }
    if (this.host.isHiddenContainer(target)) {
      this.queuePendingMutation(target);
    }
    if (
      (rec.attributeName === 'class' || rec.attributeName === 'style') &&
      !this.host.isDirtyStyleResample(target) &&
      this.host.isProcessedOrSampled(target)
    ) {
      const tag = target.tagName.toUpperCase();
      if (tag === 'HTML' || tag === 'BODY') return;

      const now = performance.now();
      const prevAt = this.lastResampleAt.get(target);
      if (
        prevAt === undefined ||
        now - prevAt >= this.host.resampleCooldownMs
      ) {
        this.throttledResamples.delete(target);
        this.lastResampleAt.set(target, now);
        this.host.markDirtyStyleResample(target);
        this.host.clearElementGen(target);
        this.queuePendingMutation(target);
      } else if (!this.throttledResamples.has(target)) {
        if (this.throttledResamples.size >= this.host.maxQueueSize) {
          this.host.onQueueOverflow();
        } else {
          const readyAt = prevAt + this.host.resampleCooldownMs;
          this.throttledResamples.set(target, readyAt);
          this.scheduleThrottledResampleFlush(now, readyAt);
        }
      }
    }
  }

  private scheduleThrottledResampleFlush(now: number, readyAt: number): void {
    if (
      this.resampleThrottleTimer !== null &&
      readyAt >= this.resampleThrottleDueAt
    ) {
      return;
    }
    if (this.resampleThrottleTimer !== null) {
      this.host.win.clearTimeout(this.resampleThrottleTimer);
      this.resampleThrottleTimer = null;
    }
    this.resampleThrottleDueAt = readyAt;
    const delayMs = Math.max(1, Math.ceil(readyAt - now));
    this.resampleThrottleTimer = this.host.win.setTimeout(() => {
      this.resampleThrottleTimer = null;
      this.resampleThrottleDueAt = Number.POSITIVE_INFINITY;
      this.flushThrottledResamples();
    }, delayMs);
  }

  private flushThrottledResamples(): void {
    if (!this.host.isActive()) {
      this.throttledResamples.clear();
      return;
    }
    if (!this.host.isRuntimeAlive()) {
      this.host.onOrphaned();
      return;
    }
    if (this.throttledResamples.size === 0) return;

    const now = performance.now();
    const readyEls: Element[] = [];
    const readySet = new Set<Element>();
    let nextDueAt = Number.POSITIVE_INFINITY;

    for (const [el, readyAt] of this.throttledResamples) {
      if (!el.isConnected) {
        this.throttledResamples.delete(el);
        continue;
      }
      if (readyAt <= now + 2) {
        this.throttledResamples.delete(el);
        this.lastResampleAt.set(el, now);
        this.host.markDirtyStyleResample(el);
        this.host.clearElementGen(el);
        readyEls.push(el);
        readySet.add(el);
      } else if (readyAt < nextDueAt) {
        nextDueAt = readyAt;
      }
    }

    for (let i = 0; i < readyEls.length; i++) {
      const el = readyEls[i]!;
      let ancestor = getParentOrShadowHost(el);
      let depth = 0;
      let coveredByAncestor = false;
      while (ancestor && depth < MUTATION_ANCESTOR_DEDUP_DEPTH) {
        if (readySet.has(ancestor)) {
          coveredByAncestor = true;
          break;
        }
        ancestor = getParentOrShadowHost(ancestor);
        depth++;
      }
      if (!coveredByAncestor) {
        this.host.enqueueRescanTarget(el);
      }
    }

    if (this.throttledResamples.size > 0 && Number.isFinite(nextDueAt)) {
      this.scheduleThrottledResampleFlush(now, nextDueAt);
    }
  }

  private cancelThrottledResamples(): void {
    if (this.resampleThrottleTimer !== null) {
      this.host.win.clearTimeout(this.resampleThrottleTimer);
      this.resampleThrottleTimer = null;
    }
    this.resampleThrottleDueAt = Number.POSITIVE_INFINITY;
    this.throttledResamples.clear();
  }
}
