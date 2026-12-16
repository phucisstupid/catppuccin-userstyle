/**
 * Rule-level and declaration-level LCS 4-flavor bundle unification.
 *
 * Merges split `latte` + `dark3` template groups into a single unified 4-flavor
 * template group with exhaustive 56-combination byte-for-byte verification.
 */

import { ACCENT_IDS, FLAVOR_IDS } from '../../src/shared/palette';
import type {
  CompiledStyleBundle,
  FlavorId,
  StyleMatchRule,
} from '../../src/shared/types';
import {
  findFirstUnquotedBrace,
  skipQuotedString,
  splitTopLevelRules,
} from './css-utils';
import {
  SlotTableBuilder,
  type TemplatePart,
  tokenizeCss,
} from './slot-packer';
import type { VariantMatrix } from './types';

type AlignOp =
  | { readonly kind: 'both'; readonly aIdx: number; readonly bIdx: number }
  | { readonly kind: 'a'; readonly aIdx: number }
  | { readonly kind: 'b'; readonly bIdx: number };

const MAX_LCS_CELLS = 4_000_000;

function alignKeySequences(
  keysA: readonly string[],
  keysB: readonly string[],
): AlignOp[] | null {
  const nA = keysA.length;
  const nB = keysB.length;

  let prefix = 0;
  while (prefix < nA && prefix < nB && keysA[prefix] === keysB[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < nA - prefix &&
    suffix < nB - prefix &&
    keysA[nA - 1 - suffix] === keysB[nB - 1 - suffix]
  ) {
    suffix++;
  }

  const m = nA - prefix - suffix;
  const n = nB - prefix - suffix;

  const ops: AlignOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'both', aIdx: i, bIdx: i });
  }

  if (m === 0) {
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'b', bIdx: prefix + j });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'a', aIdx: prefix + i });
    }
  } else {
    if ((m + 1) * (n + 1) > MAX_LCS_CELLS) {
      return null;
    }
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
      const kA = keysA[prefix + i]!;
      const rowOff = i * stride;
      const nextOff = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (kA === keysB[prefix + j]!) {
          dp[rowOff + j] = dp[nextOff + j + 1]! + 1;
        } else {
          const down = dp[nextOff + j]!;
          const right = dp[rowOff + j + 1]!;
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (keysA[prefix + i] === keysB[prefix + j]) {
        ops.push({ kind: 'both', aIdx: prefix + i, bIdx: prefix + j });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: 'a', aIdx: prefix + i });
        i++;
      } else {
        ops.push({ kind: 'b', bIdx: prefix + j });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: 'a', aIdx: prefix + i });
      i++;
    }
    while (j < n) {
      ops.push({ kind: 'b', bIdx: prefix + j });
      j++;
    }
  }

  for (let s = suffix - 1; s >= 0; s--) {
    ops.push({ kind: 'both', aIdx: nA - 1 - s, bIdx: nB - 1 - s });
  }

  return ops;
}

function getCssRuleStructuralKey(rule: string): string {
  const braceIdx = findFirstUnquotedBrace(rule);
  if (braceIdx === -1) return rule;
  return rule.slice(0, braceIdx);
}

function splitDeclarationsWithSemi(body: string): string[] {
  const decls: string[] = [];
  let i = 0;
  const len = body.length;
  let start = 0;
  let paren = 0;
  let brace = 0;

  while (i < len) {
    const ch = body[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(body, i);
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === ';' && paren === 0 && brace === 0) {
      decls.push(body.slice(start, i + 1));
      start = i + 1;
    }
    i++;
  }

  if (start < len) {
    decls.push(body.slice(start));
  }
  return decls;
}

function getDeclarationPropertyKey(decl: string): string {
  let i = 0;
  const len = decl.length;
  while (i < len) {
    const ch = decl[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(decl, i);
      continue;
    }
    if (ch === ':') return decl.slice(0, i);
    i++;
  }
  return decl;
}

