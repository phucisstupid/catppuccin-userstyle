/**
 * Origin-Isolated Warm Theme Cache Client (`GET_WARM_CACHE` / `SET_WARM_CACHE`).
 *
 * Security & Privacy Invariant:
 * - ZERO bytes written to or read from host `window.localStorage` or `window.sessionStorage`!
 * - Content scripts NEVER access `chrome.storage.session` directly (`TRUSTED_CONTEXTS` only).
 *   In production MV3, warm cache reads & writes route through validated background messages
 *   (`GET_WARM_CACHE` / `SET_WARM_CACHE`) where `background.js` derives `origin` exclusively
 *   from `sender.url` / `sender.tab.url` and serializes the 12-entry LRU index — making
 *   cross-origin reads, cross-origin CSS poisoning, and cross-tab index races impossible.
 * - Falls back cleanly to a no-op outside extension contexts unless an explicit
 *   test `WarmCacheTransport` (e.g. `createMemoryWarmCacheTransport()` from
 *   `./testing`) is supplied.
 *
 * Dynamic URL Bucketing:
 * - Derives path buckets directly from the compiled path-scoped rules in
 *   `UPSTREAM_MATCHER_ENTRIES` (e.g. `crowdin.com/translate/.*`, `go.dev/tour`,
 *   `rentry.co/.+/(raw|exists)`, `status.cafe/(?!users).*`) plus internal multi-section
 *   paths (`/embed/`, `/live_chat`, `/shorts/`, `/maps/`, Workspace), so section-specific
 *   styles never collide in warm cache.
 */

import {
  decodeCompactMatchRule,
  UPSTREAM_MATCHER_ENTRIES,
} from '../adapters/generated/upstream-matcher';
import {
  getExtensionVersion,
  isExtensionContext,
} from '../shared/browser-api';
import {
  requestClearWarmCache,
  requestStoreWarmCache,
  requestWarmCache,
} from '../shared/messaging-content';
import { getFlavorPalette, isAccentId, isFlavorId } from '../shared/palette';
import { normalizeHostname } from '../shared/storage-light';
import type {
  AccentId,
  ActiveEngine,
  EffectiveSiteConfig,
  FlavorId,
  WarmCachePayload,
} from '../shared/types';
import {
  computeAdaptiveCacheFlags,
  exceedsUtf8ByteLimit,
  hashCustomCss,
  WARM_CACHE_MAX_CSS_BYTES,
  WARM_CACHE_TTL_MS,
  WARM_CACHE_VERSION,
} from '../shared/warm-cache-utils';
import {
  createRuntimeLivenessGuard,
  type RuntimeLivenessCheck,
} from './runtime-liveness';

export { computeAdaptiveCacheFlags, hashCustomCss };

export type FastThemeCacheEntry = WarmCachePayload;

export interface WarmCacheTransport {
  read(params: {
    readonly url: string;
    readonly urlBucket: string;
    readonly expectedExtVersion?: string;
  }): Promise<FastThemeCacheEntry | null>;
  write(params: {
    readonly url: string;
    readonly urlBucket: string;
    readonly entry: FastThemeCacheEntry;
  }): Promise<boolean>;
  clear?(urlBucket?: string): Promise<void>;
}

export type WarmCacheTarget = WarmCacheTransport | null | undefined;

export interface FastCacheSignatureFields {
  readonly enabled: boolean;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust: boolean;
  readonly engine: ActiveEngine;
  readonly styleIds: readonly string[];
  readonly urlBucket: string;
  readonly customCssHash: string;
  readonly extVersion?: string;
  readonly adaptiveFlags?: number;
}

export interface ReadFastCacheOptions {
  readonly hostname?: string;
  readonly urlBucket?: string;
  readonly now?: number;
  readonly expectedExtVersion?: string;
  readonly transport?: WarmCacheTransport | null;
}

// ---------------------------------------------------------------------------
// Dynamic Path-Bucket Rules (Host-Indexed, Per-Host Lazy RegExp Compilation)
// ---------------------------------------------------------------------------

interface PathBucketRuleEntry {
  readonly id: number;
  readonly type: 'url-prefix' | 'url' | 'regexp';
  readonly value: string;
  /** Compiled lazily ONLY when a matching hostname queries `computeUrlBucket`. */
  regex?: RegExp | null;
}

interface PathBucketIndex {
  readonly byHost: Map<string, PathBucketRuleEntry[]>;
  readonly wildcard: PathBucketRuleEntry[];
}

