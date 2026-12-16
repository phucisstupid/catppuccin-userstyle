/**
 * Live Catppuccin UI theming engine for Popup and Options pages.
 *
 * Applies official Catppuccin CSS custom properties directly onto
 * `document.documentElement`, tracks system `prefers-color-scheme`, and
 * supports URL query overrides when rendered in standalone preview mode.
 */

import { isExtensionContext } from '../../shared/browser-api';
import {
  disableAllFileExplorerIcons,
  enableAllFileExplorerIcons,
} from '../../shared/file-icons';
import {
  getFlavorPalette,
  getPaletteCssVariables,
  isAccentId,
  isFlavorId,
  rgbToCsv,
} from '../../shared/palette';
import type {
  AccentId,
  ExtensionSettings,
  FlavorId,
  FlavorPalette,
} from '../../shared/types';

export interface UiThemeState {
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust: boolean;
  readonly palette: FlavorPalette;
}

export interface PreviewQueryOverrides {
  readonly flavor?: FlavorId;
  readonly accent?: AccentId;
  readonly oledCrust?: boolean;
  readonly autoSystemTheme?: boolean;
  readonly icons?: boolean;
  readonly tab?: string;
  readonly host?: string;
  readonly engine?: 'curated' | 'adaptive' | 'off';
}

/**
 * Detect the OS / browser preferred color scheme safely.
 */
export function detectSystemPrefersDark(): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    // Fallback to dark when matchMedia is unavailable.
  }
  return true;
}

/**
 * Resolve which Catppuccin flavor should theme the UI given settings and system preference.
 */
export function resolveUiFlavor(
  settings: Pick<
    ExtensionSettings,
    'flavor' | 'autoSystemTheme' | 'lightFlavor' | 'darkFlavor'
  >,
  prefersDark = detectSystemPrefersDark(),
): FlavorId {
  if (settings.autoSystemTheme) {
    return prefersDark ? settings.darkFlavor : settings.lightFlavor;
  }
  return settings.flavor;
}

let lastAppliedThemeKey = '';
let lastAppliedThemeState: UiThemeState | null = null;

/**
 * Apply a specific Catppuccin flavor & accent immediately to `document.documentElement`.
 * Memoizes the last applied `(flavor, accent, oledCrust)` tuple so repeated renders
 * skip redundant CSS custom property writes.
 */
export function applyUiTheme(options: {
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust?: boolean;
}): UiThemeState {
  const oledCrust = Boolean(options.oledCrust);
  const root = document.documentElement;
  const effectiveOled = oledCrust && options.flavor !== 'latte';
  const key = `${options.flavor}|${options.accent}|${effectiveOled ? 1 : 0}`;
  if (
    key === lastAppliedThemeKey &&
    lastAppliedThemeState &&
    root.dataset.ctpFlavor === options.flavor &&
    root.dataset.ctpAccent === options.accent &&
    root.dataset.ctpOled === (effectiveOled ? 'true' : 'false')
  ) {
    return lastAppliedThemeState;
  }

  const palette = getFlavorPalette(options.flavor, oledCrust);
  const vars = getPaletteCssVariables(options.flavor, options.accent, oledCrust);

  for (const [prop, value] of Object.entries(vars)) {
    root.style.setProperty(prop, value);
  }

  const accentRgb = rgbToCsv(palette.colors[options.accent].rgb);
  const isDark = palette.dark;

  root.style.setProperty(
    '--ui-accent-soft',
    `rgba(${accentRgb}, ${isDark ? '0.16' : '0.13'})`,
  );
  root.style.setProperty(
    '--ui-accent-soft-hover',
    `rgba(${accentRgb}, ${isDark ? '0.24' : '0.20'})`,
  );
  root.style.setProperty(
    '--ui-accent-ring',
    `rgba(${accentRgb}, ${isDark ? '0.45' : '0.38'})`,
  );

  root.style.colorScheme = isDark ? 'dark' : 'light';
  root.dataset.ctpFlavor = options.flavor;
  root.dataset.ctpAccent = options.accent;
  root.dataset.ctpDark = isDark ? 'true' : 'false';
  root.dataset.ctpOled = effectiveOled ? 'true' : 'false';

  const state: UiThemeState = {
    flavor: options.flavor,
    accent: options.accent,
    oledCrust: effectiveOled,
    palette,
  };
  lastAppliedThemeKey = key;
  lastAppliedThemeState = state;
  return state;
}

