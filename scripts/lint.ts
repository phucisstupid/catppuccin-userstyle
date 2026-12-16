/**
 * Zero-dependency offline static linter powered by the TypeScript Compiler API.
 *
 * Enforces strict TypeScript hygiene (`noUnusedLocals`, `noUnusedParameters`,
 * `noFallthroughCasesInSwitch`, `noImplicitReturns`), MV3 security/privacy
 * invariants, extension manifest store compliance, and strict UI HTML CSP.
 *
 * Usage:
 *   npm run lint                     # Lint all of src/, scripts/, tests/, manifests/
 *   tsx scripts/lint.ts src/shared   # Lint specific paths
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface LintIssue {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly rule: string;
  readonly message: string;
}

const ROOT = process.cwd();

function relPath(absPath: string): string {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

function collectFiles(
  dir: string,
  extensions: readonly string[],
  out: string[] = [],
): string[] {
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      collectFiles(abs, extensions, out);
    } else if (
      entry.isFile() &&
      extensions.some((ext) => entry.name.endsWith(ext))
    ) {
      out.push(abs);
    }
  }
  return out;
}

function getLineCol(
  sourceFile: ts.SourceFile,
  pos: number,
): { line: number; col: number } {
  const lc = sourceFile.getLineAndCharacterOfPosition(pos);
  return { line: lc.line + 1, col: lc.character + 1 };
}

function lintAstFile(absPath: string, issues: LintIssue[]): void {
  const rel = relPath(absPath);
  const text = fs.readFileSync(absPath, 'utf8');
  const sourceFile = ts.createSourceFile(
    absPath,
    text,
    ts.ScriptTarget.Latest,
    true,
  );

  const isSrc = rel.startsWith('src/');
  const isContent = rel.startsWith('src/content/');
  const isScript = rel.startsWith('scripts/');
  const isSelfLinter = rel === 'scripts/lint.ts';

  // Comment-level check: disallow @ts-ignore / @ts-nocheck / @ts-expect-error in src/ and scripts/
  if ((isSrc || isScript) && !isSelfLinter) {
    const suppressionRegex = /(?:\/\/|\/\*)\s*@ts-(?:ignore|nocheck|expect-error)\b/g;
    let match: RegExpExecArray | null = suppressionRegex.exec(text);
    while (match !== null) {
      const { line, col } = getLineCol(sourceFile, match.index);
      issues.push({
        file: rel,
        line,
        col,
        rule: 'no-ts-suppression',
        message: `Forbidden TypeScript suppression comment (${match[0].trim()}).`,
      });
      match = suppressionRegex.exec(text);
    }
  }

  function visit(node: ts.Node): void {
    // 1. Disallow debugger statements everywhere
    if (node.kind === ts.SyntaxKind.DebuggerStatement) {
      const { line, col } = getLineCol(sourceFile, node.getStart(sourceFile));
      issues.push({
        file: rel,
        line,
        col,
        rule: 'no-debugger',
        message: 'Unexpected debugger statement.',
      });
    }

    // 2. Disallow explicit `any` in production src/ and scripts/
    if (
      (isSrc || isScript) &&
      !isSelfLinter &&
      node.kind === ts.SyntaxKind.AnyKeyword
    ) {
      const { line, col } = getLineCol(sourceFile, node.getStart(sourceFile));
      issues.push({
        file: rel,
        line,
        col,
        rule: 'no-explicit-any',
        message: 'Avoid explicit `any`; use `unknown` or a narrow type.',
      });
    }

    // 3. Production src/ security & privacy invariants
    if (isSrc) {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isIdentifier(expr) && expr.text === 'eval') {
          const { line, col } = getLineCol(sourceFile, expr.getStart(sourceFile));
          issues.push({
            file: rel,
            line,
            col,
            rule: 'no-eval',
            message: 'eval() is forbidden under MV3 CSP.',
          });
        }
        if (ts.isPropertyAccessExpression(expr)) {
          const prop = expr.name.text;
          if (prop === 'insertAdjacentHTML' || prop === 'write' && ts.isIdentifier(expr.expression) && expr.expression.text === 'document') {
            const { line, col } = getLineCol(sourceFile, expr.getStart(sourceFile));
            issues.push({
              file: rel,
              line,
              col,
              rule: 'no-unsafe-dom-sink',
              message: `Forbidden DOM HTML sink (${expr.getText(sourceFile)}).`,
            });
          }
          if (
            ts.isIdentifier(expr.expression) &&
            expr.expression.text === 'console' &&
            (prop === 'log' || prop === 'debug')
          ) {
            const { line, col } = getLineCol(sourceFile, expr.getStart(sourceFile));
            issues.push({
              file: rel,
              line,
              col,
              rule: 'no-console-debug',
              message: `Avoid console.${prop}() in extension runtime code.`,
            });
          }
          if (
            prop === 'addEventListener' &&
            node.arguments.length > 0 &&
            ts.isStringLiteral(node.arguments[0]!) &&
            node.arguments[0]!.text === 'beforeunload'
          ) {
            const { line, col } = getLineCol(
              sourceFile,
              node.arguments[0]!.getStart(sourceFile),
            );
            issues.push({
              file: rel,
              line,
              col,
              rule: 'no-beforeunload',
              message:
                'Avoid beforeunload listeners (blocks browser bfcache); use pagehide / visibilitychange.',
            });
          }
        }
      }

      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Function'
      ) {
        const { line, col } = getLineCol(sourceFile, node.getStart(sourceFile));
        issues.push({
          file: rel,
          line,
          col,
          rule: 'no-eval',
          message: 'new Function() is forbidden under MV3 CSP.',
        });
      }

      if (ts.isPropertyAccessExpression(node)) {
        const prop = node.name.text;
        if (prop === 'innerHTML' || prop === 'outerHTML') {
          const { line, col } = getLineCol(sourceFile, node.name.getStart(sourceFile));
          issues.push({
            file: rel,
            line,
            col,
            rule: 'no-unsafe-dom-sink',
            message: `Forbidden DOM property access (.${prop}); use DOM APIs/textContent.`,
          });
        }
        if (isContent && prop === 'adoptedStyleSheets') {
          const { line, col } = getLineCol(sourceFile, node.name.getStart(sourceFile));
          issues.push({
            file: rel,
            line,
            col,
            rule: 'no-adopted-stylesheets',
            message:
              'Avoid document.adoptedStyleSheets in content scripts (breaks under Firefox Xray wrappers).',
          });
        }
        if (
          isContent &&
          (prop === 'localStorage' || prop === 'sessionStorage')
        ) {
          const { line, col } = getLineCol(sourceFile, node.name.getStart(sourceFile));
          issues.push({
            file: rel,
            line,
            col,
            rule: 'no-host-storage',
            message: `Avoid host ${prop} in content scripts; use background GET_WARM_CACHE / SET_WARM_CACHE messages.`,
          });
        }
        if (
          isContent &&
          prop === 'session' &&
          ((ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'storage') ||
            (ts.isIdentifier(node.expression) &&
              node.expression.text === 'storage'))
        ) {
          const { line, col } = getLineCol(sourceFile, node.name.getStart(sourceFile));
          issues.push({
            file: rel,
            line,
            col,
            rule: 'no-content-session-storage',
            message:
              'Direct storage.session access is forbidden in content scripts (storage.session is TRUSTED_CONTEXTS only); use GET_WARM_CACHE / SET_WARM_CACHE.',
          });
        }
      }

      if (
        isContent &&
        ts.isImportSpecifier(node) &&
        ((node.propertyName ?? node.name).text === 'getStorageSession' ||
          (node.propertyName ?? node.name).text === 'storageSession')
      ) {
        const { line, col } = getLineCol(sourceFile, node.getStart(sourceFile));
        issues.push({
          file: rel,
          line,
          col,
          rule: 'no-content-session-storage',
          message: `Importing ${(node.propertyName ?? node.name).text} in content scripts is forbidden (storage.session is TRUSTED_CONTEXTS only); use GET_WARM_CACHE / SET_WARM_CACHE.`,
        });
      }

      if (
        isContent &&
        ts.isIdentifier(node) &&
        (node.text === 'getStorageSession' || node.text === 'storageSession') &&
        !ts.isImportSpecifier(node.parent) &&
        !ts.isPropertyAssignment(node.parent) &&
        !ts.isTypeNode(node.parent)
      ) {
        const { line, col } = getLineCol(sourceFile, node.getStart(sourceFile));
        issues.push({
          file: rel,
          line,
          col,
          rule: 'no-content-session-storage',
          message: `Direct ${node.text} usage is forbidden in content scripts (storage.session is TRUSTED_CONTEXTS only); use GET_WARM_CACHE / SET_WARM_CACHE.`,
        });
      }

      if (
        isContent &&
        ts.isIdentifier(node) &&
        (node.text === 'localStorage' || node.text === 'sessionStorage') &&
        !ts.isPropertyAccessExpression(node.parent) &&
        !ts.isPropertyAssignment(node.parent) &&
        !ts.isTypeNode(node.parent)
      ) {
        const { line, col } = getLineCol(sourceFile, node.getStart(sourceFile));
        issues.push({
          file: rel,
          line,
          col,
          rule: 'no-host-storage',
          message: `Avoid host ${node.text} in content scripts; use background GET_WARM_CACHE / SET_WARM_CACHE messages.`,
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
}

const LINT_DIAG_CODES = new Set([6133, 6192, 6196, 6198, 6199, 7029, 7030]);
const TSC_DIAG_LINE_REGEX = /^(.+?)\((\d+),(\d+)\):\s+error\s+TS(\d+):\s+(.+)$/;

function lintTypeScriptUnused(
  targetFiles: ReadonlySet<string>,
  issues: LintIssue[],
): void {
  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tscBin)) {
    issues.push({
      file: 'scripts/lint.ts',
      line: 1,
      col: 1,
      rule: 'tsc-missing',
      message: `TypeScript compiler not found at ${relPath(tscBin)}; run "npm ci".`,
    });
    return;
  }

  const projectConfigs = ['tsconfig.src.json', 'tsconfig.node.json'].filter(
    (cfg) => fs.existsSync(path.join(ROOT, cfg)),
  );
  const projectsToRun =
    projectConfigs.length > 0 ? projectConfigs : ['tsconfig.json'];
  const seen = new Set<string>();

  for (const projectCfg of projectsToRun) {
    const res = spawnSync(
      process.execPath,
      [
        tscBin,
        '-p',
        projectCfg,
        '--noEmit',
        '--pretty',
        'false',
        '--noUnusedLocals',
        '--noUnusedParameters',
        '--noFallthroughCasesInSwitch',
        '--noImplicitReturns',
      ],
      { cwd: ROOT, encoding: 'utf8' },
    );

    if (res.error) {
      issues.push({
        file: projectCfg,
        line: 1,
        col: 1,
        rule: 'tsc-spawn-error',
        message: `Failed to execute tsc (${projectCfg}): ${res.error.message}`,
      });
      continue;
    }

    if (res.signal !== null) {
      issues.push({
        file: projectCfg,
        line: 1,
        col: 1,
        rule: 'tsc-killed',
        message: `tsc (${projectCfg}) terminated by signal ${res.signal}.`,
      });
      continue;
    }

    const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    let parsedAnyDiag = false;
    for (const rawLine of output.split(/\r?\n/)) {
      const match = rawLine.match(TSC_DIAG_LINE_REGEX);
      if (!match) continue;
      parsedAnyDiag = true;
      const [, filePart, lineStr, colStr, codeStr, msg] = match;
      const code = Number(codeStr);
      if (!LINT_DIAG_CODES.has(code)) continue;
      const abs = path.resolve(ROOT, filePart!);
      if (!targetFiles.has(abs)) continue;
      const rel = relPath(abs);
      if (rel.startsWith('src/adapters/generated/')) continue;
      const dedupeKey = `${rel}:${lineStr}:${colStr}:${code}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      issues.push({
        file: rel,
        line: Number(lineStr),
        col: Number(colStr),
        rule: `ts(${code})`,
        message: msg!,
      });
    }

    if (res.status !== 0 && !parsedAnyDiag) {
      const detail = output.trim().split(/\r?\n/).slice(0, 3).join(' | ');
      issues.push({
        file: projectCfg,
        line: 1,
        col: 1,
        rule: 'tsc-failed',
        message: `tsc (${projectCfg}) exited with code ${String(res.status)} without parseable diagnostics${detail ? `: ${detail}` : '.'}`,
      });
    }
  }
}

function lintManifestsAndHtml(issues: LintIssue[]): void {
  const jsonPaths = [
    'package.json',
    'manifests/base.json',
    'manifests/chrome.json',
    'manifests/firefox.json',
  ];

  for (const rel of jsonPaths) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as Record<string, unknown>;
    } catch (err) {
      issues.push({
        file: rel,
        line: 1,
        col: 1,
        rule: 'valid-json',
        message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (rel.startsWith('manifests/')) {
      const warJson = JSON.stringify(parsed.web_accessible_resources ?? []);
      for (const forbidden of ['styles', 'icons-pack', 'prepaint']) {
        if (warJson.includes(forbidden)) {
          issues.push({
            file: rel,
            line: 1,
            col: 1,
            rule: 'no-war-fingerprinting',
            message: `web_accessible_resources must never expose "${forbidden}".`,
          });
        }
      }
    }

    if (rel === 'manifests/base.json') {
      const desc = typeof parsed.description === 'string' ? parsed.description : '';
      if (desc.length === 0 || desc.length > 132) {
        issues.push({
          file: rel,
          line: 1,
          col: 1,
          rule: 'manifest-description-length',
          message: `Chrome Web Store requires description length 1..132 (found ${desc.length}).`,
        });
      }
      const contentScripts = parsed.content_scripts as
        | Array<{ all_frames?: boolean }>
        | undefined;
      if (contentScripts?.[0]?.all_frames === true) {
        issues.push({
          file: rel,
          line: 1,
          col: 1,
          rule: 'manifest-top-frame-only',
          message:
            'Manifest content_scripts[0].all_frames must be false (use dynamic ctp-curated-frames for curated iframes).',
        });
      }
    }

    if (rel === 'manifests/chrome.json') {
      const minChrome = Number.parseFloat(
        typeof parsed.minimum_chrome_version === 'string'
          ? parsed.minimum_chrome_version
          : '0',
      );
      if (Number.isNaN(minChrome) || minChrome < 121) {
        issues.push({
          file: rel,
          line: 1,
          col: 1,
          rule: 'chrome-min-version',
          message: `Chrome minimum_chrome_version must be >= 121 for 10 MB storage.local/session quota and CSS scrollbar-color (found ${String(parsed.minimum_chrome_version ?? 'missing')}).`,
        });
      }
    }

    if (rel === 'manifests/firefox.json') {
      const bss = parsed.browser_specific_settings as
        | { gecko?: { strict_min_version?: string } }
        | undefined;
      const minVer = Number.parseFloat(bss?.gecko?.strict_min_version ?? '0');
      if (Number.isNaN(minVer) || minVer < 140) {
        issues.push({
          file: rel,
          line: 1,
          col: 1,
          rule: 'firefox-min-version',
          message: `Firefox strict_min_version must be >= 140.0 for AMO data_collection_permissions and ESR support (found ${bss?.gecko?.strict_min_version ?? 'missing'}).`,
        });
      }
    }
  }

  for (const htmlAbs of collectFiles(path.join(ROOT, 'src', 'ui'), ['.html'])) {
    const rel = relPath(htmlAbs);
    const html = fs.readFileSync(htmlAbs, 'utf8');
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html)) {
      issues.push({
        file: rel,
        line: 1,
        col: 1,
        rule: 'mv3-csp-html',
        message: 'Inline <script> is forbidden under MV3 extension CSP.',
      });
    }
    if (/\son[a-z]+\s*=/i.test(html)) {
      issues.push({
        file: rel,
        line: 1,
        col: 1,
        rule: 'mv3-csp-html',
        message: 'Inline event handler attribute is forbidden under MV3 extension CSP.',
      });
    }
    if (/(?:href|src)\s*=\s*["']https?:\/\//i.test(html)) {
      issues.push({
        file: rel,
        line: 1,
        col: 1,
        rule: 'no-remote-cdn',
        message: 'Remote HTTP/HTTPS asset URLs are forbidden in extension UI HTML.',
      });
    }
  }
}

function main(): void {
  const startedAt = performance.now();
  const argPaths = process.argv.slice(2);
  const scanDirs =
    argPaths.length > 0
      ? argPaths.map((p) => path.resolve(ROOT, p))
      : [
          path.join(ROOT, 'src'),
          path.join(ROOT, 'scripts'),
          path.join(ROOT, 'tests'),
        ];

  const tsFiles: string[] = [];
  for (const target of scanDirs) {
    if (!fs.existsSync(target)) continue;
    const stat = fs.statSync(target);
    if (stat.isFile() && target.endsWith('.ts')) {
      tsFiles.push(target);
    } else if (stat.isDirectory()) {
      collectFiles(target, ['.ts'], tsFiles);
    }
  }

  const issues: LintIssue[] = [];
  for (const file of tsFiles) {
    lintAstFile(file, issues);
  }
  lintTypeScriptUnused(new Set(tsFiles.map((f) => path.resolve(f))), issues);
  if (argPaths.length === 0) {
    lintManifestsAndHtml(issues);
  }

  issues.sort((a, b) =>
    a.file !== b.file
      ? a.file.localeCompare(b.file)
      : a.line !== b.line
        ? a.line - b.line
        : a.col - b.col,
  );

  const elapsedMs = (performance.now() - startedAt).toFixed(0);
  if (issues.length > 0) {
    for (const issue of issues) {
      console.error(
        `${issue.file}:${issue.line}:${issue.col} [${issue.rule}] ${issue.message}`,
      );
    }
    console.error(
      `\n[lint] Failed with ${issues.length} issue(s) across ${tsFiles.length} TypeScript files (${elapsedMs} ms).`,
    );
    process.exit(1);
  }

  console.log(
    `[lint] PASSED (${tsFiles.length} TypeScript files + manifests + UI HTML, 0 issues in ${elapsedMs} ms).`,
  );
}

main();
