/**
 * Browser-native MV3 pre-paint CSS generator and match-pattern helper.
 *
 * Registered via `scripting.registerContentScripts({ runAt: 'document_start', css: [...] })`
 * so Chrome & Firefox inject the active Catppuccin canvas background and `color-scheme`
 * at the native C++ style layer BEFORE content-script JavaScript even boots —
 * eliminating white/dark flashes on cross-origin link navigations.
 */

import { FLAVOR_IDS, getFlavorPalette, PALETTES } from './palette';
import { normalizeHostname } from './storage';
import type {
  ExtensionSettings,
  FileExplorerProviderId,
  FlavorId,
  SiteAdapterMetadata,
} from './types';

export const PREPAINT_SCRIPT_ID = 'ctp-prepaint';
export const FILE_ICONS_SCRIPT_ID = 'ctp-file-icons';

const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const REGEXP_LITERAL_HOST_REGEX =
  /^\^?https?\??:(?:\\\/|\/){2}([a-z0-9-]+(?:(?:\\\.|\.)[a-z0-9-]+)+)(?=$|[\\/?:(])/i;

const FILE_ICONS_PROVIDER_HOSTS: Readonly<
  Record<FileExplorerProviderId, readonly string[]>
> = {
  github: ['github.com'],
  gitlab: ['gitlab.com'],
  gitea: ['gitea.com'],
  forgejo: ['codeberg.org'],
  bitbucket: ['bitbucket.org'],
  tangled: ['tangled.org'],
  sourcehut: ['git.sr.ht', 'hg.sr.ht'],
};

export interface PrepaintVariant {
  readonly path: string;
  readonly css: string;
}

function buildFlavorRules(flavor: FlavorId, oledCrust: boolean): string {
  const palette = getFlavorPalette(flavor, oledCrust);
  const base = palette.colors.base.hex;
  const scheme = palette.dark ? 'dark' : 'light';
  return (
    `:root:not([data-ctp-disabled="1"]){background-color:${base}!important;color-scheme:${scheme}!important}` +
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

function addHostMatchPatterns(rawHost: string, patterns: Set<string>): void {
  const host = normalizeHostname(rawHost);
  if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
    return;
  }

  patterns.add(`*://${host}/*`);

  // Add wildcard subdomain match only for real multi-label domain names
  // (avoiding invalid `*://*.127.0.0.1/*` or `*://*.localhost/*`).
  if (host.includes('.') && !IPV4_REGEX.test(host)) {
    patterns.add(`*://*.${host}/*`);
  }
}

/**
 * Compute valid Chrome & Firefox MV3 `matches` patterns for `ctp-prepaint`.
 * - Returns `[]` when global theming is disabled.
 * - Returns `['http://*\/*', 'https://*\/*']` when `adaptiveFallback` is enabled.
 * - When `adaptiveFallback` is disabled, scopes pre-paint strictly to enabled
 *   curated adapters and enabled per-site rules so unadapted sites never flash.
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
    if (disabledSet.has(adapter.id)) {
      continue;
    }
    for (let j = 0; j < adapter.hosts.length; j++) {
      addHostMatchPatterns(adapter.hosts[j]!, patterns);
    }
    if (adapter.matchRules) {
      for (let j = 0; j < adapter.matchRules.length; j++) {
        const rule = adapter.matchRules[j]!;
        if (rule.type === 'domain' || rule.type === 'url-prefix' || rule.type === 'url') {
          addHostMatchPatterns(rule.value, patterns);
        } else if (rule.type === 'regexp') {
          const match = rule.value.match(REGEXP_LITERAL_HOST_REGEX);
          if (match?.[1]) {
            addHostMatchPatterns(match[1].replace(/\\\./g, '.'), patterns);
          }
        }
      }
    }
  }

  for (const rule of Object.values(settings.siteRules)) {
    if (!rule.enabled || rule.mode === 'off') {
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
 * Emits `*://<host>/*` for all valid hosts plus `*://*.<host>/*` for multi-label
 * non-IPv4 domains (avoiding invalid `*://*.127.0.0.1/*` or `*://*.localhost/*`).
 */
export function computePrepaintExcludeMatches(
  settings: ExtensionSettings,
): string[] {
  const patterns = new Set<string>();

  for (const rule of Object.values(settings.siteRules)) {
    if (rule.enabled && rule.mode !== 'off') {
      continue;
    }
    addHostMatchPatterns(rule.hostname, patterns);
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

  for (const [providerId, hosts] of Object.entries(FILE_ICONS_PROVIDER_HOSTS) as [
    FileExplorerProviderId,
    readonly string[],
  ][]) {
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
    const host = normalizeHostname(rawDomain);
    if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
      continue;
    }
    patterns.add(`*://${host}/*`);
    if (host.includes('.') && !IPV4_REGEX.test(host)) {
      patterns.add(`*://*.${host}/*`);
    }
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
