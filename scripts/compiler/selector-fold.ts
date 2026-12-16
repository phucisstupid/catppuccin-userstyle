/**
 * Strict boundary-safe duplicate dark/light CSS selector folding.
 *
 * Collapses adjacent identical dark/light selector rule sequences emitted when
 * `lightFlavor === darkFlavor` (e.g., `:root[dark]` + `:root:not([dark])` ->
 * `:root:is([dark],:not([dark]))`), preserving 100% identical CSS specificity,
 * selector token boundaries, and declaration bytes.
 */

import {
  findFirstUnquotedBrace,
  splitSelectorList,
  splitTopLevelRules,
} from './css-utils';

function isSelectorTokenBoundary(ch: string | undefined): boolean {
  if (ch === undefined) return true;
  return (
    ch === ' ' ||
    ch === '>' ||
    ch === '+' ||
    ch === '~' ||
    ch === ':' ||
    ch === '.' ||
    ch === '[' ||
    ch === '#' ||
    ch === '\t' ||
    ch === '\n'
  );
}

function transformRulePrefixStrict(
  rule: string,
  fromPrefix: string,
  toPrefix: string,
): string | null {
  const trimmed = rule.trimStart();
  const leadingWs = rule.slice(0, rule.length - trimmed.length);
  const braceIdx = findFirstUnquotedBrace(trimmed);
  if (braceIdx === -1) return null;

  if (trimmed.startsWith('@')) {
    if (!/^@(?:media|supports|container|layer)\b/i.test(trimmed)) {
      return null;
    }
    const header = trimmed.slice(0, braceIdx + 1);
    const inner = trimmed.slice(braceIdx + 1, -1);
    const innerRules = splitTopLevelRules(inner);
    if (innerRules.length === 0) return null;
    const out: string[] = [];
    for (const r of innerRules) {
      const t = transformRulePrefixStrict(r, fromPrefix, toPrefix);
      if (t === null) return null;
      out.push(t);
    }
    return leadingWs + header + out.join('') + '}';
  }

  const selectorPart = trimmed.slice(0, braceIdx);
  const bodyPart = trimmed.slice(braceIdx);
  const items = splitSelectorList(selectorPart);
  const outItems: string[] = [];

  for (const item of items) {
    const itemTrimmed = item.trimStart();
    const itemWs = item.slice(0, item.length - itemTrimmed.length);
    if (!itemTrimmed.startsWith(fromPrefix)) return null;
    if (!isSelectorTokenBoundary(itemTrimmed[fromPrefix.length])) return null;
    outItems.push(itemWs + toPrefix + itemTrimmed.slice(fromPrefix.length));
  }

  return leadingWs + outItems.join(',') + bodyPart;
}

const DARK_LIGHT_SELECTOR_PAIRS: ReadonlyArray<
  readonly [string, string, string]
> = [
  [':root[dark]', ':root:not([dark])', ':root:is([dark],:not([dark]))'],
  [':root:not([dark])', ':root[dark]', ':root:is(:not([dark]),[dark])'],
  [
    ':root[data-theme="dark"]',
    ':root[data-theme="light"]',
    ':root:is([data-theme="dark"],[data-theme="light"])',
  ],
  [
    ':root[data-theme="light"]',
    ':root[data-theme="dark"]',
    ':root:is([data-theme="light"],[data-theme="dark"])',
  ],
  [
    '[data-theme="dark"]',
    '[data-theme="light"]',
    ':is([data-theme="dark"],[data-theme="light"])',
  ],
  [
    '[data-theme="light"]',
    '[data-theme="dark"]',
    ':is([data-theme="light"],[data-theme="dark"])',
  ],
  [':root.dark-mode', ':root.light-mode', ':root:is(.dark-mode,.light-mode)'],
  [':root.light-mode', ':root.dark-mode', ':root:is(.light-mode,.dark-mode)'],
  [':root.dark', ':root.light', ':root:is(.dark,.light)'],
  [':root.light', ':root.dark', ':root:is(.light,.dark)'],
  ['html.dark', 'html.light', 'html:is(.dark,.light)'],
  ['html.light', 'html.dark', 'html:is(.light,.dark)'],
  ['body.dark', 'body.light', 'body:is(.dark,.light)'],
  ['body.light', 'body.dark', 'body:is(.light,.dark)'],
  ['.dark-mode', '.light-mode', ':is(.dark-mode,.light-mode)'],
  ['.light-mode', '.dark-mode', ':is(.light-mode,.dark-mode)'],
  ['.theme-dark', '.theme-light', ':is(.theme-dark,.theme-light)'],
  ['.theme-light', '.theme-dark', ':is(.theme-light,.theme-dark)'],
  [
    '[data-color-scheme="dark"]',
    '[data-color-scheme="light"]',
    ':is([data-color-scheme="dark"],[data-color-scheme="light"])',
  ],
  [
    '[data-color-scheme="light"]',
    '[data-color-scheme="dark"]',
    ':is([data-color-scheme="light"],[data-color-scheme="dark"])',
  ],
  ['.dark', '.light', ':is(.dark,.light)'],
  ['.light', '.dark', ':is(.light,.dark)'],
];

export function foldDuplicateDarkLightRootBlocks(css: string): string {
  if (!css.includes('dark') && !css.includes('light')) return css;
  const rules = splitTopLevelRules(css);
  if (rules.length < 2) return css;

  const rulePositions = new Map<string, number[]>();
  for (let idx = 0; idx < rules.length; idx++) {
    const r = rules[idx]!;
    const list = rulePositions.get(r);
    if (list) list.push(idx);
    else rulePositions.set(r, [idx]);
  }

  let changed = false;
  const out: string[] = [];
  let i = 0;

  while (i < rules.length) {
    let matched = false;
    for (const [p1, p2, merged] of DARK_LIGHT_SELECTOR_PAIRS) {
      const firstAsP2 = transformRulePrefixStrict(rules[i]!, p1, p2);
      if (firstAsP2 === null) continue;

      const candidates = rulePositions.get(firstAsP2);
      if (!candidates) continue;

      let j = -1;
      for (let c = 0; c < candidates.length; c++) {
        if (candidates[c]! > i) {
          j = candidates[c]!;
          break;
        }
      }
      if (j === -1) continue;

      const blockLen = j - i;
      if (j + blockLen <= rules.length) {
        let allOk = true;
        const mergedBlock: string[] = [];
        for (let k = 0; k < blockLen; k++) {
          const r1 = rules[i + k]!;
          const r2 = rules[j + k]!;
          const asP2 = transformRulePrefixStrict(r1, p1, p2);
          if (asP2 !== null && asP2 === r2) {
            const m = transformRulePrefixStrict(r1, p1, merged);
            if (m === null) {
              allOk = false;
              break;
            }
            mergedBlock.push(m);
          } else if (r1 === r2 && !r1.includes(p1) && !r1.includes(p2)) {
            mergedBlock.push(r1);
          } else {
            allOk = false;
            break;
          }
        }

        if (allOk) {
          let origBytes = 0;
          for (let idx = i; idx < j + blockLen; idx++) {
            origBytes += rules[idx]!.length;
          }
          let mergedBytes = 0;
          for (const r of mergedBlock) mergedBytes += r.length;

          if (mergedBytes < origBytes) {
            out.push(...mergedBlock);
            i = j + blockLen;
            changed = true;
            matched = true;
            break;
          }
        }
      }
    }

    if (!matched) {
      out.push(rules[i]!);
      i++;
    }
  }

  return changed ? out.join('') : css;
}
