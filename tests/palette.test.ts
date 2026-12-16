import { describe, expect, it } from 'vitest';
import { buildCuratedSelectionCss } from '../src/content/curated-loader';
import {
  ACCENT_IDS,
  BASE_COLOR_IDS,
  COLOR_IDS,
  FLAVOR_IDS,
  PALETTES,
  contrastRatio,
  generatePaletteCss,
  getAccentForeground,
  getFlavorPalette,
  getPaletteCssVariables,
  hexToRgb,
  isAccentId,
  isFlavorId,
  pickHighestContrast,
  relativeLuminance,
  rgbToCsv,
} from '../src/shared/palette';
import type { ColorId, FlavorId } from '../src/shared/types';

/**
 * Independent ground-truth table of official Catppuccin v1.7+ hex values
 * across all 4 flavors x 26 colors (104 entries).
 */
const OFFICIAL_CATPPUCCIN_HEX: Record<FlavorId, Record<ColorId, string>> = {
  latte: {
    rosewater: '#dc8a78',
    flamingo: '#dd7878',
    pink: '#ea76cb',
    mauve: '#8839ef',
    red: '#d20f39',
    maroon: '#e64553',
    peach: '#fe640b',
    yellow: '#df8e1d',
    green: '#40a02b',
    teal: '#179299',
    sky: '#04a5e5',
    sapphire: '#209fb5',
    blue: '#1e66f5',
    lavender: '#7287fd',
    text: '#4c4f69',
    subtext1: '#5c5f77',
    subtext0: '#6c6f85',
    overlay2: '#7c7f93',
    overlay1: '#8c8fa1',
    overlay0: '#9ca0b0',
    surface2: '#acb0be',
    surface1: '#bcc0cc',
    surface0: '#ccd0da',
    base: '#eff1f5',
    mantle: '#e6e9ef',
    crust: '#dce0e8',
  },
  frappe: {
    rosewater: '#f2d5cf',
    flamingo: '#eebebe',
    pink: '#f4b8e4',
    mauve: '#ca9ee6',
    red: '#e78284',
    maroon: '#ea999c',
    peach: '#ef9f76',
    yellow: '#e5c890',
    green: '#a6d189',
    teal: '#81c8be',
    sky: '#99d1db',
    sapphire: '#85c1dc',
    blue: '#8caaee',
    lavender: '#babbf1',
    text: '#c6d0f5',
    subtext1: '#b5bfe2',
    subtext0: '#a5adce',
    overlay2: '#949cbb',
    overlay1: '#838ba7',
    overlay0: '#737994',
    surface2: '#626880',
    surface1: '#51576d',
    surface0: '#414559',
    base: '#303446',
    mantle: '#292c3c',
    crust: '#232634',
  },
  macchiato: {
    rosewater: '#f4dbd6',
    flamingo: '#f0c6c6',
    pink: '#f5bde6',
    mauve: '#c6a0f6',
    red: '#ed8796',
    maroon: '#ee99a0',
    peach: '#f5a97f',
    yellow: '#eed49f',
    green: '#a6da95',
    teal: '#8bd5ca',
    sky: '#91d7e3',
    sapphire: '#7dc4e4',
    blue: '#8aadf4',
    lavender: '#b7bdf8',
    text: '#cad3f5',
    subtext1: '#b8c0e0',
    subtext0: '#a5adcb',
    overlay2: '#939ab7',
    overlay1: '#8087a2',
    overlay0: '#6e738d',
    surface2: '#5b6078',
    surface1: '#494d64',
    surface0: '#363a4f',
    base: '#24273a',
    mantle: '#1e2030',
    crust: '#181926',
  },
  mocha: {
    rosewater: '#f5e0dc',
    flamingo: '#f2cdcd',
    pink: '#f5c2e7',
    mauve: '#cba6f7',
    red: '#f38ba8',
    maroon: '#eba0ac',
    peach: '#fab387',
    yellow: '#f9e2af',
    green: '#a6e3a1',
    teal: '#94e2d5',
    sky: '#89dceb',
    sapphire: '#74c7ec',
    blue: '#89b4fa',
    lavender: '#b4befe',
    text: '#cdd6f4',
    subtext1: '#bac2de',
    subtext0: '#a6adc8',
    overlay2: '#9399b2',
    overlay1: '#7f849c',
    overlay0: '#6c7086',
    surface2: '#585b70',
    surface1: '#45475a',
    surface0: '#313244',
    base: '#1e1e2e',
    mantle: '#181825',
    crust: '#11111b',
  },
};

