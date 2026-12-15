/**
 * Runtime `@-moz-document` rule matching and tokenized slot-table instantiation
 * for compiled upstream Catppuccin Userstyles bundles (`CompiledStyleBundle`).
 */

import { getFlavorPalette, PALETTES } from './palette';
import { normalizeHostname } from './storage';
import type {
  AccentId,
  CompiledStyleBundle,
  FlavorId,
  StyleMatchRule,
} from './types';

const MAX_REGEX_CACHE = 512;
const compiledRegexCache = new Map<string, RegExp | null>();

function getCompiledFullUrlRegex(pattern: string): RegExp | null {
  const cached = compiledRegexCache.get(pattern);
  if (cached !== undefined) {
    return cached;
  }

  let compiled: RegExp | null = null;
  try {
    compiled = new RegExp(`^(?:${pattern})$`);
  } catch {
    compiled = null;
  }

  if (compiledRegexCache.size >= MAX_REGEX_CACHE) {
    const oldestKey = compiledRegexCache.keys().next().value;
    if (oldestKey !== undefined) {
      compiledRegexCache.delete(oldestKey);
    }
  }
  compiledRegexCache.set(pattern, compiled);
  return compiled;
}

function cleanDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Evaluate a single `@-moz-document` match rule (`domain`, `url-prefix`, `url`, or `regexp`)
 * against the target page URL and normalized hostname.
 */
export function matchesStyleRule(
  rule: StyleMatchRule,
  url: string,
  hostname: string,
): boolean {
  switch (rule.type) {
    case 'domain': {
      const domain = cleanDomain(rule.value);
      const host = cleanDomain(hostname || normalizeHostname(url));
      if (!domain || !host) {
        return false;
      }
      return host === domain || host.endsWith(`.${domain}`);
    }

    case 'url-prefix': {
      if (!rule.value) {
        return false;
      }
      return url.startsWith(rule.value);
    }

    case 'url': {
      if (!rule.value) {
        return false;
      }
      return url === rule.value;
    }

    case 'regexp': {
      if (!rule.value) {
        return false;
      }
      const regex = getCompiledFullUrlRegex(rule.value);
      return regex ? regex.test(url) : false;
    }
  }
}

/**
 * Evaluate a section's `@-moz-document` rule list.
 * Empty rules mean global section (always matches); non-empty matches if ANY rule matches.
 */