function tryEmitTokenAlignedStrings(
  strings: readonly (readonly string[])[],
  fineQuoted: boolean,
  builder: SlotTableBuilder,
  parts: TemplatePart[],
): boolean {
  const numF = strings.length;
  const numA = ACCENT_IDS.length;

  const tokGrid: string[][][] = new Array(numF);
  let expectedLen = -1;

  for (let f = 0; f < numF; f++) {
    const fRow = strings[f]!;
    const fToks: string[][] = new Array(numA);
    for (let a = 0; a < numA; a++) {
      const toks = tokenizeCss(fRow[a]!, fineQuoted);
      if (expectedLen === -1) expectedLen = toks.length;
      else if (toks.length !== expectedLen) return false;
      fToks[a] = toks;
    }
    tokGrid[f] = fToks;
  }

  const cell: string[][] = Array.from({ length: numF }, () =>
    new Array<string>(numA),
  );
  for (let t = 0; t < expectedLen; t++) {
    for (let f = 0; f < numF; f++) {
      const cRow = cell[f]!;
      const fToks = tokGrid[f]!;
      for (let a = 0; a < numA; a++) {
        cRow[a] = fToks[a]![t]!;
      }
    }
    builder.emitCell(cell, parts);
  }
  return true;
}

function alignTwoGroupRuleList(
  rulesGrid: readonly (readonly (readonly string[])[])[],
  groupAIndices: readonly number[],
  groupBIndices: readonly number[],
  fineQuoted: boolean,
  builder: SlotTableBuilder,
  parts: TemplatePart[],
): boolean {
  const numF = FLAVOR_IDS.length;
  const numA = ACCENT_IDS.length;
  const repA = groupAIndices[0]!;
  const repB = groupBIndices[0]!;

  const lenA = rulesGrid[repA]![0]!.length;
  const lenB = rulesGrid[repB]![0]!.length;
  for (const f of groupAIndices) {
    for (let a = 0; a < numA; a++) {
      if (rulesGrid[f]![a]!.length !== lenA) return false;
    }
  }
  for (const f of groupBIndices) {
    for (let a = 0; a < numA; a++) {
      if (rulesGrid[f]![a]!.length !== lenB) return false;
    }
  }

  const keysA = rulesGrid[repA]![0]!.map(getCssRuleStructuralKey);
  const keysB = rulesGrid[repB]![0]!.map(getCssRuleStructuralKey);
  const ops = alignKeySequences(keysA, keysB);
  if (!ops) return false;

  const emptyAccRow: readonly string[] = new Array<string>(numA).fill('');

  for (const op of ops) {
    if (op.kind === 'a') {
      const cell: (readonly string[])[] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        if (groupAIndices.includes(f)) {
          const row: string[] = new Array(numA);
          for (let a = 0; a < numA; a++) row[a] = rulesGrid[f]![a]![op.aIdx]!;
          cell[f] = row;
        } else {
          cell[f] = emptyAccRow;
        }
      }
      builder.emitSubsetChunk(groupAIndices, cell, fineQuoted, parts);
      continue;
    }

    if (op.kind === 'b') {
      const cell: (readonly string[])[] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        if (groupBIndices.includes(f)) {
          const row: string[] = new Array(numA);
          for (let a = 0; a < numA; a++) row[a] = rulesGrid[f]![a]![op.bIdx]!;
          cell[f] = row;
        } else {
          cell[f] = emptyAccRow;
        }
      }
      builder.emitSubsetChunk(groupBIndices, cell, fineQuoted, parts);
      continue;
    }

    const ruleValues: string[][] = new Array(numF);
    for (let f = 0; f < numF; f++) {
      const rIdx = groupAIndices.includes(f) ? op.aIdx : op.bIdx;
      const row: string[] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        row[a] = rulesGrid[f]![a]![rIdx]!;
      }
      ruleValues[f] = row;
    }

    if (tryEmitTokenAlignedStrings(ruleValues, fineQuoted, builder, parts)) {
      continue;
    }

    const refRule = ruleValues[0]![0]!;
    const braceIdx = findFirstUnquotedBrace(refRule);
    if (braceIdx === -1) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const header = refRule.slice(0, braceIdx);
    let sameHeaderAndBraces = true;
    for (let f = 0; f < numF && sameHeaderAndBraces; f++) {
      for (let a = 0; a < numA; a++) {
        const rv = ruleValues[f]![a]!;
        if (
          !rv.startsWith(header) ||
          rv[braceIdx] !== '{' ||
          rv[rv.length - 1] !== '}'
        ) {
          sameHeaderAndBraces = false;
          break;
        }
      }
    }

    if (!sameHeaderAndBraces) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const trimmedHeader = header.trimStart();
    if (trimmedHeader.startsWith('@')) {
      if (/^@(?:media|supports|container|layer)\b/i.test(trimmedHeader)) {
        const innerGrid: string[][][] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          const accLists: string[][] = new Array(numA);
          for (let a = 0; a < numA; a++) {
            const rv = ruleValues[f]![a]!;
            accLists[a] = splitTopLevelRules(rv.slice(braceIdx + 1, -1));
          }
          innerGrid[f] = accLists;
        }
        const savedPartsLen = parts.length;
        parts.push(`${header}{`);
        if (
          alignTwoGroupRuleList(
            innerGrid,
            groupAIndices,
            groupBIndices,
            fineQuoted,
            builder,
            parts,
          )
        ) {
          parts.push('}');
          continue;
        }
        parts.length = savedPartsLen;
      }
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const declGrid: string[][][] = new Array(numF);
    for (let f = 0; f < numF; f++) {
      const accLists: string[][] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        const rv = ruleValues[f]![a]!;
        accLists[a] = splitDeclarationsWithSemi(rv.slice(braceIdx + 1, -1));
      }
      declGrid[f] = accLists;
    }

    const dLenA = declGrid[repA]![0]!.length;
    const dLenB = declGrid[repB]![0]!.length;
    let uniformDeclCounts = true;
    for (const f of groupAIndices) {
      for (let a = 0; a < numA; a++) {
        if (declGrid[f]![a]!.length !== dLenA) uniformDeclCounts = false;
      }
    }
    for (const f of groupBIndices) {
      for (let a = 0; a < numA; a++) {
        if (declGrid[f]![a]!.length !== dLenB) uniformDeclCounts = false;
      }
    }

    if (!uniformDeclCounts) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    const dKeysA = declGrid[repA]![0]!.map(getDeclarationPropertyKey);
    const dKeysB = declGrid[repB]![0]!.map(getDeclarationPropertyKey);
    const dOps = alignKeySequences(dKeysA, dKeysB);
    if (!dOps) {
      builder.emitCell(ruleValues, parts);
      continue;
    }

    parts.push(`${header}{`);
    for (const dop of dOps) {
      if (dop.kind === 'a') {
        const cell: (readonly string[])[] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          if (groupAIndices.includes(f)) {
            const row: string[] = new Array(numA);
            for (let a = 0; a < numA; a++) row[a] = declGrid[f]![a]![dop.aIdx]!;
            cell[f] = row;
          } else {
            cell[f] = emptyAccRow;
          }
        }
        builder.emitSubsetChunk(groupAIndices, cell, fineQuoted, parts);
      } else if (dop.kind === 'b') {
        const cell: (readonly string[])[] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          if (groupBIndices.includes(f)) {
            const row: string[] = new Array(numA);
            for (let a = 0; a < numA; a++) row[a] = declGrid[f]![a]![dop.bIdx]!;
            cell[f] = row;
          } else {
            cell[f] = emptyAccRow;
          }
        }
        builder.emitSubsetChunk(groupBIndices, cell, fineQuoted, parts);
      } else {
        const coreValues: string[][] = new Array(numF);
        const semiValues: string[][] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          const dIdx = groupAIndices.includes(f) ? dop.aIdx : dop.bIdx;
          const cRow: string[] = new Array(numA);
          const sRow: string[] = new Array(numA);
          for (let a = 0; a < numA; a++) {
            const raw = declGrid[f]![a]![dIdx]!;
            if (raw.endsWith(';')) {
              cRow[a] = raw.slice(0, -1);
              sRow[a] = ';';
            } else {
              cRow[a] = raw;
              sRow[a] = '';
            }
          }
          coreValues[f] = cRow;
          semiValues[f] = sRow;
        }

        if (
          !tryEmitTokenAlignedStrings(coreValues, fineQuoted, builder, parts)
        ) {
          builder.emitCell(coreValues, parts);
        }
        builder.emitCell(semiValues, parts);
      }
    }
    parts.push('}');
  }

  return true;
}

