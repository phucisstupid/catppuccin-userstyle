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

/**
 * Apply a specific Catppuccin flavor & accent immediately to `document.documentElement`.
 */
export function applyUiTheme(options: {
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust?: boolean;
}): UiThemeState {
  const oledCrust = Boolean(options.oledCrust);
  const palette = getFlavorPalette(options.flavor, oledCrust);
  const vars = getPaletteCssVariables(options.flavor, options.accent, oledCrust);
  const root = document.documentElement;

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
  root.dataset.ctpOled = oledCrust && isDark ? 'true' : 'false';

  return {
    flavor: options.flavor,
    accent: options.accent,
    oledCrust: oledCrust && isDark,
    palette,
  };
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

/**
 * Format byte count cleanly for compact telemetry readouts (e.g. `9.2 KB`).
 */
export function formatTelemetryKb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0.0 KB';
  }
  const kb = bytes / 1024;
  return `${Math.max(0.1, kb).toFixed(1)} KB`;
}

/**
 * Format millisecond timing cleanly for telemetry readouts (e.g. `1.4 ms`).
 */
export function formatTelemetryMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '0.0 ms';
  }
  return `${ms.toFixed(1)} ms`;
}

/**
 * Build an accessible miniature Catppuccin palette dot strip (base, surface1, text, accent)
 * for a given flavor so flavor pills preview their real colors.
 */
export function getFlavorPreviewColors(
  flavor: FlavorId,
  accent: AccentId,
  oledCrust = false,
): readonly [string, string, string, string] {
  const palette = getFlavorPalette(flavor, oledCrust);
  return [
    palette.colors.base.hex,
    palette.colors.surface1.hex,
    palette.colors.text.hex,
    palette.colors[accent].hex,
  ];
}
