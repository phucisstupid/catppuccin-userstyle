/**
 * Curated Style Loader, SPA Short-Circuit Guard & Scrollbars/Selection Composition.
 *
 * Responsibilities:
 * - Composes fetched curated CSS with optional theme-only Catppuccin scrollbars &
 *   text selection rules (resolved directly from the active flavor palette so both
 *   Options toggles work reliably across all 130 curated sites — zero invented UI!).
 * - Tracks the active mounted curated render key (`styleIds + urlBucket + flavor +
 *   accent + oled + scrollbars + selection + customCssHash`) so same-section SPA
 *   navigations short-circuit with ZERO `GET_STYLE_CSS` IPC and ZERO DOM rewrites.
 */

import { getFlavorPalette } from '../shared/palette';
import type {
  AccentId,
  EffectiveSiteConfig,
  ExtResponseFor,
  FlavorId,
} from '../shared/types';
import { buildUserCustomCss, composeUpstreamThemeCss } from './base-css';

export interface StyleCssRequestParams {
  readonly styleIds: readonly string[];
  readonly url: string;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust?: boolean;
}

export interface CuratedRenderKeyFields {
  readonly styleIds: readonly string[];
  readonly urlBucket: string;
  readonly flavor: FlavorId;
  readonly accent: AccentId;
  readonly oledCrust: boolean;
  readonly customScrollbars: boolean;
  readonly customSelection: boolean;
  readonly customCssHash: string;
}

/**
 * Deterministic key representing a fully-rendered curated stylesheet state.
 * Unchanged keys across SPA navigations short-circuit `GET_STYLE_CSS` IPC completely.
 */
export function buildCuratedRenderKey(fields: CuratedRenderKeyFields): string {
  return (
    `${fields.styleIds.join(',')}|${fields.urlBucket}|${fields.flavor}|` +
    `${fields.accent}|${fields.oledCrust ? 1 : 0}|` +
    `${fields.customScrollbars ? 1 : 0}${fields.customSelection ? 1 : 0}|` +
    `${fields.customCssHash}`
  );
}

/**
 * Emit strictly theme-only Catppuccin scrollbar colors using direct resolved hex values
 * (works across all 130 curated sites without requiring `--ctp-*` tokens, changes ZERO
 * layout geometry, themes the root viewport scrollbar on both Chrome 121+ and Firefox 140+,
 * and resets `scrollbar-color:auto` on `:where(body)` under `@supports selector(::-webkit-scrollbar)`
 * so Chromium nested carousels/rails using `::-webkit-scrollbar{display:none|width:0}` stay hidden).
 */
export function buildCuratedScrollbarsCss(
  config: Pick<EffectiveSiteConfig, 'flavor' | 'oledCrust'>,
): string {
  const { colors } = getFlavorPalette(config.flavor, config.oledCrust);
  const track = colors.mantle.hex;
  const thumb = colors.surface1.hex;
  const thumbHover = colors.surface2.hex;
  const thumbActive = colors.overlay0.hex;
  return (
    `:where(:root){scrollbar-color:${thumb} ${track};}` +
    `@supports selector(::-webkit-scrollbar){:where(body){scrollbar-color:auto;}}` +
    `::-webkit-scrollbar-track{background-color:${track};}` +
    `::-webkit-scrollbar-thumb{background-color:${thumb};}` +
    `::-webkit-scrollbar-thumb:hover{background-color:${thumbHover};}` +
    `::-webkit-scrollbar-thumb:active{background-color:${thumbActive};}` +
    `::-webkit-scrollbar-corner{background-color:${track};}`
  );
}

/**
 * Emit lightweight, self-contained Catppuccin selection CSS using direct resolved
 * accent/text colors so the "Custom selection" setting applies across all 130 curated sites.
 */
export function buildCuratedSelectionCss(
  config: Pick<EffectiveSiteConfig, 'flavor' | 'accent' | 'oledCrust'>,
): string {
  const palette = getFlavorPalette(config.flavor, config.oledCrust);
  const accentRgb = palette.colors[config.accent].rgb;
  const bg = `rgba(${accentRgb[0]},${accentRgb[1]},${accentRgb[2]},${palette.dark ? 0.34 : 0.3})`;
  const fg = palette.colors.text.hex;
  return (
    `::selection{background-color:${bg};color:${fg};}` +
    `::-moz-selection{background-color:${bg};color:${fg};}`
  );
}

/**
 * Compose a curated site's compiled stylesheet with optional user scrollbars,
 * text selection, and per-site `customCss` (always last in cascade).
 */
export function composeCuratedThemeCss(
  rawBundleCss: string,
  config: Pick<
    EffectiveSiteConfig,
    | 'flavor'
    | 'accent'
    | 'oledCrust'
    | 'customScrollbars'
    | 'customSelection'
    | 'customCss'
  >,
): string {
  const base = composeUpstreamThemeCss(rawBundleCss);
  if (!base) {
    return buildUserCustomCss(config.customCss);
  }

  const parts: string[] = [base];
  if (config.customScrollbars) {
    parts.push(buildCuratedScrollbarsCss(config));
  }
  if (config.customSelection) {
    parts.push(buildCuratedSelectionCss(config));
  }
  const userCss = buildUserCustomCss(config.customCss);
  if (userCss) {
    parts.push(userCss);
  }

  return parts.length === 1 ? base : parts.join('\n');
}

export class CuratedStyleLoader {
  private readonly fetchStyleCssFn: (
    params: StyleCssRequestParams,
  ) => Promise<ExtResponseFor<'GET_STYLE_CSS'>>;

  private mountedRenderKey: string | null = null;
  private mountedStyleIdsKey: string | null = null;

  constructor(
    fetchStyleCssFn: (
      params: StyleCssRequestParams,
    ) => Promise<ExtResponseFor<'GET_STYLE_CSS'>>,
  ) {
    this.fetchStyleCssFn = fetchStyleCssFn;
  }

  public isMountedWithRenderKey(renderKey: string): boolean {
    return this.mountedRenderKey !== null && this.mountedRenderKey === renderKey;
  }

  public hasMountedStyleIds(styleIdsKey: string): boolean {
    return (
      this.mountedStyleIdsKey !== null &&
      this.mountedStyleIdsKey === styleIdsKey
    );
  }

  public markMounted(renderKey: string, styleIdsKey: string): void {
    this.mountedRenderKey = renderKey;
    this.mountedStyleIdsKey = styleIdsKey;
  }

  public reset(): void {
    this.mountedRenderKey = null;
    this.mountedStyleIdsKey = null;
  }

  public async fetchComposedCss(
    params: StyleCssRequestParams,
    config: Pick<
      EffectiveSiteConfig,
      | 'flavor'
      | 'accent'
      | 'oledCrust'
      | 'customScrollbars'
      | 'customSelection'
      | 'customCss'
    >,
  ): Promise<{ readonly ok: true; readonly css: string } | { readonly ok: false }> {
    let res: ExtResponseFor<'GET_STYLE_CSS'>;
    try {
      res = await this.fetchStyleCssFn(params);
    } catch {
      return { ok: false };
    }

    if (!res.ok || !res.css || res.css.trim().length === 0) {
      return { ok: false };
    }

    return {
      ok: true,
      css: composeCuratedThemeCss(res.css, config),
    };
  }
}
