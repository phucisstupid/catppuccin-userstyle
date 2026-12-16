/**
 * Browser-native MV3 pre-paint CSS generator and match-pattern helper.
 *
 * Registered via `scripting.registerContentScripts({ runAt: 'document_start', css: [...] })`
 * so Chrome & Firefox inject the active Catppuccin canvas background and `color-scheme`
 * at the native C++ style layer BEFORE content-script JavaScript even boots —
 * eliminating white/dark flashes on cross-origin link navigations.
 */

import { FILE_EXPLORER_PROVIDER_HOSTS } from './file-icons';
import { FLAVOR_IDS, getFlavorPalette, PALETTES } from './palette';
import { findMatchingSiteRule, normalizeHostname } from './storage-light';
import type {
  ExtensionSettings,
  FileExplorerProviderId,
  FlavorId,
  SiteAdapterMetadata,
} from './types';

export const PREPAINT_SCRIPT_ID = 'ctp-prepaint';
export const FILE_ICONS_SCRIPT_ID = 'ctp-file-icons';
export const CURATED_FRAMES_SCRIPT_ID = 'ctp-curated-frames';
export const ADAPTIVE_SCRIPT_ID = 'ctp-adaptive';

export const CURATED_IFRAME_PATTERNS_BY_ADAPTER: Readonly<
  Record<string, readonly string[]>
> = {
  github: [
    '*://viewscreen.githubusercontent.com/*',
    '*://notebooks.githubusercontent.com/*',
  ],
  google: ['*://ogs.google.com/*'],
  gmail: ['*://ogs.google.com/*'],
  'google-drive': ['*://ogs.google.com/*'],
  'google-gemini': ['*://ogs.google.com/*'],
  'google-photos': ['*://ogs.google.com/*'],
  youtube: [
    '*://*.youtube.com/embed/*',
    '*://youtube.com/embed/*',
    '*://*.youtube.com/live_chat*',
    '*://youtube.com/live_chat*',
  ],
  discord: ['*://discord.com/widget*'],
  'spotify-web': ['*://open.spotify.com/embed/*'],
  mdn: ['*://interactive-examples.mdn.mozilla.net/*'],
  twitch: ['*://discuss.dev.twitch.com/embed/topics*'],
};

