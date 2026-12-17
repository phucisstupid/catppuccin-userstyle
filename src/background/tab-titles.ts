/**
 * Toolbar hover tooltip formatting, diagnostics metadata enrichment, per-tab
 * diagnostics caching, and open-tab title refreshing for the MV3 background worker.
 */

import { findMatchingStyleIdsForUrl } from '../adapters/matcher';
import {
  actionApi,
  hasHostPermissions,
  tabsApi,
  type BrowserTab,
} from '../shared/browser-api';
import { getFlavorPalette } from '../shared/palette';
import {
  extractHostnameFromUrl,
  findMatchingSiteRule,
  isThemeableUrl,
  loadSettings,
  normalizeHostname,
  resolveEffectiveConfig,
} from '../shared/storage';
import { isRestrictedWebHost } from '../shared/storage-light';
import type { ExtensionSettings, PageDiagnostics } from '../shared/types';
import type { BackgroundState } from './state';

export function isHostOrSubdomain(host: string, target: string): boolean {
  return host === target || host.endsWith(`.${target}`);
}

export function buildTitleSettingsKey(settings: ExtensionSettings): string {
  return JSON.stringify([
    settings.globalEnabled,
    settings.flavor,
    settings.autoSystemTheme,
    settings.lightFlavor,
    settings.darkFlavor,
    settings.accent,
    settings.oledCrust,
    settings.adaptiveFallback,
    [...settings.disabledAdapters].sort(),
    Object.entries(settings.siteRules)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, r]) => [k, r.enabled, r.mode, r.flavor ?? '', r.accent ?? '']),
  ]);
}

/**
 * Enrich content-script diagnostics with adapter display metadata (`adapterName`,
 * `adapterUpstreamRef`, `adapterCaveat`, `matchedStyleNames`) so the Popup UI
 * does not need to bundle the static adapter catalog.
 */
export function enrichPageDiagnosticsInState(
  state: BackgroundState,
  diagnostics: PageDiagnostics | null,
): PageDiagnostics | null {
  if (!diagnostics) {
    return null;
  }

  const primaryMeta = diagnostics.adapterId
    ? state.registeredAdaptersById.get(diagnostics.adapterId)
    : undefined;

  const adapterName = diagnostics.adapterName ?? primaryMeta?.name ?? null;
  const adapterUpstreamRef =
    diagnostics.adapterUpstreamRef ?? primaryMeta?.upstreamRef;
  const adapterCaveat = diagnostics.adapterCaveat ?? primaryMeta?.caveat;

  let matchedStyleNames = diagnostics.matchedStyleNames;
  if (
    !matchedStyleNames &&
    diagnostics.matchedStyleIds &&
    diagnostics.matchedStyleIds.length > 0
  ) {
    matchedStyleNames = diagnostics.matchedStyleIds.map(
      (id) => state.registeredAdaptersById.get(id)?.name ?? id,
    );
  }

  const enriched: PageDiagnostics = {
    ...diagnostics,
    adapterName,
  };
  if (adapterUpstreamRef !== undefined) {
    enriched.adapterUpstreamRef = adapterUpstreamRef;
  }
  if (adapterCaveat !== undefined) {
    enriched.adapterCaveat = adapterCaveat;
  }
  if (matchedStyleNames !== undefined) {
    enriched.matchedStyleNames = matchedStyleNames;
  }
  return enriched;
}

/**
 * Compute deterministic toolbar hover tooltip title for a tab URL and settings.
 *
 * When `autoSystemTheme` is active with distinct light/dark flavors and no
 * page-reported `diagnostics` have arrived yet, emits a neutral system-auto
 * label instead of guessing dark mode inside headless Chrome MV3 service workers.
 */
