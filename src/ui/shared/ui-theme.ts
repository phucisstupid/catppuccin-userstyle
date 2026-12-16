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
  contrastRatio,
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
  RgbTuple,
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

const WHITE_RGB: RgbTuple = [255, 255, 255];
const DARK_INK_RGB: RgbTuple = [17, 17, 27]; // Catppuccin Mocha crust (#11111b)
const MIN_AA_CONTRAST = 4.5;
const TARGET_LINK_CONTRAST = 4.75;

function blendRgb(fg: RgbTuple, bg: RgbTuple, alpha: number): [number, number, number] {
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function rgbToHex(rgb: RgbTuple): string {
  return `#${rgb
    .map((v) =>
      Math.max(0, Math.min(255, Math.round(v)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/**
 * Pick the highest-contrast button/badge/swatch foreground (`#ffffff` vs `#11111b`)
 * for any Catppuccin flavor + accent pair (guaranteed >= 4.77:1 across all 56 pairs).
 */
export function computeAccessibleAccentFg(
  palette: FlavorPalette,
  accent: AccentId,
): '#ffffff' | '#11111b' {
  const accentRgb = palette.colors[accent].rgb;
  const whiteRatio = contrastRatio(accentRgb, WHITE_RGB);
  const darkRatio = contrastRatio(accentRgb, DARK_INK_RGB);
  return whiteRatio >= darkRatio ? '#ffffff' : '#11111b';
}

/**
 * Compute a WCAG 2.1 AA (>= 4.5:1) link/action text color preserving the active
 * Catppuccin accent hue across `--ctp-base`, grouped card surfaces, and their
 * alpha-composited `--ui-accent-soft` hover states (`.link-btn:hover`).
 */
export function computeAccessibleLinkColor(
  palette: FlavorPalette,
  accent: AccentId,
): string {
  const accentDef = palette.colors[accent];
  const baseRgb = palette.colors.base.rgb;
  const groupRgb = palette.dark
    ? blendRgb(palette.colors.surface0.rgb, baseRgb, 0.38)
    : blendRgb(WHITE_RGB, baseRgb, 0.68);
  const softAlpha = palette.dark ? 0.16 : 0.13;
  const hoverBaseRgb = blendRgb(accentDef.rgb, baseRgb, softAlpha);
  const hoverGroupRgb = blendRgb(accentDef.rgb, groupRgb, softAlpha);

  const minContrastAcrossSurfaces = (candidate: RgbTuple): number =>
    Math.min(
      contrastRatio(candidate, baseRgb),
      contrastRatio(candidate, groupRgb),
      contrastRatio(candidate, hoverBaseRgb),
      contrastRatio(candidate, hoverGroupRgb),
    );

  if (minContrastAcrossSurfaces(accentDef.rgb) >= MIN_AA_CONTRAST) {
    return accentDef.hex;
  }

  const target = palette.dark ? WHITE_RGB : DARK_INK_RGB;
  let lo = 0;
  let hi = 1;
  let bestRgb: RgbTuple = target;

  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    const candidate = blendRgb(target, accentDef.rgb, mid);
    if (minContrastAcrossSurfaces(candidate) >= TARGET_LINK_CONTRAST) {
      hi = mid;
      bestRgb = candidate;
    } else {
      lo = mid;
    }
  }

  return rgbToHex(bestRgb);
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
    '--ui-accent-fg',
    computeAccessibleAccentFg(palette, options.accent),
  );
  root.style.setProperty(
    '--ui-link-text',
    computeAccessibleLinkColor(palette, options.accent),
  );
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