const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const REGEXP_LITERAL_HOST_REGEX =
  /^\^?https?\??:(?:\\\/|\/){2}(localhost|[a-z0-9-]+(?:(?:\\\.|\.)[a-z0-9-]+)+)($|\\\/|\/|\\:|:|\?|\()/i;
const REGEXP_HOST_ALTERNATION_REGEX =
  /^\^?https?\??:(?:\\\/|\/){2}\(([^()]+)\)(?:(?:\\\.|\.)([a-z0-9-]+(?:(?:\\\.|\.)[a-z0-9-]+)*))?($|\\\/|\/|\\:|:|\?|\()/i;
// Subdomain-constrained TLD-wildcard regexp (e.g. `^https?://(www\.|images\.)?google\..*`
// or `^https?://(ogs\.)?google\..*`): extracts explicit subdomain-scoped hosts without
// emitting a blanket `*://*.google.com/*` wildcard that would bleed into Docs/Maps/Calendar.
const REGEXP_SUBDOMAIN_TLD_WILDCARD_REGEX =
  /^\^?https?\??:(?:\\\/|\/){2}\(([^()]+)\)(\?)([a-z0-9-]+)(?:\\\.|\.)\.\*$/i;
const LITERAL_SUBDOMAIN_PREFIX_REGEX = /^[a-z0-9-]+(?:\\\.|\.)$/i;
const LITERAL_REGEXP_HOST_BRANCH_REGEX =
  /^[a-z0-9-]+(?:(?:\\\.|\.)[a-z0-9-]+)*(?:\\?:\d{1,5})?$/i;

interface ScopedAdapterTarget {
  readonly host: string;
  readonly exactOnly: boolean;
  readonly pathPattern: string;
  readonly hasPortConstraint?: boolean;
}

export interface PrepaintVariant {
  readonly path: string;
  readonly css: string;
}

function buildFlavorRules(flavor: FlavorId, oledCrust: boolean): string {
  const palette = getFlavorPalette(flavor, oledCrust);
  const base = palette.colors.base.hex;
  const scheme = palette.dark ? 'dark' : 'light';
  // Gate on `:not([data-ctp-flavor])` so native pre-paint yields `<html>`
  // background & color-scheme the instant StyleInjector mounts `#ctp-ext-style`
  // (preventing specificity hijacks on live flavor switches and per-site overrides).
  return (
    `html:not([data-ctp-disabled="1"]):not([data-ctp-flavor]){background-color:${base}!important;color-scheme:${scheme}!important}` +
    `html[data-ctp-pending="1"]:not([data-ctp-disabled="1"]) body{opacity:0!important;background-color:${base}!important}`
  );
}

function buildAutoRules(
  lightFlavor: FlavorId,
  darkFlavor: FlavorId,
  oledCrust: boolean,
): string {
  const lightRules = buildFlavorRules(lightFlavor, oledCrust);
  const darkRules = buildFlavorRules(darkFlavor, oledCrust);
  return (
    `@media (prefers-color-scheme:light){${lightRules}}` +
    `@media (prefers-color-scheme:dark){${darkRules}}`
  );
}

let cachedVariants: readonly PrepaintVariant[] | null = null;

/**
 * Returns every static pre-paint CSS asset emitted into `dist/<target>/prepaint/`:
 * - 4 fixed flavors (`latte`, `frappe`, `macchiato`, `mocha`)
 * - 3 fixed dark OLED variants (`frappe-oled`, `macchiato-oled`, `mocha-oled`)
 * - 16 auto light/dark combinations (`auto-<light>-<dark>.css`)
 * - 15 auto dark-capable OLED combinations (`auto-<light>-<dark>-oled.css`)
 */
export function getPrepaintVariants(): readonly PrepaintVariant[] {
  if (cachedVariants) {
    return cachedVariants;
  }

  const variants: PrepaintVariant[] = [];

  for (const flavor of FLAVOR_IDS) {
    variants.push(
      Object.freeze({
        path: `prepaint/${flavor}.css`,
        css: buildFlavorRules(flavor, false),
      }),
    );
    if (PALETTES[flavor].dark) {
      variants.push(
        Object.freeze({
          path: `prepaint/${flavor}-oled.css`,
          css: buildFlavorRules(flavor, true),
        }),
      );
    }
  }

  for (const lightFlavor of FLAVOR_IDS) {
    for (const darkFlavor of FLAVOR_IDS) {
      variants.push(
        Object.freeze({
          path: `prepaint/auto-${lightFlavor}-${darkFlavor}.css`,
          css: buildAutoRules(lightFlavor, darkFlavor, false),
        }),
      );
      if (PALETTES[lightFlavor].dark || PALETTES[darkFlavor].dark) {
        variants.push(
          Object.freeze({
            path: `prepaint/auto-${lightFlavor}-${darkFlavor}-oled.css`,
            css: buildAutoRules(lightFlavor, darkFlavor, true),
          }),
        );
      }
    }
  }

  cachedVariants = Object.freeze(variants);
  return cachedVariants;
}

/**
 * Resolve the exact static `prepaint/*.css` relative path matching `settings`.
 */
export function resolvePrepaintCssPath(settings: ExtensionSettings): string {
  if (settings.autoSystemTheme) {
    const useOled =
      settings.oledCrust &&
      (PALETTES[settings.lightFlavor].dark ||
        PALETTES[settings.darkFlavor].dark);
    return `prepaint/auto-${settings.lightFlavor}-${settings.darkFlavor}${useOled ? '-oled' : ''}.css`;
  }

  const useOled = settings.oledCrust && PALETTES[settings.flavor].dark;
  return `prepaint/${settings.flavor}${useOled ? '-oled' : ''}.css`;
}

function isValidMatchPatternHost(host: string): boolean {
  if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
    return false;
  }
  // Defense-in-depth WHATWG host verification so invalid numeric hosts can
  // never poison an entire MV3 `registerContentScripts` batch.
  try {
    const parsed = new URL(`http://${host}`);
    return (
      parsed.hostname.toLowerCase() === host &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port
    );
  } catch {
    return false;
  }
}

function addHostMatchPatterns(
  rawHost: string,
  patterns: Set<string>,
  exactOnly = false,
): boolean {
  const host = normalizeHostname(rawHost);
  if (!isValidMatchPatternHost(host)) {
    return false;
  }

  patterns.add(`*://${host}/*`);

  // Add wildcard subdomain match only for real multi-label domain names
  // (avoiding invalid `*://*.127.0.0.1/*` or `*://*.localhost/*`, and omitting
  // wildcards for subdomain-scoped adapters like Google Search).
  if (!exactOnly && host.includes('.') && !IPV4_REGEX.test(host)) {
    patterns.add(`*://*.${host}/*`);
  }
  return true;
}

function parseUrlRuleTarget(
  rawUrl: string,
  isPrefix: boolean,
): ScopedAdapterTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
    return null;
  }
  const rawPath = parsed.pathname || '/';
  const pathname = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const hasPortConstraint = parsed.port.length > 0;
  if (isPrefix) {
    const pathPattern =
      pathname === '/'
        ? '/*'
        : pathname.endsWith('*')
          ? pathname
          : `${pathname}*`;
    return { host, exactOnly: true, pathPattern, hasPortConstraint };
  }
  return { host, exactOnly: true, pathPattern: pathname, hasPortConstraint };
}