export function computeTabTitle(
  settings: ExtensionSettings,
  url: string | undefined,
  diagnostics?: PageDiagnostics | null,
  hostPermissionsGranted = true,
): string {
  const hostname = extractHostnameFromUrl(url);
  if (!hostname) {
    return 'Catppuccin Web Theme — Inactive on browser pages';
  }

  if (!settings.globalEnabled) {
    return 'Catppuccin Web Theme — Disabled globally';
  }

  if (!diagnostics && !hostPermissionsGranted) {
    return 'Catppuccin Web Theme — Site access needed';
  }

  if (!diagnostics && isRestrictedWebHost(hostname)) {
    return `Catppuccin Web Theme — Inactive on ${hostname}`;
  }

  const effective = resolveEffectiveConfig(settings, hostname, true);
  if (!effective.enabled) {
    return `Catppuccin Web Theme — Disabled on ${hostname}`;
  }

  const isInactiveOnSite = diagnostics
    ? !diagnostics.enabled || diagnostics.activeEngine === 'off'
    : (effective.mode === 'curated' ||
        (effective.mode === 'auto' && !effective.adaptiveFallback)) &&
      Boolean(url) &&
      findMatchingStyleIdsForUrl(url!, effective.disabledAdapters).primaryId ===
        null;
  if (isInactiveOnSite) {
    return `Catppuccin Web Theme — Inactive on ${hostname}`;
  }

  const effectiveAccent = diagnostics?.accent ?? effective.accent;
  const matchedRule = findMatchingSiteRule(settings.siteRules, hostname)?.rule;
  const hasExplicitFlavor =
    diagnostics?.flavor !== undefined ||
    matchedRule?.flavor !== undefined ||
    !settings.autoSystemTheme ||
    settings.lightFlavor === settings.darkFlavor;

  const engineTag = diagnostics?.adapterName
    ? ` • ${diagnostics.adapterName}`
    : diagnostics?.activeEngine === 'adaptive'
      ? ' • Adaptive'
      : '';

  if (!hasExplicitFlavor) {
    const accentName =
      getFlavorPalette(settings.darkFlavor, false).colors[effectiveAccent].name;
    return `Catppuccin Auto (System) (${accentName})${engineTag} — ${hostname}`;
  }

  const effectiveFlavor = diagnostics?.flavor ?? effective.flavor;
  const palette = getFlavorPalette(effectiveFlavor, effective.oledCrust);
  const accentColor = palette.colors[effectiveAccent];
  return `Catppuccin ${palette.name} (${accentColor.name})${engineTag} — ${hostname}`;
}

/**
 * Clear cached diagnostics-derived tooltip state for a tab (e.g. on navigation
 * or tab closure).
 */
export function clearTabDiagnosticsCacheForTab(
  state: BackgroundState,
  tabId: number,
): void {
  state.tabDiagnosticsCache.delete(tabId);
}

/**
 * Update the toolbar hover tooltip for a specific tab, skipping unchanged titles
 * to avoid redundant `action.setTitle` IPC calls.
 *
 * Caches explicitly reported `diagnostics` per tab so subsequent `tabs.onActivated`
 * and `tabs.onUpdated` (`status: 'complete'`) calls preserve resolved flavor,
 * engine tags, and non-themeable document status while `tab.url` and settings match.
 */
export async function updateTitleForTabInState(
  state: BackgroundState,
  tab: BrowserTab,
  settings?: ExtensionSettings,
  diagnostics?: PageDiagnostics | null,
  hostPermissionsGrantedOverride?: boolean,
): Promise<void> {
  if (tab.id === undefined) {
    return;
  }
  const activeSettings = settings ?? (await loadSettings());
  const settingsKey = buildTitleSettingsKey(activeSettings);

  let effectiveDiagnostics: PageDiagnostics | null | undefined = diagnostics;
  if (diagnostics !== undefined) {
    if (diagnostics !== null && typeof tab.url === 'string' && tab.url) {
      state.tabDiagnosticsCache.set(tab.id, {
        url: tab.url,
        settingsKey,
        diagnostics,
      });
    } else {
      state.tabDiagnosticsCache.delete(tab.id);
    }
  } else {
    const cached = state.tabDiagnosticsCache.get(tab.id);
    if (cached) {
      if (
        cached.url === tab.url &&
        (cached.settingsKey === settingsKey ||
          cached.diagnostics.nonThemeableDocument === true)
      ) {
        effectiveDiagnostics = cached.diagnostics;
      } else {
        state.tabDiagnosticsCache.delete(tab.id);
      }
    }
  }

  const hostPermissionsGranted =
    effectiveDiagnostics != null || !isThemeableUrl(tab.url)
      ? true
      : (hostPermissionsGrantedOverride ?? (await hasHostPermissions()));

  const title = computeTabTitle(
    activeSettings,
    tab.url,
    effectiveDiagnostics,
    hostPermissionsGranted,
  );

  if (state.lastTitleByTab.get(tab.id) === title) {
    return;
  }
  state.lastTitleByTab.set(tab.id, title);
  await actionApi.setTitle({ tabId: tab.id, title });
}

export async function refreshTabTitles(
  state: BackgroundState,
  settings: ExtensionSettings,
  targetHost?: string,
): Promise<void> {
  const [tabs, hostPermissionsGranted] = await Promise.all([
    tabsApi.query({}),
    hasHostPermissions(),
  ]);
  const normalizedTarget = targetHost ? normalizeHostname(targetHost) : '';
  const tasks: Promise<void>[] = [];

  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    if (normalizedTarget) {
      if (!isThemeableUrl(tab.url)) continue;
      const tabHost = extractHostnameFromUrl(tab.url);
      if (!isHostOrSubdomain(tabHost, normalizedTarget)) {
        continue;
      }
    }
    tasks.push(
      updateTitleForTabInState(
        state,
        tab,
        settings,
        undefined,
        hostPermissionsGranted,
      ),
    );
  }

  await Promise.allSettled(tasks);
}