export function tryBuildUnified4FlavorBundle(
  bundleId: string,
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
  groupAFlavors: readonly FlavorId[],
  groupBFlavors: readonly FlavorId[],
  fineQuoted: boolean,
  delimiter: '`' | '\0',
  version: 1 | 2,
): CompiledStyleBundle | null {
  const numF = FLAVOR_IDS.length;
  const numA = ACCENT_IDS.length;
  const groupAIndices = groupAFlavors.map((fl) => FLAVOR_IDS.indexOf(fl));
  const groupBIndices = groupBFlavors.map((fl) => FLAVOR_IDS.indexOf(fl));

  for (const secIdx of sectionFilterIndices) {
    const refRulesJson = JSON.stringify(
      matrix[FLAVOR_IDS[0]!][ACCENT_IDS[0]!]![secIdx]!.rules,
    );
    for (const flavor of FLAVOR_IDS) {
      const rulesJson = JSON.stringify(
        matrix[flavor][ACCENT_IDS[0]!]![secIdx]!.rules,
      );
      if (rulesJson !== refRulesJson) return null;
    }
  }

  const builder = new SlotTableBuilder(FLAVOR_IDS);
  const rawSections: Array<{
    readonly rules: readonly StyleMatchRule[];
    readonly parts: TemplatePart[];
  }> = [];

  for (const secIdx of sectionFilterIndices) {
    const rules = matrix[FLAVOR_IDS[0]!][ACCENT_IDS[0]!]![secIdx]!.rules;
    const parts: TemplatePart[] = [];

    const secStrings: string[][] = new Array(numF);
    for (let f = 0; f < numF; f++) {
      const flavor = FLAVOR_IDS[f]!;
      const row: string[] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        row[a] = matrix[flavor][ACCENT_IDS[a]!]![secIdx]!.css;
      }
      secStrings[f] = row;
    }

    if (!tryEmitTokenAlignedStrings(secStrings, fineQuoted, builder, parts)) {
      const rulesGrid: string[][][] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        const accRules: string[][] = new Array(numA);
        for (let a = 0; a < numA; a++) {
          accRules[a] = splitTopLevelRules(secStrings[f]![a]!);
        }
        rulesGrid[f] = accRules;
      }

      if (
        !alignTwoGroupRuleList(
          rulesGrid,
          groupAIndices,
          groupBIndices,
          fineQuoted,
          builder,
          parts,
        )
      ) {
        return null;
      }
    }

    rawSections.push({ rules, parts });
  }

  const group = builder.finalize(rawSections, delimiter);
  const candidate: CompiledStyleBundle = {
    version,
    id: bundleId,
    flavorGroup: { latte: 0, frappe: 0, macchiato: 0, mocha: 0 },
    groups: [group],
  };

  // Exhaustive 100.000% byte-for-byte self-check across ALL 4 flavors x 14 accents x sections
  for (const flavor of FLAVOR_IDS) {
    const fSlots = group.flavorSlots[flavor] ?? [];
    for (const accent of ACCENT_IDS) {
      const aSlots = group.accentSlots?.[flavor]?.[accent] ?? [];
      for (let s = 0; s < sectionFilterIndices.length; s++) {
        const expected = matrix[flavor][accent]![sectionFilterIndices[s]!]!.css;
        const tpl = group.sections[s]!.template;
        let out = '';
        let last = 0;
        let pos = tpl.indexOf(delimiter);
        while (pos !== -1) {
          const end = tpl.indexOf(delimiter, pos + 1);
          if (end === -1) break;
          if (pos > last) out += tpl.slice(last, pos);
          const slotIdx = Number(tpl.slice(pos + 1, end));
          out +=
            slotIdx < group.flavorSlotCount
              ? (fSlots[slotIdx] ?? '')
              : (aSlots[slotIdx - group.flavorSlotCount] ?? '');
          last = end + 1;
          pos = tpl.indexOf(delimiter, last);
        }
        if (last === 0) out = tpl;
        else if (last < tpl.length) out += tpl.slice(last);

        if (out !== expected) {
          return null;
        }
      }
    }
  }

  return candidate;
}