function mergeScopedTargets(
  targets: readonly ScopedAdapterTarget[],
): ScopedAdapterTarget[] {
  const wholeHostUnconstrained = new Map<string, boolean>();
  const wholeHostPortConstrained = new Map<string, boolean>();
  const pathTargets = new Map<string, ScopedAdapterTarget>();

  for (let i = 0; i < targets.length; i++) {
    const entry = targets[i]!;
    if (entry.pathPattern === '/*') {
      const targetMap = entry.hasPortConstraint
        ? wholeHostPortConstrained
        : wholeHostUnconstrained;
      const prev = targetMap.get(entry.host);
      // Wildcard (`exactOnly === false`) takes precedence over exact-host.
      targetMap.set(
        entry.host,
        prev === undefined ? entry.exactOnly : prev && entry.exactOnly,
      );
    } else {
      const key = `${entry.host}\0${entry.pathPattern}`;
      const prev = pathTargets.get(key);
      if (!prev) {
        pathTargets.set(key, entry);
      } else if (prev.hasPortConstraint && !entry.hasPortConstraint) {
        // An unconstrained path rule subsumes a port-constrained rule on the same host+path.
        pathTargets.set(key, {
          host: entry.host,
          exactOnly: prev.exactOnly && entry.exactOnly,
          pathPattern: entry.pathPattern,
          hasPortConstraint: false,
        });
      }
    }
  }

  const merged: ScopedAdapterTarget[] = [];
  for (const [host, exactOnly] of wholeHostUnconstrained.entries()) {
    merged.push({ host, exactOnly, pathPattern: '/*', hasPortConstraint: false });
  }
  for (const [host, exactOnly] of wholeHostPortConstrained.entries()) {
    const unconstrainedExactOnly = wholeHostUnconstrained.get(host);
    // Emit a port-constrained whole-host target only when not already fully
    // subsumed by an unconstrained target for the same host.
    if (
      unconstrainedExactOnly === undefined ||
      (unconstrainedExactOnly && !exactOnly)
    ) {
      merged.push({
        host,
        exactOnly,
        pathPattern: '/*',
        hasPortConstraint: true,
      });
    }
  }
  for (const entry of pathTargets.values()) {
    // Unconstrained whole-host `*://${host}/*` subsumes all path rules on the host;
    // port-constrained whole-host subsumes only port-constrained path rules.
    if (wholeHostUnconstrained.has(entry.host)) {
      continue;
    }
    if (entry.hasPortConstraint && wholeHostPortConstrained.has(entry.host)) {
      continue;
    }
    merged.push(entry);
  }
  return merged;
}

