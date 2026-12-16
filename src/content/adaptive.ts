/**
 * Smart Universal Adaptive Theming Engine — Layer B Incremental Harmonizer.
 *
 * Modular architecture:
 * - `./adaptive-color.ts`: pure CSS Color 4 (`oklch`, `oklab`, `display-p3`, `hsl`, `rgb`)
 *   parsing & WCAG AA color classification.
 * - `./adaptive-css.ts`: Layer A semantic CSS, per-side border-edge preservation
 *   (CSS triangle carets stay triangles!), and open Shadow DOM stylesheet builder.
 * - `./adaptive.ts` (this file): strictly `<= 4ms`-budgeted read-then-write DOM
 *   harmonizer with:
 *   1. Deferred hidden-element tracking (`deferredHidden` + ancestor `hiddenContainers`
 *      + scoped visibility attribute observer) so CSS-toggled dropdowns, modals, and
 *      tabs harmonize immediately when revealed!
 *   2. In-place monotonic `scanGeneration` flavor switching (zero full-page strip flash!).
 *   3. Per-side transparent border preservation (`data-ctp-border-edges`).
 *   4. CSS gradient background protection (`linear-gradient`/`radial-gradient`/`conic-gradient`)
 *      and open Shadow DOM traversal with managed `<style data-ctp-managed="1">`.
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
  parseCssColor,
  TINT_HUE_SET,
  type BgTier,
  type BorderTier,
  type FgTier,
  type ParsedRgba,
  type SurfaceRole,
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
import './file-icons-bridge';
import { detectPageNonce, STYLE_MANAGED_ATTR } from './injector';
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
const MUTATION_DEBOUNCE_MS = 60;
export const RESAMPLE_COOLDOWN_MS = 250;
const IDLE_TIMEOUT_MS = 120;
const SVG_NS = 'http://www.w3.org/2000/svg';
const SHADOW_STYLE_ATTR = 'data-ctp-adaptive-shadow';
const VISIBILITY_ATTRIBUTES = ['class', 'style', 'hidden', 'open', 'aria-hidden'];
const HIDDEN_ANCESTOR_DEPTH = 3;
const MUTATION_ANCESTOR_DEDUP_DEPTH = 16;

const ALWAYS_SKIP_TAGS: ReadonlySet<string> = new Set([
  'SCRIPT',
  'STYLE',
  'LINK',
  'META',
  'HEAD',
  'TITLE',
  'NOSCRIPT',
  'TEMPLATE',
  'BASE',
  'BR',
  'WBR',
  'SOURCE',
  'TRACK',
  'PARAM',
  'AREA',
  'COL',
  'COLGROUP',
]);

const MEDIA_SKIP_TAGS: ReadonlySet<string> = new Set(
  MEDIA_SKIP_TAG_NAMES.map((tag) => tag.toUpperCase()),
);

const CHROME_TAGS: ReadonlySet<string> = new Set([
  'HEADER',
  'NAV',
  'FOOTER',
  'ASIDE',
]);

const CHROME_ROLES: ReadonlySet<string> = new Set([
  'banner',
  'navigation',
  'complementary',
  'contentinfo',
]);

const ELEVATED_TAGS: ReadonlySet<string> = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
  'DIALOG',
  'TH',
  'DETAILS',
  'SUMMARY',
  'KBD',
]);

const ELEVATED_ROLES: ReadonlySet<string> = new Set([
  'dialog',
  'menu',
  'listbox',
  'tooltip',
  'alert',
  'status',
  'tabpanel',
  'searchbox',
]);

interface DetectedBorders {
  readonly color: ParsedRgba;
  /**
   * Space-separated opaque edge tokens (`"t"`, `"r"`, `"b"`, `"l"`) when the
   * element mixes opaque border sides with visible-width transparent sides
   * (e.g. CSS triangle carets). `null` when all visible-width sides are opaque.
   */
  readonly opaqueEdgesOnly: string | null;
}

function isVisibleBorderEdge(
  widthRaw: string | undefined,
  styleRaw: string | undefined,
): boolean {
  if (!styleRaw || styleRaw === 'none' || styleRaw === 'hidden') {
    return false;
  }
  const width = parseFloat(widthRaw || '0');
  return Number.isFinite(width) && width > 0;
}

/**
 * Inspect all four border sides individually so:
 * - Single-sided dividers (`border-bottom: 1px solid #ddd`, other widths `0`) harmonize normally.
 * - CSS triangles/carets mixing opaque sides with non-zero transparent sides ONLY
 *   recolor the opaque edge(s) via `data-ctp-border-edges` without painting transparent edges!
 */
