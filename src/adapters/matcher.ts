/**
 * Ultra-lightweight runtime-only URL matcher for `content.js`.
 *
 * Imports ONLY compact match tuples from `./generated/upstream-matcher` plus
 * minimal domain rules for `discord` & `gitlab` — ZERO display names, ZERO
 * descriptions, ZERO caveats, ZERO categories, and ZERO site CSS.
 *
 * Indexes (`DOMAIN_INDEX`, `URL_HOST_INDEX`, `REGEXP_ENTRIES`) are built lazily
 * on the first lookup call so module evaluation at `document_start` does zero
 * eager URL/regex work.
 */

import {
  UPSTREAM_MATCHER_ENTRIES,
  type CompactUpstreamMatcherEntry,
} from './generated/upstream-matcher';

export interface MatchedStyleIdsResult {
  readonly primaryId: string | null;
  readonly overlayIds: readonly string[];
  readonly styleIds: readonly string[];
}

const EMPTY_MATCH_IDS: MatchedStyleIdsResult = Object.freeze({
  primaryId: null,
  overlayIds: Object.freeze([]),
  styleIds: Object.freeze([]),
});

/**
 * Tiny runtime domain match tuples for non-upstream compiled styles
 * (`generated/styles/discord.json` and `generated/styles/gitlab.json`).
 */
const CUSTOM_MATCHER_ENTRIES: readonly CompactUpstreamMatcherEntry[] =
  /*#__PURE__*/ Object.freeze([
    ['discord', ['discord.com', 'ptb.discord.com', 'canary.discord.com']],
    ['gitlab', ['gitlab.com']],
  ]);

interface CompiledMatcherEntry {
  readonly id: string;
  readonly idLower: string;
  readonly order: number;
  readonly overlayOnly: boolean;
  readonly urlPrefixes: readonly string[];
  readonly exactUrls: readonly string[];
  readonly regexps: readonly RegExp[];
  lastSeen: number;
}

let indexReady = false;
let matchSeq = 0;
let domainIndex: Map<string, CompiledMatcherEntry[]> | null = null;
let urlHostIndex: Map<string, CompiledMatcherEntry[]> | null = null;
let regexpEntries: CompiledMatcherEntry[] | null = null;

function pushEntry(
  map: Map<string, CompiledMatcherEntry[]>,
  key: string,
  entry: CompiledMatcherEntry,
): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [entry]);
    return;
  }
  if (!list.includes(entry)) {
    list.push(entry);
  }
}

/**
 * Fast hostname extraction for `http://` / `https://` URLs without allocating a
 * `URL` instance on the common path (falls back to `new URL()` for IPv6/userinfo).
 */
function parseHttpUrlFast(
  rawUrl: string,
): { readonly url: string; readonly hostname: string } | null {
  const trimmed = rawUrl.trim();
  const len = trimmed.length;
  if (len < 8) {
    return null;
  }

  let hostStart: number;
  const c0 = trimmed.charCodeAt(0);
  if (c0 !== 104 && c0 !== 72) {
    // Must start with 'h' or 'H'
    return null;
  }

  const prefix8 = trimmed.slice(0, 8).toLowerCase();
  if (prefix8 === 'https://') {
    hostStart = 8;
  } else if (prefix8.startsWith('http://')) {
    hostStart = 7;
  } else {
    return null;
  }

  let i = hostStart;
  let hostEnd = len;
  let needsFallback = false;
  let sawColon = false;

  while (i < len) {
    const code = trimmed.charCodeAt(i);
    if (code === 47 || code === 63 || code === 35) {
      // '/', '?', '#'
      if (!sawColon) {
        hostEnd = i;
      }
      break;
    }
    if (code === 64 || code === 91) {
      // '@' (userinfo) or '[' (IPv6)
      needsFallback = true;
      break;
    }
    if (code === 58) {
      // ':' (port)
      if (!sawColon) {
        hostEnd = i;
        sawColon = true;
      } else {
        needsFallback = true;
        break;
      }
    } else if (sawColon && (code < 48 || code > 57)) {
      // Non-digit after ':' -> malformed port, let URL parser validate/reject
      needsFallback = true;
      break;
    }
    i++;
  }

  if (needsFallback) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
      return hostname ? { url: trimmed, hostname } : null;
    } catch {
      return null;
    }
  }

  if (hostEnd <= hostStart) {
    return null;
  }

  let end = hostEnd;
  while (end > hostStart && trimmed.charCodeAt(end - 1) === 46) {
    end--;
  }
  if (end <= hostStart) {
    return null;
  }

  return {
    url: trimmed,
    hostname: trimmed.slice(hostStart, end).toLowerCase(),
  };
}