function extractScopedHostsFromRegexp(
  pattern: string,
  fallbackHosts: readonly string[],
): ScopedAdapterTarget[] {
  const tldWildcardMatch = pattern.match(REGEXP_SUBDOMAIN_TLD_WILDCARD_REGEX);
  if (tldWildcardMatch?.[1] && tldWildcardMatch[3]) {
    const rawBranches = tldWildcardMatch[1].split('|');
    const isOptionalPrefix = tldWildcardMatch[2] === '?';
    const baseLabel = tldWildcardMatch[3].toLowerCase();
    const prefixes: string[] = [];
    for (let i = 0; i < rawBranches.length; i++) {
      const branch = rawBranches[i]!;
      if (!LITERAL_SUBDOMAIN_PREFIX_REGEX.test(branch)) {
        return [];
      }
      prefixes.push(branch.replace(/\\?\.$/, '').toLowerCase());
    }
    const matchingRootDomains = fallbackHosts
      .map((h) => normalizeHostname(h))
      .filter((h) => h.startsWith(`${baseLabel}.`));
    const rootDomains =
      matchingRootDomains.length > 0
        ? matchingRootDomains
        : [`${baseLabel}.com`];
    const results: ScopedAdapterTarget[] = [];
    for (const rootDomain of rootDomains) {
      if (isOptionalPrefix) {
        results.push({ host: rootDomain, exactOnly: true, pathPattern: '/*' });
      }
      for (const prefix of prefixes) {
        results.push({
          host: `${prefix}.${rootDomain}`,
          exactOnly: true,
          pathPattern: '/*',
        });
      }
    }
    return results;
  }

  const altMatch = pattern.match(REGEXP_HOST_ALTERNATION_REGEX);
  if (altMatch?.[1]) {
    const rawBranches = altMatch[1].split('|');
    const suffix = altMatch[2] ? altMatch[2].replace(/\\\./g, '.') : '';
    const hasTrailingPort = altMatch[3] === ':' || altMatch[3] === '\\:';
    const hosts: ScopedAdapterTarget[] = [];
    for (let i = 0; i < rawBranches.length; i++) {
      const branch = rawBranches[i]!;
      if (!LITERAL_REGEXP_HOST_BRANCH_REGEX.test(branch)) {
        return [];
      }
      const hasBranchPort = /\\?:\d{1,5}$/.test(branch);
      const cleaned = branch
        .replace(/\\?:\d{1,5}$/, '')
        .replace(/\\\./g, '.');
      hosts.push({
        host: suffix ? `${cleaned}.${suffix}` : cleaned,
        exactOnly: true,
        pathPattern: '/*',
        hasPortConstraint: hasTrailingPort || hasBranchPort,
      });
    }
    return hosts;
  }

  const literalMatch = pattern.match(REGEXP_LITERAL_HOST_REGEX);
  if (literalMatch?.[1]) {
    const hasPortConstraint =
      literalMatch[2] === ':' || literalMatch[2] === '\\:';
    return [
      {
        host: literalMatch[1].replace(/\\\./g, '.'),
        exactOnly: true,
        pathPattern: '/*',
        hasPortConstraint,
      },
    ];
  }
  return [];
}

