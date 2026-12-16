/**
 * String-safe CSS lexical utilities, `@-moz-document` unwrapping,
 * `@media (prefers-color-scheme)` tautology folding, and match-rule helpers.
 */

import type {
  StyleMatchRule,
  StyleMatchRuleType,
} from '../../src/shared/types';
import type { UnwrappedSection } from './types';

export function skipQuotedString(css: string, start: number): number {
  const q = css[start]!;
  let idx = start + 1;
  const len = css.length;
  while (idx < len) {
    if (css[idx] === '\\') {
      idx += 2;
      continue;
    }
    if (css[idx] === q) {
      return idx + 1;
    }
    idx++;
  }
  return idx;
}

export function minifyExternalCss(css: string): string {
  if (!css) return '';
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
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      if (pendingSpace && out.length > 0) {
        const prev = out[out.length - 1]!;
        if (!'{};,>~(:'.includes(prev)) out += ' ';
      }
      pendingSpace = false;
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && i + 1 < len && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      pendingSpace = true;
      i = end + 2;
      continue;
    }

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
      const dropBefore = '{};,>~)!'.includes(ch);
      const dropAfter = '{};,>~(:'.includes(prev);
      if (!dropBefore && !dropAfter) out += ' ';
    }
    pendingSpace = false;

    if (ch === '}' && out.endsWith(';')) {
      out = out.slice(0, -1);
    }

    out += ch;
    i++;
  }

  return out.trim();
}

export function unescapeMozRuleString(raw: string): string {
  return raw.replace(/\\\\/g, '\\').replace(/\\(["'])/g, '$1');
}

export function parseMozRuleList(
  condStr: string,
  slug: string,
): StyleMatchRule[] {
  const rules: StyleMatchRule[] = [];
  const ruleRegex =
    /(domain|url-prefix|url|regexp)\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*))\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = ruleRegex.exec(condStr)) !== null) {
    const type = match[1] as StyleMatchRuleType;
    const rawVal = match[2] ?? match[3] ?? match[4]?.trim() ?? '';
    const value =
      match[2] !== undefined || match[3] !== undefined
        ? unescapeMozRuleString(rawVal)
        : rawVal;

    if (type === 'regexp') {
      try {
        new RegExp(`^(?:${value})$`);
      } catch (err) {
        throw new Error(
          `Invalid regexp rule in "${slug}": ${value} (${String(err)})`,
        );
      }
    }

    rules.push({ type, value });
  }
  return rules;
}

export function unwrapMozDocumentSections(
  css: string,
  slug: string,
): UnwrappedSection[] {
  const sections: UnwrappedSection[] = [];
  let i = 0;
  const len = css.length;

  while (i < len) {
    const next = css.indexOf('@-moz-document', i);
    if (next === -1) break;

    const headerStart = next + '@-moz-document'.length;
    let braceIdx = headerStart;
    while (braceIdx < len && css[braceIdx] !== '{') {
      if (css[braceIdx] === '"' || css[braceIdx] === "'") {
        braceIdx = skipQuotedString(css, braceIdx);
      } else {
        braceIdx++;
      }
    }
    if (braceIdx >= len) {
      throw new Error(`Unterminated @-moz-document header in "${slug}"`);
    }

    const cond = css.slice(headerStart, braceIdx).trim();
    let depth = 0;
    let j = braceIdx;
    while (j < len) {
      const ch = css[j]!;
      if (ch === '"' || ch === "'") {
        j = skipQuotedString(css, j);
        continue;
      }
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          j++;
          break;
        }
      }
      j++;
    }

    const inner = css.slice(braceIdx + 1, j - 1);
    if (inner.includes('@-moz-document')) {
      throw new Error(`Nested @-moz-document found in "${slug}"`);
    }

    sections.push({
      rules: parseMozRuleList(cond, slug),
      css: inner,
    });
    i = j;
  }

  if (sections.length === 0) {
    throw new Error(`Zero @-moz-document blocks extracted for "${slug}"`);
  }

  return sections;
}

