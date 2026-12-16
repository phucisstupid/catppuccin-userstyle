/**
 * Lexical CSS Syntax Level 3 `@import` sanitizer, remote URL / `image-set()`
 * neutralizer, and UTF-8 byte-safe truncation.
 *
 * - `stripRemoteCssImports()` strips remote `@import` rules (`http:`, `https:`,
 *   protocol-relative `//`, WHATWG backslash variants `\\` / `https:\\`, `data:`,
 *   `blob:`), including CSS backslash-escaped keywords/schemes (`@\69mport`),
 *   escaped-newline line continuations (`\\\n`, `\\\r\n`, `\\\r`, `\\\f`),
 *   comment-obfuscated forms, zero-whitespace quoted `@import"https://..."`,
 *   block-terminated `@import {}` rules per CSS Syntax Level 3 §5.4.2, and
 *   WHATWG URL §4.3 embedded tab/LF/CR or C0 control characters — while
 *   preserving normal CSS declarations and escapes.
 * - `stripRemoteCssUrls()` neutralizes remote `http:` / `https:` / `//` / `\\`
 *   URLs inside `url(...)`, `image-set(...)`, `-webkit-image-set(...)`,
 *   `image(...)`, and `src(...)` (preserving inline `data:`, `#fragment`, and
 *   relative URLs).
 */

import { MAX_CUSTOM_CSS_BYTES } from './defaults';

const TEXT_ENCODER = new TextEncoder();

// CSS Syntax Level 3 §4.3.4 / §4.3.7:
// - Escaped newline (`\\\r\n`, `\\\n`, `\\\r`, `\\\f`) inside strings is a line
//   continuation decoded to empty string.
// - Hex escape (`\1`..`\10ffff` with optional trailing whitespace/CRLF).
// - Literal single-character escape (`\X`).
const CSS_ESCAPE_REGEX =
  /\\(?:\r\n|[\n\r\f]|([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f0-9a-fA-F]))/g;
// In `@import`, block http(s): (including scheme-relative / WHATWG backslash
// variants like `http:evil.test` and `https:\\evil.test`), protocol-relative
// `//` / `\\` / `/\`, data: (nested `@import` inside `data:text/css,...`), and blob:.
const REMOTE_IMPORT_SCHEME_REGEX = /^(?:https?:|[/\\]{2}|data:|blob:)/i;
// In `url(...)` / `image-set(...)` / `image(...)` / `src(...)`, block remote
// http(s): and protocol-relative `//` / `\\` / `/\` while preserving inline
// `data:`, `#fragment`, and relative local URLs.
const REMOTE_URL_SCHEME_REGEX = /^(?:https?:|[/\\]{2})/i;

function decodeCssEscapes(raw: string): string {
  if (!raw.includes('\\')) {
    return raw;
  }
  return raw.replace(
    CSS_ESCAPE_REGEX,
    (_match, hex: string | undefined, literal: string | undefined) => {
      if (literal !== undefined) {
        return literal;
      }
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (
          cp > 0 &&
          cp <= 0x10ffff &&
          !(cp >= 0xd800 && cp <= 0xdfff)
        ) {
          return String.fromCodePoint(cp);
        }
        return '\ufffd';
      }
      // CSS Syntax Level 3 §4.3.4 escaped-newline line continuation
      return '';
    },
  );
}

export function advanceCssEscape(input: string, backslashIdx: number): number {
  const len = input.length;
  let i = backslashIdx + 1;
  if (i < len && input[i] === '\r' && input[i + 1] === '\n') {
    return i + 2;
  }
  if (i < len && /[\n\r\f]/.test(input[i]!)) {
    return i + 1;
  }
  if (i < len && /[0-9a-fA-F]/.test(input[i]!)) {
    let hexCount = 0;
    while (i < len && hexCount < 6 && /[0-9a-fA-F]/.test(input[i]!)) {
      i++;
      hexCount++;
    }
    if (input[i] === '\r' && input[i + 1] === '\n') {
      i += 2;
    } else if (i < len && /[ \t\r\n\f]/.test(input[i]!)) {
      i++;
    }
  } else if (i < len) {
    i++;
  }
  return i;
}

function readQuotedString(
  input: string,
  startIdx: number,
): { readonly value: string; readonly endIdx: number } {
  const quote = input[startIdx]!;
  let i = startIdx + 1;
  while (i < input.length) {
    const c = input[i]!;
    if (c === '\\') {
      i = advanceCssEscape(input, i);
      continue;
    }
    if (c === quote) {
      return { value: input.slice(startIdx + 1, i), endIdx: i + 1 };
    }
    if (c === '\n' || c === '\r' || c === '\f') {
      return { value: input.slice(startIdx + 1, i), endIdx: i };
    }
    i++;
  }
  return { value: input.slice(startIdx + 1), endIdx: input.length };
}