let pathBucketIndex: PathBucketIndex | null = null;

function extractHostHintsFromRule(
  type: 'url-prefix' | 'url' | 'regexp',
  value: string,
): readonly string[] {
  if (type === 'url-prefix' || type === 'url') {
    try {
      return [new URL(value).hostname.toLowerCase()];
    } catch {
      return [];
    }
  }

  const withoutScheme = value
    .replace(/^\^?\(?https?\??:(?:\\\/|\/){2}\)?/, '')
    .replace(/^\^\.\*/, '');
  const slashIdx = withoutScheme.search(/(?:\\\/|\/)/);
  const hostSegment =
    slashIdx === -1 ? withoutScheme : withoutScheme.slice(0, slashIdx);

  // Handle simple TLD/label alternations like `rentry\.(co|org)`
  const altMatch = hostSegment.match(
    /(?:^|[^a-z0-9|.-])([a-z0-9-]+(?:\\?\.[a-z0-9-]+)*)\\?\.\(([a-z0-9-]+(?:\|[a-z0-9-]+)+)\)(?=$|[^a-z0-9|.-])/i,
  );
  if (altMatch && altMatch[1] && altMatch[2]) {
    const prefix = altMatch[1].replace(/\\\./g, '.').toLowerCase();
    const suffixes = altMatch[2].toLowerCase().split('|');
    return suffixes.map((s) => `${prefix}.${s}`);
  }

  // Extract the last unambiguous domain literal before the path segment.
  const hostPattern =
    /(?:^|[^a-z0-9|-])([a-z0-9-]+(?:\\?\.[a-z0-9-]+)+)(?=$|[^a-z0-9|.-])/gi;
  let lastHost: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = hostPattern.exec(hostSegment)) !== null) {
    if (match[1]) {
      lastHost = match[1].replace(/\\\./g, '.').toLowerCase();
    }
  }
  return lastHost ? [lastHost] : [];
}

function hasPathComponentInRule(
  type: 'url-prefix' | 'url' | 'regexp',
  value: string,
): boolean {
  if (type === 'url-prefix' || type === 'url') {
    try {
      const parsed = new URL(value);
      return parsed.pathname.length > 1;
    } catch {
      return false;
    }
  }
  // Regexp rule: check if pattern constrains path beyond the host (e.g. `/translate/`, `/(?!users)`)
  const afterScheme = value.replace(/^\^?\(?https?\??:(?:\\\/|\/){2}\)?/, '');
  const slashIdx = afterScheme.search(/(?:\\\/|\/)/);
  if (slashIdx === -1) return false;
  const tail = afterScheme.slice(slashIdx);
  // Ignore wildcard catch-all tails like `/.*$` or `(/.*)?$`
  return (
    !/^\\?\/(?:\.\*|\(\.\*\))?\$?$/.test(tail) &&
    !/^\(\/?\.\*\)\?\$?$/.test(tail)
  );
}

function getPathBucketIndex(): PathBucketIndex {
  if (pathBucketIndex !== null) {
    return pathBucketIndex;
  }

  const byHost = new Map<string, PathBucketRuleEntry[]>();
  const wildcard: PathBucketRuleEntry[] = [];
  let ruleId = 0;

  for (let i = 0; i < UPSTREAM_MATCHER_ENTRIES.length; i++) {
    const entry = UPSTREAM_MATCHER_ENTRIES[i]!;
    const rules = entry[1];
    for (let j = 0; j < rules.length; j++) {
      const decoded = decodeCompactMatchRule(rules[j]!);
      if (decoded.type === 'domain') {
        continue;
      }
      if (!hasPathComponentInRule(decoded.type, decoded.value)) {
        continue;
      }
      const ruleEntry: PathBucketRuleEntry = {
        id: ruleId++,
        type: decoded.type,
        value: decoded.value,
      };
      const hostHints = extractHostHintsFromRule(decoded.type, decoded.value);
      if (hostHints.length === 0) {
        wildcard.push(ruleEntry);
      } else {
        for (let k = 0; k < hostHints.length; k++) {
          const hint = hostHints[k]!;
          let bucket = byHost.get(hint);
          if (!bucket) {
            bucket = [];
            byHost.set(hint, bucket);
          }
          bucket.push(ruleEntry);
        }
      }
    }
  }

  pathBucketIndex = { byHost, wildcard };
  return pathBucketIndex;
}

