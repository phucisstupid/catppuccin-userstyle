/**
 * Shared CSS generation, minification, scrollbar, selection, and
 * media-preservation utilities for curated Catppuccin site adapters.
 *
 * Every `--ctp-*` reference in this file is guaranteed to be emitted by
 * `src/shared/palette.ts`.
 */

import type { ColorId } from '../shared/types';

/**
 * Minify CSS safely without corrupting quoted strings, `calc()` expressions,
 * descendant pseudo-selectors (`div :not(...)`), or at-rule spacing.
 */
export function minifyCss(css: string): string {
  if (!css) return '';

  // Pass 1: Strip comments and collapse unquoted whitespace into single spaces
  let out = '';
  let i = 0;
  const len = css.length;
  let quote: '"' | "'" | null = null;
  let pendingSpace = false;

  while (i < len) {
    const ch = css[i]!;

    if (quote !== null) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += css[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      if (pendingSpace && out.length > 0) {
        const prev = out[out.length - 1]!;
        const dropAfter =
          prev === '{' ||
          prev === '}' ||
          prev === ';' ||
          prev === ',' ||
          prev === '>' ||
          prev === '~' ||
          prev === '(' ||
          prev === ':';
        if (!dropAfter) {
          out += ' ';
        }
      }
      pendingSpace = false;
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    // Strip /* ... */ comments
    if (ch === '/' && i + 1 < len && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) {
        break;
      }
      pendingSpace = true;
      i = end + 2;
      continue;
    }

    // Collapse whitespace runs
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === '\f'
    ) {
      pendingSpace = true;
      i++;
      continue;
    }

    if (pendingSpace && out.length > 0) {
      const prev = out[out.length - 1]!;
      const dropBefore =
        ch === '{' ||
        ch === '}' ||
        ch === ';' ||
        ch === ',' ||
        ch === '>' ||
        ch === '~' ||
        ch === ')' ||
        ch === '!';
      const dropAfter =
        prev === '{' ||
        prev === '}' ||
        prev === ';' ||
        prev === ',' ||
        prev === '>' ||
        prev === '~' ||
        prev === '(' ||
        prev === ':';
      if (!dropBefore && !dropAfter) {
        out += ' ';
      }
    }
    pendingSpace = false;

    // Drop redundant semicolon immediately preceding closing brace
    if (ch === '}' && out.endsWith(';')) {
      out = out.slice(0, -1);
    }

    out += ch;
    i++;
  }

  return out.trim();
}

/**
 * Helper to compose an `rgba(var(--ctp-<color>-rgb), <alpha>)` expression using
 * the comma-separated RGB custom properties emitted by `palette.ts`.
 */
export function ctpAlpha(
  color: ColorId | 'accent',
  alpha: number,
): string {
  return `rgba(var(--ctp-${color}-rgb), ${alpha})`;
}

/**
 * Emit a CSS declaration block mapping site design tokens to Catppuccin variables.
 */
export function buildTokenBlock(
  selectors: readonly string[],
  tokens: Readonly<Record<string, string>>,
  important = false,
): string {
  const suffix = important ? '!important;' : ';';
  const decls: string[] = [];
  for (const [prop, value] of Object.entries(tokens)) {
    decls.push(`${prop}:${value}${suffix}`);
  }
  return `${selectors.join(',')}{${decls.join('')}}`;
}

/**
 * Sync native browser `color-scheme` so form controls, scrollbars, and
 * `light-dark()` tokens match the active Catppuccin flavor.
 */
export function buildColorSchemeCss(
  isDark: boolean,
  extraSelectors: readonly string[] = [],
  important = false,
): string {
  const selectors = [':root', 'html', ...extraSelectors];
  const suffix = important ? '!important;' : ';';
  return `${selectors.join(',')}{color-scheme:${isDark ? 'dark' : 'light'}${suffix}}`;
}

/**
 * Catppuccin scrollbar styling compatible with both Firefox (`scrollbar-color`)
 * and Chromium (`::-webkit-scrollbar*`).
 */
export function buildScrollbarCss(): string {
  return `
html {
  scrollbar-color: var(--ctp-surface2) var(--ctp-mantle);
  scrollbar-width: thin;
}
::-webkit-scrollbar {
  width: 10px;
  height: 10px;
}
::-webkit-scrollbar-track {
  background: var(--ctp-mantle);
}
::-webkit-scrollbar-thumb {
  background: var(--ctp-surface2);
  border-radius: 9999px;
  border: 2px solid var(--ctp-mantle);
}
::-webkit-scrollbar-thumb:hover {
  background: var(--ctp-overlay0);
}
::-webkit-scrollbar-corner {
  background: var(--ctp-mantle);
}
`;
}

/**
 * Catppuccin text-selection styling for Chromium & Firefox.
 */
export function buildSelectionCss(): string {
  return `
::selection {
  background-color: var(--ctp-selection-bg);
  color: var(--ctp-selection-fg);
}
::-moz-selection {
  background-color: var(--ctp-selection-bg);
  color: var(--ctp-selection-fg);
}
`;
}

/**
 * Isolate explicit video/media player containers so host dark chrome remains
 * intact even when Latte (light) is active, without touching raw media tags.
 */
export function buildPlayerProtectionCss(
  playerSelectors: readonly string[],
): string {
  if (playerSelectors.length === 0) {
    return '';
  }
  return `${playerSelectors.join(',')}{color-scheme:dark;isolation:isolate;}`;
}