const REQUIRED_SEMANTIC_VARS = [
  '--ctp-bg',
  '--ctp-bg-mantle',
  '--ctp-bg-crust',
  '--ctp-surface-0',
  '--ctp-surface-1',
  '--ctp-surface-2',
  '--ctp-text-primary',
  '--ctp-text-secondary',
  '--ctp-text-muted',
  '--ctp-border',
  '--ctp-border-strong',
  '--ctp-link',
  '--ctp-selection-bg',
  '--ctp-selection-fg',
  '--ctp-code-bg',
] as const;

describe('Catppuccin official v1.7+ palette', () => {
  it('exposes exactly 4 flavors, 14 accents, 12 base colors, and 26 total colors', () => {
    expect(FLAVOR_IDS).toEqual(['latte', 'frappe', 'macchiato', 'mocha']);
    expect(ACCENT_IDS).toHaveLength(14);
    expect(BASE_COLOR_IDS).toHaveLength(12);
    expect(COLOR_IDS).toHaveLength(26);
    expect(new Set(COLOR_IDS).size).toBe(26);
  });

  it('matches all 104 official Catppuccin v1.7+ hex codes and RGB tuples exactly', () => {
    for (const flavor of FLAVOR_IDS) {
      const palette = PALETTES[flavor];
      expect(palette.id).toBe(flavor);
      expect(palette.dark).toBe(flavor !== 'latte');

      for (const colorId of COLOR_IDS) {
        const expectedHex = OFFICIAL_CATPPUCCIN_HEX[flavor][colorId];
        const actual = palette.colors[colorId];
        expect(actual.id).toBe(colorId);
        expect(actual.hex).toBe(expectedHex);
        expect(actual.rgb).toEqual(hexToRgb(expectedHex));
        expect(actual.isAccent).toBe((ACCENT_IDS as readonly string[]).includes(colorId));
      }
    }
  });

  it('validates flavor and accent type guards accurately', () => {
    for (const flavor of FLAVOR_IDS) {
      expect(isFlavorId(flavor)).toBe(true);
    }
    expect(isFlavorId('espresso')).toBe(false);
    expect(isFlavorId('')).toBe(false);
    expect(isFlavorId(null)).toBe(false);
    expect(isFlavorId(42)).toBe(false);

    for (const accent of ACCENT_IDS) {
      expect(isAccentId(accent)).toBe(true);
    }
    expect(isAccentId('base')).toBe(false);
    expect(isAccentId('text')).toBe(false);
    expect(isAccentId('cyan')).toBe(false);
    expect(isAccentId(undefined)).toBe(false);
  });

  it('parses hex colors to RGB tuples and formats RGB CSV properly', () => {
    expect(hexToRgb('#1e1e2e')).toEqual([30, 30, 46]);
    expect(hexToRgb('EFF1F5')).toEqual([239, 241, 245]);
    expect(hexToRgb('#000000')).toEqual([0, 0, 0]);
    expect(hexToRgb('#ffffff')).toEqual([255, 255, 255]);
    expect(rgbToCsv([30, 30, 46])).toBe('30, 30, 46');

    expect(() => hexToRgb('#fff')).toThrow(/Invalid hex color/);
    expect(() => hexToRgb('#12345g')).toThrow(/Invalid hex color/);
    expect(() => hexToRgb('')).toThrow(/Invalid hex color/);
  });
});