function extractUrlRuleHost(value: string): string {
  const parsed = parseHttpUrlFast(value);
  return parsed ? parsed.hostname : '';
}

function ensureIndex(): void {
  if (indexReady) {
    return;
  }
  indexReady = true;

  const dMap = new Map<string, CompiledMatcherEntry[]>();
  const uMap = new Map<string, CompiledMatcherEntry[]>();
  const rList: CompiledMatcherEntry[] = [];

  const combined = [...UPSTREAM_MATCHER_ENTRIES, ...CUSTOM_MATCHER_ENTRIES].sort(
    (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );

  for (let i = 0; i < combined.length; i++) {
    const raw = combined[i]!;
    const id = raw[0];
    const encodedRules = raw[1];
    const overlayOnly = raw[2] === 1;

    const urlPrefixes: string[] = [];
    const exactUrls: string[] = [];
    const regexps: RegExp[] = [];
    const domainHosts: string[] = [];
    const urlHosts: string[] = [];
    let needsFallbackBucket = false;

    for (let j = 0; j < encodedRules.length; j++) {
      const enc = encodedRules[j]!;
      const lead = enc.charCodeAt(0);
      if (lead === 94) {
        // '^' -> url-prefix
        const val = enc.slice(1);
        if (val) {
          urlPrefixes.push(val);
          const host = extractUrlRuleHost(val);
          if (host) {
            urlHosts.push(host);
          } else {
            needsFallbackBucket = true;
          }
        }
      } else if (lead === 61) {
        // '=' -> exact url
        const val = enc.slice(1);
        if (val) {
          exactUrls.push(val);
          const host = extractUrlRuleHost(val);
          if (host) {
            urlHosts.push(host);
          } else {
            needsFallbackBucket = true;
          }
        }
      } else if (lead === 47) {
        // '/' -> regexp
        const pattern = enc.slice(1);
        if (pattern) {
          try {
            regexps.push(new RegExp(`^(?:${pattern})$`));
            needsFallbackBucket = true;
          } catch {
            // Skip malformed regexp cleanly
          }
        }
      } else {
        // plain string -> domain
        const domain = enc.trim().toLowerCase().replace(/\.+$/, '');
        if (domain) {
          domainHosts.push(domain);
        }
      }
    }

    const entry: CompiledMatcherEntry = {
      id,
      idLower: id.toLowerCase(),
      order: i,
      overlayOnly,
      urlPrefixes,
      exactUrls,
      regexps,
      lastSeen: 0,
    };

    for (let j = 0; j < domainHosts.length; j++) {
      pushEntry(dMap, domainHosts[j]!, entry);
    }
    for (let j = 0; j < urlHosts.length; j++) {
      pushEntry(uMap, urlHosts[j]!, entry);
    }
    if (needsFallbackBucket) {
      rList.push(entry);
    }
  }

  domainIndex = dMap;
  urlHostIndex = uMap;
  regexpEntries = rList;
}

function matchesUrlOrPrefix(entry: CompiledMatcherEntry, url: string): boolean {
  const prefixes = entry.urlPrefixes;
  for (let i = 0; i < prefixes.length; i++) {
    if (url.startsWith(prefixes[i]!)) {
      return true;
    }
  }
  const exacts = entry.exactUrls;
  for (let i = 0; i < exacts.length; i++) {
    if (url === exacts[i]!) {
      return true;
    }
  }
  return false;
}

function matchesRegexps(entry: CompiledMatcherEntry, url: string): boolean {
  const regexps = entry.regexps;
  for (let i = 0; i < regexps.length; i++) {
    if (regexps[i]!.test(url)) {
      return true;
    }
  }
  return false;
}

function buildDisabledSet(
  disabledAdapters?: readonly string[],
): ReadonlySet<string> | null {
  if (!disabledAdapters || disabledAdapters.length === 0) {
    return null;
  }
  const set = new Set<string>();
  for (let i = 0; i < disabledAdapters.length; i++) {
    const clean = disabledAdapters[i]!.trim().toLowerCase();
    if (clean) {
      set.add(clean);
    }
  }
  return set.size > 0 ? set : null;
}

/**
 * Ultra-fast boolean check for iframe early bailout (`~0.001–0.003 ms`).
 * Returns `true` as soon as ANY curated style (upstream or custom, primary or
 * overlay) matches `url`, with zero array/Set allocations on misses.
 */
export function hasCuratedMatchForUrl(url: string): boolean {
  const parsed = parseHttpUrlFast(url);
  if (!parsed) {
    return false;
  }

  ensureIndex();
  const { url: targetUrl, hostname } = parsed;
  const dMap = domainIndex!;
  const uMap = urlHostIndex!;
  const rList = regexpEntries!;

  // 1. Exact & parent domain match -> guaranteed match
  if (dMap.has(hostname)) {
    return true;
  }
  let dotIdx = hostname.indexOf('.');
  while (dotIdx !== -1) {
    if (dMap.has(hostname.slice(dotIdx + 1))) {
      return true;
    }
    dotIdx = hostname.indexOf('.', dotIdx + 1);
  }

  // 2. Host-indexed url-prefix / exact-url rules
  const uEntries = uMap.get(hostname);
  if (uEntries) {
    for (let i = 0; i < uEntries.length; i++) {
      if (matchesUrlOrPrefix(uEntries[i]!, targetUrl)) {
        return true;
      }
    }
  }

  // 3. Small regexp bucket (~11 entries)
  for (let i = 0; i < rList.length; i++) {
    const entry = rList[i]!;
    if (
      matchesRegexps(entry, targetUrl) ||
      matchesUrlOrPrefix(entry, targetUrl)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Match a full page URL against all 130 curated styles (128 upstream +
 * `discord` & `gitlab`) and return lightweight style IDs in deterministic
 * catalog order (`< 0.005 ms`).
 *
 * Overlay entries (`overlayOnly: true`, e.g. `seventv-twitch`) always land in
 * `overlayIds` and never hijack `primaryId`.
 */
export function findMatchingStyleIdsForUrl(
  url: string,
  disabledAdapters?: readonly string[],
): MatchedStyleIdsResult {
  const parsed = parseHttpUrlFast(url);
  if (!parsed) {
    return EMPTY_MATCH_IDS;
  }

  ensureIndex();
  const { url: targetUrl, hostname } = parsed;
  const disabled = buildDisabledSet(disabledAdapters);
  const dMap = domainIndex!;
  const uMap = urlHostIndex!;
  const rList = regexpEntries!;

  const stamp = ++matchSeq;
  let matched: CompiledMatcherEntry[] | null = null;

  const record = (entry: CompiledMatcherEntry): void => {
    if (entry.lastSeen === stamp) {
      return;
    }
    entry.lastSeen = stamp;
    if (disabled?.has(entry.idLower)) {
      return;
    }
    if (matched === null) {
      matched = [entry];
    } else {
      matched.push(entry);
    }
  };

  // 1. Exact & dot-boundary parent domain walk (domain rule hit = guaranteed match)
  const exactDomain = dMap.get(hostname);
  if (exactDomain) {
    for (let i = 0; i < exactDomain.length; i++) {
      record(exactDomain[i]!);
    }
  }
  let dotIdx = hostname.indexOf('.');
  while (dotIdx !== -1) {
    const parentEntries = dMap.get(hostname.slice(dotIdx + 1));
    if (parentEntries) {
      for (let i = 0; i < parentEntries.length; i++) {
        record(parentEntries[i]!);
      }
    }
    dotIdx = hostname.indexOf('.', dotIdx + 1);
  }

  // 2. Host-indexed url-prefix / exact-url rules
  const urlEntries = uMap.get(hostname);
  if (urlEntries) {
    for (let i = 0; i < urlEntries.length; i++) {
      const entry = urlEntries[i]!;
      if (entry.lastSeen === stamp || disabled?.has(entry.idLower)) {
        continue;
      }
      if (matchesUrlOrPrefix(entry, targetUrl)) {
        record(entry);
      }
    }
  }

  // 3. Small regexp bucket (~11 entries)
  for (let i = 0; i < rList.length; i++) {
    const entry = rList[i]!;
    if (entry.lastSeen === stamp || disabled?.has(entry.idLower)) {
      continue;
    }
    if (
      matchesRegexps(entry, targetUrl) ||
      matchesUrlOrPrefix(entry, targetUrl)
    ) {
      record(entry);
    }
  }

  if (matched === null) {
    return EMPTY_MATCH_IDS;
  }

  const hits: CompiledMatcherEntry[] = matched;
  if (hits.length === 1) {
    const only = hits[0]!;
    if (only.overlayOnly) {
      return {
        primaryId: null,
        overlayIds: [only.id],
        styleIds: [only.id],
      };
    }
    return {
      primaryId: only.id,
      overlayIds: EMPTY_MATCH_IDS.overlayIds,
      styleIds: [only.id],
    };
  }

  hits.sort((a, b) => a.order - b.order);

  const primaryIds: string[] = [];
  const overlayIds: string[] = [];
  for (let i = 0; i < hits.length; i++) {
    const entry = hits[i]!;
    if (entry.overlayOnly) {
      overlayIds.push(entry.id);
    } else {
      primaryIds.push(entry.id);
    }
  }

  return {
    primaryId: primaryIds[0] ?? null,
    overlayIds,
    styleIds:
      overlayIds.length === 0 ? primaryIds : [...primaryIds, ...overlayIds],
  };
}