/**
 * Resolve and apply live Catppuccin theming from `ExtensionSettings`.
 */
export function applySettingsTheme(
  settings: ExtensionSettings,
  prefersDark = detectSystemPrefersDark(),
): UiThemeState {
  const flavor = resolveUiFlavor(settings, prefersDark);
  return applyUiTheme({
    flavor,
    accent: settings.accent,
    oledCrust: settings.oledCrust,
  });
}

/**
 * Watch for live OS light/dark color-scheme changes.
 */
export function watchSystemColorScheme(
  onChange: (prefersDark: boolean) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }

  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const listener = (event: MediaQueryListEvent): void => {
    onChange(event.matches);
  };

  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', listener);
    return () => {
      mediaQuery.removeEventListener('change', listener);
    };
  }

  return () => {};
}

function parseBoolParam(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return undefined;
}

/**
 * Parse optional preview query parameters (e.g. `?flavor=latte&accent=blue`)
 * for standalone HTML preview & automated visual testing.
 */
export function parsePreviewQueryOverrides(
  search = typeof window !== 'undefined' ? window.location.search : '',
): PreviewQueryOverrides {
  if (!search) {
    return {};
  }
  const params = new URLSearchParams(search);
  const rawFlavor = params.get('flavor')?.trim().toLowerCase();
  const rawAccent = params.get('accent')?.trim().toLowerCase();
  const rawOled = parseBoolParam(params.get('oled'));
  const rawAuto = parseBoolParam(params.get('auto'));
  const rawIcons = parseBoolParam(params.get('icons'));
  const rawTab = params.get('tab')?.trim().toLowerCase() || undefined;
  const rawHost = params.get('host')?.trim().toLowerCase() || undefined;
  const rawEngine = params.get('engine')?.trim().toLowerCase();

  const engine =
    rawEngine === 'curated' || rawEngine === 'adaptive' || rawEngine === 'off'
      ? rawEngine
      : undefined;

  return {
    flavor: isFlavorId(rawFlavor) ? rawFlavor : undefined,
    accent: isAccentId(rawAccent) ? rawAccent : undefined,
    oledCrust: rawOled,
    autoSystemTheme: rawAuto,
    icons: rawIcons,
    tab: rawTab,
    host: rawHost,
    engine,
  };
}

/**
 * Apply URL query overrides to settings when running outside an extension context.
 */
export function applyStandaloneQueryOverrides(
  settings: ExtensionSettings,
  search?: string,
): { readonly settings: ExtensionSettings; readonly query: PreviewQueryOverrides } {
  const query = parsePreviewQueryOverrides(search);
  if (isExtensionContext()) {
    return { settings, query };
  }

  const next: ExtensionSettings = {
    ...settings,
    flavor: query.flavor ?? settings.flavor,
    accent: query.accent ?? settings.accent,
    oledCrust: query.oledCrust ?? settings.oledCrust,
    autoSystemTheme:
      query.autoSystemTheme !== undefined
        ? query.autoSystemTheme
        : query.flavor !== undefined
          ? false
          : settings.autoSystemTheme,
    fileExplorerIcons:
      query.icons === true
        ? enableAllFileExplorerIcons(settings.fileExplorerIcons)
        : query.icons === false
          ? disableAllFileExplorerIcons(settings.fileExplorerIcons)
          : settings.fileExplorerIcons,
  };

  return { settings: next, query };
}
