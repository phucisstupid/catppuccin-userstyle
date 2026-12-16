/**
 * Runtime `@-moz-document` rule matching and tokenized slot-table instantiation
 * for compiled upstream Catppuccin Userstyles bundles (`CompiledStyleBundle`).
 */

import { getFlavorPalette, PALETTES } from './palette';
import { normalizeHostname } from './storage-light';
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
// Fast Tokenized Bundle Instantiation (Schema v1 `\0` and v2 `` ` ``)
// ---------------------------------------------------------------------------

const EMPTY_SLOTS: readonly string[] = [];
const MAX_SHARED_EXPANSION_DEPTH = 4;

interface OledGroupCacheEntry {
  readonly flavorSlots: readonly string[];
  readonly flavorSlotsHash: readonly string[];
  readonly accentSlots: Partial<Record<AccentId, readonly string[]>>;
  readonly accentSlotsHash: Partial<Record<AccentId, readonly string[]>>;
}

const oledGroupCache = new WeakMap<
  CompiledStyleBundle['groups'][number],
  Partial<Record<FlavorId, OledGroupCacheEntry>>
>();
const oledSharedCache = new WeakMap<
  CompiledStyleBundle,
  Partial<Record<FlavorId, readonly string[]>>
>();
const literalOledTemplateCache = new WeakMap<
  CompiledStyleBundle,
  Partial<Record<FlavorId, boolean>>
>();

function templateHasLiteralOledColors(
  bundle: CompiledStyleBundle,
  flavor: FlavorId,
): boolean {
  let byFlavor = literalOledTemplateCache.get(bundle);
  const cached = byFlavor?.[flavor];
  if (cached !== undefined) {
    return cached;
  }

  const replacer = getOledReplacer(flavor);
  let hasLiteral = false;
  if (replacer) {
    const groupIdx = bundle.flavorGroup[flavor];
    const group = groupIdx !== undefined ? bundle.groups[groupIdx] : undefined;
    if (group) {
      for (let i = 0; i < group.sections.length; i++) {
        const tpl = group.sections[i]!.template;
        replacer.hexRegex.lastIndex = 0;
        replacer.rgbRegex.lastIndex = 0;
        if (replacer.hexRegex.test(tpl) || replacer.rgbRegex.test(tpl)) {
          hasLiteral = true;
          break;
        }
      }
    }
  }

  if (!byFlavor) {
    byFlavor = {};
    literalOledTemplateCache.set(bundle, byFlavor);
  }
  byFlavor[flavor] = hasLiteral;
  return hasLiteral;
}

function deepenSlotWithHashPrefix(slot: string, flavor: FlavorId): string {
  if (!slot) {
    return slot;
  }
  return applyOledDeepening(`#${slot}`, flavor).slice(1);
}

function getOledSlotsForGroup(
  group: CompiledStyleBundle['groups'][number],
  flavor: FlavorId,
  accent: AccentId,
): {
  readonly fSlots: readonly string[];
  readonly fSlotsHash: readonly string[];
  readonly aSlots: readonly string[];
  readonly aSlotsHash: readonly string[];
} {
  let byFlavor = oledGroupCache.get(group);
  let entry = byFlavor?.[flavor];
  if (!entry) {
    const rawFlavorSlots = group.flavorSlots[flavor] ?? EMPTY_SLOTS;
    const deepenedFlavorSlots =
      rawFlavorSlots.length === 0
        ? EMPTY_SLOTS
        : rawFlavorSlots.map((slot) => applyOledDeepening(slot, flavor));
    const deepenedFlavorSlotsHash =
      rawFlavorSlots.length === 0
        ? EMPTY_SLOTS
        : rawFlavorSlots.map((slot) => deepenSlotWithHashPrefix(slot, flavor));
    entry = {
      flavorSlots: deepenedFlavorSlots,
      flavorSlotsHash: deepenedFlavorSlotsHash,
      accentSlots: {},
      accentSlotsHash: {},
    };
    if (!byFlavor) {
      byFlavor = {};
      oledGroupCache.set(group, byFlavor);
    }
    byFlavor[flavor] = entry;
  }

  let aSlots = entry.accentSlots[accent];
  let aSlotsHash = entry.accentSlotsHash[accent];
  if (aSlots === undefined || aSlotsHash === undefined) {
    const rawAccentSlots = group.accentSlots?.[flavor]?.[accent] ?? EMPTY_SLOTS;
    aSlots =
      rawAccentSlots.length === 0
        ? EMPTY_SLOTS
        : rawAccentSlots.map((slot) => applyOledDeepening(slot, flavor));
    aSlotsHash =
      rawAccentSlots.length === 0
        ? EMPTY_SLOTS
        : rawAccentSlots.map((slot) => deepenSlotWithHashPrefix(slot, flavor));
    entry.accentSlots[accent] = aSlots;
    entry.accentSlotsHash[accent] = aSlotsHash;
  }

  return {
    fSlots: entry.flavorSlots,
    fSlotsHash: entry.flavorSlotsHash,
    aSlots,
    aSlotsHash,
  };
}

