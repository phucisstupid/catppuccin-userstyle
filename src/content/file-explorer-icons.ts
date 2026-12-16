/**
 * Catppuccin Web File Explorer Icons Engine (all 7 platforms + self-hosted domains).
 *
 * Modular architecture:
 * - `./file-icons/providers.ts`: 7 Git platform selector sets, single-pass GitHub
 *   scanner, and O(1) `MutationObserver` pre-filter hints.
 * - `./file-icons/styles.ts`: per-icon CSS variable generator and incremental
 *   `styleEl.sheet.insertRule()` stylesheet manager.
 * - `./file-explorer-icons.ts` (this file): lazy 656-icon pack loader, `WeakMap`
 *   row cache, O(1) microtask mutation filtering (zero `querySelectorAll` / `:has()`
 *   inside `MutationObserver` callbacks), and Turbo `<body>`-swap recovery.
 */

import { resolveFileIconName, type FileEntryKind } from '../shared/file-icons';
import { requestFileIconsPack } from '../shared/messaging-content';
import type {
  ExtResponseFor,
  FileExplorerProviderId,
  FileIconsPack,
  FlavorId,
} from '../shared/types';
import {
  CSS_SELECTOR_SELF,
  elementMatchesProviderHintShallow,
  extractTailFilename,
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  getFastTextContent,
  getMutationHintsForProvider,
  getReplacementsForProvider,
  GITHUB_REPLACEMENTS,
  isFastContained,
  safeMatches,
  safeQuerySelector,
  safeQuerySelectorAll,
  scanGithubDocumentRows,
  stripLrmAndTrim,
  subtreeMatchesProviderHintFast,
  type ProviderMutationHints,
  type ReplacementSelectorSet,
} from './file-icons/providers';
import {
  buildIconVariableRule,
  buildPlatformIconCss,
  FILE_ICONS_STYLE_ID,
  FileIconsStyleSheetManager,
} from './file-icons/styles';
import { STYLE_ELEMENT_ID } from './injector';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

export {
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  getReplacementsForProvider,
  PROVIDER_REPLACEMENTS,
  type ReplacementSelectorSet,
} from './file-icons/providers';
export {
  buildIconVariableRule,
  buildPlatformIconCss,
  FILE_ICONS_STYLE_ID,
  ICON_CSS_VAR,
  OPEN_ICON_CSS_VAR,
} from './file-icons/styles';

/**
 * Hard cap on queued incremental mutation targets (`dirtyRows.size + dirtyRoots.size`)
 * before promoting to `needsFullScan` and clearing both Sets so backgrounded
 * tabs with paused `requestAnimationFrame` cannot retain unbounded DOM nodes.
 */
export const MAX_DIRTY_TARGETS = 256;

const OBSERVED_ATTRIBUTES = [
  'class',
  'aria-expanded',
  'aria-label',
  'data-kind',
];

const ownHas = Object.prototype.hasOwnProperty;

export type FileIconsPackFetcher = () => Promise<
  ExtResponseFor<'GET_FILE_ICONS_PACK'>
>;

export interface FileExplorerIconsSyncParams {
  readonly provider: FileExplorerProviderId | 'custom' | null;
  readonly flavor: FlavorId;
  readonly specificFolders: boolean;
  readonly monochrome: boolean;
}

export interface FileExplorerIconsEngineOptions {
  readonly doc?: Document;
  readonly win?: Window;
  readonly fetchPackFn?: FileIconsPackFetcher;
  readonly disableObserver?: boolean;
  /** Invoked when host CSP blocks `<style id="ctp-file-icons-style">` so the controller can merge CSS into fallback. */
  readonly onCspFallbackCss?: (css: string) => void;
  /** Optional runtime liveness predicate for orphaned-script detection. */
  readonly isRuntimeAlive?: RuntimeLivenessCheck;
}

interface CachedRowState {
  readonly spec: ReplacementSelectorSet;
  readonly iconEl: Element;
  readonly fileNameEl: Element;
  readonly rawName: string;
  readonly isDirectory: boolean;
  readonly isSubmodule: boolean;
  readonly isSymlink: boolean;
  readonly isOpen: boolean;
  readonly iconName: string;
}