function matchesPathBucketRule(rule: PathBucketRuleEntry, url: string): boolean {
  if (rule.type === 'url-prefix') {
    return url.startsWith(rule.value);
  }
  if (rule.type === 'url') {
    return url === rule.value;
  }
  if (rule.regex === undefined) {
    try {
      rule.regex = new RegExp(`^(?:${rule.value})$`);
    } catch {
      rule.regex = null;
    }
  }
  return rule.regex !== null && rule.regex.test(url);
}

/**
 * Compute a deterministic URL path bucket combining:
 * 1. Dynamic path-scoped matcher rules indexed by hostname from `UPSTREAM_MATCHER_ENTRIES`
 *    (O(1) host lookup, compiling regexps lazily ONLY for the current hostname).
 * 2. Sub-section splits for multi-section bundles (`/embed/`, `/live_chat`,
 *    `/shorts/`, `/maps/`, Google Workspace paths, GitHub frame views).
 */
export function computeUrlBucket(url: string): string {
  if (!url) {
    return 'default';
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'default';
  }

  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const parts: string[] = [];

  // 1. Host-indexed path-scoped matcher rules (exact host + parent suffixes)
  const index = getPathBucketIndex();
  const matchedIds: number[] = [];
  let hostCursor = hostname;
  while (hostCursor) {
    const candidates = index.byHost.get(hostCursor);
    if (candidates) {
      for (let i = 0; i < candidates.length; i++) {
        const rule = candidates[i]!;
        if (
          matchesPathBucketRule(rule, url) &&
          !matchedIds.includes(rule.id)
        ) {
          matchedIds.push(rule.id);
        }
      }
    }
    const dot = hostCursor.indexOf('.');
    if (dot === -1) break;
    hostCursor = hostCursor.slice(dot + 1);
  }
  for (let i = 0; i < index.wildcard.length; i++) {
    const rule = index.wildcard[i]!;
    if (matchesPathBucketRule(rule, url) && !matchedIds.includes(rule.id)) {
      matchedIds.push(rule.id);
    }
  }
  if (matchedIds.length > 0) {
    if (matchedIds.length > 1) {
      matchedIds.sort((a, b) => a - b);
    }
    parts.push(`r:${matchedIds.join(',')}`);
  }

  // 2. Internal multi-section sub-paths on domain-wide styles (YouTube, Google, GitHub)
  if (pathname === '/embed' || pathname.startsWith('/embed/')) {
    parts.push('embed');
  } else if (pathname === '/live_chat' || pathname.startsWith('/live_chat')) {
    parts.push('live_chat');
  } else if (pathname === '/shorts' || pathname.startsWith('/shorts/')) {
    parts.push('shorts');
  } else if (pathname === '/maps' || pathname.startsWith('/maps/')) {
    parts.push('maps');
  } else if (
    pathname.startsWith('/spreadsheets/') ||
    pathname.startsWith('/document/') ||
    pathname.startsWith('/presentation/')
  ) {
    parts.push('workspace');
  } else if (
    pathname.startsWith('/markdown/') ||
    pathname.startsWith('/view/')
  ) {
    parts.push('frame_view');
  }

  return parts.length > 0 ? parts.join('+') : 'default';
}

/**
 * Compute a compact equality signature to verify whether a warm cached entry
 * matches the authoritative resolved settings.
 */
export function buildFastCacheSignature(
  fields: FastCacheSignatureFields,
): string {
  const base =
    `${fields.enabled ? 1 : 0}|${fields.flavor}|${fields.accent}|` +
    `${fields.oledCrust ? 1 : 0}|${fields.engine}|${fields.styleIds.join(',')}|` +
    `${fields.urlBucket}|${fields.customCssHash}`;
  const extVer =
    fields.extVersion && fields.extVersion !== '0' ? fields.extVersion : '';
  const flags = fields.adaptiveFlags ?? 0;
  if (!extVer && flags === 0) {
    return base;
  }
  return `${base}|${extVer}|${flags}`;
}

// ---------------------------------------------------------------------------
// Entry Validation & Extension-Private Transport (`GET_WARM_CACHE` / `SET_WARM_CACHE`)
// ---------------------------------------------------------------------------

function isActiveEngine(value: unknown): value is ActiveEngine {
  return value === 'curated' || value === 'adaptive' || value === 'off';
}

