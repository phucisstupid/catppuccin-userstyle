/**
 * Shared TypeScript contracts for the Catppuccin Web Theme MV3 extension.
 * Zero runtime overhead — pure type definitions imported by core, content,
 * adapters, background, and UI modules.
 */

export type FlavorId = 'latte' | 'frappe' | 'macchiato' | 'mocha';

export type AccentId =
  | 'rosewater'
  | 'flamingo'
  | 'pink'
  | 'mauve'
  | 'red'
  | 'maroon'
  | 'peach'
  | 'yellow'
  | 'green'
  | 'teal'
  | 'sky'
  | 'sapphire'
  | 'blue'
  | 'lavender';

export type BaseColorId =
  | 'text'
  | 'subtext1'
  | 'subtext0'
  | 'overlay2'
  | 'overlay1'
  | 'overlay0'
  | 'surface2'
  | 'surface1'
  | 'surface0'
  | 'base'
  | 'mantle'
  | 'crust';

export type ColorId = AccentId | BaseColorId;

export type RgbTuple = readonly [number, number, number];

export interface ColorDefinition {
  readonly id: ColorId;
  readonly name: string;
  readonly hex: string;
  readonly rgb: RgbTuple;
  readonly isAccent: boolean;
}

export interface FlavorPalette {
  readonly id: FlavorId;
  readonly name: string;
  readonly dark: boolean;
  readonly colors: Readonly<Record<ColorId, ColorDefinition>>;
}

export type EngineMode = 'auto' | 'curated' | 'adaptive' | 'off';

export type ActiveEngine = 'curated' | 'adaptive' | 'off';

export interface SiteRule {
  hostname: string;
  enabled: boolean;
  mode: EngineMode;
  flavor?: FlavorId;
  accent?: AccentId;
  customCss?: string;
}

export type FileExplorerProviderId =
  | 'github'
  | 'gitlab'
  | 'gitea'
  | 'forgejo'
  | 'bitbucket'
  | 'tangled'
  | 'sourcehut';

export interface FileExplorerIconsConfig {
  enabled: boolean;
  providers: Record<FileExplorerProviderId, boolean>;
  specificFolders: boolean;
  monochrome: boolean;
  customDomains: string[];
}

export interface FileIconsAssociationsDirect {
  readonly fileNames: Readonly<Record<string, string>>;
  readonly fileExtensions: Readonly<Record<string, string>>;
  readonly folderNames: Readonly<Record<string, string>>;
  readonly languageIds: Readonly<Record<string, string>>;
}

export type InvertedAssociationMap = Readonly<
  Record<string, string | readonly string[]>
>;

export interface FileIconsAssociationsInverted {
  readonly fileNames: InvertedAssociationMap;
  readonly fileExtensions: InvertedAssociationMap;
  readonly folderNames: InvertedAssociationMap;
  readonly languageIds: InvertedAssociationMap;
}

export interface FileIconsPack {
  readonly version: 1 | 2;
  readonly iconCount: number;
  readonly icons: Readonly<Record<string, string>>;
  readonly viewBoxes?: Readonly<Record<string, string>>;
  readonly associations:
    | FileIconsAssociationsDirect
    | FileIconsAssociationsInverted;
}

export interface ExtensionSettings {
  globalEnabled: boolean;
  flavor: FlavorId;
  autoSystemTheme: boolean;
  lightFlavor: FlavorId;
  darkFlavor: FlavorId;
  accent: AccentId;
  oledCrust: boolean;
  customScrollbars: boolean;
  customSelection: boolean;
  adaptiveFallback: boolean;
  adaptiveContrastBoost: boolean;
  preserveMedia: boolean;
  disabledAdapters: string[];
  siteRules: Record<string, SiteRule>;
  fileExplorerIcons: FileExplorerIconsConfig;
  version: number;
}

export type AdapterCategory =
  | 'code'
  | 'social'
  | 'media'
  | 'search'
  | 'knowledge'
  | 'ai'
  | 'productivity'
  | 'other';

export type StyleMatchRuleType = 'domain' | 'url-prefix' | 'url' | 'regexp';

export interface StyleMatchRule {
  readonly type: StyleMatchRuleType;
  readonly value: string;
}

export interface CompiledStyleSection {
  readonly rules: readonly StyleMatchRule[];
  readonly template: string;
}

export interface CompiledStyleTemplateGroup {
  readonly sections: readonly CompiledStyleSection[];
  readonly flavorSlotCount: number;
  readonly flavorSlots: Readonly<Partial<Record<FlavorId, readonly string[]>>>;
  readonly accentSlots?: Readonly<
    Partial<Record<FlavorId, Readonly<Record<AccentId, readonly string[]>>>>
  >;
}

export interface CompiledStyleBundle {
  readonly version: 1 | 2;
  readonly id: string;
  readonly shared?: readonly string[];
  readonly flavorGroup: Readonly<Record<FlavorId, number>>;
  readonly groups: readonly CompiledStyleTemplateGroup[];
}

export interface SiteAdapterMetadata {
  readonly id: string;
  readonly name: string;
  readonly category: AdapterCategory;
  readonly hosts: readonly string[];
  readonly description: string;
  readonly supportsLight: boolean;
  readonly source?: 'upstream' | 'custom';
  readonly caveat?: string;
  readonly overlayOnly?: boolean;
  readonly matchRules?: readonly StyleMatchRule[];
  readonly upstreamRef?: string;
}