function collectAdapterScopedHosts(
  adapter: SiteAdapterMetadata,
): ScopedAdapterTarget[] {
  const collected: ScopedAdapterTarget[] = [];
  const recordHost = (
    rawHost: string,
    exactOnly: boolean,
    pathPattern = '/*',
    hasPortConstraint = false,
  ): boolean => {
    const host = normalizeHostname(rawHost);
    if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
      return false;
    }
    collected.push({ host, exactOnly, pathPattern, hasPortConstraint });
    return true;
  };

  let extractedFromRules = false;
  if (adapter.matchRules) {
    for (let j = 0; j < adapter.matchRules.length; j++) {
      const rule = adapter.matchRules[j]!;
      if (rule.type === 'domain') {
        if (recordHost(rule.value, false, '/*')) {
          extractedFromRules = true;
        }
      } else if (rule.type === 'url-prefix' || rule.type === 'url') {
        const target = parseUrlRuleTarget(
          rule.value,
          rule.type === 'url-prefix',
        );
        if (target) {
          collected.push(target);
          extractedFromRules = true;
        }
      } else if (rule.type === 'regexp') {
        const regexpHosts = extractScopedHostsFromRegexp(
          rule.value,
          adapter.hosts,
        );
        for (let k = 0; k < regexpHosts.length; k++) {
          const entry = regexpHosts[k]!;
          if (
            recordHost(
              entry.host,
              entry.exactOnly,
              entry.pathPattern,
              Boolean(entry.hasPortConstraint),
            )
          ) {
            extractedFromRules = true;
          }
        }
      }
    }
  }

  // Fall back to metadata `hosts` only when `matchRules` is absent or yielded
  // zero concrete hosts (e.g. generic TLD-wildcard regexps like Pinterest/Desmos).
  if (!extractedFromRules) {
    for (let j = 0; j < adapter.hosts.length; j++) {
      recordHost(adapter.hosts[j]!, false, '/*');
    }
  }

  return mergeScopedTargets(collected);
}

/**
 * Compute valid Chrome & Firefox MV3 `matches` patterns for `ctp-prepaint`.
 * - Returns `[]` when global theming is disabled.
 * - Returns `['http://*\/*', 'https://*\/*']` when `adaptiveFallback` is enabled.
 * - When `adaptiveFallback` is disabled, scopes pre-paint strictly to enabled
 *   curated adapters and enabled `mode: 'adaptive'` per-site rules so unadapted
 *   sites never flash.
 */
export function computePrepaintMatchPatterns(
  settings: ExtensionSettings,
  adapters: readonly SiteAdapterMetadata[] = [],
): string[] {
  if (!settings.globalEnabled) {
    return [];
  }

  if (settings.adaptiveFallback) {
    return ['http://*/*', 'https://*/*'];
  }

  const patterns = new Set<string>();
  const disabledSet = new Set(settings.disabledAdapters);

  for (let i = 0; i < adapters.length; i++) {
    const adapter = adapters[i]!;
    if (disabledSet.has(adapter.id) || adapter.overlayOnly) {
      continue;
    }
    const scopedHosts = collectAdapterScopedHosts(adapter);
    for (let j = 0; j < scopedHosts.length; j++) {
      const entry = scopedHosts[j]!;
      if (entry.pathPattern === '/*') {
        addHostMatchPatterns(entry.host, patterns, entry.exactOnly);
      } else {
        patterns.add(`*://${entry.host}${entry.pathPattern}`);
      }
    }
  }

  for (const rule of Object.values(settings.siteRules)) {
    if (!rule.enabled || rule.mode !== 'adaptive') {
      continue;
    }
    addHostMatchPatterns(rule.hostname, patterns);
  }

  return Array.from(patterns).sort();
}

/**
 * Compute valid Chrome & Firefox MV3 `excludeMatches` patterns for every explicitly
 * disabled site rule (`enabled === false || mode === 'off'`).
 *
 * Emits `*://<host>/*` for all valid disabled hosts plus `*://*.<host>/*` for
 * multi-label non-IPv4 domains UNLESS an explicitly enabled subdomain rule exists
 * under `<host>` (e.g. `example.com` disabled + `docs.example.com` enabled), so
 * parent wildcards never block enabled subdomains.
 */