export function validateWarmCacheEntry(
  raw: unknown,
  expectedHost: string,
  expectedBucket: string,
  now: number,
  expectedExtVersion?: string,
): FastThemeCacheEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  if (
    obj.v !== WARM_CACHE_VERSION ||
    typeof obj.enabled !== 'boolean' ||
    !isFlavorId(obj.flavor) ||
    !isAccentId(obj.accent) ||
    typeof obj.oledCrust !== 'boolean' ||
    typeof obj.isDark !== 'boolean' ||
    typeof obj.baseBg !== 'string' ||
    !isActiveEngine(obj.engine) ||
    !Array.isArray(obj.styleIds) ||
    typeof obj.urlBucket !== 'string' ||
    typeof obj.customCssHash !== 'string' ||
    typeof obj.css !== 'string' ||
    typeof obj.savedAt !== 'number'
  ) {
    return null;
  }

  if (!Number.isFinite(obj.savedAt) || now - obj.savedAt > WARM_CACHE_TTL_MS) {
    return null;
  }

  const extVersion =
    typeof obj.extVersion === 'string' && obj.extVersion.length > 0
      ? obj.extVersion
      : undefined;
  if (
    expectedExtVersion !== undefined &&
    (extVersion ?? '0') !== expectedExtVersion
  ) {
    return null;
  }

  const adaptiveFlags =
    typeof obj.adaptiveFlags === 'number' && Number.isFinite(obj.adaptiveFlags)
      ? obj.adaptiveFlags
      : 0;

  if (
    typeof obj.hostname === 'string' &&
    expectedHost &&
    obj.hostname !== expectedHost
  ) {
    return null;
  }

  if (exceedsUtf8ByteLimit(obj.css, WARM_CACHE_MAX_CSS_BYTES)) {
    return null;
  }

  if (obj.enabled && obj.urlBucket !== expectedBucket) {
    return null;
  }

  const styleIds: string[] = [];
  for (let i = 0; i < obj.styleIds.length; i++) {
    const id = obj.styleIds[i];
    if (typeof id === 'string') {
      styleIds.push(id);
    }
  }

  return {
    v: 2,
    ...(extVersion !== undefined ? { extVersion } : {}),
    hostname: typeof obj.hostname === 'string' ? obj.hostname : expectedHost,
    enabled: obj.enabled,
    flavor: obj.flavor,
    accent: obj.accent,
    oledCrust: obj.oledCrust,
    isDark: obj.isDark,
    baseBg: obj.baseBg,
    engine: obj.engine,
    styleIds,
    urlBucket: obj.urlBucket,
    customCssHash: obj.customCssHash,
    ...(adaptiveFlags !== 0 ? { adaptiveFlags } : {}),
    css: obj.css,
    savedAt: obj.savedAt,
  };
}

function exceedsMaxCacheBytes(css: string): boolean {
  return exceedsUtf8ByteLimit(css, WARM_CACHE_MAX_CSS_BYTES);
}

/**
 * Default production warm-cache transport: routes strictly over validated background
 * messages (`GET_WARM_CACHE` / `SET_WARM_CACHE` / `CLEAR_WARM_CACHE`) bound to
 * `sender.url` / `sender.tab.url`.
 */
export function createRuntimeWarmCacheTransport(): WarmCacheTransport {
  return {
    async read({ urlBucket, expectedExtVersion }) {
      const res = await requestWarmCache({ urlBucket, expectedExtVersion });
      return res.ok ? res.entry : null;
    },
    async write({ urlBucket, entry }) {
      const res = await requestStoreWarmCache({ urlBucket, entry });
      return res.ok && res.stored;
    },
    async clear(urlBucket?: string) {
      await requestClearWarmCache(urlBucket);
    },
  };
}

const runtimeWarmCacheTransport: WarmCacheTransport =
  createRuntimeWarmCacheTransport();

function resolveTransport(target?: WarmCacheTarget): WarmCacheTransport | null {
  if (target === null) {
    return null;
  }
  if (target !== undefined) {
    return target;
  }
  return isExtensionContext() ? runtimeWarmCacheTransport : null;
}

/**
 * Read a valid warm-cache entry via origin-isolated `GET_WARM_CACHE` background IPC
 * (ZERO host storage access, ZERO direct `storage.session` exposure in content scripts),
 * or via an injected test `transport`.
 */
