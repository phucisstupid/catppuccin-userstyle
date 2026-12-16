/**
 * Bundle-level shared SVG & CSS rule-body pool (`bundle.shared` + `` `s<idx>` ``).
 *
 * Hoists high-value repeated quoted strings (inline SVG data URIs), flat `{...}`
 * declaration bodies, and flat CSS rules into `bundle.shared`, defeating DEFLATE's
 * 32 KiB sliding window. Strictly lossless: verifies 100.000% round-trip equality
 * and only accepts pooling when BOTH raw size and DEFLATE-9 zipped size improve.
 */

import zlib from 'node:zlib';

import type { CompiledStyleBundle } from '../../src/shared/types';
import { skipQuotedString } from './css-utils';

type SharedPoolPassKind = 'quoted' | 'body' | 'rule';

const SHARED_POOL_PASSES: ReadonlyArray<readonly [SharedPoolPassKind, number]> =
  [
    ['quoted', 160],
    ['body', 320],
    ['rule', 320],
  ];

function extractSharedCandidateSpans(
  tpl: string,
  kind: SharedPoolPassKind,
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const len = tpl.length;

  if (kind === 'quoted') {
    let i = 0;
    while (i < len) {
      const ch = tpl[i]!;
      if (ch === '"' || ch === "'") {
        const j = skipQuotedString(tpl, i);
        if (j - i >= 24) spans.push([i, j]);
        i = j;
        continue;
      }
      i++;
    }
    return spans;
  }

  if (kind === 'body') {
    let i = 0;
    while (i < len) {
      const ch = tpl[i]!;
      if (ch === '"' || ch === "'") {
        i = skipQuotedString(tpl, i);
        continue;
      }
      if (ch === '{') {
        let j = i + 1;
        let nested = false;
        while (j < len) {
          const c = tpl[j]!;
          if (c === '"' || c === "'") {
            j = skipQuotedString(tpl, j);
            continue;
          }
          if (c === '{') {
            nested = true;
            break;
          }
          if (c === '}') break;
          j++;
        }
        if (!nested && j < len && tpl[j] === '}') {
          if (j + 1 - i >= 16) spans.push([i, j + 1]);
          i = j + 1;
          continue;
        }
      }
      i++;
    }
    return spans;
  }

  // `rule`: non-overlapping flat CSS rules at depth 0 or inside `@media`/`@supports` (depth 1)
  let i = 0;
  let start = 0;
  let depth = 0;
  while (i < len) {
    const ch = tpl[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(tpl, i);
      continue;
    }
    if (ch === '{') {
      if (depth === 0 && tpl[start] === '@') {
        depth = 1;
        start = i + 1;
      } else {
        depth++;
      }
    } else if (ch === '}') {
      depth--;
      if (depth === 0 || depth === 1) {
        if (i + 1 - start >= 24 && tpl[start] !== '@') {
          spans.push([start, i + 1]);
        }
        start = i + 1;
      }
    } else if (ch === ';' && depth === 0) {
      start = i + 1;
    }
    i++;
  }
  return spans;
}