export function computePrepaintExcludeMatches(
  settings: ExtensionSettings,
): string[] {
  const enabledHosts: string[] = [];
  for (const rule of Object.values(settings.siteRules)) {
    if (!rule.enabled || rule.mode === 'off') {
      continue;
    }
    const host = normalizeHostname(rule.hostname);
    if (host) {
      enabledHosts.push(host);
    }
  }

  const patterns = new Set<string>();

  for (const rule of Object.values(settings.siteRules)) {
    if (rule.enabled && rule.mode !== 'off') {
      continue;
    }
    const host = normalizeHostname(rule.hostname);
    if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
      continue;
    }
    patterns.add(`*://${host}/*`);
    const hasEnabledSubdomain = enabledHosts.some((enabledHost) =>
      enabledHost.endsWith(`.${host}`),
    );
    if (!hasEnabledSubdomain && host.includes('.') && !IPV4_REGEX.test(host)) {
      patterns.add(`*://*.${host}/*`);
    }
  }

  return Array.from(patterns).sort();
}

/**
 * Compute Chrome & Firefox MV3 match patterns for dynamic `file-icons.js`
 * registration across enabled git providers and custom self-hosted domains.
 * Returns `[]` when global theming or File Explorer Icons are disabled.
 */
export function computeFileIconsMatchPatterns(
  settings: ExtensionSettings,
): string[] {
  const iconsConfig = settings.fileExplorerIcons;
  if (!settings.globalEnabled || !iconsConfig.enabled) {
    return [];
  }

  const patterns = new Set<string>();

  for (const [providerId, hosts] of Object.entries(
    FILE_EXPLORER_PROVIDER_HOSTS,
  ) as [FileExplorerProviderId, readonly string[]][]) {
    if (!iconsConfig.providers[providerId]) {
      continue;
    }
    for (const host of hosts) {
      patterns.add(`*://${host}/*`);
      // Include `www.<host>` for root 2-label domains (e.g. `www.github.com`)
      if (host.split('.').length === 2) {
        patterns.add(`*://www.${host}/*`);
      }
    }
  }

  for (const rawDomain of iconsConfig.customDomains) {
    addHostMatchPatterns(rawDomain, patterns);
  }

  return Array.from(patterns).sort();
}

/**
 * Compute MV3 `excludeMatches` patterns for dynamic `file-icons.js` registration.
 */
export function computeFileIconsExcludeMatches(
  settings: ExtensionSettings,
): string[] {
  return computePrepaintExcludeMatches(settings);
}

/**
 * Compute Chrome & Firefox MV3 match patterns for dynamic `ctp-curated-frames`
 * registration (`allFrames: true`), scoped strictly to dedicated curated iframe
 * host/path patterns (never matching ordinary top-level web pages so flagship
 * sites do not double-parse `content.js` and ad/embed iframes pay zero cost).
 */
export function computeCuratedFramesMatchPatterns(
  settings: ExtensionSettings,
): string[] {
  if (!settings.globalEnabled) {
    return [];
  }

  const disabledSet = new Set(settings.disabledAdapters);
  const patterns = new Set<string>();

  for (const [adapterId, adapterPatterns] of Object.entries(
    CURATED_IFRAME_PATTERNS_BY_ADAPTER,
  )) {
    if (disabledSet.has(adapterId)) {
      continue;
    }
    for (const pattern of adapterPatterns) {
      patterns.add(pattern);
    }
  }

  return Array.from(patterns).sort();
}

/**
 * Compute MV3 `excludeMatches` patterns for dynamic `ctp-curated-frames` registration.
 */
export function computeCuratedFramesExcludeMatches(
  settings: ExtensionSettings,
): string[] {
  return computePrepaintExcludeMatches(settings);
}

function collectEnabledCuratedAdapterHosts(
  settings: ExtensionSettings,
  adapters: readonly SiteAdapterMetadata[],
): ScopedAdapterTarget[] {
  const disabledSet = new Set(settings.disabledAdapters);
  const collected: ScopedAdapterTarget[] = [];

  for (let i = 0; i < adapters.length; i++) {
    const adapter = adapters[i]!;
    if (disabledSet.has(adapter.id) || adapter.overlayOnly) {
      continue;
    }
    const scoped = collectAdapterScopedHosts(adapter);
    for (let j = 0; j < scoped.length; j++) {
      collected.push(scoped[j]!);
    }
  }

  return mergeScopedTargets(collected);
}