export async function readFastThemeCache(
  url: string,
  options: ReadFastCacheOptions = {},
): Promise<FastThemeCacheEntry | null> {
  const transport = resolveTransport(options.transport);
  if (!transport) {
    return null;
  }
  const expectedHost = normalizeHostname(options.hostname || url);
  const expectedBucket = options.urlBucket ?? computeUrlBucket(url);
  const now = options.now ?? Date.now();

  try {
    const raw = await transport.read({
      url,
      urlBucket: expectedBucket,
      expectedExtVersion: options.expectedExtVersion,
    });
    return validateWarmCacheEntry(
      raw,
      expectedHost,
      expectedBucket,
      now,
      options.expectedExtVersion,
    );
  } catch {
    return null;
  }
}

/**
 * Persist a warm-cache entry via origin-isolated `SET_WARM_CACHE` background IPC
 * (serialized 12-entry LRU in `TRUSTED_CONTEXTS` `storage.session`, zero host storage),
 * or via an injected test `transport`.
 */
export async function writeFastThemeCache(
  url: string,
  entry: FastThemeCacheEntry,
  target?: WarmCacheTarget,
): Promise<boolean> {
  if (exceedsMaxCacheBytes(entry.css)) {
    await clearFastThemeCache(url, target, entry.urlBucket);
    return false;
  }

  const transport = resolveTransport(target);
  if (!transport) {
    return false;
  }

  try {
    return await transport.write({
      url,
      urlBucket: entry.urlBucket,
      entry,
    });
  } catch {
    return false;
  }
}

/**
 * Clear either a specific URL/bucket's cached warm entries or the entire warm cache.
 */
export async function clearFastThemeCache(
  url?: string,
  target?: WarmCacheTarget,
  explicitBucket?: string,
): Promise<void> {
  const transport = resolveTransport(target);
  if (!transport) {
    return;
  }
  try {
    const bucket = explicitBucket ?? (url ? computeUrlBucket(url) : undefined);
    await transport.clear?.(bucket);
  } catch {
    // Ignore cleanup errors.
  }
}

// ---------------------------------------------------------------------------
// Deferred Idle + bfcache-Safe Warm Cache Writer (`pagehide` + `visibilitychange`)
// ---------------------------------------------------------------------------

export interface WarmCachePersistParams {
  readonly url: string;
  readonly hostname: string;
  readonly enabled: boolean;
  readonly config: EffectiveSiteConfig;
  readonly engine: ActiveEngine;
  readonly styleIds: readonly string[];
  readonly urlBucket: string;
  readonly customCssHash: string;
  readonly css: string;
}