export function expandSharedTokensOnly(
  text: string,
  delim: '`' | '\0',
  shared: readonly string[],
  depth = 0,
): string {
  if (depth > 4) {
    throw new Error('Shared pool expansion exceeded max depth 4');
  }
  let pos = text.indexOf(delim);
  if (pos === -1) return text;
  const parts: string[] = [];
  let last = 0;

  while (pos !== -1) {
    const end = text.indexOf(delim, pos + 1);
    if (end === -1) break;
    if (end > pos + 2 && text.charCodeAt(pos + 1) === 115 /* 's' */) {
      let sIdx = 0;
      let valid = true;
      for (let k = pos + 2; k < end; k++) {
        const d = text.charCodeAt(k) - 48;
        if (d < 0 || d > 9) {
          valid = false;
          break;
        }
        sIdx = sIdx * 10 + d;
      }
      if (valid && sIdx < shared.length) {
        if (pos > last) parts.push(text.slice(last, pos));
        parts.push(
          expandSharedTokensOnly(shared[sIdx]!, delim, shared, depth + 1),
        );
        last = end + 1;
        pos = text.indexOf(delim, last);
        continue;
      }
    }
    pos = text.indexOf(delim, pos + 1);
  }

  if (last === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts.join('');
}

export function applyBundleSharedPool(
  bundle: CompiledStyleBundle,
): CompiledStyleBundle {
  const delim: '`' | '\0' = bundle.version === 2 ? '`' : '\0';
  const origTemplates: string[] = [];
  for (const g of bundle.groups) {
    for (const sec of g.sections) {
      origTemplates.push(sec.template);
    }
  }

  let current = origTemplates;
  const shared: string[] = [];
  const depths: number[] = [];
  const sharedRefRe = new RegExp(
    `${delim === '`' ? '`' : '\\x00'}s(\\d+)${delim === '`' ? '`' : '\\x00'}`,
    'g',
  );

  for (const [kind, minNetSave] of SHARED_POOL_PASSES) {
    const counts = new Map<string, number>();
    for (const tpl of current) {
      for (const [s, e] of extractSharedCandidateSpans(tpl, kind)) {
        const sub = tpl.slice(s, e);
        counts.set(sub, (counts.get(sub) ?? 0) + 1);
      }
    }

    const winners: Array<{
      readonly str: string;
      readonly save: number;
      readonly depth: number;
    }> = [];

    for (const [str, count] of counts) {
      if (count < 2) continue;
      let innerDepth = 0;
      sharedRefRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = sharedRefRe.exec(str)) !== null) {
        const d = depths[Number(m[1])]! + 1;
        if (d > innerDepth) innerDepth = d;
      }
      if (innerDepth >= 3) continue; // Keep max expansion depth <= 3 (runtime cap = 4)

      const save = (count - 1) * str.length - count * 5 - 3;
      if (save >= minNetSave) {
        winners.push({ str, save, depth: innerDepth });
      }
    }

    if (winners.length === 0) continue;
    winners.sort((a, b) => b.save - a.save);

    const strToToken = new Map<string, string>();
    for (const w of winners) {
      const idx = shared.length;
      shared.push(w.str);
      depths.push(w.depth);
      strToToken.set(w.str, `${delim}s${idx}${delim}`);
    }

    current = current.map((tpl) => {
      const spans = extractSharedCandidateSpans(tpl, kind);
      const parts: string[] = [];
      let last = 0;
      for (let i = 0; i < spans.length; i++) {
        const [s, e] = spans[i]!;
        if (s < last) continue;
        const tok = strToToken.get(tpl.slice(s, e));
        if (tok) {
          if (s > last) parts.push(tpl.slice(last, s));
          parts.push(tok);
          last = e;
        }
      }
      if (last === 0) return tpl;
      if (last < tpl.length) parts.push(tpl.slice(last));
      return parts.join('');
    });
  }

  if (shared.length === 0) {
    return bundle;
  }

  // Exhaustive round-trip verification before considering candidate
  for (let i = 0; i < origTemplates.length; i++) {
    if (
      expandSharedTokensOnly(current[i]!, delim, shared) !== origTemplates[i]!
    ) {
      return bundle;
    }
  }

  let tIdx = 0;
  const candidate: CompiledStyleBundle = {
    version: bundle.version,
    id: bundle.id,
    flavorGroup: bundle.flavorGroup,
    shared,
    groups: bundle.groups.map((g) => ({
      ...g,
      sections: g.sections.map((sec) => ({
        rules: sec.rules,
        template: current[tIdx++]!,
      })),
    })),
  };

  const origBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  const candBuf = Buffer.from(JSON.stringify(candidate), 'utf8');
  if (candBuf.length >= origBuf.length) {
    return bundle;
  }

  const origZip = zlib.deflateRawSync(origBuf, { level: 9 }).length;
  const candZip = zlib.deflateRawSync(candBuf, { level: 9 }).length;
  return candZip <= origZip ? candidate : bundle;
}
