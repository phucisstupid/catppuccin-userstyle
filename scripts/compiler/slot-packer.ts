/**
 * Schema v2 tokenized slot-table packer and fine SVG data-URI sub-tokenizer.
 */

import { ACCENT_IDS, FLAVOR_IDS } from '../../src/shared/palette';
import type {
  AccentId,
  CompiledStyleBundle,
  CompiledStyleSection,
  CompiledStyleTemplateGroup,
  FlavorId,
  StyleMatchRule,
} from '../../src/shared/types';
import { skipQuotedString } from './css-utils';
import { tryBuildUnified4FlavorBundle } from './lcs-unifier';
import { applyBundleSharedPool } from './shared-pool';
import type { UnwrappedSection, VariantMatrix } from './types';

export { foldDuplicateDarkLightRootBlocks } from './selector-fold';

const LONG_STRING_COLOR_SPLIT_RE =
  /(%23[0-9a-fA-F]{3,8}|#[0-9a-fA-F]{3,8}|rgba?\([^)]+\)|hsla?\([^)]+\)|%22|%27|%3B|%7D)/g;

export function tokenizeCss(css: string, fineQuoted = true): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = css.length;
  while (i < len) {
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      const j = skipQuotedString(css, i);
      const raw = css.slice(i, j);
      if (
        fineQuoted &&
        raw.length > 48 &&
        (raw.includes('%23') ||
          raw.includes('#') ||
          raw.includes('rgb') ||
          raw.includes('hsl'))
      ) {
        const sub = raw.split(LONG_STRING_COLOR_SPLIT_RE);
        for (let k = 0; k < sub.length; k++) {
          const piece = sub[k]!;
          if (piece) tokens.push(piece);
        }
      } else {
        tokens.push(raw);
      }
      i = j;
    } else if (';{}:!'.includes(ch)) {
      tokens.push(ch);
      i++;
    } else {
      let j = i + 1;
      while (j < len && !';{}:!"\''.includes(css[j]!)) j++;
      tokens.push(css.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

function computeSectionSignature(
  sections: readonly UnwrappedSection[],
  fineQuoted: boolean,
): string {
  return sections
    .map(
      (s) =>
        `${JSON.stringify(s.rules)}:${tokenizeCss(s.css, fineQuoted).length}`,
    )
    .join('|');
}

export type TemplatePart = string | { kind: 'F' | 'A'; idx: number };

export class SlotTableBuilder {
  readonly groupFlavors: readonly FlavorId[];
  readonly flavorSlotMap = new Map<string, number>();
  readonly flavorSlotValues: string[][] = [];
  readonly accentSlotMap = new Map<string, number>();
  readonly accentSlotValues: string[][][] = [];

  constructor(groupFlavors: readonly FlavorId[]) {
    this.groupFlavors = groupFlavors;
  }

  emitCell(values: readonly (readonly string[])[], parts: TemplatePart[]): void {
    const numF = this.groupFlavors.length;
    const numA = ACCENT_IDS.length;
    const refVal = values[0]![0]!;

    let allIdentical = true;
    outer: for (let f = 0; f < numF; f++) {
      const row = values[f]!;
      for (let a = 0; a < numA; a++) {
        if (row[a]! !== refVal) {
          allIdentical = false;
          break outer;
        }
      }
    }

    if (allIdentical) {
      if (refVal) parts.push(refVal);
      return;
    }

    let minLen = refVal.length;
    for (let f = 0; f < numF; f++) {
      const row = values[f]!;
      for (let a = 0; a < numA; a++) {
        const l = row[a]!.length;
        if (l < minLen) minLen = l;
      }
    }

    let prefixLen = 0;
    prefixLoop: while (prefixLen < minLen) {
      const c = refVal[prefixLen]!;
      for (let f = 0; f < numF; f++) {
        const row = values[f]!;
        for (let a = 0; a < numA; a++) {
          if (row[a]![prefixLen]! !== c) break prefixLoop;
        }
      }
      prefixLen++;
    }

    let suffixLen = 0;
    suffixLoop: while (suffixLen < minLen - prefixLen) {
      const c = refVal[refVal.length - 1 - suffixLen]!;
      for (let f = 0; f < numF; f++) {
        const row = values[f]!;
        for (let a = 0; a < numA; a++) {
          const v = row[a]!;
          if (v[v.length - 1 - suffixLen]! !== c) break suffixLoop;
        }
      }
      suffixLen++;
    }

    const prefix = prefixLen > 0 ? refVal.slice(0, prefixLen) : '';
    const suffix =
      suffixLen > 0 ? refVal.slice(refVal.length - suffixLen) : '';

    const extractMid = (v: string): string =>
      suffixLen > 0
        ? v.slice(prefixLen, v.length - suffixLen)
        : v.slice(prefixLen);

    let variesByAccent = false;
    accentLoop: for (let f = 0; f < numF; f++) {
      const row = values[f]!;
      const baseMid = extractMid(row[0]!);
      for (let a = 1; a < numA; a++) {
        if (extractMid(row[a]!) !== baseMid) {
          variesByAccent = true;
          break accentLoop;
        }
      }
    }

    if (prefix) parts.push(prefix);

    if (!variesByAccent) {
      const perFlavor: string[] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        perFlavor[f] = extractMid(values[f]![0]!);
      }
      const key = JSON.stringify(perFlavor);
      let fIdx = this.flavorSlotMap.get(key);
      if (fIdx === undefined) {
        fIdx = this.flavorSlotValues.length;
        this.flavorSlotMap.set(key, fIdx);
        this.flavorSlotValues.push(perFlavor);
      }
      parts.push({ kind: 'F', idx: fIdx });
    } else {
      const perFlavorAccent: string[][] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        const row = values[f]!;
        const accArr: string[] = new Array(numA);
        for (let a = 0; a < numA; a++) {
          accArr[a] = extractMid(row[a]!);
        }
        perFlavorAccent[f] = accArr;
      }
      const key = JSON.stringify(perFlavorAccent);
      let aIdx = this.accentSlotMap.get(key);
      if (aIdx === undefined) {
        aIdx = this.accentSlotValues.length;
        this.accentSlotMap.set(key, aIdx);
        this.accentSlotValues.push(perFlavorAccent);
      }
      parts.push({ kind: 'A', idx: aIdx });
    }

    if (suffix) parts.push(suffix);
  }

  emitSubsetChunk(
    presentFlavorIndices: readonly number[],
    values: readonly (readonly string[])[],
    fineQuoted: boolean,
    parts: TemplatePart[],
  ): void {
    const numF = this.groupFlavors.length;
    const numA = ACCENT_IDS.length;

    let variesByAccent = false;
    outer: for (const f of presentFlavorIndices) {
      const row = values[f]!;
      const base = row[0]!;
      for (let a = 1; a < numA; a++) {
        if (row[a]! !== base) {
          variesByAccent = true;
          break outer;
        }
      }
    }

    if (!variesByAccent) {
      this.emitCell(values, parts);
      return;
    }

    const tokGrid: Record<number, string[][]> = {};
    let expectedLen = -1;
    let uniformTokens = true;

    for (const f of presentFlavorIndices) {
      const rows: string[][] = new Array(numA);
      for (let a = 0; a < numA; a++) {
        const toks = tokenizeCss(values[f]![a]!, fineQuoted);
        if (expectedLen === -1) expectedLen = toks.length;
        else if (toks.length !== expectedLen) uniformTokens = false;
        rows[a] = toks;
      }
      tokGrid[f] = rows;
    }

    if (!uniformTokens || expectedLen <= 0) {
      this.emitCell(values, parts);
      return;
    }

    const pendingFlavorChunks: string[] = new Array(numF).fill('');
    let hasPending = false;

    const flushPending = (): void => {
      if (!hasPending) return;
      const cell: string[][] = new Array(numF);
      for (let f = 0; f < numF; f++) {
        cell[f] = new Array(numA).fill(pendingFlavorChunks[f]!);
      }
      this.emitCell(cell, parts);
      pendingFlavorChunks.fill('');
      hasPending = false;
    };

    for (let t = 0; t < expectedLen; t++) {
      let tokVariesByAccent = false;
      for (const f of presentFlavorIndices) {
        const fRows = tokGrid[f]!;
        const ref = fRows[0]![t]!;
        for (let a = 1; a < numA; a++) {
          if (fRows[a]![t]! !== ref) {
            tokVariesByAccent = true;
            break;
          }
        }
        if (tokVariesByAccent) break;
      }

      if (!tokVariesByAccent) {
        for (const f of presentFlavorIndices) {
          pendingFlavorChunks[f] += tokGrid[f]![0]![t]!;
        }
        hasPending = true;
      } else {
        flushPending();
        const cell: string[][] = new Array(numF);
        for (let f = 0; f < numF; f++) {
          const fRows = tokGrid[f];
          if (fRows) {
            const accArr: string[] = new Array(numA);
            for (let a = 0; a < numA; a++) {
              accArr[a] = fRows[a]![t]!;
            }
            cell[f] = accArr;
          } else {
            cell[f] = new Array(numA).fill('');
          }
        }
        this.emitCell(cell, parts);
      }
    }
    flushPending();
  }

  finalize(
    rawSectionTemplates: ReadonlyArray<{
      readonly rules: readonly StyleMatchRule[];
      readonly parts: readonly TemplatePart[];
    }>,
    delimiter: '`' | '\0',
  ): CompiledStyleTemplateGroup {
    const flavorSlotCount = this.flavorSlotValues.length;
    const hasAccentSlots = this.accentSlotValues.length > 0;

    const sections: CompiledStyleSection[] = rawSectionTemplates.map((sec) => {
      const outParts: string[] = [];
      for (let i = 0; i < sec.parts.length; i++) {
        const part = sec.parts[i]!;
        if (typeof part === 'string') {
          outParts.push(part);
        } else if (part.kind === 'F') {
          outParts.push(`${delimiter}${part.idx}${delimiter}`);
        } else {
          outParts.push(`${delimiter}${flavorSlotCount + part.idx}${delimiter}`);
        }
      }
      return {
        rules: sec.rules,
        template: outParts.join(''),
      };
    });

    const flavorSlots: Partial<Record<FlavorId, readonly string[]>> = {};
    for (let fPos = 0; fPos < this.groupFlavors.length; fPos++) {
      const flavor = this.groupFlavors[fPos]!;
      flavorSlots[flavor] = this.flavorSlotValues.map((row) => row[fPos]!);
    }

    if (!hasAccentSlots) {
      return {
        sections,
        flavorSlotCount,
        flavorSlots,
      };
    }

    const accentSlots: Partial<
      Record<FlavorId, Readonly<Record<AccentId, readonly string[]>>>
    > = {};
    for (let fPos = 0; fPos < this.groupFlavors.length; fPos++) {
      const flavor = this.groupFlavors[fPos]!;
      const byAccent = {} as Record<AccentId, readonly string[]>;
      for (let aPos = 0; aPos < ACCENT_IDS.length; aPos++) {
        const accent = ACCENT_IDS[aPos]!;
        byAccent[accent] = this.accentSlotValues.map((row) => row[fPos]![aPos]!);
      }
      accentSlots[flavor] = byAccent;
    }

    return {
      sections,
      flavorSlotCount,
      flavorSlots,
      accentSlots,
    };
  }
}

function buildStandardTemplateGroup(
  slug: string,
  groupFlavors: readonly FlavorId[],
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
  fineQuoted: boolean,
  delimiter: '`' | '\0',
): CompiledStyleTemplateGroup {
  const numF = groupFlavors.length;
  const numA = ACCENT_IDS.length;
  const secCount = sectionFilterIndices.length;

  const tokenized: string[][][][] = new Array(numF);
  for (let f = 0; f < numF; f++) {
    const flavor = groupFlavors[f]!;
    const fAccs: string[][][] = new Array(numA);
    for (let a = 0; a < numA; a++) {
      const allSecs = matrix[flavor][ACCENT_IDS[a]!];
      fAccs[a] = sectionFilterIndices.map((secIdx) =>
        tokenizeCss(allSecs[secIdx]!.css, fineQuoted),
      );
    }
    tokenized[f] = fAccs;
  }

  const firstRuleSource = matrix[groupFlavors[0]!][ACCENT_IDS[0]!];
  const builder = new SlotTableBuilder(groupFlavors);
  const rawSections: Array<{
    readonly rules: readonly StyleMatchRule[];
    readonly parts: TemplatePart[];
  }> = [];

  for (let s = 0; s < secCount; s++) {
    const expectedLen = tokenized[0]![0]![s]!.length;
    for (let f = 0; f < numF; f++) {
      for (let a = 0; a < numA; a++) {
        const actualLen = tokenized[f]![a]![s]!.length;
        if (actualLen !== expectedLen) {
          throw new Error(
            `Token count mismatch in "${slug}" group [${groupFlavors.join(',')}] section ${s} (${groupFlavors[f]}/${ACCENT_IDS[a]}: ${actualLen} vs ${expectedLen})`,
          );
        }
      }
    }

    const parts: TemplatePart[] = [];
    const cell: string[][] = Array.from({ length: numF }, () =>
      new Array<string>(numA),
    );

    for (let t = 0; t < expectedLen; t++) {
      for (let f = 0; f < numF; f++) {
        const fToks = tokenized[f]!;
        const cRow = cell[f]!;
        for (let a = 0; a < numA; a++) {
          cRow[a] = fToks[a]![s]![t]!;
        }
      }
      builder.emitCell(cell, parts);
    }

    rawSections.push({
      rules: firstRuleSource[sectionFilterIndices[s]!]!.rules,
      parts,
    });
  }

  return builder.finalize(rawSections, delimiter);
}

function matrixContainsBacktick(
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
): boolean {
  for (const flavor of FLAVOR_IDS) {
    for (const accent of ACCENT_IDS) {
      const secs = matrix[flavor][accent];
      for (const secIdx of sectionFilterIndices) {
        if (secs[secIdx]!.css.includes('`')) return true;
      }
    }
  }
  return false;
}

export function buildBundleFromMatrix(
  bundleId: string,
  matrix: VariantMatrix,
  sectionFilterIndices: readonly number[],
): CompiledStyleBundle {
  const hasBacktick = matrixContainsBacktick(matrix, sectionFilterIndices);
  const version: 1 | 2 = hasBacktick ? 1 : 2;
  const delimiter: '`' | '\0' = version === 2 ? '`' : '\0';

  let fineQuoted = true;
  const tryComputeGroups = (
    useFine: boolean,
  ): Map<string, FlavorId[]> | null => {
    const sigToFlavors = new Map<string, FlavorId[]>();
    for (const flavor of FLAVOR_IDS) {
      const baseSections = sectionFilterIndices.map(
        (idx) => matrix[flavor][ACCENT_IDS[0]!]![idx]!,
      );
      const sig = computeSectionSignature(baseSections, useFine);

      for (let a = 1; a < ACCENT_IDS.length; a++) {
        const accSections = sectionFilterIndices.map(
          (idx) => matrix[flavor][ACCENT_IDS[a]!]![idx]!,
        );
        const accSig = computeSectionSignature(accSections, useFine);
        if (accSig !== sig) {
          return null;
        }
      }

      const list = sigToFlavors.get(sig);
      if (list) list.push(flavor);
      else sigToFlavors.set(sig, [flavor]);
    }
    return sigToFlavors;
  };

  let sigToFlavors = tryComputeGroups(true);
  if (!sigToFlavors) {
    fineQuoted = false;
    sigToFlavors = tryComputeGroups(false);
    if (!sigToFlavors) {
      throw new Error(
        `Accent token count diverged inside "${bundleId}" even with coarse tokenization`,
      );
    }
  }

  const groups: CompiledStyleTemplateGroup[] = [];
  const flavorGroup = {} as Record<FlavorId, number>;
  const flavorSubgroups = [...sigToFlavors.values()];

  for (const groupFlavors of flavorSubgroups) {
    const groupIdx = groups.length;
    groups.push(
      buildStandardTemplateGroup(
        bundleId,
        groupFlavors,
        matrix,
        sectionFilterIndices,
        fineQuoted,
        delimiter,
      ),
    );
    for (const flavor of groupFlavors) {
      flavorGroup[flavor] = groupIdx;
    }
  }

  const splitBundle: CompiledStyleBundle = {
    version,
    id: bundleId,
    flavorGroup,
    groups,
  };

  let chosen = splitBundle;

  if (flavorSubgroups.length === 2) {
    const unified = tryBuildUnified4FlavorBundle(
      bundleId,
      matrix,
      sectionFilterIndices,
      flavorSubgroups[0]!,
      flavorSubgroups[1]!,
      fineQuoted,
      delimiter,
      version,
    );
    if (unified) {
      const splitLen = JSON.stringify(splitBundle).length;
      const unifiedLen = JSON.stringify(unified).length;
      if (unifiedLen < splitLen) {
        chosen = unified;
      }
    }
  }

  return applyBundleSharedPool(chosen);
}