// ---------------------------------------------------------------------------
// Module-Level Lazy Pack Cache (Zero Extra IPC on Hot-Swaps)
// ---------------------------------------------------------------------------

let sharedPackCache: FileIconsPack | null = null;
let sharedInflightPack: Promise<FileIconsPack | null> | null = null;

/**
 * Clear the module-scoped icon pack cache (intended for unit test isolation).
 */
export function resetFileIconsPackCache(): void {
  sharedPackCache = null;
  sharedInflightPack = null;
}

async function loadSharedFileIconsPack(): Promise<FileIconsPack | null> {
  if (sharedPackCache) {
    return sharedPackCache;
  }
  if (sharedInflightPack) {
    return sharedInflightPack;
  }
  sharedInflightPack = (async () => {
    try {
      const res = await requestFileIconsPack();
      if (res.ok && res.pack) {
        sharedPackCache = res.pack;
        return res.pack;
      }
    } catch {
      // Ignore runtime messaging failures outside extension contexts.
    }
    return null;
  })();

  try {
    return await sharedInflightPack;
  } finally {
    sharedInflightPack = null;
  }
}

// ---------------------------------------------------------------------------
// FileExplorerIconsEngine (Lazy Pack Fetch, Incremental Scan & Rule Append)
// ---------------------------------------------------------------------------

export class FileExplorerIconsEngine {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly customFetchPackFn?: FileIconsPackFetcher;
  private readonly disableObserver: boolean;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;
  private readonly styles: FileIconsStyleSheetManager;

  private instancePackCache: FileIconsPack | null = null;
  private activeProvider: FileExplorerProviderId | 'custom' | null = null;
  private replacements: readonly ReplacementSelectorSet[] = [];
  private mutationHints: ProviderMutationHints | null = null;

  private flavor: FlavorId = 'mocha';
  private specificFolders = true;
  private monochrome = false;

  private usedIcons = new Set<string>();
  private rowCache = new WeakMap<Element, CachedRowState>();
  private dirtyRows = new Set<Element>();
  private dirtyRoots = new Set<Element>();
  private needsFullScan = false;

  private syncGeneration = 0;
  private pendingSyncPromise: Promise<void> | null = null;

  private observer: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private rootBodyObserver: MutationObserver | null = null;
  private domReadyHandler: (() => void) | null = null;
  private scheduledScanHandle: { kind: 'raf' | 'timeout'; id: number } | null =
    null;

  constructor(options: FileExplorerIconsEngineOptions = {}) {
    this.doc = options.doc ?? document;
    this.win = options.win ?? window;
    this.customFetchPackFn = options.fetchPackFn;
    this.disableObserver = Boolean(options.disableObserver);
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
    this.styles = new FileIconsStyleSheetManager(
      this.doc,
      options.onCspFallbackCss,
    );
  }