export class WarmCacheWriter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly getTarget: () => WarmCacheTarget;
  private readonly disabled: boolean;
  private readonly isRuntimeAlive: RuntimeLivenessCheck;

  private destroyed = false;
  private lastWrittenKey = '';
  private inFlightKey = '';
  private writeSeq = 0;
  private pending: {
    readonly url: string;
    readonly entry: FastThemeCacheEntry;
    readonly cacheKey: string;
  } | null = null;
  private inFlightPromise: Promise<boolean> | null = null;
  private timerHandle: { kind: 'idle' | 'timeout'; id: number } | null = null;
  private pagehideHandler: (() => void) | null = null;
  private visibilityHandler: (() => void) | null = null;

  constructor(options: {
    readonly doc: Document;
    readonly win: Window;
    readonly getTarget: () => WarmCacheTarget;
    readonly disabled: boolean;
    readonly isRuntimeAlive?: RuntimeLivenessCheck;
  }) {
    this.doc = options.doc;
    this.win = options.win;
    this.getTarget = options.getTarget;
    this.disabled = options.disabled;
    this.isRuntimeAlive = createRuntimeLivenessGuard(options.isRuntimeAlive);
  }

  public enqueue(params: WarmCachePersistParams): void {
    if (this.disabled || this.destroyed || !params.hostname) {
      return;
    }

    const extVersion = getExtensionVersion();
    const adaptiveFlags = computeAdaptiveCacheFlags(params.config, params.engine);
    const sig = buildFastCacheSignature({
      enabled: params.enabled,
      flavor: params.config.flavor,
      accent: params.config.accent,
      oledCrust: params.config.oledCrust,
      engine: params.engine,
      styleIds: params.styleIds,
      urlBucket: params.urlBucket,
      customCssHash: params.customCssHash,
      extVersion,
      adaptiveFlags,
    });
    const cacheKey = `${params.hostname}|${sig}|${hashCustomCss(params.css)}`;
    if (
      ((cacheKey === this.lastWrittenKey || cacheKey === this.inFlightKey) &&
        this.pending === null) ||
      this.pending?.cacheKey === cacheKey
    ) {
      return;
    }

    const palette = getFlavorPalette(params.config.flavor, params.config.oledCrust);
    const entry: FastThemeCacheEntry = {
      v: 2,
      extVersion,
      hostname: params.hostname,
      enabled: params.enabled,
      flavor: params.config.flavor,
      accent: params.config.accent,
      oledCrust: params.config.oledCrust,
      isDark: params.config.isDark,
      baseBg: palette.colors.base.hex,
      engine: params.engine,
      styleIds: [...params.styleIds],
      urlBucket: params.urlBucket,
      customCssHash: params.customCssHash,
      adaptiveFlags,
      css: params.css,
      savedAt: Date.now(),
    };

    if (!params.enabled || params.css.length === 0) {
      this.cancel();
      void this.dispatchWrite(params.url, entry, cacheKey);
      return;
    }

    this.pending = { url: params.url, entry, cacheKey };
    this.attachFlushListeners();
    this.scheduleIdleFlush();
  }

  public async flush(): Promise<boolean> {
    this.cancelTimer();
    const pending = this.pending;
    if (!pending) {
      return this.inFlightPromise ? this.inFlightPromise : false;
    }
    this.pending = null;
    if (this.disabled || this.destroyed) {
      return false;
    }
    return this.dispatchWrite(pending.url, pending.entry, pending.cacheKey);
  }

  public cancel(): void {
    this.cancelTimer();
    this.pending = null;
    this.writeSeq++;
    this.inFlightKey = '';
    this.lastWrittenKey = '';
    this.inFlightPromise = null;
  }

  private dispatchWrite(
    url: string,
    entry: FastThemeCacheEntry,
    cacheKey: string,
  ): Promise<boolean> {
    const seq = ++this.writeSeq;
    this.inFlightKey = cacheKey;
    const task = writeFastThemeCache(url, entry, this.getTarget())
      .catch(() => false)
      .then((stored) => {
        if (stored && !this.destroyed && this.writeSeq === seq) {
          this.lastWrittenKey = cacheKey;
        }
        return stored;
      })
      .finally(() => {
        if (this.writeSeq === seq) {
          this.inFlightKey = '';
          this.inFlightPromise = null;
        }
      });
    this.inFlightPromise = task;
    return task;
  }

  public destroy(): void {
    this.destroyed = true;
    this.cancel();
    this.detachFlushListeners();
  }

  private scheduleIdleFlush(): void {
    if (this.timerHandle !== null || this.destroyed) {
      return;
    }
    const run = () => {
      this.timerHandle = null;
      if (!this.isRuntimeAlive()) {
        this.destroy();
        return;
      }
      void this.flush();
    };
    if (typeof this.win.requestIdleCallback === 'function') {
      this.timerHandle = {
        kind: 'idle',
        id: this.win.requestIdleCallback(run, { timeout: 250 }),
      };
    } else {
      this.timerHandle = { kind: 'timeout', id: this.win.setTimeout(run, 0) };
    }
  }

  private cancelTimer(): void {
    if (!this.timerHandle) {
      return;
    }
    const { kind, id } = this.timerHandle;
    this.timerHandle = null;
    if (kind === 'idle') {
      if (typeof this.win.cancelIdleCallback === 'function') {
        this.win.cancelIdleCallback(id);
      }
    } else {
      this.win.clearTimeout(id);
    }
  }

  private attachFlushListeners(): void {
    if (this.pagehideHandler === null && typeof this.win.addEventListener === 'function') {
      this.pagehideHandler = () => {
        if (!this.isRuntimeAlive()) {
          this.destroy();
          return;
        }
        void this.flush();
      };
      this.win.addEventListener('pagehide', this.pagehideHandler);
    }
    if (
      this.visibilityHandler === null &&
      typeof this.doc.addEventListener === 'function'
    ) {
      this.visibilityHandler = () => {
        if (!this.isRuntimeAlive()) {
          this.destroy();
          return;
        }
        if (this.doc.visibilityState === 'hidden') {
          void this.flush();
        }
      };
      this.doc.addEventListener('visibilitychange', this.visibilityHandler);
    }
  }

  private detachFlushListeners(): void {
    if (
      this.pagehideHandler !== null &&
      typeof this.win.removeEventListener === 'function'
    ) {
      this.win.removeEventListener('pagehide', this.pagehideHandler);
      this.pagehideHandler = null;
    }
    if (
      this.visibilityHandler !== null &&
      typeof this.doc.removeEventListener === 'function'
    ) {
      this.doc.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
  }
}