export function matchesSectionRules(
  rules: readonly StyleMatchRule[],
  url: string,
  hostname: string,
): boolean {
  if (rules.length === 0) {
    return true;
  }
  for (let i = 0; i < rules.length; i++) {
    if (matchesStyleRule(rules[i]!, url, hostname)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Single-Pass OLED Crust/Mantle/Base Deepening for Compiled Dark Styles
// ---------------------------------------------------------------------------

interface OledReplacer {
  readonly hexRegex: RegExp;
  readonly hexMap: Readonly<Record<string, string>>;
  readonly rgbRegex: RegExp;
  readonly rgbMap: Readonly<Record<string, readonly [number, number, number]>>;
}

const oledReplacerCache = new Map<FlavorId, OledReplacer>();

function getOledReplacer(flavor: FlavorId): OledReplacer | null {
  const std = PALETTES[flavor];
  if (!std.dark) {
    return null;
  }

  const cached = oledReplacerCache.get(flavor);
  if (cached) {
    return cached;
  }

  const oled = getFlavorPalette(flavor, true);
  const keys = ['base', 'mantle', 'crust'] as const;

  const hexMap: Record<string, string> = {};
  const rgbMap: Record<string, readonly [number, number, number]> = {};
  const hexAlts: string[] = [];
  const rgbAlts: string[] = [];

  for (const k of keys) {
    const stdColor = std.colors[k];
    const oledColor = oled.colors[k];
    const stdHexLower = stdColor.hex.toLowerCase();
    hexMap[stdHexLower] = oledColor.hex;
    hexAlts.push(stdHexLower.slice(1));

    const [r, g, b] = stdColor.rgb;
    rgbMap[`${r},${g},${b}`] = oledColor.rgb;
    // Match `r, g, b`, `r,g,b`, or CSS Color 4 space-separated `r g b`
    rgbAlts.push(`(?:${r}\\s*,\\s*${g}\\s*,\\s*${b}|${r}\\s+${g}\\s+${b})`);
  }

  const replacer: OledReplacer = {
    // Match exact 6-digit hex (or the RGB prefix of an 8-digit #rrggbbaa hex),
    // never colliding with partial tokens.
    hexRegex: new RegExp(
      `#(?:${hexAlts.join('|')})(?=(?:[0-9a-f]{2})?(?![0-9a-f]))`,
      'gi',
    ),
    hexMap,
    rgbRegex: new RegExp(`(?<![\\d.])(?:${rgbAlts.join('|')})(?![\\d.])`, 'g'),
    rgbMap,
  };

  oledReplacerCache.set(flavor, replacer);
  return replacer;
}

/**
 * Deepen exact `base`, `mantle`, and `crust` hex/RGB occurrences in a compiled
 * dark-flavor stylesheet for OLED displays. Safe no-op on Latte.
 */
export function applyOledDeepening(css: string, flavor: FlavorId): string {
  if (!css) {
    return css;
  }
  const replacer = getOledReplacer(flavor);
  if (!replacer) {
    return css;
  }

  const hexUpdated = css.replace(
    replacer.hexRegex,
    (match) => replacer.hexMap[match.toLowerCase()] ?? match,
  );

  return hexUpdated.replace(replacer.rgbRegex, (match) => {
    const commaStyle = match.includes(',');
    const parts = match.trim().split(/[\s,]+/);
    if (parts.length !== 3) {
      return match;
    }
    const key = `${parts[0]},${parts[1]},${parts[2]}`;
    const target = replacer.rgbMap[key];
    if (!target) {
      return match;
    }
    return commaStyle
      ? `${target[0]}, ${target[1]}, ${target[2]}`
      : `${target[0]} ${target[1]} ${target[2]}`;
  });
}

// ---------------------------------------------------------------------------
// Fast Tokenized Bundle Instantiation
// ---------------------------------------------------------------------------

/**
 * Instantiate exact CSS for a `(flavor, accent, url, hostname)` tuple from a
 * compiled tokenized style bundle.
 *
 * When `oledCrust` is false (default), produces 100.000% byte-for-byte identical
 * CSS to upstream `less.render()`.
 */
export function instantiateStyleBundle(
  bundle: CompiledStyleBundle,
  flavor: FlavorId,
  accent: AccentId,
  url: string,
  hostname: string,
  oledCrust = false,
): string {
  const groupIdx = bundle.flavorGroup[flavor];
  if (groupIdx === undefined) {
    return '';
  }
  const group = bundle.groups[groupIdx];
  if (!group || group.sections.length === 0) {
    return '';
  }

  const resolvedHost = hostname || normalizeHostname(url);
  const matchedTemplates: string[] = [];

  for (let i = 0; i < group.sections.length; i++) {
    const section = group.sections[i]!;
    if (matchesSectionRules(section.rules, url, resolvedHost)) {
      matchedTemplates.push(section.template);
    }
  }

  if (matchedTemplates.length === 0) {
    return '';
  }

  const combined =
    matchedTemplates.length === 1
      ? matchedTemplates[0]!
      : matchedTemplates.join('\n');

  const fSlots = group.flavorSlots[flavor] ?? [];
  const aSlots = group.accentSlots[flavor]?.[accent] ?? [];
  const flavorCount = group.flavorSlotCount;

  const instantiated = combined.replace(
    /\x00(\d+)\x00/g,
    (_match, rawIdx: string) => {
      const idx = Number(rawIdx);
      if (idx < flavorCount) {
        return fSlots[idx] ?? '';
      }
      return aSlots[idx - flavorCount] ?? '';
    },
  );

  if (oledCrust && flavor !== 'latte') {
    return applyOledDeepening(instantiated, flavor);
  }

  return instantiated;
}
