/**
 * O(1) pre-filtered MutationObserver, Turbo `<body>`-swap watcher, and rAF
 * scan scheduler for `FileExplorerIconsEngine`.
 *
 * Guarantees zero `querySelectorAll` or `:has()` calls inside MutationObserver
 * microtasks and caps pending dirty targets at `MAX_DIRTY_TARGETS` (256) so
 * backgrounded tabs with paused `requestAnimationFrame` cannot retain unbounded
 * DOM nodes.
 */

import { STYLE_ELEMENT_ID } from '../injector';
import {
  getMutationObserverCtor,
  type RuntimeLivenessCheck,
} from '../runtime-liveness';
import {
  FILE_ICONS_ATTR,
  type ProviderMutationHints,
} from './dom-helpers';
import {
  elementMatchesProviderHintShallow,
  subtreeMatchesProviderHintFast,
} from './mutation-hints';
import { FILE_ICONS_STYLE_ID } from './styles';

export const MAX_DIRTY_TARGETS = 256;

const OBSERVED_ATTRIBUTES = [
  'class',
  'aria-expanded',
  'aria-label',
  'data-kind',
];

export interface FileIconsSchedulerHost {
  readonly doc: Document;
  readonly win: Window;
  readonly disableObserver: boolean;
  readonly isRuntimeAlive: RuntimeLivenessCheck;
  getMutationHints(): ProviderMutationHints | null;
  hasActiveProvider(): boolean;
  onOrphaned(): void;
  onScheduledScan(batch: {
    readonly needsFullScan: boolean;
    readonly dirtyRows: readonly Element[];
    readonly dirtyRoots: readonly Element[];
  }): void;
}

export class FileIconsMutationScheduler {
  private readonly host: FileIconsSchedulerHost;

  private readonly dirtyRows = new Set<Element>();
  private readonly dirtyRoots = new Set<Element>();
  private needsFullScan = false;

  private observer: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private rootBodyObserver: MutationObserver | null = null;
  private scheduledScanHandle: { kind: 'raf' | 'timeout'; id: number } | null =
    null;

  constructor(host: FileIconsSchedulerHost) {
    this.host = host;
  }

  public clearPendingTargets(): void {
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.needsFullScan = false;
  }

  public requestFullScan(): void {
    this.needsFullScan = true;
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.scheduleScan();
  }

  public attachObserver(): void {
    const ObserverCtor = getMutationObserverCtor(this.host.win);
    if (this.host.disableObserver || !ObserverCtor) {
      return;
    }
    this.attachRootBodyWatcher();

    const target = this.host.doc.body ?? this.host.doc.documentElement;
    if (!target) {
      return;
    }
    if (this.observer) {
      if (this.observedBody === target && target.isConnected) {
        return;
      }
      this.observer.disconnect();
      this.observer = null;
    }
    this.observedBody = target;

    this.observer = new ObserverCtor((records) => {
      this.handleRecords(records);
    });

    this.observer.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
  }