function detectVisibleBorders(style: CSSStyleDeclaration): DetectedBorders | null {
  const sides: ReadonlyArray<{
    readonly token: string;
    readonly width: string | undefined;
    readonly bStyle: string | undefined;
    readonly colorRaw: string | undefined;
  }> = [
    {
      token: 't',
      width: style.borderTopWidth,
      bStyle: style.borderTopStyle,
      colorRaw: style.borderTopColor,
    },
    {
      token: 'r',
      width: style.borderRightWidth,
      bStyle: style.borderRightStyle,
      colorRaw: style.borderRightColor,
    },
    {
      token: 'b',
      width: style.borderBottomWidth,
      bStyle: style.borderBottomStyle,
      colorRaw: style.borderBottomColor,
    },
    {
      token: 'l',
      width: style.borderLeftWidth,
      bStyle: style.borderLeftStyle,
      colorRaw: style.borderLeftColor,
    },
  ];

  let firstOpaqueColor: ParsedRgba | null = null;
  let hasTransparentWidthEdge = false;
  const opaqueTokens: string[] = [];

  for (let i = 0; i < sides.length; i++) {
    const side = sides[i]!;
    if (!isVisibleBorderEdge(side.width, side.bStyle)) {
      continue;
    }
    const parsed = parseCssColor(side.colorRaw);
    if (parsed && parsed.a >= 0.08) {
      if (!firstOpaqueColor) {
        firstOpaqueColor = parsed;
      }
      opaqueTokens.push(side.token);
    } else {
      hasTransparentWidthEdge = true;
    }
  }

  if (!firstOpaqueColor) {
    return null;
  }

  return {
    color: firstOpaqueColor,
    opaqueEdgesOnly: hasTransparentWidthEdge ? opaqueTokens.join(' ') : null,
  };
}

function hasPreservedBackgroundImage(bgImage: string): {
  readonly hasUrl: boolean;
  readonly hasGradient: boolean;
} {
  if (!bgImage || bgImage === 'none') {
    return { hasUrl: false, hasGradient: false };
  }
  const lower = bgImage.toLowerCase();
  return {
    hasUrl: lower.includes('url(') || lower.includes('image-set('),
    hasGradient: lower.includes('gradient('),
  };
}

function resolveSurfaceRole(
  el: Element,
  style: CSSStyleDeclaration,
  hasVisibleBorder: boolean,
): SurfaceRole {
  const tag = el.tagName.toUpperCase();
  const role = (el.getAttribute('role') || '').toLowerCase();

  if (
    ELEVATED_TAGS.has(tag) ||
    ELEVATED_ROLES.has(role) ||
    (style.boxShadow && style.boxShadow !== 'none')
  ) {
    return 'elevated';
  }

  if (CHROME_ROLES.has(role)) {
    return 'chrome';
  }

  if (CHROME_TAGS.has(tag)) {
    const nestedInCard =
      typeof el.closest === 'function' &&
      el.closest('article, dialog, [role="dialog"]') !== null;
    if (!nestedInCard) {
      return 'chrome';
    }
  }

  if (hasVisibleBorder) {
    return 'elevated';
  }

  return 'default';
}