describe('WCAG 2.1 luminance and contrast calculations', () => {
  it('computes exact WCAG luminance and contrast boundary values', () => {
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 6);
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 6);
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#cba6f7', '#cba6f7')).toBeCloseTo(1, 6);
    // Works with RGB tuples as well as hex strings
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    // Mocha text (#cdd6f4) on base (#1e1e2e) must exceed WCAG AAA (> 10:1)
    expect(contrastRatio(PALETTES.mocha.colors.text.hex, PALETTES.mocha.colors.base.hex)).toBeGreaterThan(10);
    // Latte text (#4c4f69) on base (#eff1f5) must exceed WCAG AAA (> 7:1)
    expect(contrastRatio(PALETTES.latte.colors.text.hex, PALETTES.latte.colors.base.hex)).toBeGreaterThan(7);
  });

  it('picks the highest-contrast candidate and throws on empty list', () => {
    expect(pickHighestContrast('#000000', ['#222222', '#eeeeee', '#888888'])).toBe('#eeeeee');
    expect(pickHighestContrast('#ffffff', ['#dddddd', '#111111', '#666666'])).toBe('#111111');
    expect(() => pickHighestContrast('#000000', [])).toThrow(/at least one candidate/);
  });

  it('selects optimal --ctp-accent-fg for all 56 flavor x accent pairs', () => {
    for (const flavor of FLAVOR_IDS) {
      const palette = PALETTES[flavor];
      const candidates = [palette.colors.crust, palette.colors.base, palette.colors.text];

      for (const accent of ACCENT_IDS) {
        const accentColor = palette.colors[accent];
        const fg = getAccentForeground(palette, accent);
        const fgRatio = contrastRatio(accentColor.rgb, fg.rgb);

        for (const candidate of candidates) {
          const candidateRatio = contrastRatio(accentColor.rgb, candidate.rgb);
          expect(fgRatio).toBeGreaterThanOrEqual(candidateRatio - 1e-9);
        }

        if (palette.dark) {
          // On dark flavors, crust wins for every pastel accent with strong WCAG AA+ contrast
          expect(fg.id).toBe('crust');
          expect(fgRatio).toBeGreaterThan(5.5);
        } else {
          // On Latte, choosing strictly among {crust, base, text} has a geometric
          // midpoint floor of sqrt(contrast(base, text)) ≈ 2.685 for mid-luminance accents
          // (e.g. peach/sky); verify every accent stays strictly above 2.65 and optimal.
          expect(fgRatio).toBeGreaterThan(2.65);
        }
      }
    }

    // Spot-check Latte light-vs-dark accent splits per spec
    const latte = PALETTES.latte;
    for (const darkerLatteAccent of ['mauve', 'red', 'blue', 'teal', 'sapphire', 'green', 'lavender', 'maroon'] as const) {
      expect(getAccentForeground(latte, darkerLatteAccent).id).toBe('base');
    }
    for (const brighterLatteAccent of ['rosewater', 'flamingo', 'pink', 'yellow'] as const) {
      expect(getAccentForeground(latte, brighterLatteAccent).id).toBe('text');
    }
  });
});

describe('OLED crust mode', () => {
  it('is a safe no-op on Latte (light flavor)', () => {
    const standard = getFlavorPalette('latte', false);
    const oled = getFlavorPalette('latte', true);
    expect(oled).toBe(standard);
    expect(oled.colors.crust.hex).toBe('#dce0e8');
  });

  it('deepens base, mantle, and sets true-black crust (#000000) on all dark flavors while keeping other colors intact', () => {
    for (const flavor of ['frappe', 'macchiato', 'mocha'] as const) {
      const standard = getFlavorPalette(flavor, false);
      const oled = getFlavorPalette(flavor, true);
      const oledAgain = getFlavorPalette(flavor, true);

      // Cached reference
      expect(oled).toBe(oledAgain);
      expect(oled).not.toBe(standard);

      // True black crust and strictly darker mantle/base
      expect(oled.colors.crust.hex).toBe('#000000');
      expect(oled.colors.crust.rgb).toEqual([0, 0, 0]);
      expect(relativeLuminance(oled.colors.mantle.rgb)).toBeLessThan(
        relativeLuminance(standard.colors.mantle.rgb),
      );
      expect(relativeLuminance(oled.colors.base.rgb)).toBeLessThan(
        relativeLuminance(standard.colors.base.rgb),
      );
      // Preserves monotonic elevation: crust < mantle < base < surface0
      expect(relativeLuminance(oled.colors.crust.rgb)).toBeLessThan(
        relativeLuminance(oled.colors.mantle.rgb),
      );
      expect(relativeLuminance(oled.colors.mantle.rgb)).toBeLessThan(
        relativeLuminance(oled.colors.base.rgb),
      );
      expect(relativeLuminance(oled.colors.base.rgb)).toBeLessThan(
        relativeLuminance(oled.colors.surface0.rgb),
      );

      // All other 23 colors remain untouched
      for (const id of COLOR_IDS) {
        if (id === 'base' || id === 'mantle' || id === 'crust') continue;
        expect(oled.colors[id]).toEqual(standard.colors[id]);
      }
    }
  });
});

