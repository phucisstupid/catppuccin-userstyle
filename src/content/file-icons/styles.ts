/**
 * Flavor-Synced File Explorer Icon CSS Generation & Incremental Stylesheet Manager.
 *
 * Emits static platform rules once per provider and per-icon CSS variable blocks
 * (`--catppuccin-icon` / `--catppuccin-icon-open`) lazily only for icon keys
 * actually visible on the current page, appending new icon rules incrementally via
 * `styleEl.sheet.insertRule()` without rebuilding or reparsing existing CSS.
 */

import { renderFileIconSvg, svgToDataUri } from '../../shared/file-icons';
import type { FileIconsPack, FlavorId } from '../../shared/types';
import {
  detectPageNonce,
  isStyleBlockedByCsp,
  STYLE_MANAGED_ATTR,
} from '../injector';
import {
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  type ReplacementSelectorSet,
} from './providers';

export const FILE_ICONS_STYLE_ID = 'ctp-file-icons-style';
export const ICON_CSS_VAR = '--catppuccin-icon';
export const OPEN_ICON_CSS_VAR = '--catppuccin-icon-open';

const ownHas = Object.prototype.hasOwnProperty;

function buildIconTargetSelector(
  rowSelector: string,
  rowQualifier: string,
  iconSelector: string,
  pseudo: string,
): string {
  const trimmedIcon = iconSelector.trim();
  if (trimmedIcon.startsWith('>')) {
    return `:is(${rowSelector})${rowQualifier} ${trimmedIcon}${pseudo}`;
  }
  return `:is(${rowSelector})${rowQualifier} :is(${trimmedIcon})${pseudo}`;
}

/**
 * Emit the static platform CSS rules painting matched icon elements via
 * `--catppuccin-icon` / `--catppuccin-icon-open` without mutating child DOM nodes.
 */
export function buildPlatformIconCss(
  replacements: readonly ReplacementSelectorSet[],
): string {
  const blocks: string[] = [];

  for (let i = 0; i < replacements.length; i++) {
    const r = replacements[i]!;
    const pseudo = r.pseudo ?? '';
    const iconSel = buildIconTargetSelector(
      r.row,
      `[${FILE_ICONS_ATTR}]`,
      r.icon,
      pseudo,
    );

    if (r.pseudo) {
      blocks.push(
        `${iconSel}{content:'' !important;display:inline-block;background:var(${ICON_CSS_VAR}) center / contain no-repeat !important;}`,
      );
    } else {
      blocks.push(
        `${iconSel}{background:var(${ICON_CSS_VAR}) center / contain no-repeat !important;}` +
          `${iconSel} > *{display:none !important;}` +
          `${iconSel}::before,${iconSel}::after{content:none !important;}`,
      );
    }

    if (r.open) {
      const openByAttr = buildIconTargetSelector(
        r.row,
        `[${FILE_ICONS_ATTR}][${FILE_ICONS_OPEN_ATTR}="1"]`,
        r.icon,
        pseudo,
      );
      const openBySel = buildIconTargetSelector(
        r.row,
        `[${FILE_ICONS_ATTR}]:is(${r.open})`,
        r.icon,
        pseudo,
      );
      blocks.push(
        `${openByAttr}{background-image:var(${OPEN_ICON_CSS_VAR},var(${ICON_CSS_VAR})) !important;}`,
      );
      blocks.push(
        `${openBySel}{background-image:var(${OPEN_ICON_CSS_VAR},var(${ICON_CSS_VAR})) !important;}`,
      );
    }

    if (r.styles) {
      blocks.push(r.styles);
    }
  }

  return blocks.join('\n');
}

/**
 * Generate the per-icon CSS variable declaration block with all `var(--vscode-ctp-*)`
 * (or Schema v2 `~0`..`~f`) tokens resolved to the active Catppuccin flavor hex.
 */
export function buildIconVariableRule(
  pack: FileIconsPack,
  iconName: string,
  flavor: FlavorId,
  monochrome: boolean,
): string {
  const resolvedName = ownHas.call(pack.icons, iconName) ? iconName : '_file';
  const rawSvg = pack.icons[resolvedName];
  if (!rawSvg) {
    return '';
  }

  const baseViewBox =
    pack.viewBoxes && ownHas.call(pack.viewBoxes, resolvedName)
      ? pack.viewBoxes[resolvedName]
      : undefined;
  const baseUri = svgToDataUri(
    renderFileIconSvg(rawSvg, flavor, monochrome, baseViewBox),
  );
  let decls = `${ICON_CSS_VAR}:url("${baseUri}");`;

  const openName = `${iconName}_open`;
  if (ownHas.call(pack.icons, openName)) {
    const openSvg = pack.icons[openName];
    if (openSvg) {
      const openViewBox =
        pack.viewBoxes && ownHas.call(pack.viewBoxes, openName)
          ? pack.viewBoxes[openName]
          : undefined;
      const openUri = svgToDataUri(
        renderFileIconSvg(openSvg, flavor, monochrome, openViewBox),
      );
      decls += `${OPEN_ICON_CSS_VAR}:url("${openUri}");`;
    }
  }

  return `[${FILE_ICONS_ATTR}="${iconName}"]{${decls}}`;
}

/**
 * Manages the `<style id="ctp-file-icons-style">` element with incremental
 * `CSSStyleSheet.insertRule()` append and strict-CSP fallback delegation.
 */
