// @vitest-environment happy-dom

import {
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createDefaultSettings } from '../src/shared/defaults';
import {
  ACCENT_IDS,
  contrastRatio,
  FLAVOR_IDS,
  getFlavorPalette,
  getPaletteCssVariables,
  hexToRgb,
  PALETTES,
} from '../src/shared/palette';

import { computeAccessibleAccentFg, computeAccessibleLinkColor } from '../src/ui/shared/ui-theme';
import {
  OPTIONS_CSS,
  OPTIONS_HTML,
  POPUP_CSS,
  POPUP_HTML,
  THEME_CSS,
  flushUi,
  installMockChrome,
  mountHtmlDocument,
  registerUiDomLifecycleHooks,
} from './helpers/ui-harness';

describe('Popup & Options UI — WCAG 2.1 AA & Forced-Colors Accessibility', () => {
  const { docCleanups, winCleanups } = registerUiDomLifecycleHooks();

  it('enforces WCAG 2.1 AA (>= 4.5:1) contrast across all 4 flavors and all 112 normal/OLED accent pairs', () => {
      // Programmatic WCAG 2.1 AA (>= 4.5:1) check for ALL semantic UI text tokens across ALL 4 flavors
      for (const flavorId of FLAVOR_IDS) {
        const p = PALETTES[flavorId];
        const isDark = p.dark;
        const mutedRgb = isDark ? p.colors.subtext0.rgb : p.colors.subtext1.rgb;
        const caveatRgb = isDark ? p.colors.yellow.rgb : p.colors.red.rgb;
        const dangerRgb = flavorId === 'frappe' ? p.colors.maroon.rgb : p.colors.red.rgb;
        const successRgb = isDark ? p.colors.green.rgb : p.colors.subtext1.rgb;

        const groupBg: readonly [number, number, number] = isDark
          ? [
              Math.round(p.colors.surface0.rgb[0] * 0.38 + p.colors.base.rgb[0] * 0.62),
              Math.round(p.colors.surface0.rgb[1] * 0.38 + p.colors.base.rgb[1] * 0.62),
              Math.round(p.colors.surface0.rgb[2] * 0.38 + p.colors.base.rgb[2] * 0.62),
            ]
          : [
              Math.round(255 * 0.66 + p.colors.base.rgb[0] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[1] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[2] * 0.34),
            ];

        for (const [surfaceName, bgRgb] of [
          ['base', p.colors.base.rgb],
          ['mantle', p.colors.mantle.rgb],
        ] as const) {
          expect(
            contrastRatio(p.colors.text.rgb, bgRgb),
            `${flavorId} text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(p.colors.subtext1.rgb, bgRgb),
            `${flavorId} subtext1 on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(mutedRgb, bgRgb),
            `${flavorId} --ui-text-muted on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(successRgb, bgRgb),
            `${flavorId} --ui-success-text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        for (const [surfaceName, bgRgb] of [
          ['base', p.colors.base.rgb],
          ['group-card', groupBg],
        ] as const) {
          expect(
            contrastRatio(caveatRgb, bgRgb),
            `${flavorId} --ui-caveat-text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(dangerRgb, bgRgb),
            `${flavorId} --ui-danger-text on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(POPUP_CSS).not.toMatch(/(?<![a-z-])color:\s*var\(--ctp-overlay1\)/);
      expect(OPTIONS_CSS).not.toMatch(/(?<![a-z-])color:\s*var\(--ctp-overlay1\)/);
      expect(POPUP_CSS).toContain('color: var(--ui-caveat-text)');
      expect(OPTIONS_CSS).toContain('color: var(--ui-caveat-text)');

      // All 56 normal + 56 OLED pairs for --ui-accent-fg and --ui-link-text
      const blend = (
        fg: readonly [number, number, number],
        bg: readonly [number, number, number],
        alpha: number,
      ): readonly [number, number, number] => [
        Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
        Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
        Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
      ];
      for (const oledCrust of [false, true] as const) {
        for (const flavorId of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavorId, oledCrust);
          const groupBg: readonly [number, number, number] = palette.dark
            ? [
                Math.round(palette.colors.surface0.rgb[0] * 0.38 + palette.colors.base.rgb[0] * 0.62),
                Math.round(palette.colors.surface0.rgb[1] * 0.38 + palette.colors.base.rgb[1] * 0.62),
                Math.round(palette.colors.surface0.rgb[2] * 0.38 + palette.colors.base.rgb[2] * 0.62),
              ]
            : [
                Math.round(255 * 0.68 + palette.colors.base.rgb[0] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[1] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[2] * 0.32),
              ];

          const softAlpha = palette.dark ? 0.16 : 0.13;

          for (const accent of ACCENT_IDS) {
            const label = `${flavorId}/${accent}${oledCrust ? ' (oled)' : ''}`;
            const accentDef = palette.colors[accent];
            const accentFgHex = computeAccessibleAccentFg(palette, accent);
            const linkHex = computeAccessibleLinkColor(palette, accent);
            const linkRgb = hexToRgb(linkHex);
            const hoverBaseBg = blend(accentDef.rgb, palette.colors.base.rgb, softAlpha);
            const hoverGroupBg = blend(accentDef.rgb, groupBg, softAlpha);

            expect(
              contrastRatio(hexToRgb(accentFgHex), accentDef.rgb),
              `${label} --ui-accent-fg on --ctp-accent`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, palette.colors.base.rgb),
              `${label} --ui-link-text on --ctp-base`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, groupBg),
              `${label} --ui-link-text on --ui-card`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, hoverBaseBg),
              `${label} --ui-link-text on .link-btn:hover (--ctp-base + --ui-accent-soft)`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(linkRgb, hoverGroupBg),
              `${label} --ui-link-text on .link-btn:hover (--ui-card + --ui-accent-soft)`,
            ).toBeGreaterThanOrEqual(4.5);
          }

          // Enforce >= 4.5:1 WCAG AA contrast on .domain-chip-remove:hover across all 4 flavors (normal + OLED)
          const dangerRgb =
            flavorId === 'frappe' ? palette.colors.maroon.rgb : palette.colors.red.rgb;
          const inputBg = palette.dark
            ? palette.colors.crust.rgb
            : blend([255, 255, 255], groupBg, 0.85);
          const chipHoverOnInput = blend(palette.colors.red.rgb, inputBg, 0.08);
          const chipHoverOnGroup = blend(palette.colors.red.rgb, groupBg, 0.08);
          expect(
            contrastRatio(dangerRgb, chipHoverOnInput),
            `${flavorId}${oledCrust ? ' (oled)' : ''} .domain-chip-remove:hover on --opt-input-bg`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(dangerRgb, chipHoverOnGroup),
            `${flavorId}${oledCrust ? ' (oled)' : ''} .domain-chip-remove:hover on --opt-group-bg`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(OPTIONS_CSS).toContain('color: var(--ui-accent-fg)');
      expect(POPUP_CSS).toContain('color: var(--ui-accent-fg)');
      expect(OPTIONS_CSS).toContain('color: var(--ui-link-text)');
      expect(POPUP_CSS).toContain('color: var(--ui-link-text)');
      expect(OPTIONS_CSS).toMatch(/\.domain-chip-remove:hover\s*\{[^}]*rgba\(var\(--ctp-red-rgb\),\s*0\.08\)/);
    });

  it('renders WCAG 2.1 SC 1.4.11 (>= 3.0:1, in fact >= 4.5:1) accent swatch checkmarks across all 56 pairs in BOTH Popup #accent-grid and Options #opt-accent-grid', async () => {
      const parseColorToRgb = (raw: string): readonly [number, number, number] => {
        const trimmed = raw.trim();
        if (trimmed.startsWith('#')) {
          return hexToRgb(trimmed);
        }
        const m = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
        if (!m) {
          throw new Error(`Unable to parse rendered swatch color "${raw}"`);
        }
        return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
      };

      const checkRenderedSwatches = (
        gridSelector: string,
        flavorId: (typeof FLAVOR_IDS)[number],
        surfaceLabel: string,
      ): void => {
        const buttons = Array.from(
          document.querySelectorAll<HTMLButtonElement>(`${gridSelector} [data-accent]`),
        );
        expect(buttons, `${surfaceLabel} ${flavorId} swatch count`).toHaveLength(ACCENT_IDS.length);
        for (const btn of buttons) {
          const accentId = btn.dataset.accent!;
          const fgRaw = btn.style.color;
          const bgRaw = btn.style.getPropertyValue('--swatch-color');
          expect(fgRaw, `${surfaceLabel} ${flavorId}/${accentId} inline color`).toBeTruthy();
          expect(bgRaw, `${surfaceLabel} ${flavorId}/${accentId} --swatch-color`).toBeTruthy();
          const ratio = contrastRatio(parseColorToRgb(fgRaw), parseColorToRgb(bgRaw));
          expect(
            ratio,
            `${surfaceLabel} ${flavorId}/${accentId} rendered checkmark contrast (${fgRaw} on ${bgRaw})`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      };

      // 1. Rendered Popup #accent-grid across all 4 flavors × 14 accents = 56 rendered DOM buttons
      mountHtmlDocument(POPUP_HTML);
      installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
        activeTab: { id: 1, url: 'https://github.com/' },
      });
      await import('../src/ui/popup/popup');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      for (const flavorId of FLAVOR_IDS) {
        document.querySelector<HTMLButtonElement>(`#flavor-grid [data-flavor="${flavorId}"]`)!.click();
        await flushUi();
        checkRenderedSwatches('#accent-grid', flavorId, 'Popup');
      }

      // 2. Rendered Options #opt-accent-grid across all 4 flavors × 14 accents = 56 rendered DOM buttons
      vi.resetModules();
      while (docCleanups.length > 0) docCleanups.pop()?.();
      while (winCleanups.length > 0) winCleanups.pop()?.();
      mountHtmlDocument(OPTIONS_HTML);
      installMockChrome({
        settings: { ...createDefaultSettings(), flavor: 'mocha' },
      });
      await import('../src/ui/options/options');
      document.dispatchEvent(new Event('DOMContentLoaded'));
      await flushUi();

      for (const flavorId of FLAVOR_IDS) {
        document.querySelector<HTMLButtonElement>(`#opt-flavor-grid [data-flavor="${flavorId}"]`)!.click();
        await flushUi();
        checkRenderedSwatches('#opt-accent-grid', flavorId, 'Options');
      }
    });

  it('enforces WCAG 2.1 SC 1.4.11 (>= 3.0:1) keyboard focus indicators via --ui-link-text across all 112 pairs and ships @media (forced-colors: active) support across all UI stylesheets', () => {
      // 1. All 112 normal+OLED pairs achieve >= 3.0:1 (in fact >= 4.5:1) for --ui-link-text focus rings
      for (const oledCrust of [false, true] as const) {
        for (const flavorId of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavorId, oledCrust);
          const groupBg: readonly [number, number, number] = palette.dark
            ? [
                Math.round(palette.colors.surface0.rgb[0] * 0.38 + palette.colors.base.rgb[0] * 0.62),
                Math.round(palette.colors.surface0.rgb[1] * 0.38 + palette.colors.base.rgb[1] * 0.62),
                Math.round(palette.colors.surface0.rgb[2] * 0.38 + palette.colors.base.rgb[2] * 0.62),
              ]
            : [
                Math.round(255 * 0.68 + palette.colors.base.rgb[0] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[1] * 0.32),
                Math.round(255 * 0.68 + palette.colors.base.rgb[2] * 0.32),
              ];
          for (const accent of ACCENT_IDS) {
            const linkRgb = hexToRgb(computeAccessibleLinkColor(palette, accent));
            const label = `${flavorId}/${accent}${oledCrust ? ' (oled)' : ''}`;
            expect(
              contrastRatio(linkRgb, palette.colors.base.rgb),
              `${label} focus ring on --ctp-base`,
            ).toBeGreaterThanOrEqual(3.0);
            expect(
              contrastRatio(linkRgb, groupBg),
              `${label} focus ring on --ui-card`,
            ).toBeGreaterThanOrEqual(3.0);
          }
        }
      }

      // 2. ZERO :focus or :focus-visible rule blocks in theme.css, popup.css, or options.css may use raw var(--ctp-accent)
      const focusRuleRegex = /([^{}]*:focus(?:-visible)?[^{}]*)\{([^}]*)\}/g;
      for (const [name, css] of [
        ['theme.css', THEME_CSS],
        ['popup.css', POPUP_CSS],
        ['options.css', OPTIONS_CSS],
      ] as const) {
        const focusBlocks: Array<{ selector: string; body: string }> = [];
        for (const m of css.matchAll(focusRuleRegex)) {
          focusBlocks.push({ selector: m[1]!.trim(), body: m[2]! });
        }
        expect(focusBlocks.length, `${name} defines focus indicators`).toBeGreaterThan(0);
        for (const block of focusBlocks) {
          expect(
            block.body,
            `${name} focus rule "${block.selector}" must use var(--ui-link-text), not raw var(--ctp-accent)`,
          ).not.toContain('var(--ctp-accent)');
        }
      }
      expect(THEME_CSS).toMatch(/:focus-visible\s*\{[^}]*var\(--ui-link-text\)/);
      expect(POPUP_CSS).toMatch(
        /\.pop-switch\s+input:focus-visible\s*\+\s*\.pop-switch-track\s*\{[^}]*var\(--ui-link-text\)/,
      );
      expect(OPTIONS_CSS).toMatch(
        /\.opt-switch\s+input:focus-visible\s*\+\s*\.opt-switch-track\s*\{[^}]*var\(--ui-link-text\)/,
      );

      // 3. Windows High Contrast Mode: @media (forced-colors: active) present in all 3 stylesheets
      //    covering switches (Canvas/CanvasText/Highlight/HighlightText) and .accent-dot (forced-color-adjust: none)
      for (const [name, css] of [
        ['theme.css', THEME_CSS],
        ['popup.css', POPUP_CSS],
        ['options.css', OPTIONS_CSS],
      ] as const) {
        expect(css, `${name} includes @media (forced-colors: active)`).toMatch(
          /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/,
        );
      }
      for (const [name, css] of [
        ['popup.css', POPUP_CSS],
        ['options.css', OPTIONS_CSS],
      ] as const) {
        const fcIdx = css.search(/@media\s*\(\s*forced-colors\s*:\s*active\s*\)/);
        const fcSection = css.slice(fcIdx);
        expect(fcSection, `${name} forced-colors switch track uses Highlight`).toContain('Highlight');
        expect(fcSection, `${name} forced-colors switch thumb uses CanvasText`).toContain('CanvasText');
        expect(fcSection, `${name} forced-colors checked thumb uses HighlightText`).toContain(
          'HighlightText',
        );
        expect(fcSection, `${name} forced-colors preserves .accent-dot swatch colors`).toMatch(
          /\.accent-dot[^{]*\{[^}]*forced-color-adjust\s*:\s*none/,
        );
      }
    });

  it('enforces WCAG 2.1 AA (>= 4.5:1) contrast on #host-permission-banner hint text over --ui-accent-soft across all 112 normal/OLED pairs in Options and Popup', () => {
      const blend = (
        fg: readonly [number, number, number],
        bg: readonly [number, number, number],
        alpha: number,
      ): readonly [number, number, number] => [
        Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
        Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
        Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
      ];

      expect(OPTIONS_CSS).toMatch(/\.perm-banner\s+\.row-hint\s*\{[^}]*color:\s*var\(--ctp-text-primary\)/);
      expect(POPUP_CSS).toMatch(/\.perm-banner-hint\s*\{[^}]*color:\s*var\(--ctp-text-primary\)/);

      for (const oledCrust of [false, true] as const) {
        for (const flavorId of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavorId, oledCrust);
          const softAlpha = palette.dark ? 0.16 : 0.13;
          const primaryTextRgb = palette.colors.text.rgb;
          const baseRgb = palette.colors.base.rgb;

          for (const accent of ACCENT_IDS) {
            const bannerBg = blend(palette.colors[accent].rgb, baseRgb, softAlpha);
            const ratio = contrastRatio(primaryTextRgb, bannerBg);
            expect(
              ratio,
              `${flavorId}/${accent}${oledCrust ? ' (oled)' : ''} .perm-banner hint contrast (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    });

  it('enforces WCAG 2.1 AA (>= 4.5:1) contrast on theme.css fallback selection, Options .preview-selection (112 pairs), and all 7 .preview-code .tok-* classes across all 4 flavors normal/OLED', () => {
      const blend = (
        fg: readonly [number, number, number],
        bg: readonly [number, number, number],
        alpha: number,
      ): readonly [number, number, number] => [
        fg[0] * alpha + bg[0] * (1 - alpha),
        fg[1] * alpha + bg[1] * (1 - alpha),
        fg[2] * alpha + bg[2] * (1 - alpha),
      ];

      // 1. theme.css fallback --ctp-selection-bg alpha must be 0.22
      const fallbackMatch = THEME_CSS.match(
        /--ctp-selection-bg:\s*rgba\(\s*203\s*,\s*166\s*,\s*247\s*,\s*([0-9.]+)\s*\)/,
      );
      expect(fallbackMatch).not.toBeNull();
      expect(Number(fallbackMatch![1])).toBeCloseTo(0.22, 5);

      // 2. Options .preview-selection over .theme-preview across all 112 normal/OLED pairs >= 4.5:1
      for (const oledCrust of [false, true] as const) {
        for (const flavor of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavor, oledCrust);
          const previewCardBg: readonly [number, number, number] = !palette.dark
            ? blend([255, 255, 255], palette.colors.base.rgb, 0.66)
            : oledCrust
              ? palette.colors.mantle.rgb
              : blend(palette.colors.mantle.rgb, palette.colors.base.rgb, 0.65);

          for (const accent of ACCENT_IDS) {
            const vars = getPaletteCssVariables(flavor, accent, oledCrust);
            const selMatch = (vars['--ctp-selection-bg'] ?? '').match(
              /rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/i,
            );
            expect(selMatch).not.toBeNull();
            const selRgb: readonly [number, number, number] = [
              Number(selMatch![1]),
              Number(selMatch![2]),
              Number(selMatch![3]),
            ];
            const selAlpha = Number(selMatch![4]);
            const composited = blend(selRgb, previewCardBg, selAlpha);
            const ratio = contrastRatio(palette.colors.text.rgb, composited);
            expect(
              ratio,
              `.preview-selection ${flavor}/${accent}${oledCrust ? ' (oled)' : ''} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }

      // 3. Options .preview-code background + all 7 .tok-* syntax classes >= 4.5:1 across all 4 flavors (normal + OLED)
      const TOKENS = ['tok-kw', 'tok-id', 'tok-op', 'tok-pn', 'tok-prop', 'tok-str', 'tok-num'] as const;

      const extractCssDecl = (pattern: RegExp, label: string): string => {
        const m = OPTIONS_CSS.match(pattern);
        expect(m, `Missing CSS rule for ${label}`).not.toBeNull();
        return m![1]!.trim();
      };

      const resolveTokenRgb = (
        expr: string,
        palette: ReturnType<typeof getFlavorPalette>,
      ): readonly [number, number, number] => {
        if (expr.startsWith('#')) {
          return hexToRgb(expr);
        }
        const varMatch = expr.match(/^var\(--ctp-([a-z0-9-]+)\)$/);
        if (!varMatch) {
          throw new Error(`Unsupported token color expression: ${expr}`);
        }
        const tokenName = varMatch[1]!;
        if (tokenName === 'bg-crust') return palette.colors.crust.rgb;
        if (tokenName === 'bg-mantle') return palette.colors.mantle.rgb;
        if (tokenName === 'bg') return palette.colors.base.rgb;
        const color = palette.colors[tokenName as keyof typeof palette.colors];
        if (!color) {
          throw new Error(`Unknown Catppuccin palette token: --ctp-${tokenName}`);
        }
        return color.rgb;
      };

      const darkCodeBgExpr = extractCssDecl(/\.preview-code\s*\{[^}]*background:\s*([^;]+);/, '.preview-code');
      const lightCodeBgExpr = extractCssDecl(
        /:root\[data-ctp-dark="false"\]\s+\.preview-code\s*\{[^}]*background:\s*([^;]+);/,
        'light .preview-code',
      );
      expect(lightCodeBgExpr.toLowerCase()).toBe('#ffffff');

      const darkTokenExprs = new Map<string, string>();
      const lightTokenExprs = new Map<string, string>();
      for (const tok of TOKENS) {
        const darkM = OPTIONS_CSS.match(new RegExp(`(?:^|\\n)\\.${tok}\\s*\\{\\s*color:\\s*([^;]+);`));
        expect(darkM, `dark .${tok}`).not.toBeNull();
        darkTokenExprs.set(tok, darkM![1]!.trim());

        const lightM = OPTIONS_CSS.match(
          new RegExp(`:root\\[data-ctp-dark="false"\\]\\s+\\.${tok}\\s*\\{\\s*color:\\s*([^;]+);`),
        );
        expect(lightM, `light .${tok}`).not.toBeNull();
        lightTokenExprs.set(tok, lightM![1]!.trim());
      }

      for (const oledCrust of [false, true] as const) {
        for (const flavor of FLAVOR_IDS) {
          const palette = getFlavorPalette(flavor, oledCrust);
          const bgRgb = resolveTokenRgb(palette.dark ? darkCodeBgExpr : lightCodeBgExpr, palette);
          const tokenMap = palette.dark ? darkTokenExprs : lightTokenExprs;

          for (const tok of TOKENS) {
            const fgRgb = resolveTokenRgb(tokenMap.get(tok)!, palette);
            const ratio = contrastRatio(fgRgb, bgRgb);
            expect(
              ratio,
              `.preview-code .${tok} in ${flavor}${oledCrust ? ' (oled)' : ''} (${ratio.toFixed(2)}:1)`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    });

  it('keeps interactive controls inside #view-icons.is-icons-disabled .section-block at full opacity (>= 4.5:1 WCAG 2.1 AA) while dimming only decorative .icon-preview-img glyphs', () => {
      // Never dim interactive controls/text inside `.section-block` when File Icons master toggle is OFF
      expect(OPTIONS_CSS).not.toMatch(/#view-icons\.is-icons-disabled[^{]*\.section-block\b/);
      // Subtle paused indicator applies ONLY to purely decorative `.icon-preview-img` glyphs
      expect(OPTIONS_CSS).toMatch(/#view-icons\.is-icons-disabled\s+\.icon-preview-img\s*\{/);

      // Verify full-opacity primary text & muted text keep >= 4.5:1 WCAG 2.1 AA contrast across all 4 flavors (normal + OLED)
      for (const flavorId of FLAVOR_IDS) {
        for (const oled of [false, true]) {
          const p = getFlavorPalette(flavorId, oled);
          expect(
            contrastRatio(p.colors.text.rgb, p.colors.base.rgb),
            `${flavorId} (oled=${oled}) primary text on base`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(p.colors.subtext1.rgb, p.colors.base.rgb),
            `${flavorId} (oled=${oled}) muted text (subtext1) on base`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

  it('uses muted text color instead of .site-group opacity when globally paused, preserving >= 4.5:1 WCAG 2.1 AA contrast across all 4 flavors', () => {
      // Never dim `.site-group` via `opacity` when globally paused (drops hostname/status below AA & double-dims switches)
      expect(POPUP_CSS).not.toMatch(/\.pop-body\.is-global-disabled[^{]*\.site-group\b/);
      expect(POPUP_CSS).toMatch(
        /\.pop-body\.is-global-disabled\s+\.site-hostname\s*\{\s*color:\s*var\(--ui-text-muted\);/,
      );

      for (const flavorId of FLAVOR_IDS) {
        const p = PALETTES[flavorId];
        const cardBg: readonly [number, number, number] = p.dark
          ? [
              Math.round(p.colors.surface0.rgb[0] * 0.38 + p.colors.base.rgb[0] * 0.62),
              Math.round(p.colors.surface0.rgb[1] * 0.38 + p.colors.base.rgb[1] * 0.62),
              Math.round(p.colors.surface0.rgb[2] * 0.38 + p.colors.base.rgb[2] * 0.62),
            ]
          : [
              Math.round(255 * 0.66 + p.colors.base.rgb[0] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[1] * 0.34),
              Math.round(255 * 0.66 + p.colors.base.rgb[2] * 0.34),
            ];
        expect(
          contrastRatio(p.colors.subtext1.rgb, cardBg),
          `${flavorId} paused .site-hostname / .site-status-text (--ui-text-muted) on card`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
});