  /**
   * Sync the file explorer icons engine with the active provider, flavor, and options.
   * Tears down cleanly when `provider === null`.
   */
  public sync(params: FileExplorerIconsSyncParams): void {
    const { provider, flavor, specificFolders, monochrome } = params;

    if (!provider) {
      const hasOrphanDom =
        this.doc.getElementById(FILE_ICONS_STYLE_ID) !== null ||
        this.styles.isUsingCspFallback() ||
        this.doc.querySelector(`[${FILE_ICONS_ATTR}]`) !== null;
      if (
        this.activeProvider !== null ||
        this.styles.getStyleElement() !== null ||
        hasOrphanDom
      ) {
        this.teardown();
      } else {
        this.syncGeneration++;
        this.pendingSyncPromise = null;
      }
      return;
    }

    const providerChanged = this.activeProvider !== provider;
    const paletteChanged =
      this.flavor !== flavor || this.monochrome !== monochrome;
    const resolutionChanged =
      providerChanged || this.specificFolders !== specificFolders;

    this.activeProvider = provider;
    this.flavor = flavor;
    this.specificFolders = specificFolders;
    this.monochrome = monochrome;

    if (providerChanged) {
      this.replacements = getReplacementsForProvider(provider);
      this.mutationHints = getMutationHintsForProvider(provider);
      this.styles.setPlatformCss(buildPlatformIconCss(this.replacements));
      this.usedIcons.clear();
      this.rowCache = new WeakMap<Element, CachedRowState>();
    }

    const pack = this.getCachedPack();
    if (pack) {
      this.pendingSyncPromise = null;
      this.applyWithPack(pack, { paletteChanged, resolutionChanged });
      return;
    }

    const gen = ++this.syncGeneration;
    const promise = this.loadPack()
      .then((loadedPack) => {
        if (!this.isRuntimeAlive()) {
          this.detachAsOrphan();
          return;
        }
        if (!loadedPack || gen !== this.syncGeneration || !this.activeProvider) {
          return;
        }
        this.applyWithPack(loadedPack, {
          paletteChanged: true,
          resolutionChanged: true,
        });
      })
      .catch(() => {
        // Never surface unhandled promise rejections inside host page contexts.
      })
      .finally(() => {
        if (gen === this.syncGeneration) {
          this.pendingSyncPromise = null;
        }
      });

    this.pendingSyncPromise = promise;
  }

  public hasPending(): boolean {
    return this.pendingSyncPromise !== null;
  }

  public async flushPending(): Promise<void> {
    if (this.pendingSyncPromise) {
      await this.pendingSyncPromise;
    }
  }

  /**
   * Synchronously rescan the document right now (canceling any pending frame batch),
   * leveraging `WeakMap` row caching and incremental `sheet.insertRule()` append.
   */
  public rescanSync(): number {
    this.cancelScheduledScan();
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.needsFullScan = false;
    const pack = this.getCachedPack();
    if (!pack || !this.activeProvider) {
      return 0;
    }
    this.attachObserver();
    return this.scanDocument(pack);
  }