interface OriginalColorSample {
  readonly bg: ParsedRgba | null;
  readonly fg: ParsedRgba | null;
  readonly detectedBorder: DetectedBorders | null;
  readonly surfaceRole: SurfaceRole;
  readonly hasBgImageUrl: boolean;
  readonly hasBgGradient: boolean;
  readonly isLargeText: boolean;
}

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

  private active = false;
  private config: EffectiveSiteConfig | null = null;
  private palette: FlavorPalette | null = null;

  private scanGeneration = 0;
  private processedGen = new WeakMap<Element, number>();
  private queuedGen = new WeakMap<Element, number>();
  private deferredHidden = new WeakSet<Element>();
  private hiddenContainers = new WeakSet<Element>();
  private dirtyStyleResample = new WeakSet<Element>();
  private lastResampleAt = new WeakMap<Element, number>();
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

  private observer: MutationObserver | null = null;
  private observedBody: Element | null = null;
  private shadowRoots = new Set<ShadowRoot>();
  private shadowObservers = new Map<ShadowRoot, MutationObserver>();
  private shadowStyles = new WeakMap<ShadowRoot, HTMLStyleElement>();
  private currentShadowCss = '';

  private pendingMutations = new Set<Element>();
  private mutationDebounceTimer: number | null = null;
  private throttledResamples = new Map<Element, number>();
  private resampleThrottleTimer: number | null = null;
  private resampleThrottleDueAt = Number.POSITIVE_INFINITY;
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
  }

  /**
   * Start Layer B incremental harmonization for the active document.
   */
  public start(config: EffectiveSiteConfig, palette: FlavorPalette): void {
    this.config = config;
    this.palette = palette;
    this.currentShadowCss = buildAdaptiveShadowCss(config);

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
    this.currentShadowCss = buildAdaptiveShadowCss(config);
    this.refreshShadowStyles();

    if (!this.active) {
      this.start(config, palette);
      return;
    }

    if (needsRescan) {
      if (prev && !prev.preserveMedia && config.preserveMedia) {
        this.stripPreservedMediaInRoot(this.doc);
        for (const shadow of this.shadowRoots) {
          try {
            this.stripPreservedMediaInRoot(shadow);
          } catch {
            // Ignore detached shadow roots.
          }
        }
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
    this.currentShadowCss = '';

    this.cancelScheduledSlice();
    this.disconnectObserver();
    for (const obs of this.shadowObservers.values()) {
      obs.disconnect();
    }
    this.shadowObservers.clear();
    this.shadowRoots.clear();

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
    this.currentShadowCss = '';

    this.cancelScheduledSlice();
    this.disconnectObserver();
    this.teardownShadowRoots();

    if (this.domReadyHandler) {
      this.doc.removeEventListener('DOMContentLoaded', this.domReadyHandler);
      this.domReadyHandler = null;
    }

    this.stripHarmonizerAttributes(this.doc);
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
    return this.shadowRoots.size;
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
    if (this.shadowRoots.size > 0) {
      this.pruneDisconnectedShadowRoots();
    }
    const target = this.doc.body ?? this.doc.documentElement;
    if (!target) {
      return;
    }
    if (target !== this.observedBody || !this.observer) {
      this.attachObserver();
      this.enqueueSubtree(target, true);
      this.runBudgetedSlice(this.sliceBudgetMs);
    }
  }

  // -------------------------------------------------------------------------
  // Internal Scheduling, Incremental DFS, O(1) Queue & Read-Then-Write Batching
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

  private resetTrackingState(): void {
    this.scanGeneration++;
    this.processedGen = new WeakMap<Element, number>();
    this.queuedGen = new WeakMap<Element, number>();
    this.deferredHidden = new WeakSet<Element>();
    this.hiddenContainers = new WeakSet<Element>();
    this.dirtyStyleResample = new WeakSet<Element>();
    this.lastResampleAt = new WeakMap<Element, number>();
    this.inCodeSet = new WeakSet<Element>();
    this.resolvedBgCache = new WeakMap<Element, RgbTuple>();
    this.originalSamples = new WeakMap<Element, OriginalColorSample>();
    this.walkEls = [];
    this.walkInCode = [];
    this.queue = [];
    this.queueInCode = [];
    this.queueHead = 0;
    this.deferredCandidates = [];
    this.queueOverflowed = false;
    this.pendingMutations.clear();
    this.cancelThrottledResamples();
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
    if (this.mutationDebounceTimer !== null) {
      this.win.clearTimeout(this.mutationDebounceTimer);
      this.mutationDebounceTimer = null;
    }
    // Preserve pending class/style resamples waiting out cooldown or queued in
    // deferredCandidates/pendingMutations/walkEls/queue (keeping `dirtyStyleResample`
    // intact also preserves ancestor-deduplicated descendants!) so the upcoming
    // in-place body rescan strips and freshly samples them instead of reusing
    // pre-mutation `originalSamples`.
    for (const el of this.throttledResamples.keys()) {
      if (el.isConnected) {
        this.dirtyStyleResample.add(el);
      }
    }
    this.cancelThrottledResamples();
    if (this.shadowRoots.size > 0) {
      this.pruneDisconnectedShadowRoots();
    }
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
    this.lastResampleAt = new WeakMap<Element, number>();
    this.resolvedBgCache = new WeakMap<Element, RgbTuple>();
    this.walkEls = [];
    this.walkInCode = [];
    this.queue = [];
    this.queueInCode = [];
    this.queueHead = 0;
    this.deferredCandidates = [];
    this.queueOverflowed = false;
    this.pendingMutations.clear();
    this.totalProcessed = 0;

    if (this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
      this.runBudgetedSlice(this.sliceBudgetMs);
      this.attachObserver();
    }
  }

  private beginScanAndObserve(): void {
    if (this.doc.body) {
      this.enqueueSubtree(this.doc.body, true);
      this.runBudgetedSlice(this.sliceBudgetMs);
      this.attachObserver();
    }
  }

  private stripPreservedMediaInRoot(root: Document | ShadowRoot): void {
    const mediaNodes = root.querySelectorAll(MEDIA_SKIP_TAG_NAMES.join(','));
    if (mediaNodes.length === 0) {
      return;
    }
    const attrSelector = `[${ATTR_BG}],[${ATTR_FG}],[${ATTR_BORDER}],[${ATTR_BORDER_EDGES}],[${ATTR_TINT}]`;
    const seen = new Set<Element>();
    const stripOne = (el: Element): void => {
      if (seen.has(el)) {
        return;
      }
      seen.add(el);
      const hadTag =
        el.hasAttribute(ATTR_BG) ||
        el.hasAttribute(ATTR_TINT) ||
        el.hasAttribute(ATTR_FG) ||
        el.hasAttribute(ATTR_BORDER) ||
        el.hasAttribute(ATTR_BORDER_EDGES);
      if (hadTag) {
        el.removeAttribute(ATTR_BG);
        el.removeAttribute(ATTR_FG);
        el.removeAttribute(ATTR_BORDER);
        el.removeAttribute(ATTR_BORDER_EDGES);
        el.removeAttribute(ATTR_TINT);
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
      const taggedDescendants = media.querySelectorAll(attrSelector);
      for (let j = 0; j < taggedDescendants.length; j++) {
        const desc = taggedDescendants[j];
        if (desc) stripOne(desc);
      }
    }
  }

  private stripHarmonizerAttributes(root: Document | ShadowRoot): void {
    const selector = `[${ATTR_BG}],[${ATTR_FG}],[${ATTR_BORDER}],[${ATTR_BORDER_EDGES}],[${ATTR_TINT}]`;
    const tagged = root.querySelectorAll(selector);
    for (let i = 0; i < tagged.length; i++) {
      const el = tagged[i];
      if (!el) continue;
      el.removeAttribute(ATTR_BG);
      el.removeAttribute(ATTR_FG);
      el.removeAttribute(ATTR_BORDER);
      el.removeAttribute(ATTR_BORDER_EDGES);
      el.removeAttribute(ATTR_TINT);
    }
  }

  private shouldSkipElementStatic(el: Element, preserveMedia: boolean): boolean {
    if (el.namespaceURI === SVG_NS) {
      return true;
    }
    const tag = el.tagName.toUpperCase();
    if (ALWAYS_SKIP_TAGS.has(tag)) {
      return true;
    }
    if (preserveMedia && MEDIA_SKIP_TAGS.has(tag)) {
      return true;
    }
    return false;
  }

  private isSyntaxCodeToken(tagUpper: string, insideCodeBlock: boolean): boolean {
    if (tagUpper === 'CODE' || tagUpper === 'PRE') {
      return false;
    }
    return insideCodeBlock;
  }

  private isAncestorInCode(el: Element): boolean {
    let cur = this.getParentOrShadowHost(el);
    let hops = 0;
    while (cur && hops < 12) {
      if (this.inCodeSet.has(cur)) {
        return true;
      }
      const tag = cur.tagName.toUpperCase();
      if (tag === 'PRE' || tag === 'CODE') {
        return true;
      }
      if (tag === 'BODY' || tag === 'HTML') {
        break;
      }
      cur = this.getParentOrShadowHost(cur);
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
    if (!this.active || !this.config) {
      return;
    }
    if (this.getPendingCount() >= MAX_QUEUE_SIZE) {
      this.queueOverflowed = true;
      return;
    }
    if (this.shouldSkipElementStatic(root, this.config.preserveMedia)) {
      return;
    }

    if (forceRevisit) {
      this.queuedGen.delete(root);
    }

    const parentInCode = this.isAncestorInCode(root);
    this.walkEls.push(root);
    this.walkInCode.push(parentInCode);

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
    if (!config) {
      return;
    }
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
      if (this.shouldSkipElementStatic(el, preserveMedia)) {
        continue;
      }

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
        this.ensureShadowRootThemed(shadow);
        const sChildren = shadow.children;
        for (let i = sChildren.length - 1; i >= 0; i--) {
          const child = sChildren[i];
          if (child) {
            this.walkEls.push(child);
            this.walkInCode.push(thisInCode);
          }
        }
      }

      const children = el.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) {
          this.walkEls.push(child);
          this.walkInCode.push(thisInCode);
        }
      }
    }
  }

  private ensureShadowRootThemed(shadow: ShadowRoot): void {
    if (!this.active || !this.currentShadowCss) {
      return;
    }

    if (!this.shadowRoots.has(shadow)) {
      this.shadowRoots.add(shadow);
    }

    let styleEl = this.shadowStyles.get(shadow);
    if (!styleEl || !styleEl.isConnected) {
      // Adopt an existing managed shadow `<style>` left behind by an orphaned
      // Chrome MV3 instance and prune any duplicates so reload never stacks nodes.
      const existingStyles = shadow.querySelectorAll<HTMLStyleElement>(
        `style[${SHADOW_STYLE_ATTR}="1"]`,
      );
      let adopted: HTMLStyleElement | null = null;
      for (let i = 0; i < existingStyles.length; i++) {
        const candidate = existingStyles[i]!;
        if (!adopted && candidate.isConnected) {
          adopted = candidate;
        } else {
          candidate.parentNode?.removeChild(candidate);
        }
      }

      if (adopted) {
        styleEl = adopted;
        styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');
        if (styleEl.textContent !== this.currentShadowCss) {
          styleEl.textContent = this.currentShadowCss;
        }
      } else {
        styleEl = this.doc.createElement('style');
        styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');
        styleEl.setAttribute(SHADOW_STYLE_ATTR, '1');
        const nonce = detectPageNonce(this.doc);
        if (nonce) {
          styleEl.setAttribute('nonce', nonce);
          try {
            (styleEl as HTMLStyleElement & { nonce?: string }).nonce = nonce;
          } catch {
            // Ignore read-only nonce IDL property in restricted environments.
          }
        }
        styleEl.textContent = this.currentShadowCss;
        shadow.appendChild(styleEl);
      }
      this.shadowStyles.set(shadow, styleEl);
    } else if (styleEl.textContent !== this.currentShadowCss) {
      styleEl.textContent = this.currentShadowCss;
    }

    const ObserverCtor = this.getMutationObserverCtor();
    if (!this.shadowObservers.has(shadow) && ObserverCtor) {
      const obs = new ObserverCtor((records) => {
        this.handleMutationRecords(records);
      });
      obs.observe(shadow, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: VISIBILITY_ATTRIBUTES,
      });
      this.shadowObservers.set(shadow, obs);
    }
  }

  private pruneDisconnectedShadowRoots(): void {
    for (const shadow of this.shadowRoots) {
      if (!shadow.host || !shadow.host.isConnected) {
        const obs = this.shadowObservers.get(shadow);
        if (obs) {
          obs.disconnect();
          this.shadowObservers.delete(shadow);
        }
        const styleEl = this.shadowStyles.get(shadow);
        if (styleEl) {
          styleEl.parentNode?.removeChild(styleEl);
          this.shadowStyles.delete(shadow);
        }
        this.shadowRoots.delete(shadow);
      }
    }
  }

  private refreshShadowStyles(): void {
    if (this.shadowRoots.size === 0) {
      return;
    }
    this.pruneDisconnectedShadowRoots();
    for (const shadow of this.shadowRoots) {
      const styleEl = this.shadowStyles.get(shadow);
      if (styleEl && styleEl.isConnected) {
        if (styleEl.textContent !== this.currentShadowCss) {
          styleEl.textContent = this.currentShadowCss;
        }
      } else {
        this.shadowStyles.delete(shadow);
      }
    }
  }

  private teardownShadowRoots(): void {
    for (const obs of this.shadowObservers.values()) {
      obs.disconnect();
    }
    this.shadowObservers.clear();

    for (const shadow of this.shadowRoots) {
      const styleEl = this.shadowStyles.get(shadow);
      if (styleEl) {
        styleEl.parentNode?.removeChild(styleEl);
      }
      try {
        const strays = shadow.querySelectorAll(
          `style[${SHADOW_STYLE_ATTR}="1"]`,
        );
        for (let i = 0; i < strays.length; i++) {
          const stray = strays[i];
          stray?.parentNode?.removeChild(stray);
        }
        this.stripHarmonizerAttributes(shadow);
      } catch {
        // Ignore detached shadow roots.
      }
    }
    this.shadowStyles = new WeakMap<ShadowRoot, HTMLStyleElement>();
    this.shadowRoots.clear();
  }

  private getParentOrShadowHost(el: Element): Element | null {
    if (el.parentElement) {
      return el.parentElement;
    }
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    if (root && 'host' in root) {
      const host = (root as ShadowRoot).host;
      return host && host !== el ? host : null;
    }
    return null;
  }

  private resolveEffectiveParentBg(
    el: Element,
    palette: FlavorPalette,
  ): RgbTuple {
    let cur = this.getParentOrShadowHost(el);
    let depth = 0;

    while (cur && depth < 8) {
      const cached = this.resolvedBgCache.get(cur);
      if (cached) {
        return cached;
      }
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
      cur = this.getParentOrShadowHost(cur);
      depth++;
    }

    return palette.colors.base.rgb;
  }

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
    if (!this.scheduledHandle) {
      return;
    }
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
    if (!this.active || !this.config || !this.palette) {
      return;
    }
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
        this.pumpWalkStack(
          chunkSize - readyCount,
          startMs,
          effectiveBudget,
        );
      }

      if (this.deferredCandidates.length === 0 && this.getQueueLength() === 0) {
        break;
      }

      processed += this.processChunk(chunkSize, startMs, effectiveBudget);
    }

    if (this.getPendingCount() === 0 && this.queueOverflowed && this.active && this.doc.body) {
      // Queue saturated earlier under heavy DOM load; run one bounded catch-up
      // walk from `<body>` skipping already-processed nodes (`processedGen === gen`).
      this.queueOverflowed = false;
      this.enqueueSubtree(this.doc.body, true);
    }

    if (this.getPendingCount() > 0 && this.active) {
      this.scheduleNextSlice();
    }
  }

  private maybeCompactQueue(): void {
    if (this.queueHead === 0) {
      return;
    }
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
   * Recursively clear stale generation & cached surface RGB entries across all
   * descendants of a newly revealed container (bounded by `MAX_QUEUE_SIZE`) so
   * depth-2+ descendants (e.g. `#modal > .body > p`) re-evaluate against the
   * container's true surface instead of stale `base` cached while hidden.
   */
  private invalidateDescendantsForRevisit(container: Element): void {
    const stack: Element[] = [];
    const shadow = container.shadowRoot;
    if (shadow) {
      const sChildren = shadow.children;
      for (let i = sChildren.length - 1; i >= 0; i--) {
        const child = sChildren[i];
        if (child) stack.push(child);
      }
    }
    const direct = container.children;
    for (let i = direct.length - 1; i >= 0; i--) {
      const child = direct[i];
      if (child) stack.push(child);
    }

    let cleared = 0;
    while (stack.length > 0 && cleared < MAX_QUEUE_SIZE) {
      const node = stack.pop()!;
      cleared++;
      this.processedGen.delete(node);
      this.queuedGen.delete(node);
      this.resolvedBgCache.delete(node);
      if (
        !node.hasAttribute(ATTR_BG) &&
        !node.hasAttribute(ATTR_TINT) &&
        !node.hasAttribute(ATTR_FG) &&
        !node.hasAttribute(ATTR_BORDER) &&
        !node.hasAttribute(ATTR_BORDER_EDGES)
      ) {
        this.originalSamples.delete(node);
      }

      const nodeShadow = node.shadowRoot;
      if (nodeShadow) {
        const sc = nodeShadow.children;
        for (let i = sc.length - 1; i >= 0; i--) {
          const child = sc[i];
          if (child) stack.push(child);
        }
      }
      const children = node.children;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) stack.push(child);
      }
    }
  }

  private registerDeferredHidden(el: Element): void {
    this.deferredHidden.add(el);
    let ancestor = this.getParentOrShadowHost(el);
    let depth = 0;
    while (ancestor && depth < HIDDEN_ANCESTOR_DEPTH) {
      const tag = ancestor.tagName.toUpperCase();
      if (tag === 'HTML') break;
      this.hiddenContainers.add(ancestor);
      ancestor = this.getParentOrShadowHost(ancestor);
      depth++;
    }
  }

  /**
   * Batched read-then-write chunk: reads `getComputedStyle` for all elements in the
   * chunk BEFORE mutating any DOM attributes to prevent style/layout thrashing.
   */
  private processChunk(
    chunkLimit: number,
    startMs?: number,
    budgetMs?: number,
  ): number {
    const config = this.config;
    const palette = this.palette;
    if (!config || !palette) {
      return 0;
    }

    const preserveMedia = config.preserveMedia;
    const contrastBoost = config.adaptiveContrastBoost;
    const gen = this.scanGeneration;
    const candidates: ChunkCandidate[] = [];
    const writes: PendingWrite[] = [];
    let hasAnyUnstrippedResample = false;
    let resampleTaggedCount = 0;
    const resampleBudgetCap =
      startMs !== undefined && budgetMs !== undefined
        ? budgetMs - (performance.now() - startMs) < 1.5
          ? 1
          : MAX_RESAMPLE_PER_BUDGETED_CHUNK
        : chunkLimit;
    let dequeued = 0;
    let processedInChunk = 0;

    // --- PHASE 1: DEQUEUE CANDIDATES (zero getComputedStyle / zero DOM writes) ---
    // Drain budget-deferred Phase-3 candidates first (preserving exact DFS order
    // without re-walking children or double-counting `totalProcessed`).
    while (dequeued < chunkLimit && this.deferredCandidates.length > 0) {
      const deferred = this.deferredCandidates.pop()!;
      if (!deferred.el.isConnected) {
        if (deferred.strippedInPhase2 && deferred.alreadyTagged) {
          this.nodesStyled = Math.max(0, this.nodesStyled - 1);
        }
        this.dirtyStyleResample.delete(deferred.el);
        this.processedGen.set(deferred.el, gen);
        processedInChunk++;
        this.totalProcessed++;
        dequeued++;
        continue;
      }

      const dirty = this.dirtyStyleResample.has(deferred.el);
      if (!deferred.needsResample && !dirty && this.processedGen.get(deferred.el) === gen) {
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

      if (!el.isConnected || this.shouldSkipElementStatic(el, preserveMedia)) {
        if (needsResample) {
          this.dirtyStyleResample.delete(el);
        }
        this.processedGen.set(el, gen);
        processedInChunk++;
        this.totalProcessed++;
        continue;
      }

      const tag = el.tagName.toUpperCase();
      if (tag === 'HTML' || tag === 'BODY') {
        if (needsResample) {
          this.dirtyStyleResample.delete(el);
        }
        this.processedGen.set(el, gen);
        this.resolvedBgCache.set(el, palette.colors.base.rgb);
        processedInChunk++;
        this.totalProcessed++;
        continue;
      }

      const alreadyTagged =
        el.hasAttribute(ATTR_BG) ||
        el.hasAttribute(ATTR_TINT) ||
        el.hasAttribute(ATTR_FG) ||
        el.hasAttribute(ATTR_BORDER) ||
        el.hasAttribute(ATTR_BORDER_EDGES);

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

    // --- PHASE 2: BATCHED PRE-READ STRIP (single write batch before ANY getComputedStyle) ---
    if (hasAnyUnstrippedResample) {
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i]!;
        if (c.needsResample && c.alreadyTagged && !c.strippedInPhase2) {
          c.el.removeAttribute(ATTR_BG);
          c.el.removeAttribute(ATTR_TINT);
          c.el.removeAttribute(ATTR_FG);
          c.el.removeAttribute(ATTR_BORDER);
          c.el.removeAttribute(ATTR_BORDER_EDGES);
          c.strippedInPhase2 = true;
        }
      }
    }

    // --- PHASE 3: PURE READ PHASE (zero DOM mutations; strict budget + zero stripped-across-frames flash) ---
    const budgetDeferred: ChunkCandidate[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      if (
        !c.strippedInPhase2 &&
        startMs !== undefined &&
        budgetMs !== undefined &&
        i > 0 &&
        performance.now() - startMs >= budgetMs
      ) {
        // Park unstripped candidates in the LIFO retry buffer; any candidate
        // already stripped in Phase 2 (bounded <= 4 per budgeted chunk) MUST
        // finish Phase 3 + Phase 4 in this turn so no element paints unstyled.
        budgetDeferred.push(c);
        continue;
      }

      processedInChunk++;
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

        // Do NOT mark hidden elements as processed — defer them so CSS-toggled
        // dropdowns, modals, and tabs harmonize the instant they become visible!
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

        const bg = parseCssColor(style.backgroundColor);
        const fg = parseCssColor(style.color);
        const detectedBorder = detectVisibleBorders(style);
        const hasVisibleBorder = detectedBorder !== null;
        const surfaceRole = resolveSurfaceRole(el, style, hasVisibleBorder);
        const bgMedia = hasPreservedBackgroundImage(style.backgroundImage || '');
        const fontSize = parseFloat(style.fontSize || '16');
        const fontWeight = parseInt(style.fontWeight || '400', 10);
        const isLargeText =
          fontSize >= 24 ||
          (fontSize >= 18.66 && Number.isFinite(fontWeight) && fontWeight >= 700);

        sample = {
          bg,
          fg,
          detectedBorder,
          surfaceRole,
          hasBgImageUrl: bgMedia.hasUrl,
          hasBgGradient: bgMedia.hasGradient,
          isLargeText,
        };
        this.originalSamples.set(el, sample);
      }

      this.processedGen.set(el, gen);

      const effectiveParentBgRgb = this.resolveEffectiveParentBg(el, palette);
      const result = classifyElementColors({
        bg: sample.bg,
        fg: sample.fg,
        border: sample.detectedBorder?.color ?? null,
        hasVisibleBorder: sample.detectedBorder !== null,
        effectiveParentBgRgb,
        palette,
        contrastBoost,
        surfaceRole: sample.surfaceRole,
        isSyntaxToken: this.isSyntaxCodeToken(tag, insideCodeBlock),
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

      // Whenever a visible class/style mutation changes this element's resolved
      // surface color (e.g. card/tab switching to a bright/dark brand fill) OR a
      // previously hidden container becomes visible, clear cached processing and
      // surface state recursively across depth-2+ descendants and open Shadow DOM
      // children so nested text contrast re-evaluates cleanly against the new surface.
      if (surfaceChanged || wasHidden) {
        this.invalidateDescendantsForRevisit(el);
        const childInCode = insideCodeBlock || tag === 'PRE' || tag === 'CODE';
        const shadow = el.shadowRoot;
        if (shadow) {
          const sChildren = shadow.children;
          for (let c = sChildren.length - 1; c >= 0; c--) {
            const child = sChildren[c];
            if (child) {
              this.walkEls.push(child);
              this.walkInCode.push(childInCode);
            }
          }
        }
        const children = el.children;
        for (let c = children.length - 1; c >= 0; c--) {
          const child = children[c];
          if (child) {
            this.walkEls.push(child);
            this.walkInCode.push(childInCode);
          }
        }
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

    if (budgetDeferred.length > 0) {
      for (let r = budgetDeferred.length - 1; r >= 0; r--) {
        this.deferredCandidates.push(budgetDeferred[r]!);
      }
    }

    this.maybeCompactQueue();

    // --- WRITE PHASE (batched in-place attribute updates) ---
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i]!;
      const alreadyTagged = w.hadTagBefore;

      this.syncAttr(w.el, ATTR_BG, w.bgTier);
      this.syncAttr(w.el, ATTR_TINT, w.tintHue);
      this.syncAttr(w.el, ATTR_FG, w.fgTier);
      this.syncAttr(w.el, ATTR_BORDER, w.borderTier);
      this.syncAttr(w.el, ATTR_BORDER_EDGES, w.borderEdges);

      const nowTagged =
        w.bgTier !== null ||
        w.tintHue !== null ||
        w.fgTier !== null ||
        w.borderTier !== null;

      if (nowTagged && !alreadyTagged) {
        this.nodesStyled++;
      } else if (!nowTagged && alreadyTagged) {
        this.nodesStyled = Math.max(0, this.nodesStyled - 1);
      }
    }

    return processedInChunk;
  }

  private syncAttr(el: Element, attr: string, value: string | null): void {
    if (value) {
      if (el.getAttribute(attr) !== value) {
        el.setAttribute(attr, value);
      }
    } else if (el.hasAttribute(attr)) {
      el.removeAttribute(attr);
    }
  }

  private queuePendingMutation(el: Element): void {
    if (this.pendingMutations.has(el)) {
      return;
    }
    if (this.pendingMutations.size >= MAX_QUEUE_SIZE) {
      this.queueOverflowed = true;
      return;
    }
    let ancestor = this.getParentOrShadowHost(el);
    let depth = 0;
    while (ancestor && depth < MUTATION_ANCESTOR_DEDUP_DEPTH) {
      if (this.pendingMutations.has(ancestor)) {
        return;
      }
      ancestor = this.getParentOrShadowHost(ancestor);
      depth++;
    }
    this.pendingMutations.add(el);
  }

  private handleMutationRecords(records: MutationRecord[]): void {
    if (!this.active) {
      return;
    }
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return;
    }

    let sawRemovals = false;
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]!;
      if (rec.type === 'attributes') {
        const target = rec.target as Element;
        if (target.nodeType === 1) {
          if (this.deferredHidden.has(target)) {
            this.queuePendingMutation(target);
            continue;
          }
          if (this.hiddenContainers.has(target)) {
            this.queuePendingMutation(target);
          }
          if (
            (rec.attributeName === 'class' || rec.attributeName === 'style') &&
            !this.dirtyStyleResample.has(target) &&
            (this.processedGen.get(target) === this.scanGeneration ||
              this.originalSamples.has(target))
          ) {
            const tag = target.tagName.toUpperCase();
            if (tag !== 'HTML' && tag !== 'BODY') {
              const now = performance.now();
              const prevAt = this.lastResampleAt.get(target);
              if (prevAt === undefined || now - prevAt >= RESAMPLE_COOLDOWN_MS) {
                this.throttledResamples.delete(target);
                this.lastResampleAt.set(target, now);
                this.dirtyStyleResample.add(target);
                this.processedGen.delete(target);
                this.queuedGen.delete(target);
                this.queuePendingMutation(target);
              } else if (!this.throttledResamples.has(target)) {
                if (this.throttledResamples.size >= MAX_QUEUE_SIZE) {
                  this.queueOverflowed = true;
                } else {
                  const readyAt = prevAt + RESAMPLE_COOLDOWN_MS;
                  this.throttledResamples.set(target, readyAt);
                  this.scheduleThrottledResampleFlush(now, readyAt);
                }
              }
            }
          }
        }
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

    if (sawRemovals && this.shadowRoots.size > 0) {
      this.pruneDisconnectedShadowRoots();
    }

    if (this.pendingMutations.size === 0) {
      return;
    }

    if (this.mutationDebounceTimer === null) {
      this.mutationDebounceTimer = this.win.setTimeout(() => {
        this.mutationDebounceTimer = null;
        if (!this.active) {
          this.pendingMutations.clear();
          return;
        }
        if (!this.isRuntimeAlive()) {
          this.detachAsOrphan();
          return;
        }
        if (this.shadowRoots.size > 0) {
          this.pruneDisconnectedShadowRoots();
        }
        const batch = Array.from(this.pendingMutations);
        this.pendingMutations.clear();
        for (let i = 0; i < batch.length; i++) {
          const el = batch[i];
          if (el && el.isConnected) {
            if (this.dirtyStyleResample.has(el)) {
              this.processedGen.delete(el);
              this.queuedGen.delete(el);
            }
            this.enqueueSubtree(el, false, true);
          }
        }
      }, MUTATION_DEBOUNCE_MS);
    }
  }

  private getMutationObserverCtor(): typeof MutationObserver | undefined {
    if (typeof this.win.MutationObserver === 'function') {
      return this.win.MutationObserver;
    }
    return typeof MutationObserver !== 'undefined' ? MutationObserver : undefined;
  }

  private attachObserver(): void {
    const ObserverCtor = this.getMutationObserverCtor();
    if (!ObserverCtor) {
      return;
    }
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

  private scheduleThrottledResampleFlush(now: number, readyAt: number): void {
    if (this.resampleThrottleTimer !== null && readyAt >= this.resampleThrottleDueAt) {
      return;
    }
    if (this.resampleThrottleTimer !== null) {
      this.win.clearTimeout(this.resampleThrottleTimer);
      this.resampleThrottleTimer = null;
    }
    this.resampleThrottleDueAt = readyAt;
    const delayMs = Math.max(1, Math.ceil(readyAt - now));
    this.resampleThrottleTimer = this.win.setTimeout(() => {
      this.resampleThrottleTimer = null;
      this.resampleThrottleDueAt = Number.POSITIVE_INFINITY;
      this.flushThrottledResamples();
    }, delayMs);
  }

  private flushThrottledResamples(): void {
    if (!this.active) {
      this.throttledResamples.clear();
      return;
    }
    if (!this.isRuntimeAlive()) {
      this.detachAsOrphan();
      return;
    }
    if (this.throttledResamples.size === 0) {
      return;
    }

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
        this.dirtyStyleResample.add(el);
        this.processedGen.delete(el);
        this.queuedGen.delete(el);
        readyEls.push(el);
        readySet.add(el);
      } else if (readyAt < nextDueAt) {
        nextDueAt = readyAt;
      }
    }

    for (let i = 0; i < readyEls.length; i++) {
      const el = readyEls[i]!;
      let ancestor = this.getParentOrShadowHost(el);
      let depth = 0;
      let coveredByAncestor = false;
      while (ancestor && depth < MUTATION_ANCESTOR_DEDUP_DEPTH) {
        if (readySet.has(ancestor)) {
          coveredByAncestor = true;
          break;
        }
        ancestor = this.getParentOrShadowHost(ancestor);
        depth++;
      }
      if (!coveredByAncestor) {
        this.enqueueSubtree(el, false, true);
      }
    }

    if (this.throttledResamples.size > 0 && Number.isFinite(nextDueAt)) {
      this.scheduleThrottledResampleFlush(now, nextDueAt);
    }
  }

  private cancelThrottledResamples(): void {
    if (this.resampleThrottleTimer !== null) {
      this.win.clearTimeout(this.resampleThrottleTimer);
      this.resampleThrottleTimer = null;
    }
    this.resampleThrottleDueAt = Number.POSITIVE_INFINITY;
    this.throttledResamples.clear();
  }

  private disconnectObserver(): void {
    if (this.mutationDebounceTimer !== null) {
      this.win.clearTimeout(this.mutationDebounceTimer);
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
}