export interface EffectiveSiteConfig {
  readonly hostname: string;
  readonly enabled: boolean;
  readonly mode: EngineMode;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly isDark: boolean;
  readonly oledCrust: boolean;
  readonly customScrollbars: boolean;
  readonly customSelection: boolean;
  readonly adaptiveFallback: boolean;
  readonly adaptiveContrastBoost: boolean;
  readonly preserveMedia: boolean;
  readonly customCss: string;
  readonly matchedRuleHost: string | null;
  readonly disabledAdapters: readonly string[];
  readonly fileExplorerIcons: FileExplorerIconsConfig;
}

export interface AdapterRenderContext {
  readonly hostname: string;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly isDark: boolean;
  readonly oledCrust: boolean;
  readonly palette: FlavorPalette;
  readonly settings: ExtensionSettings;
  readonly effectiveConfig: EffectiveSiteConfig;
}

export interface SiteAdapter extends SiteAdapterMetadata {
  readonly match?: (host: string) => boolean;
  readonly css: string | ((ctx: AdapterRenderContext) => string);
}

export interface PageDiagnostics {
  hostname: string;
  enabled: boolean;
  activeEngine: ActiveEngine;
  adapterId: string | null;
  adapterName: string | null;
  adapterUpstreamRef?: string;
  adapterCaveat?: string;
  matchedStyleIds?: string[];
  matchedStyleNames?: string[];
  flavor: FlavorId;
  accent: AccentId;
  injectionMs: number;
  styleBytes: number;
  adaptiveNodesStyled: number;
  fileIconsCount?: number;
  fileIconsProvider?: FileExplorerProviderId | 'custom' | null;
}

// ---------------------------------------------------------------------------
// Extension Messaging Protocol
// ---------------------------------------------------------------------------

export type ExtMessage =
  | { readonly type: 'GET_SETTINGS' }
  | {
      readonly type: 'UPDATE_SETTINGS';
      readonly patch: Partial<ExtensionSettings>;
      readonly replace?: boolean;
    }
  | { readonly type: 'GET_TAB_DIAGNOSTICS'; readonly tabId?: number }
  | {
      readonly type: 'REAPPLY_THEME';
      readonly tabId?: number;
      readonly settings?: ExtensionSettings;
    }
  | {
      readonly type: 'TOGGLE_SITE';
      readonly hostname?: string;
      readonly tabId?: number;
      readonly enabled?: boolean;
    }
  | { readonly type: 'GET_ADAPTERS' }
  | { readonly type: 'EXPORT_SETTINGS' }
  | { readonly type: 'IMPORT_SETTINGS'; readonly json: string }
  | {
      readonly type: 'INSERT_CSS_FALLBACK';
      readonly css: string;
      readonly previousCss?: string;
      readonly origin?: 'AUTHOR' | 'USER';
    }
  | {
      readonly type: 'REMOVE_CSS_FALLBACK';
      readonly previousCss?: string;
      readonly origin?: 'AUTHOR' | 'USER';
    }
  | {
      readonly type: 'GET_STYLE_CSS';
      readonly styleIds: readonly string[];
      readonly url: string;
      readonly flavor: FlavorId;
      readonly accent: AccentId;
      readonly oledCrust?: boolean;
    }
  | { readonly type: 'GET_FILE_ICONS_PACK' };

export type ExtMessageType = ExtMessage['type'];

export interface ExtErrorResponse {
  readonly ok: false;
  readonly error: string;
}

export interface ExtResponseSuccessMap {
  GET_SETTINGS: { readonly ok: true; readonly settings: ExtensionSettings };
  UPDATE_SETTINGS: { readonly ok: true; readonly settings: ExtensionSettings };
  GET_TAB_DIAGNOSTICS: {
    readonly ok: true;
    readonly diagnostics: PageDiagnostics | null;
  };
  REAPPLY_THEME: {
    readonly ok: true;
    readonly diagnostics?: PageDiagnostics | null;
  };
  TOGGLE_SITE: {
    readonly ok: true;
    readonly hostname: string;
    readonly enabled: boolean;
    readonly settings: ExtensionSettings;
  };
  GET_ADAPTERS: {
    readonly ok: true;
    readonly adapters: SiteAdapterMetadata[];
  };
  EXPORT_SETTINGS: {
    readonly ok: true;
    readonly json: string;
    readonly settings: ExtensionSettings;
  };
  IMPORT_SETTINGS: {
    readonly ok: true;
    readonly settings: ExtensionSettings;
  };
  INSERT_CSS_FALLBACK: {
    readonly ok: true;
    readonly bytes: number;
  };
  REMOVE_CSS_FALLBACK: {
    readonly ok: true;
    readonly removed: boolean;
  };
  GET_STYLE_CSS: {
    readonly ok: true;
    readonly css: string;
    readonly renderMs: number;
    readonly bytes: number;
  };
  GET_FILE_ICONS_PACK: {
    readonly ok: true;
    readonly pack: FileIconsPack;
  };
}

export type ExtResponseFor<T extends ExtMessageType> =
  | ExtResponseSuccessMap[T]
  | ExtErrorResponse;

export type ExtResponse = ExtResponseFor<ExtMessageType>;

declare global {
  /** Build-time extension version injected by `scripts/build.ts` via esbuild `define`. */
  const __EXT_VERSION__: string | undefined;
}