/**
 * Safely collapse adjacent identical `@media (prefers-color-scheme: light){X}`
 * and `@media (prefers-color-scheme: dark){X}` blocks (exact tautology when
 * `lightFlavor === darkFlavor`) into unconditional `X`.
 */
export function foldIdenticalColorSchemeMedia(css: string): string {
  const chunks: string[] = [];
  let i = 0;
  let lastEmit = 0;
  const len = css.length;

  function readMediaBlock(
    pos: number,
  ): { scheme: 'light' | 'dark'; body: string; end: number } | null {
    const m = css
      .slice(pos, pos + 48)
      .match(/^@media\s*\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)\s*\{/);
    if (!m) return null;
    const scheme = m[1] as 'light' | 'dark';
    const bodyStart = pos + m[0].length;
    let depth = 1;
    let j = bodyStart;
    while (j < len && depth > 0) {
      const ch = css[j]!;
      if (ch === '"' || ch === "'") {
        j = skipQuotedString(css, j);
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      j++;
    }
    if (depth !== 0) return null;
    return { scheme, body: css.slice(bodyStart, j - 1), end: j };
  }

  while (i < len) {
    const next = css.indexOf('@media', i);
    if (next === -1) break;
    const first = readMediaBlock(next);
    if (first) {
      let secondPos = first.end;
      while (secondPos < len && /\s/.test(css[secondPos]!)) secondPos++;
      const second = readMediaBlock(secondPos);
      if (
        second &&
        second.scheme !== first.scheme &&
        first.body === second.body
      ) {
        chunks.push(css.slice(lastEmit, next));
        chunks.push(first.body);
        lastEmit = second.end;
        i = second.end;
        continue;
      }
    }
    i = next + 6;
  }

  if (lastEmit === 0) return css;
  chunks.push(css.slice(lastEmit));
  return chunks.join('');
}

export function splitTopLevelRules(css: string): string[] {
  const rules: string[] = [];
  let i = 0;
  const len = css.length;
  let start = 0;
  let depth = 0;

  while (i < len) {
    const ch = css[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(css, i);
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        rules.push(css.slice(start, i + 1));
        start = i + 1;
      }
    } else if (ch === ';' && depth === 0) {
      rules.push(css.slice(start, i + 1));
      start = i + 1;
    }
    i++;
  }

  if (start < len) {
    const tail = css.slice(start);
    if (tail.trim()) {
      rules.push(tail);
    }
  }
  return rules;
}

export function splitSelectorList(sel: string): string[] {
  const items: string[] = [];
  let i = 0;
  let start = 0;
  let paren = 0;
  let bracket = 0;
  const len = sel.length;

  while (i < len) {
    const ch = sel[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(sel, i);
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    else if (ch === ',' && paren === 0 && bracket === 0) {
      items.push(sel.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  items.push(sel.slice(start));
  return items;
}

export function findFirstUnquotedBrace(rule: string): number {
  let i = 0;
  const len = rule.length;
  while (i < len) {
    const ch = rule[i]!;
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(rule, i);
      continue;
    }
    if (ch === '{') return i;
    i++;
  }
  return -1;
}

export function dedupeMatchRules(
  rules: readonly StyleMatchRule[],
): StyleMatchRule[] {
  const seen = new Set<string>();
  const out: StyleMatchRule[] = [];
  for (const r of rules) {
    const key = `${r.type}:${r.value}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

export function extractDisplayHosts(
  rules: readonly StyleMatchRule[],
  fallbackHosts: readonly string[],
): string[] {
  const hosts = new Set<string>();
  for (const r of rules) {
    if (r.type === 'domain') {
      hosts.add(r.value);
    } else if (r.type === 'url-prefix' || r.type === 'url') {
      try {
        hosts.add(new URL(r.value).hostname);
      } catch {
        // Ignore non-URL prefixes
      }
    }
  }
  if (hosts.size === 0) {
    for (const h of fallbackHosts) hosts.add(h);
  }
  return [...hosts];
}