function getOledSharedPool(
  bundle: CompiledStyleBundle,
  flavor: FlavorId,
): readonly string[] | undefined {
  const rawShared = bundle.shared;
  if (!rawShared || rawShared.length === 0) {
    return rawShared;
  }

  let byFlavor = oledSharedCache.get(bundle);
  let deepened = byFlavor?.[flavor];
  if (!deepened) {
    deepened = rawShared.map((item) => applyOledDeepening(item, flavor));
    if (!byFlavor) {
      byFlavor = {};
      oledSharedCache.set(bundle, byFlavor);
    }
    byFlavor[flavor] = deepened;
  }
  return deepened;
}

function expandSlotsAndShared(
  text: string,
  delim: string,
  shared: readonly string[] | undefined,
  fSlots: readonly string[],
  aSlots: readonly string[],
  flavorCount: number,
  fSlotsHash?: readonly string[],
  aSlotsHash?: readonly string[],
  depth = 0,
): string {
  if (depth > MAX_SHARED_EXPANSION_DEPTH) {
    return text;
  }
  let pos = text.indexOf(delim);
  if (pos === -1) {
    return text;
  }

  const parts: string[] = [];
  let lastIndex = 0;

  while (pos !== -1) {
    const end = text.indexOf(delim, pos + 1);
    if (end === -1) {
      break;
    }

    if (
      shared !== undefined &&
      end > pos + 2 &&
      text.charCodeAt(pos + 1) === 115 /* 's' */
    ) {
      let sIdx = 0;
      let valid = true;
      for (let i = pos + 2; i < end; i++) {
        const digit = text.charCodeAt(i) - 48;
        if (digit < 0 || digit > 9) {
          valid = false;
          break;
        }
        sIdx = sIdx * 10 + digit;
      }

      if (valid && sIdx < shared.length) {
        if (pos > lastIndex) {
          parts.push(text.slice(lastIndex, pos));
        }
        const sharedChunk = shared[sIdx]!;
        parts.push(
          sharedChunk.indexOf(delim) === -1
            ? sharedChunk
            : expandSlotsAndShared(
                sharedChunk,
                delim,
                shared,
                fSlots,
                aSlots,
                flavorCount,
                fSlotsHash,
                aSlotsHash,
                depth + 1,
              ),
        );
        lastIndex = end + 1;
        pos = text.indexOf(delim, lastIndex);
        continue;
      }
    } else if (end > pos + 1) {
      let idx = 0;
      let valid = true;
      for (let i = pos + 1; i < end; i++) {
        const digit = text.charCodeAt(i) - 48;
        if (digit < 0 || digit > 9) {
          valid = false;
          break;
        }
        idx = idx * 10 + digit;
      }

      if (valid) {
        if (pos > lastIndex) {
          parts.push(text.slice(lastIndex, pos));
        }
        const precededByHash =
          fSlotsHash !== undefined &&
          pos > 0 &&
          text.charCodeAt(pos - 1) === 35 /* '#' */;
        const value = precededByHash
          ? idx < flavorCount
            ? fSlotsHash[idx]
            : aSlotsHash![idx - flavorCount]
          : idx < flavorCount
            ? fSlots[idx]
            : aSlots[idx - flavorCount];
        if (value) {
          parts.push(value);
        }
        lastIndex = end + 1;
        pos = text.indexOf(delim, lastIndex);
        continue;
      }
    }

    pos = text.indexOf(delim, pos + 1);
  }

  if (lastIndex === 0) {
    return text;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts.join('');
}

/**
 * Compute a compact deterministic section-match key (e.g. `"0"` or `"0,2"`)
 * for `(bundle, flavor, url, hostname)` so rendered CSS caches can be shared
 * across all URLs on the same site that match the same section subset.
 */
export function computeBundleSectionMatchKey(
  bundle: CompiledStyleBundle,
  flavor: FlavorId,
  url: string,
  hostname: string,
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
  let key = '';
  for (let i = 0; i < group.sections.length; i++) {
    const section = group.sections[i]!;
    if (matchesSectionRules(section.rules, url, resolvedHost)) {
      key = key ? `${key},${i}` : String(i);
    }
  }
  return key;
}

/**
 * Instantiate exact CSS for a `(flavor, accent, url, hostname)` tuple from a
 * compiled tokenized style bundle (`version: 1` using `\0` or `version: 2`
 * using backtick `` ` `` delimiters).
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

  const delim = bundle.version === 2 ? '`' : '\x00';
  const applyOled = oledCrust && flavor !== 'latte';

  if (applyOled && !templateHasLiteralOledColors(bundle, flavor)) {
    const { fSlots, fSlotsHash, aSlots, aSlotsHash } = getOledSlotsForGroup(
      group,
      flavor,
      accent,
    );
    const oledShared = getOledSharedPool(bundle, flavor);
    return expandSlotsAndShared(
      combined,
      delim,
      oledShared,
      fSlots,
      aSlots,
      group.flavorSlotCount,
      fSlotsHash,
      aSlotsHash,
    );
  }

  const fSlots = group.flavorSlots[flavor] ?? EMPTY_SLOTS;
  const aSlots = group.accentSlots?.[flavor]?.[accent] ?? EMPTY_SLOTS;
  const instantiated = expandSlotsAndShared(
    combined,
    delim,
    bundle.shared,
    fSlots,
    aSlots,
    group.flavorSlotCount,
  );

  if (applyOled) {
    return applyOledDeepening(instantiated, flavor);
  }

  return instantiated;
}