/**
 * Compute MV3 `matches` patterns for dynamic `ctp-adaptive` (`adaptive.js`,
 * `runAt: 'document_start'`, `allFrames: false`):
 * - Returns `[]` when global theming is disabled (0 bytes parsed anywhere).
 * - Returns `['http://*\/*', 'https://*\/*']` when `adaptiveFallback` is enabled.
 * - When `adaptiveFallback` is disabled, matches ONLY explicitly enabled site
 *   rules configured with `mode: 'adaptive'`.
 */
export function computeAdaptiveMatchPatterns(
  settings: ExtensionSettings,
): string[] {
  if (!settings.globalEnabled) {
    return [];
  }

  if (settings.adaptiveFallback) {
    return ['http://*/*', 'https://*/*'];
  }

  const patterns = new Set<string>();
  for (const rule of Object.values(settings.siteRules)) {
    if (!rule.enabled || rule.mode !== 'adaptive') {
      continue;
    }
    addHostMatchPatterns(rule.hostname, patterns);
  }
  return Array.from(patterns).sort();
}

/**
 * Compute MV3 `excludeMatches` patterns for dynamic `ctp-adaptive` (`adaptive.js`).
 *
 * Excludes all explicitly disabled sites AND (when `adaptiveFallback` is enabled)
 * all enabled curated adapter hosts unless overridden to `mode: 'adaptive'` — so
 * curated websites pay 0 bytes for `adaptive.js` on normal page loads while
 * unadapted sites receive `adaptive.js` natively at `document_start`.
 */
export function computeAdaptiveExcludeMatches(
  settings: ExtensionSettings,
  adapters: readonly SiteAdapterMetadata[] = [],
): string[] {
  const patterns = new Set<string>(computePrepaintExcludeMatches(settings));

  if (!settings.adaptiveFallback || adapters.length === 0) {
    return Array.from(patterns).sort();
  }

  // Never exclude any host (or ancestor wildcard of a host) explicitly forced to
  // `mode: 'adaptive'` so adaptive.js loads natively at `document_start` there.
  const adaptiveOverrideHosts: string[] = [];
  for (const rule of Object.values(settings.siteRules)) {
    if (!rule.enabled || rule.mode !== 'adaptive') {
      continue;
    }
    const host = normalizeHostname(rule.hostname);
    if (host) {
      adaptiveOverrideHosts.push(host);
    }
  }

  const curatedHosts = collectEnabledCuratedAdapterHosts(settings, adapters);
  for (let i = 0; i < curatedHosts.length; i++) {
    const { host, exactOnly, pathPattern, hasPortConstraint } = curatedHosts[i]!;
    // MV3 match patterns cannot match URL ports — skip port-constrained curated
    // adapters (e.g. Syncthing `:8384`, InvokeAI `:9090`) so unrelated local dev
    // servers on `localhost`, `127.0.0.1`, or `0.0.0.0` still receive native
    // `document_start` `ctp-adaptive`.
    if (hasPortConstraint) {
      continue;
    }
    // Honor both exact and parent-domain `mode: 'adaptive'` inheritance matching
    // `findMatchingSiteRule()` (while preserving explicit stricter child overrides
    // such as `google.com` = adaptive + `mail.google.com` = curated).
    const effectiveRule = findMatchingSiteRule(settings.siteRules, host)?.rule;
    const isCoveredByAdaptiveRule = Boolean(
      effectiveRule && effectiveRule.enabled && effectiveRule.mode === 'adaptive',
    );
    if (!isCoveredByAdaptiveRule) {
      patterns.add(`*://${host}${pathPattern}`);
    }
    if (
      !exactOnly &&
      pathPattern === '/*' &&
      !isCoveredByAdaptiveRule &&
      host.includes('.') &&
      !IPV4_REGEX.test(host)
    ) {
      const hasChildAdaptiveOverride = adaptiveOverrideHosts.some(
        (override) => override.endsWith(`.${host}`),
      );
      if (!hasChildAdaptiveOverride) {
        patterns.add(`*://*.${host}/*`);
      }
    }
  }

  return Array.from(patterns).sort();
}
