/**
 * Default settings, schema constants, and rule factory helpers.
 */

import {
  cloneFileExplorerIconsConfig,
  createDefaultFileExplorerIconsConfig,
} from './file-icons';
import type {
  DeepReadonly,
  EngineMode,
  ExtensionSettings,
  SiteRule,
} from './types';

export const SETTINGS_VERSION = 1;

export const STORAGE_KEY = 'catppuccin_settings';

export const EXPORT_SCHEMA = 'catppuccin-web-theme-settings';

export const MAX_CUSTOM_CSS_BYTES = 65_536; // 64 KiB per site rule
export const MAX_IMPORT_JSON_BYTES = 524_288; // 512 KiB total settings file
export const MAX_CUSTOM_ICON_DOMAINS = 128; // Max self-hosted domains for File Explorer Icons

export const ENGINE_MODES: readonly EngineMode[] = [
  'auto',
  'curated',
  'adaptive',
  'off',
] as const;

const ENGINE_MODE_SET: ReadonlySet<string> = new Set(ENGINE_MODES);

export function isEngineMode(value: unknown): value is EngineMode {
  return typeof value === 'string' && ENGINE_MODE_SET.has(value);
}

const DEFAULT_FILE_EXPLORER_ICONS = createDefaultFileExplorerIconsConfig();

export const DEFAULT_SETTINGS: DeepReadonly<ExtensionSettings> = Object.freeze({
  globalEnabled: true,
  flavor: 'mocha',
  autoSystemTheme: false,
  lightFlavor: 'latte',
  darkFlavor: 'mocha',
  accent: 'mauve',
  oledCrust: false,
  customScrollbars: true,
  customSelection: true,
  adaptiveFallback: false,
  adaptiveContrastBoost: true,
  preserveMedia: true,
  disabledAdapters: Object.freeze([]),
  siteRules: Object.freeze({}),
  fileExplorerIcons: Object.freeze({
    ...DEFAULT_FILE_EXPLORER_ICONS,
    providers: Object.freeze({
      ...DEFAULT_FILE_EXPLORER_ICONS.providers,
    }),
    customDomains: Object.freeze([]),
  }),
  version: SETTINGS_VERSION,
});

/**
 * Returns a fresh mutable deep copy of the default settings.
 */
export function createDefaultSettings(): ExtensionSettings {
  return {
    ...DEFAULT_SETTINGS,
    disabledAdapters: [],
    siteRules: {},
    fileExplorerIcons: cloneFileExplorerIconsConfig(
      DEFAULT_SETTINGS.fileExplorerIcons,
    ),
  };
}

/**
 * Create a normalized SiteRule with defaults filled in.
 */
export function createDefaultSiteRule(
  hostname: string,
  overrides: Partial<Omit<SiteRule, 'hostname'>> = {},
): SiteRule {
  const rule: SiteRule = {
    hostname,
    enabled: overrides.enabled ?? true,
    mode: overrides.mode ?? 'auto',
  };
  if (overrides.flavor !== undefined) {
    rule.flavor = overrides.flavor;
  }
  if (overrides.accent !== undefined) {
    rule.accent = overrides.accent;
  }
  if (overrides.customCss !== undefined) {
    rule.customCss = overrides.customCss;
  }
  return rule;
}