  /**
   * Re-assert `<style id="ctp-file-icons-style">` and body MutationObserver attachment
   * after SPA head or `<body>` swaps (e.g. GitHub Turbo navigations).
   */
  public ensureIntact(): void {
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return;
    }
    if (!this.activeProvider) {
      return;
    }
    this.attachObserver();
    if (!this.styles.getCurrentCss()) {
      return;
    }
    this.styles.ensureMounted();
    this.needsFullScan = true;
    this.scheduleScan();
  }

  /**
   * Disconnect all local observers and timers WITHOUT touching `<style>` or row
   * attributes (used when orphaned after a Chrome extension update/reload).
   */
  public detachAsOrphan(): void {
    this.syncGeneration++;
    this.pendingSyncPromise = null;
    this.cancelScheduledScan();
    this.disconnectObserver();
    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }
    this.activeProvider = null;
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.needsFullScan = false;
  }

  /**
   * Cleanly remove `<style id="ctp-file-icons-style">`, all row attributes,
   * observers, and pending timers with zero residue.
   */
  public teardown(): void {
    this.syncGeneration++;
    this.pendingSyncPromise = null;
    this.cancelScheduledScan();
    this.disconnectObserver();

    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }

    this.stripRowAttributes();
    this.styles.teardown();

    this.activeProvider = null;
    this.replacements = [];
    this.mutationHints = null;
    this.usedIcons.clear();
    this.rowCache = new WeakMap<Element, CachedRowState>();
    this.dirtyRows.clear();
    this.dirtyRoots.clear();
    this.needsFullScan = false;
  }

  public getActiveProvider(): FileExplorerProviderId | 'custom' | null {
    return this.activeProvider;
  }

  public getStyledCount(): number {
    if (!this.activeProvider) {
      return 0;
    }
    return this.doc.querySelectorAll(`[${FILE_ICONS_ATTR}]`).length;
  }

  public getUsedIcons(): readonly string[] {
    return Array.from(this.usedIcons);
  }

  public getStyleElement(): HTMLStyleElement | null {
    return this.styles.getStyleElement();
  }

  public isUsingCspFallback(): boolean {
    return this.styles.isUsingCspFallback();
  }

  // -------------------------------------------------------------------------
  // Internal Pack Loading, Row Resolution & Incremental Stylesheet Append
  // -------------------------------------------------------------------------

  private getCachedPack(): FileIconsPack | null {
    if (this.customFetchPackFn) {
      return this.instancePackCache;
    }
    return sharedPackCache;
  }

  private async loadPack(): Promise<FileIconsPack | null> {
    if (this.customFetchPackFn) {
      if (this.instancePackCache) {
        return this.instancePackCache;
      }
      const res = await this.customFetchPackFn();
      if (res.ok && res.pack) {
        this.instancePackCache = res.pack;
        return res.pack;
      }
      return null;
    }
    return loadSharedFileIconsPack();
  }

  private applyWithPack(
    pack: FileIconsPack,
    flags: { paletteChanged: boolean; resolutionChanged: boolean },
  ): void {
    if (flags.resolutionChanged) {
      this.usedIcons.clear();
      this.styles.clearIconRules();
      this.rowCache = new WeakMap<Element, CachedRowState>();
    } else if (flags.paletteChanged) {
      this.rebuildIconRulesForCurrentFlavor(pack);
    }

    if (this.doc.readyState === 'loading') {
      this.styles.flush();
      if (!this.domReadyHandler) {
        this.domReadyHandler = () => {
          this.domReadyHandler = null;
          if (!this.isRuntimeAlive()) {
            this.detachAsOrphan();
            return;
          }
          if (!this.activeProvider) return;
          const activePack = this.getCachedPack();
          if (activePack) {
            this.scanDocument(activePack, true);
            this.attachObserver();
          }
        };
        this.doc.addEventListener('DOMContentLoaded', this.domReadyHandler, {
          once: true,
        });
      }
      return;
    }

    if (flags.resolutionChanged) {
      this.scanDocument(pack, true);
    } else if (flags.paletteChanged) {
      this.styles.flush();
    }

    this.attachObserver();
  }

  private rebuildIconRulesForCurrentFlavor(pack: FileIconsPack): void {
    this.styles.clearIconRules();
    for (const iconName of this.usedIcons) {
      const rule = buildIconVariableRule(
        pack,
        iconName,
        this.flavor,
        this.monochrome,
      );
      if (rule) {
        this.styles.setIconRule(iconName, rule);
      }
    }
  }

  private ensureIconDefined(pack: FileIconsPack, iconName: string): string | null {
    if (this.usedIcons.has(iconName)) {
      return null;
    }
    this.usedIcons.add(iconName);
    const rule = buildIconVariableRule(
      pack,
      iconName,
      this.flavor,
      this.monochrome,
    );
    if (rule) {
      this.styles.setIconRule(iconName, rule);
      return rule;
    }
    return null;
  }

  private queryRowsForSpec(
    root: ParentNode,
    spec: ReplacementSelectorSet,
  ): Element[] {
    if (spec.queryRows) {
      return spec.queryRows(this.doc, root);
    }
    return safeQuerySelectorAll(root, spec.row);
  }

  private scanDocument(pack: FileIconsPack, forceFullRebuild = false): number {
    if (!this.activeProvider || this.replacements.length === 0) {
      return 0;
    }

    const root = this.doc.body ?? this.doc.documentElement;
    if (!root) {
      return 0;
    }

    const newRules: string[] = [];
    let styledCount = 0;

    if (
      this.activeProvider === 'github' &&
      this.replacements === GITHUB_REPLACEMENTS
    ) {
      scanGithubDocumentRows(root, this.replacements, (rowEl, spec) => {
        const outcome = this.tagRow(pack, rowEl, spec);
        if (outcome.newRule) {
          newRules.push(outcome.newRule);
        }
        if (outcome.styled) {
          styledCount++;
        }
      });
    } else {
      for (let i = 0; i < this.replacements.length; i++) {
        const spec = this.replacements[i]!;
        const rows = this.queryRowsForSpec(root, spec);
        for (let j = 0; j < rows.length; j++) {
          const rowEl = rows[j]!;
          const outcome = this.tagRow(pack, rowEl, spec);
          if (outcome.newRule) {
            newRules.push(outcome.newRule);
          }
          if (outcome.styled) {
            styledCount++;
          }
        }
      }
    }

    this.styles.applyPendingRules(newRules, forceFullRebuild);
    return styledCount;
  }

  /**
   * Run exact provider matching ONCE per animation frame on coalesced dirty rows/roots
   * (never inside `MutationObserver` microtasks!).
   */
  private scanDirtyTargets(pack: FileIconsPack): void {
    if (!this.activeProvider || this.replacements.length === 0) {
      return;
    }

    const rowsToCheck = Array.from(this.dirtyRows);
    const rootsToCheck = Array.from(this.dirtyRoots);
    this.dirtyRows.clear();
    this.dirtyRoots.clear();

    const newRules: string[] = [];
    const processedRows = new Set<Element>();

    // 1. Re-tag directly mutated rows using cached spec (O(dirty rows))
    for (let i = 0; i < rowsToCheck.length; i++) {
      const rowEl = rowsToCheck[i]!;
      if (!rowEl.isConnected || processedRows.has(rowEl)) {
        continue;
      }
      const cached = this.rowCache.get(rowEl);
      const spec = cached?.spec ?? this.findMatchingSpecForRow(rowEl);
      if (!spec) {
        continue;
      }
      processedRows.add(rowEl);
      const outcome = this.tagRow(pack, rowEl, spec);
      if (outcome.newRule) {
        newRules.push(outcome.newRule);
      }
    }

    // 2. Match provider rows inside coalesced candidate subtrees
    for (let i = 0; i < rootsToCheck.length; i++) {
      const subRoot = rootsToCheck[i]!;
      if (!subRoot.isConnected) {
        continue;
      }
      for (let s = 0; s < this.replacements.length; s++) {
        const spec = this.replacements[s]!;
        if (!processedRows.has(subRoot) && safeMatches(subRoot, spec.row)) {
          processedRows.add(subRoot);
          const outcome = this.tagRow(pack, subRoot, spec);
          if (outcome.newRule) {
            newRules.push(outcome.newRule);
          }
        }
        const rows = this.queryRowsForSpec(subRoot, spec);
        for (let j = 0; j < rows.length; j++) {
          const rowEl = rows[j]!;
          if (processedRows.has(rowEl)) {
            continue;
          }
          processedRows.add(rowEl);
          const outcome = this.tagRow(pack, rowEl, spec);
          if (outcome.newRule) {
            newRules.push(outcome.newRule);
          }
        }
      }
    }

    if (newRules.length > 0) {
      this.styles.applyPendingRules(newRules, false);
    }
  }

  private findMatchingSpecForRow(rowEl: Element): ReplacementSelectorSet | null {
    for (let i = 0; i < this.replacements.length; i++) {
      const spec = this.replacements[i]!;
      if (safeMatches(rowEl, spec.row)) {
        return spec;
      }
    }
    return null;
  }

  private tagRow(
    pack: FileIconsPack,
    rowEl: Element,
    spec: ReplacementSelectorSet,
  ): { readonly styled: boolean; readonly newRule: string | null } {
    const cached = this.rowCache.get(rowEl);
    let iconEl: Element | null = null;
    let fileNameEl: Element | null = null;

    if (
      cached &&
      cached.spec === spec &&
      cached.iconEl.isConnected &&
      cached.fileNameEl.isConnected &&
      isFastContained(rowEl, cached.iconEl) &&
      isFastContained(rowEl, cached.fileNameEl)
    ) {
      iconEl = cached.iconEl;
      fileNameEl = cached.fileNameEl;
    } else {
      iconEl = spec.findIconEl
        ? spec.findIconEl(rowEl)
        : safeQuerySelector(rowEl, spec.icon);
      if (!iconEl) {
        rowEl.removeAttribute(FILE_ICONS_ATTR);
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
        this.rowCache.delete(rowEl);
        return { styled: false, newRule: null };
      }

      fileNameEl = spec.findFileNameEl
        ? spec.findFileNameEl(rowEl)
        : spec.filename === CSS_SELECTOR_SELF
          ? rowEl
          : safeQuerySelector(rowEl, spec.filename);
      if (!fileNameEl) {
        rowEl.removeAttribute(FILE_ICONS_ATTR);
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
        this.rowCache.delete(rowEl);
        return { styled: false, newRule: null };
      }
    }

    const rawName = spec.getFilename
      ? spec.getFilename(rowEl, fileNameEl, iconEl)
      : extractTailFilename(getFastTextContent(fileNameEl));

    const isDirectory = spec.isDirectory(rowEl, fileNameEl, iconEl);
    const isSubmodule = spec.isSubmodule(rowEl, fileNameEl, iconEl);
    const isSymlink = spec.isSymlink
      ? spec.isSymlink(rowEl, fileNameEl, iconEl)
      : false;

    const openNow =
      (isDirectory || isSubmodule) && spec.open
        ? spec.isOpen
          ? spec.isOpen(rowEl, iconEl)
          : safeMatches(rowEl, spec.open)
        : false;

    if (
      cached &&
      cached.spec === spec &&
      cached.iconEl === iconEl &&
      cached.fileNameEl === fileNameEl &&
      cached.rawName === rawName &&
      cached.isDirectory === isDirectory &&
      cached.isSubmodule === isSubmodule &&
      cached.isSymlink === isSymlink &&
      this.usedIcons.has(cached.iconName) &&
      rowEl.getAttribute(FILE_ICONS_ATTR) === cached.iconName
    ) {
      if (cached.isOpen !== openNow && spec.open) {
        if (openNow) {
          rowEl.setAttribute(FILE_ICONS_OPEN_ATTR, '1');
        } else {
          rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
        }
        this.rowCache.set(rowEl, { ...cached, isOpen: openNow });
      }
      return { styled: true, newRule: null };
    }

    const iconName = this.resolveRowIconName(pack, rawName, {
      isDirectory,
      isSubmodule,
      isSymlink,
    });

    const newRule = this.ensureIconDefined(pack, iconName);

    if (rowEl.getAttribute(FILE_ICONS_ATTR) !== iconName) {
      rowEl.setAttribute(FILE_ICONS_ATTR, iconName);
    }

    if (spec.open) {
      if (openNow) {
        if (rowEl.getAttribute(FILE_ICONS_OPEN_ATTR) !== '1') {
          rowEl.setAttribute(FILE_ICONS_OPEN_ATTR, '1');
        }
      } else if (rowEl.hasAttribute(FILE_ICONS_OPEN_ATTR)) {
        rowEl.removeAttribute(FILE_ICONS_OPEN_ATTR);
      }
    }

    this.rowCache.set(rowEl, {
      spec,
      iconEl,
      fileNameEl,
      rawName,
      isDirectory,
      isSubmodule,
      isSymlink,
      isOpen: openNow,
      iconName,
    });

    return { styled: true, newRule };
  }

  private resolveRowIconName(
    pack: FileIconsPack,
    rawName: string,
    flags: {
      readonly isDirectory: boolean;
      readonly isSubmodule: boolean;
      readonly isSymlink: boolean;
    },
  ): string {
    const cleaned = stripLrmAndTrim(rawName);

    if (cleaned === '..' || cleaned === '.') {
      return '_folder';
    }

    if (flags.isSymlink) {
      if (flags.isDirectory && ownHas.call(pack.icons, 'folder_symlink')) {
        return 'folder_symlink';
      }
      return resolveFileIconName(pack, cleaned, 'symlink', {
        isOpen: false,
        specificFolders: this.specificFolders,
      });
    }

    const kind: FileEntryKind = flags.isSubmodule
      ? 'submodule'
      : flags.isDirectory
        ? 'folder'
        : 'file';

    return resolveFileIconName(pack, cleaned, kind, {
      isOpen: false,
      specificFolders: this.specificFolders,
    });
  }

  private stripRowAttributes(): void {
    const nodes = this.doc.querySelectorAll(
      `[${FILE_ICONS_ATTR}],[${FILE_ICONS_OPEN_ATTR}]`,
    );
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!el) continue;
      el.removeAttribute(FILE_ICONS_ATTR);
      el.removeAttribute(FILE_ICONS_OPEN_ATTR);
    }
  }

  // -------------------------------------------------------------------------
  // O(1) Pre-Filtered Frame-Batched MutationObserver (Zero QSA in Microtasks!)
  // -------------------------------------------------------------------------

  private getMutationObserverCtor(): typeof MutationObserver | undefined {
    if (typeof this.win.MutationObserver === 'function') {
      return this.win.MutationObserver;
    }
    return typeof MutationObserver !== 'undefined'
      ? MutationObserver
      : undefined;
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

  private attachObserver(): void {
    const ObserverCtor = this.getMutationObserverCtor();
    if (this.disableObserver || !ObserverCtor) {
      return;
    }
    this.attachRootBodyWatcher();

    const target = this.doc.body ?? this.doc.documentElement;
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
      if (!this.isRuntimeAlive()) {
        this.detachAsOrphan();
        return;
      }
      const hints = this.mutationHints;
      if (!this.activeProvider || !hints) {
        return;
      }
      // Once promoted to a full scan (e.g. backgrounded tab with paused rAF or
      // Turbo body swap), skip record traversal and avoid pinning more DOM nodes.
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
            // Defer exact selector matching to rAF (zero QSA / :has() in microtask!)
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
    });

    this.observer.observe(target, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    });
  }

  private attachRootBodyWatcher(): void {
    const ObserverCtor = this.getMutationObserverCtor();
    if (this.disableObserver || this.rootBodyObserver || !ObserverCtor) {
      return;
    }
    const root = this.doc.documentElement;
    if (!root) {
      return;
    }
    this.rootBodyObserver = new ObserverCtor(() => {
      if (!this.isRuntimeAlive()) {
        this.detachAsOrphan();
        return;
      }
      if (!this.activeProvider) {
        return;
      }
      const liveBody = this.doc.body;
      if (liveBody && liveBody !== this.observedBody) {
        this.attachObserver();
        this.needsFullScan = true;
        this.dirtyRows.clear();
        this.dirtyRoots.clear();
        this.scheduleScan();
      }
    });
    this.rootBodyObserver.observe(root, { childList: true });
  }

  private disconnectObserver(): void {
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

  private scheduleScan(): void {
    if (!this.activeProvider || this.scheduledScanHandle !== null) {
      return;
    }

    const run = () => {
      this.scheduledScanHandle = null;
      if (!this.isRuntimeAlive()) {
        this.detachAsOrphan();
        return;
      }
      const pack = this.getCachedPack();
      if (!pack || !this.activeProvider) {
        return;
      }
      if (this.needsFullScan) {
        this.needsFullScan = false;
        this.dirtyRows.clear();
        this.dirtyRoots.clear();
        this.scanDocument(pack);
      } else {
        this.scanDirtyTargets(pack);
      }
    };

    if (typeof this.win.requestAnimationFrame === 'function') {
      const id = this.win.requestAnimationFrame(run);
      this.scheduledScanHandle = { kind: 'raf', id };
    } else {
      const id = this.win.setTimeout(run, 16);
      this.scheduledScanHandle = { kind: 'timeout', id };
    }
  }

  private cancelScheduledScan(): void {
    if (!this.scheduledScanHandle) {
      return;
    }
    const { kind, id } = this.scheduledScanHandle;
    this.scheduledScanHandle = null;
    if (
      kind === 'raf' &&
      typeof this.win.cancelAnimationFrame === 'function'
    ) {
      this.win.cancelAnimationFrame(id);
    } else {
      this.win.clearTimeout(id);
    }
  }
}