export class FileIconsStyleSheetManager {
  private readonly doc: Document;
  private readonly onCspFallbackCss?: (css: string) => void;

  private platformCss = '';
  private iconRulesMap = new Map<string, string>();
  private styleEl: HTMLStyleElement | null = null;
  private currentCss = '';
  private usingCspFallback = false;
  private cssomDirty = false;

  constructor(doc: Document, onCspFallbackCss?: (css: string) => void) {
    this.doc = doc;
    this.onCspFallbackCss = onCspFallbackCss;
  }

  public setPlatformCss(css: string): void {
    this.platformCss = css;
    this.iconRulesMap.clear();
  }

  public clearIconRules(): void {
    this.iconRulesMap.clear();
  }

  public setIconRule(iconName: string, rule: string): void {
    this.iconRulesMap.set(iconName, rule);
  }

  public getCurrentCss(): string {
    return this.currentCss;
  }

  public getStyleElement(): HTMLStyleElement | null {
    return this.styleEl;
  }

  public isUsingCspFallback(): boolean {
    return this.usingCspFallback;
  }

  public ensureMounted(): void {
    if (!this.currentCss) {
      return;
    }
    if (!this.usingCspFallback && (!this.styleEl || !this.styleEl.isConnected)) {
      this.mountStyleCss(this.currentCss);
    }
  }

  /**
   * Append newly discovered icon rules incrementally via `sheet.insertRule()`
   * without rebuilding or reparsing the existing `<style>` stylesheet.
   */
  public applyPendingRules(
    newRules: readonly string[],
    forceFullRebuild: boolean,
  ): void {
    if (
      forceFullRebuild ||
      !this.currentCss ||
      this.usingCspFallback ||
      !this.styleEl ||
      !this.styleEl.isConnected
    ) {
      this.flush();
      return;
    }

    if (newRules.length === 0) {
      return;
    }

    const sheet = this.styleEl.sheet;
    if (sheet) {
      try {
        for (let i = 0; i < newRules.length; i++) {
          sheet.insertRule(newRules[i]!, sheet.cssRules.length);
          this.cssomDirty = true;
        }
        this.currentCss = `${this.currentCss}\n${newRules.join('\n')}`;
        return;
      } catch {
        // Fall through to full textContent update if sheet.insertRule is unsupported.
      }
    }

    this.flush();
  }

  public flush(): void {
    const parts: string[] = [];
    if (this.platformCss) {
      parts.push(this.platformCss);
    }
    for (const rule of this.iconRulesMap.values()) {
      parts.push(rule);
    }
    const nextCss = parts.join('\n');

    if (
      nextCss === this.currentCss &&
      (this.usingCspFallback || (this.styleEl && this.styleEl.isConnected))
    ) {
      return;
    }

    this.currentCss = nextCss;
    this.mountStyleCss(nextCss);
  }

  public teardown(): void {
    this.removeStyleElement();
    if (this.usingCspFallback) {
      this.usingCspFallback = false;
      this.onCspFallbackCss?.('');
    }
    this.platformCss = '';
    this.iconRulesMap.clear();
    this.currentCss = '';
  }

  private mountStyleCss(css: string): void {
    if (!css.trim()) {
      this.removeStyleElement();
      if (this.usingCspFallback) {
        this.usingCspFallback = false;
        this.onCspFallbackCss?.('');
      }
      return;
    }

    if (this.usingCspFallback && this.onCspFallbackCss) {
      this.removeStyleElement();
      this.onCspFallbackCss(css);
      return;
    }

    const target = this.doc.head ?? this.doc.documentElement;
    if (!target) {
      return;
    }

    let styleEl = this.styleEl;
    if (!styleEl || !styleEl.isConnected) {
      const existing = this.doc.getElementById(FILE_ICONS_STYLE_ID);
      if (existing && existing.tagName.toUpperCase() === 'STYLE') {
        styleEl = existing as HTMLStyleElement;
      } else {
        styleEl = this.doc.createElement('style');
        styleEl.id = FILE_ICONS_STYLE_ID;
        styleEl.setAttribute(STYLE_MANAGED_ATTR, '1');
        const nonce = detectPageNonce(this.doc);
        if (nonce) {
          styleEl.setAttribute('nonce', nonce);
          try {
            (styleEl as HTMLStyleElement & { nonce?: string }).nonce = nonce;
          } catch {
            // Ignore read-only nonce IDL property in restricted environments.
          }
        }
        target.appendChild(styleEl);
      }
      this.styleEl = styleEl;
    }

    if (this.cssomDirty || styleEl.textContent !== css) {
      styleEl.textContent = css;
      this.cssomDirty = false;
    }

    if (this.onCspFallbackCss && isStyleBlockedByCsp(styleEl, css)) {
      this.usingCspFallback = true;
      this.removeStyleElement();
      this.onCspFallbackCss(css);
    }
  }

  private removeStyleElement(): void {
    this.cssomDirty = false;
    if (this.styleEl) {
      this.styleEl.parentNode?.removeChild(this.styleEl);
      this.styleEl = null;
    }
    const stray = this.doc.getElementById(FILE_ICONS_STYLE_ID);
    if (stray && stray.getAttribute(STYLE_MANAGED_ATTR) === '1') {
      stray.parentNode?.removeChild(stray);
    }
  }
}