describe('CSS custom property output', () => {
  it('emits all 26 color vars, 26 rgb vars, accent vars, semantic tokens, and color-scheme', () => {
    for (const flavor of FLAVOR_IDS) {
      const accent = flavor === 'latte' ? 'blue' : 'mauve';
      const css = generatePaletteCss({ flavor, accent });
      const vars = getPaletteCssVariables(flavor, accent);
      const palette = PALETTES[flavor];
      const expectedScheme = palette.dark ? 'dark' : 'light';

      expect(css.startsWith(':root, :host{')).toBe(true);
      expect(css.endsWith('}')).toBe(true);
      expect(css).toContain(`color-scheme:${expectedScheme};`);

      // Balanced braces
      const openBraces = (css.match(/\{/g) ?? []).length;
      const closeBraces = (css.match(/\}/g) ?? []).length;
      expect(openBraces).toBe(1);
      expect(closeBraces).toBe(1);

      for (const id of COLOR_IDS) {
        const hex = palette.colors[id].hex;
        const rgbCsv = rgbToCsv(palette.colors[id].rgb);
        expect(css).toContain(`--ctp-${id}:${hex};`);
        expect(css).toContain(`--ctp-${id}-rgb:${rgbCsv};`);
        expect(vars[`--ctp-${id}`]).toBe(hex);
        expect(vars[`--ctp-${id}-rgb`]).toBe(rgbCsv);
      }

      const expectedFg = getAccentForeground(palette, accent).hex;
      expect(css).toContain(`--ctp-accent:${palette.colors[accent].hex};`);
      expect(css).toContain(`--ctp-accent-rgb:${rgbToCsv(palette.colors[accent].rgb)};`);
      expect(css).toContain(`--ctp-accent-fg:${expectedFg};`);
      expect(vars['--ctp-accent']).toBe(palette.colors[accent].hex);
      expect(vars['--ctp-accent-fg']).toBe(expectedFg);

      for (const semanticVar of REQUIRED_SEMANTIC_VARS) {
        expect(css).toContain(`${semanticVar}:`);
        expect(vars[semanticVar]).toBeTruthy();
      }
    }
  });

  it('honors selector, includeColorScheme, oledCrust options and memoizes output', () => {
    const first = generatePaletteCss({
      flavor: 'mocha',
      accent: 'lavender',
      oledCrust: true,
      selector: 'html[data-ctp="1"]',
      includeColorScheme: false,
    });
    const second = generatePaletteCss({
      flavor: 'mocha',
      accent: 'lavender',
      oledCrust: true,
      selector: 'html[data-ctp="1"]',
      includeColorScheme: false,
    });

    expect(first).toBe(second);
    expect(first.startsWith('html[data-ctp="1"]{')).toBe(true);
    expect(first).not.toContain('color-scheme:');
    expect(first).toContain('--ctp-crust:#000000;');
    expect(first).toContain('--ctp-bg-crust:#000000;');
    expect(first).toContain('--ctp-crust-rgb:0, 0, 0;');
  });

  it('enforces WCAG 2.1 AA (>= 4.5:1) text selection contrast across all 112 normal/OLED pairs for both --ctp-selection-bg and buildCuratedSelectionCss() (Round 20 #2/#4)', () => {
    const parseRgba = (raw: string): readonly [number, number, number, number] => {
      const m = raw.match(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/i);
      if (!m) {
        throw new Error(`Unexpected rgba() value: ${raw}`);
      }
      return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    };
    const compositeOver = (
      rgba: readonly [number, number, number, number],
      bg: readonly [number, number, number],
    ): readonly [number, number, number] => [
      rgba[0] * rgba[3] + bg[0] * (1 - rgba[3]),
      rgba[1] * rgba[3] + bg[1] * (1 - rgba[3]),
      rgba[2] * rgba[3] + bg[2] * (1 - rgba[3]),
    ];

    for (const oledCrust of [false, true] as const) {
      for (const flavor of FLAVOR_IDS) {
        const palette = getFlavorPalette(flavor, oledCrust);
        const baseRgb = palette.colors.base.rgb;
        const textRgb = palette.colors.text.rgb;

        for (const accent of ACCENT_IDS) {
          // 1. Palette --ctp-selection-bg (used by adaptive ::selection and UI)
          const vars = getPaletteCssVariables(flavor, accent, oledCrust);
          const palRgba = parseRgba(vars['--ctp-selection-bg'] ?? '');
          expect(palRgba[3]).toBeCloseTo(0.22, 5);
          const palComposited = compositeOver(palRgba, baseRgb);
          const palRatio = contrastRatio(textRgb, palComposited);
          expect(
            palRatio,
            `palette --ctp-selection-bg ${flavor}/${accent}${oledCrust ? ' (oled)' : ''} (${palRatio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);

          // 2. Curated ::selection CSS from buildCuratedSelectionCss()
          const curatedCss = buildCuratedSelectionCss({ flavor, accent, oledCrust });
          const bgMatch = curatedCss.match(/::selection\{background-color:(rgba\([^)]+\));color:(#[0-9a-f]{6});\}/i);
          expect(bgMatch, `curated selection rule for ${flavor}/${accent}`).not.toBeNull();
          const curRgba = parseRgba(bgMatch![1]!);
          expect(curRgba[3]).toBeCloseTo(0.22, 5);
          const curFgRgb = hexToRgb(bgMatch![2]!);
          const curComposited = compositeOver(curRgba, baseRgb);
          const curRatio = contrastRatio(curFgRgb, curComposited);
          expect(
            curRatio,
            `curated ::selection ${flavor}/${accent}${oledCrust ? ' (oled)' : ''} (${curRatio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