  public disconnectObserver(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.rootBodyObserver) {
      this.rootBodyObserver.disconnect();
      this.rootBodyObserver = null;
    }
    this.observedBody = null;
  }

  public scheduleScan(): void {
    if (!this.host.hasActiveProvider() || this.scheduledScanHandle !== null) {
      return;
    }

    const run = () => {
      this.scheduledScanHandle = null;
      if (!this.host.isRuntimeAlive()) {
        this.host.onOrphaned();
        return;
      }
      if (!this.host.hasActiveProvider()) {
        return;
      }
      const needsFullScan = this.needsFullScan;
      const dirtyRows = needsFullScan ? [] : Array.from(this.dirtyRows);
      const dirtyRoots = needsFullScan ? [] : Array.from(this.dirtyRoots);
      this.needsFullScan = false;
      this.dirtyRows.clear();
      this.dirtyRoots.clear();
      this.host.onScheduledScan({ needsFullScan, dirtyRows, dirtyRoots });
    };

    if (typeof this.host.win.requestAnimationFrame === 'function') {
      const id = this.host.win.requestAnimationFrame(run);
      this.scheduledScanHandle = { kind: 'raf', id };
    } else {
      const id = this.host.win.setTimeout(run, 16);
      this.scheduledScanHandle = { kind: 'timeout', id };
    }
  }

  public cancelScheduledScan(): void {
    if (!this.scheduledScanHandle) {
      return;
    }
    const { kind, id } = this.scheduledScanHandle;
    this.scheduledScanHandle = null;
    if (
      kind === 'raf' &&
      typeof this.host.win.cancelAnimationFrame === 'function'
    ) {
      this.host.win.cancelAnimationFrame(id);
    } else {
      this.host.win.clearTimeout(id);
    }
  }

  private markDirtyTarget(targetSet: Set<Element>, el: Element): boolean {
    if (this.needsFullScan) {
      return true;
    }
    targetSet.add(el);
    if (this.dirtyRows.size + this.dirtyRoots.size >= MAX_DIRTY_TARGETS) {
      this.needsFullScan = true;
      this.dirtyRows.clear();
      this.dirtyRoots.clear();
      return true;
    }
    return false;
  }

  private handleRecords(records: MutationRecord[]): void {
    if (!this.host.isRuntimeAlive()) {
      this.host.onOrphaned();
      return;
    }
    const hints = this.host.getMutationHints();
    if (!this.host.hasActiveProvider() || !hints) {
      return;
    }
    if (this.needsFullScan) {
      this.scheduleScan();
      return;
    }

    let foundDirty = false;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;

      if (rec.type === 'characterData') {
        const parent = rec.target.parentElement;
        const taggedRow = parent?.closest(`[${FILE_ICONS_ATTR}]`);
        if (taggedRow) {
          if (this.markDirtyTarget(this.dirtyRows, taggedRow)) {
            this.scheduleScan();
            return;
          }
          foundDirty = true;
        }
        continue;
      }

      if (rec.type === 'attributes') {
        const el = rec.target as Element;
        if (
          el.nodeType !== 1 ||
          el.id === FILE_ICONS_STYLE_ID ||
          el.id === STYLE_ELEMENT_ID
        ) {
          continue;
        }
        const taggedRow = el.closest(`[${FILE_ICONS_ATTR}]`);
        if (taggedRow) {
          if (this.markDirtyTarget(this.dirtyRows, taggedRow)) {
            this.scheduleScan();
            return;
          }
          foundDirty = true;
        } else if (elementMatchesProviderHintShallow(el, hints)) {
          if (this.markDirtyTarget(this.dirtyRows, el)) {
            this.scheduleScan();
            return;
          }
          foundDirty = true;
        }
        continue;
      }

      // childList mutation
      const targetEl = rec.target as Element;
      if (
        targetEl.nodeType === 1 &&
        (targetEl.id === FILE_ICONS_STYLE_ID ||
          targetEl.id === STYLE_ELEMENT_ID)
      ) {
        continue;
      }

      if (rec.removedNodes.length > 0 && targetEl.nodeType === 1) {
        const taggedRow = targetEl.closest(`[${FILE_ICONS_ATTR}]`);
        if (taggedRow) {
          if (this.markDirtyTarget(this.dirtyRows, taggedRow)) {
            this.scheduleScan();
            return;
          }
          foundDirty = true;
        }
      }

      const added = rec.addedNodes;
      for (let j = 0; j < added.length; j++) {
        const node = added[j];
        if (!node || node.nodeType !== 1) {
          continue;
        }
        const el = node as Element;
        const tag = el.tagName.toUpperCase();
        if (
          tag === 'STYLE' ||
          tag === 'SCRIPT' ||
          el.id === FILE_ICONS_STYLE_ID ||
          el.id === STYLE_ELEMENT_ID
        ) {
          continue;
        }
        const taggedRow = el.closest(`[${FILE_ICONS_ATTR}]`);
        if (taggedRow) {
          if (this.markDirtyTarget(this.dirtyRows, taggedRow)) {
            this.scheduleScan();
            return;
          }
          foundDirty = true;
        } else if (subtreeMatchesProviderHintFast(el, hints)) {
          if (this.markDirtyTarget(this.dirtyRoots, el)) {
            this.scheduleScan();
            return;
          }
          foundDirty = true;
        }
      }
    }

    if (foundDirty) {
      this.scheduleScan();
    }
  }

  private attachRootBodyWatcher(): void {
    const ObserverCtor = getMutationObserverCtor(this.host.win);
    if (this.host.disableObserver || this.rootBodyObserver || !ObserverCtor) {
      return;
    }
    const root = this.host.doc.documentElement;
    if (!root) {
      return;
    }
    this.rootBodyObserver = new ObserverCtor(() => {
      if (!this.host.isRuntimeAlive()) {
        this.host.onOrphaned();
        return;
      }
      if (!this.host.hasActiveProvider()) {
        return;
      }
      const liveBody = this.host.doc.body;
      if (liveBody && liveBody !== this.observedBody) {
        this.attachObserver();
        this.requestFullScan();
      }
    });
    this.rootBodyObserver.observe(root, { childList: true });
  }
}