export function normalizeDecodedCssUrl(raw: string): string {
  // Per WHATWG URL §4.3: strip all ASCII tab/LF/CR anywhere in the URL and
  // trim leading/trailing C0 controls + ASCII space (`\x00-\x20`).
  return decodeCssEscapes(raw)
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
}

function skipCssWsAndComments(input: string, startIdx: number): number {
  const len = input.length;
  let i = startIdx;
  while (i < len) {
    const ch = input[i]!;
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

function isRemoteImportBody(rawBody: string): boolean {
  const len = rawBody.length;
  let idx = skipCssWsAndComments(rawBody, 0);
  if (idx >= len) {
    return false;
  }

  // Case 1: `@import "..."` / `@import '...'` (zero-or-more whitespace/comments after @import).
  // Parsed lexically without stripping `/*...*/` inside quoted strings.
  const firstChar = rawBody[idx];
  if (firstChar === '"' || firstChar === "'") {
    const { value } = readQuotedString(rawBody, idx);
    return REMOTE_IMPORT_SCHEME_REGEX.test(normalizeDecodedCssUrl(value));
  }

  // Case 2: `@import url(...)` — parse quoted strings (including literal `)` or `\29 `)
  // and unquoted escaped URLs BEFORE decoding CSS escapes.
  const identStart = idx;
  while (idx < len) {
    const c = rawBody[idx]!;
    if (c === '\\') {
      idx = advanceCssEscape(rawBody, idx);
      continue;
    }
    if (/[a-zA-Z0-9_-]/.test(c)) {
      idx++;
      continue;
    }
    break;
  }

  const fnName = decodeCssEscapes(rawBody.slice(identStart, idx)).toLowerCase();
  if (fnName !== 'url') {
    return false;
  }
  idx = skipCssWsAndComments(rawBody, idx);
  if (rawBody[idx] !== '(') {
    return false;
  }
  idx = skipCssWsAndComments(rawBody, idx + 1);
  if (idx >= len) {
    return false;
  }

  const argStart = rawBody[idx];
  if (argStart === '"' || argStart === "'") {
    const { value } = readQuotedString(rawBody, idx);
    return REMOTE_IMPORT_SCHEME_REGEX.test(normalizeDecodedCssUrl(value));
  }

  // Unquoted `url(...)` — scan to unescaped `)` so `\)` and `\29 ` cannot terminate early
  const rawStart = idx;
  while (idx < len) {
    const c = rawBody[idx]!;
    if (c === '\\') {
      idx = advanceCssEscape(rawBody, idx);
      continue;
    }
    if (c === ')') {
      break;
    }
    idx++;
  }

  const decodedUrl = normalizeDecodedCssUrl(rawBody.slice(rawStart, idx));
  return REMOTE_IMPORT_SCHEME_REGEX.test(decodedUrl);
}

const MAX_IMPORT_STRIP_PASSES = 16;

function stripRemoteCssImportsOnce(css: string): string {
  if (!css.includes('@')) {
    return css;
  }

  const len = css.length;
  const parts: string[] = [];
  let lastCopied = 0;
  let i = 0;

  while (i < len) {
    const ch = css[i]!;

    // Skip comments safely
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Skip quoted strings safely (including escaped-newline line continuations)
    if (ch === '"' || ch === "'") {
      i = readQuotedString(css, i).endIdx;
      continue;
    }

    // Advance full CSS escapes outside strings (`\@import` is an ident token,
    // while `\\@import` and `\69 @import` still land on `@`).
    if (ch === '\\') {
      i = advanceCssEscape(css, i);
      continue;
    }

    if (ch === '@') {
      const atStart = i;
      i++;
      const identStart = i;
      while (i < len) {
        const c = css[i]!;
        if (c === '\\') {
          i = advanceCssEscape(css, i);
          continue;
        }
        if (/[a-zA-Z0-9_-]/.test(c)) {
          i++;
          continue;
        }
        break;
      }

      const rawKeyword = css.slice(identStart, i);
      const decodedKeyword = decodeCssEscapes(rawKeyword).toLowerCase();
      if (decodedKeyword === 'import') {
        const bodyStart = i;
        let parenDepth = 0;
        while (i < len) {
          const c = css[i]!;
          if (c === '/' && css[i + 1] === '*') {
            const end = css.indexOf('*/', i + 2);
            i = end === -1 ? len : end + 2;
            continue;
          }
          if (c === '"' || c === "'") {
            i = readQuotedString(css, i).endIdx;
            continue;
          }
          if (c === '\\') {
            i = advanceCssEscape(css, i);
            continue;
          }
          if (c === '(') {
            parenDepth++;
            i++;
            continue;
          }
          if (c === ')' && parenDepth > 0) {
            parenDepth--;
            i++;
            continue;
          }
          if (c === ';' && parenDepth === 0) {
            i++;
            break;
          }
          // Per CSS Syntax Level 3 §5.4.2, a `{ ... }` simple block terminates
          // an at-rule at top level (so `@import {} @import "https://..."` MUST
          // finish the first `@import` after `}` and inspect the second independently).
          if (c === '{' && parenDepth === 0) {
            let braceDepth = 1;
            i++;
            while (i < len && braceDepth > 0) {
              const bc = css[i]!;
              if (bc === '/' && css[i + 1] === '*') {
                const end = css.indexOf('*/', i + 2);
                i = end === -1 ? len : end + 2;
                continue;
              }
              if (bc === '"' || bc === "'") {
                i = readQuotedString(css, i).endIdx;
                continue;
              }
              if (bc === '\\') {
                i = advanceCssEscape(css, i);
                continue;
              }
              if (bc === '{') {
                braceDepth++;
              } else if (bc === '}') {
                braceDepth--;
              }
              i++;
            }
            break;
          }
          // An unmatched `}` closes the enclosing block without consuming `}`.
          if (c === '}' && parenDepth === 0) {
            break;
          }
          i++;
        }

        const body = css.slice(bodyStart, i);
        if (isRemoteImportBody(body)) {
          if (atStart > lastCopied) {
            parts.push(css.slice(lastCopied, atStart));
          }
          // Replace with a non-ident-merging, hex-escape-terminating CSS comment
          // separator so adjacent fragments can never splice into `@import` or `url(`.
          parts.push('/**/');
          lastCopied = i;
        }
      }
      continue;
    }

    i++;
  }

  if (lastCopied === 0) {
    return css;
  }
  if (lastCopied < len) {
    parts.push(css.slice(lastCopied));
  }
  return parts.join('');
}

/**
 * Strip remote `@import` rules (`http:`, `https:`, protocol-relative `//`),
 * including CSS backslash-escaped keywords/schemes (e.g. `@\69mport`),
 * escaped-newline continuations, WHATWG control characters, comment-obfuscated
 * forms, block-terminated `@import {}` rules, zero-whitespace quoted
 * `@import"https://..."`, and multi-layer token-splicing payloads — replacing
 * each stripped rule with an empty CSS comment separator in a bounded fixed-point loop while
 * preserving normal CSS declarations and escapes (e.g. `content: "\2022"`).
 */
export function stripRemoteCssImports(css: string): string {
  let current = css;
  for (let pass = 0; pass < MAX_IMPORT_STRIP_PASSES; pass++) {
    const next = stripRemoteCssImportsOnce(current);
    if (next === current) {
      return current;
    }
    current = next;
  }
  return current;
}

// CSS Images 4 / Fonts 4 functions whose direct `<string>` arguments are fetched as URLs.
const STRING_URL_FUNCTION_NAMES = new Set([
  'image-set',
  '-webkit-image-set',
  'image',
  'src',
]);

/**
 * Neutralize remote `http:`, `https:`, and protocol-relative `//` URLs inside
 * `url(...)`, `image-set(...)`, `-webkit-image-set(...)`, `image(...)`, and
 * `src(...)` in user/imported custom CSS (including CSS backslash-escaped
 * function names, escaped-newline continuations, and WHATWG URL §4.3 control
 * characters) while preserving inline `data:`, `#fragment`, relative URLs,
 * nested descriptor strings like `type("image/webp")`, and valid CSS grammar.
 */
export function stripRemoteCssUrls(css: string): string {
  if (!css.includes('(')) {
    return css;
  }

  const len = css.length;
  const parts: string[] = [];
  const parenIsStringUrlFnStack: boolean[] = [];
  let lastCopied = 0;
  let i = 0;

  while (i < len) {
    const ch = css[i]!;

    // Skip comments safely
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Quoted strings: neutralize when directly inside image-set() / -webkit-image-set() / image() / src()
    if (ch === '"' || ch === "'") {
      const quoted = readQuotedString(css, i);
      const insideStringUrlFn =
        parenIsStringUrlFnStack.length > 0 &&
        parenIsStringUrlFnStack[parenIsStringUrlFnStack.length - 1] === true;
      if (
        insideStringUrlFn &&
        REMOTE_URL_SCHEME_REGEX.test(normalizeDecodedCssUrl(quoted.value))
      ) {
        if (i > lastCopied) {
          parts.push(css.slice(lastCopied, i));
        }
        parts.push('"data:,"');
        lastCopied = quoted.endIdx;
      }
      i = quoted.endIdx;
      continue;
    }

    if (ch === '(') {
      parenIsStringUrlFnStack.push(false);
      i++;
      continue;
    }

    if (ch === ')') {
      if (parenIsStringUrlFnStack.length > 0) {
        parenIsStringUrlFnStack.pop();
      }
      i++;
      continue;
    }

    // Scan CSS identifiers (potentially starting with a backslash escape like `\75rl(` or `\69mage-set(`)
    if (ch === '\\' || /[a-zA-Z_-]/.test(ch)) {
      const identStart = i;
      while (i < len) {
        const c = css[i]!;
        if (c === '\\') {
          i = advanceCssEscape(css, i);
          continue;
        }
        if (/[a-zA-Z0-9_-]/.test(c)) {
          i++;
          continue;
        }
        break;
      }

      if (i < len && css[i] === '(') {
        const fnName = decodeCssEscapes(css.slice(identStart, i)).toLowerCase();
        if (fnName === 'url') {
          const argIdx = skipCssWsAndComments(css, i + 1);

          let rawUrl = '';
          let closeIdx = argIdx;
          if (argIdx < len && (css[argIdx] === '"' || css[argIdx] === "'")) {
            const quoted = readQuotedString(css, argIdx);
            rawUrl = quoted.value;
            closeIdx = quoted.endIdx;
            // Advance to matching closing `)` respecting nested `<url-modifier>`
            // functions (e.g. `cross-origin(anonymous)`), strings, comments, and escapes.
            let parenDepth = 1;
            while (closeIdx < len && parenDepth > 0) {
              const c = css[closeIdx]!;
              if (c === '/' && css[closeIdx + 1] === '*') {
                const end = css.indexOf('*/', closeIdx + 2);
                closeIdx = end === -1 ? len : end + 2;
                continue;
              }
              if (c === '"' || c === "'") {
                closeIdx = readQuotedString(css, closeIdx).endIdx;
                continue;
              }
              if (c === '\\') {
                closeIdx = advanceCssEscape(css, closeIdx);
                continue;
              }
              if (c === '(') {
                parenDepth++;
                closeIdx++;
                continue;
              }
              if (c === ')') {
                parenDepth--;
                closeIdx++;
                continue;
              }
              closeIdx++;
            }
          } else {
            const rawStart = argIdx;
            while (closeIdx < len) {
              const c = css[closeIdx]!;
              if (c === '\\') {
                closeIdx = advanceCssEscape(css, closeIdx);
                continue;
              }
              if (c === ')') {
                rawUrl = css.slice(rawStart, closeIdx);
                closeIdx++;
                break;
              }
              closeIdx++;
            }
            if (closeIdx === len && rawUrl === '') {
              rawUrl = css.slice(rawStart, closeIdx);
            }
          }

          if (REMOTE_URL_SCHEME_REGEX.test(normalizeDecodedCssUrl(rawUrl))) {
            if (identStart > lastCopied) {
              parts.push(css.slice(lastCopied, identStart));
            }
            parts.push('url("data:,")');
            lastCopied = closeIdx;
            i = closeIdx;
            continue;
          }
          i = closeIdx;
          continue;
        }

        // Push function frame so direct `<string>` URL args inside image-set() /
        // -webkit-image-set() / image() / src() are neutralized while nested
        // descriptor functions like type("image/webp") push `false`.
        parenIsStringUrlFnStack.push(STRING_URL_FUNCTION_NAMES.has(fnName));
        i++; // consume '('
        continue;
      }
      continue;
    }

    i++;
  }

  if (lastCopied === 0) {
    return css;
  }
  if (lastCopied < len) {
    parts.push(css.slice(lastCopied));
  }
  return parts.join('');
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte codepoints or UTF-16 surrogate pairs.
 */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  // Every UTF-16 code unit encodes to at most 3 UTF-8 bytes (surrogate pairs: 2 units -> 4 bytes)
  if (input.length * 3 <= maxBytes) {
    return input;
  }
  if (TEXT_ENCODER.encode(input).byteLength <= maxBytes) {
    return input;
  }

  let bytes = 0;
  let idx = 0;
  while (idx < input.length) {
    const cp = input.codePointAt(idx)!;
    const width = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + width > maxBytes) {
      break;
    }
    bytes += width;
    idx += cp > 0xffff ? 2 : 1;
  }
  return input.slice(0, idx);
}

/**
 * Sanitize optional user-supplied per-site custom CSS by stripping remote
 * `@import` rules (including `data:`/`blob:`), neutralizing remote `url(...)`
 * references (preventing imported tracking beacons or remote font loads), and
 * enforcing the 64 KiB UTF-8 byte cap.
 */
export function sanitizeCustomCss(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined;
  }
  const stripped = stripRemoteCssUrls(stripRemoteCssImports(raw));
  const cleaned = stripped !== raw ? stripped.trim() : stripped;
  if (
    cleaned.length === 0 ||
    (stripped !== raw && /^(?:\s|\/\*\*\/)*$/.test(cleaned))
  ) {
    return undefined;
  }
  return truncateUtf8Bytes(cleaned, MAX_CUSTOM_CSS_BYTES);
}
