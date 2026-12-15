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
import type { ExtensionSettings, FlavorId } from './types';

export const PREPAINT_SCRIPT_ID = 'ctp-prepaint';

const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;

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

    const host = normalizeHostname(rule.hostname);
    if (!host || host.includes('*') || host.includes(':') || host.includes('/')) {
      continue;
    }

    patterns.add(`*://${host}/*`);

    // Add wildcard subdomain exclusion only for real multi-label domain names
    if (host.includes('.') && !IPV4_REGEX.test(host)) {
      patterns.add(`*://*.${host}/*`);
    }
  }

  return Array.from(patterns).sort();
}
