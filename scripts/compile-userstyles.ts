/**
 * Build-time Catppuccin Userstyles & Custom Adapters Compiler CLI (Schema v2)
 *
 * Orchestrates modular compilation pipeline under `scripts/compiler/`:
 *   - `less-pipeline.ts`: offline LESS rendering, vendored `@import` inlining,
 *     3-hue accent-invariance detection, custom adapters (`discord`/`gitlab`), SHA-256 cache.
 *   - `slot-packer.ts`: Schema v2 tokenization, SVG sub-tokenization, dark/light
 *     selector folding, and 4-flavor rule+declaration LCS unification.
 *   - `shared-pool.ts`: DEFLATE-9-gated bundle-level `shared` SVG/rule-body pooling.
 *   - `codegen.ts`: split `upstream-matcher.ts` & compact `upstream-catalog.ts` emission.
 *   - `verify.ts`: 100%-coverage (130/130) structural, OLED, and LESS fidelity verifier.
 *
 * CLI flags:
 *   --jobs=<N>            Worker process concurrency (default: min(8, cpus)).
 *   --only=<a,b>          Compile only specific slugs (skips catalog overwrite).
 *   --no-cache            Bypass SHA-256 incremental cache.
 *   --stats               Compute DEFLATE-9 zipped byte stats during compile.
 *   --verify              Verify 100.000% byte-for-byte identity across ALL 130 bundles.
 *   --verify-only         Skip compiling; run `--verify` against existing `generated/styles/*.json`.
 */

import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeUpstreamMatcherAndCatalog } from './compiler/codegen';
import {
  compileCustomAdapterBundle,
  compileStyleEntry,
  computeCustomSpecHash,
  computeGlobalCompilerHash,
  computeStyleEntryHash,
  isCacheRecordValidOnDisk,
  loadCompilerCache,
  saveCompilerCache,
} from './compiler/less-pipeline';
import {
  AUDIT_MANIFEST_PATH,
  type AuditManifest,
  CATALOG_OUT_PATH,
  type CompiledStyleOutcome,
  CUSTOM_BUNDLE_SPECS,
  type CustomAdapterSpec,
  GENERATED_STYLES_DIR,
  MATCHER_OUT_PATH,
  type ManifestStyleEntry,
  ROOT,
  VENDOR_STYLES_DIR,
  type VerifyTarget,
  type WorkerCompileMessage,
  type WorkerCompileResult,
  type WorkerErrorMessage,
  type WorkerTaskMessage,
  type WorkerVerifyMessage,
  type WorkerVerifyResult,
} from './compiler/types';
import { runVerification, verifyTargetSubset } from './compiler/verify';

export { foldDuplicateDarkLightRootBlocks } from './compiler/slot-packer';

const __filename = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------
// Parallel Worker Pool Dispatch
// ---------------------------------------------------------------------------

function sendAndExit(
  reply: WorkerCompileResult | WorkerVerifyResult | WorkerErrorMessage,
  exitCode: number,
): void {
  if (typeof process.send === 'function') {
    process.send(reply, undefined, undefined, () => {
      process.exit(exitCode);
    });
  } else {
    process.exit(exitCode);
  }
}

async function runWorkerMode(): Promise<void> {
  process.on('message', async (msg: WorkerTaskMessage) => {
    try {
      if (msg.mode === 'verify') {
        const res = await verifyTargetSubset(
          msg.targets,
          msg.stylesDir ?? GENERATED_STYLES_DIR,
        );
        const reply: WorkerVerifyResult = {
          ok: true,
          checks: res.checks,
          stylesVerified: res.stylesVerified,
          maxInstMs: res.maxInstMs,
        };
        sendAndExit(reply, 0);
        return;
      }

      const outDir = msg.outputDir ?? GENERATED_STYLES_DIR;
      const outcomes: CompiledStyleOutcome[] = [];
      const outcomesBySlug: Record<string, CompiledStyleOutcome[]> = {};
      for (const entry of msg.entries) {
        const res = await compileStyleEntry(entry, msg.computeZipStats, outDir);
        outcomes.push(...res);
        outcomesBySlug[entry.slug] = res;
      }
      const reply: WorkerCompileResult = { ok: true, outcomes, outcomesBySlug };
      sendAndExit(reply, 0);
    } catch (err) {
      const reply: WorkerErrorMessage = {
        ok: false,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      };
      sendAndExit(reply, 1);
    }
  });
}

function runCompileWorkerChunk(
  entries: readonly ManifestStyleEntry[],
  computeZipStats: boolean,
  outputDir: string,
): Promise<{
  outcomes: CompiledStyleOutcome[];
  outcomesBySlug: Readonly<Record<string, readonly CompiledStyleOutcome[]>>;
}> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--worker-mode'], {
      execArgv: process.execArgv,
      stdio: 'inherit',
    });

    let settled = false;
    child.on('message', (msg: WorkerCompileResult | WorkerErrorMessage) => {
      if (settled) return;
      settled = true;
      if (msg.ok) {
        resolve({
          outcomes: [...msg.outcomes],
          outcomesBySlug: msg.outcomesBySlug,
        });
      } else {
        reject(new Error(msg.error));
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `Compile worker exited without delivering IPC reply (code=${String(code)}, signal=${String(signal)})`,
          ),
        );
      }
    });

    child.send({
      mode: 'compile',
      entries,
      computeZipStats,
      outputDir,
    } satisfies WorkerCompileMessage);
  });
}

function runVerifyWorkerChunk(
  targets: readonly VerifyTarget[],
  stylesDir: string,
): Promise<{ checks: number; stylesVerified: number; maxInstMs: number }> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--worker-mode'], {
      execArgv: process.execArgv,
      stdio: 'inherit',
    });

    let settled = false;
    child.on('message', (msg: WorkerVerifyResult | WorkerErrorMessage) => {
      if (settled) return;
      settled = true;
      if (msg.ok) {
        resolve({
          checks: msg.checks,
          stylesVerified: msg.stylesVerified,
          maxInstMs: msg.maxInstMs,
        });
      } else {
        reject(new Error(msg.error));
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `Verify worker exited without delivering IPC reply (code=${String(code)}, signal=${String(signal)})`,
          ),
        );
      }
    });

    child.send({
      mode: 'verify',
      targets,
      stylesDir,
    } satisfies WorkerVerifyMessage);
  });
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--worker-mode')) {
    await runWorkerMode();
    return;
  }

  const verify = args.includes('--verify');
  const verifyOnly = args.includes('--verify-only');
  const noCache = args.includes('--no-cache');
  const computeZipStats = verify || args.includes('--stats');
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const onlySlugs = onlyArg
    ? new Set(
        onlyArg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;

  const jobsArg = args.find((a) => a.startsWith('--jobs='));
  const jobs = jobsArg
    ? Math.max(1, parseInt(jobsArg.slice('--jobs='.length), 10) || 1)
    : Math.min(8, Math.max(1, os.cpus().length));

  if (verifyOnly) {
    await runVerification(jobs, runVerifyWorkerChunk);
    return;
  }

  const startMs = Date.now();
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;

  const targetEntries = onlySlugs
    ? manifest.styles.filter((s) => onlySlugs.has(s.slug))
    : [...manifest.styles];

  const targetCustomSpecs = onlySlugs
    ? CUSTOM_BUNDLE_SPECS.filter((s) => onlySlugs.has(s.id))
    : [...CUSTOM_BUNDLE_SPECS];

  if (targetEntries.length === 0 && targetCustomSpecs.length === 0) {
    throw new Error(
      'No matching styles found in audit-manifest.json or custom adapters',
    );
  }

  fs.mkdirSync(GENERATED_STYLES_DIR, { recursive: true });

  // When `--verify` is active, stage freshly compiled bundles into an isolated
  // sibling directory and promote them to `generated/styles/` ONLY after
  // verification passes, so a failed `--verify` never leaves corrupted artifacts.
  const stagingDir = verify
    ? path.join(
        path.dirname(GENERATED_STYLES_DIR),
        `.styles-staging-${process.pid}-${Date.now()}`,
      )
    : null;
  const compileOutDir = stagingDir ?? GENERATED_STYLES_DIR;

  if (stagingDir) {
    fs.mkdirSync(stagingDir, { recursive: true });
    if (onlySlugs) {
      for (const file of fs.readdirSync(GENERATED_STYLES_DIR)) {
        if (file.endsWith('.json')) {
          fs.copyFileSync(
            path.join(GENERATED_STYLES_DIR, file),
            path.join(stagingDir, file),
          );
        }
      }
    }
  }

  try {
    const useCache = !verify && !noCache;
    const cache = loadCompilerCache();
    const globalHash = computeGlobalCompilerHash();

    const cachedOutcomes: CompiledStyleOutcome[] = [];
    const entriesToCompile: ManifestStyleEntry[] = [];
    const entryHashes = new Map<string, string>();

    for (const entry of targetEntries) {
      const inputHash = computeStyleEntryHash(globalHash, entry);
      entryHashes.set(entry.slug, inputHash);
      const cacheKey = `upstream:${entry.slug}`;
      const record = cache.entries[cacheKey];
      if (useCache && isCacheRecordValidOnDisk(record, inputHash)) {
        cachedOutcomes.push(...record.outcomes);
      } else {
        entriesToCompile.push(entry);
      }
    }

    const customSpecsToCompile: CustomAdapterSpec[] = [];
    const customHashes = new Map<string, string>();
    const customOutcomes: CompiledStyleOutcome[] = [];

    for (const spec of targetCustomSpecs) {
      const inputHash = computeCustomSpecHash(globalHash, spec);
      customHashes.set(spec.id, inputHash);
      const cacheKey = `custom:${spec.id}`;
      const record = cache.entries[cacheKey];
      if (useCache && isCacheRecordValidOnDisk(record, inputHash)) {
        customOutcomes.push(...record.outcomes);
      } else {
        customSpecsToCompile.push(spec);
      }
    }

    const cacheHitStyles = targetEntries.length - entriesToCompile.length;
    console.log(
      `[compile-userstyles] Compiling ${entriesToCompile.length}/${targetEntries.length} upstream` +
        (cacheHitStyles > 0 ? ` (${cacheHitStyles} cached)` : '') +
        ` + ${customSpecsToCompile.length}/${targetCustomSpecs.length} custom styles ` +
        `across 4 flavors x 14 accents (jobs=${jobs})...`,
    );

    let freshUpstreamOutcomes: CompiledStyleOutcome[] = [];

    if (entriesToCompile.length > 0) {
      if (jobs <= 1 || entriesToCompile.length <= 3) {
        for (const entry of entriesToCompile) {
          const res = await compileStyleEntry(
            entry,
            computeZipStats,
            compileOutDir,
          );
          freshUpstreamOutcomes.push(...res);
          cache.entries[`upstream:${entry.slug}`] = {
            inputHash: entryHashes.get(entry.slug)!,
            outcomes: res,
          };
        }
      } else {
        // LPT greedy bin-packing by `.user.less` size descending to minimize tail latency
        const weighted = entriesToCompile
          .map((entry) => {
            const lp = path.join(
              VENDOR_STYLES_DIR,
              entry.slug,
              'catppuccin.user.less',
            );
            return { entry, size: fs.statSync(lp).size };
          })
          .sort((a, b) => b.size - a.size);

        const workerCount = Math.min(jobs, weighted.length);
        const buckets: ManifestStyleEntry[][] = Array.from(
          { length: workerCount },
          () => [],
        );
        const loads = new Array<number>(workerCount).fill(0);

        for (const item of weighted) {
          let minIdx = 0;
          for (let i = 1; i < workerCount; i++) {
            if (loads[i]! < loads[minIdx]!) minIdx = i;
          }
          buckets[minIdx]!.push(item.entry);
          loads[minIdx]! += item.size;
        }

        const workerResults = await Promise.all(
          buckets
            .filter((b) => b.length > 0)
            .map((b) => runCompileWorkerChunk(b, computeZipStats, compileOutDir)),
        );
        for (const wr of workerResults) {
          freshUpstreamOutcomes.push(...wr.outcomes);
          for (const [slug, res] of Object.entries(wr.outcomesBySlug)) {
            cache.entries[`upstream:${slug}`] = {
              inputHash: entryHashes.get(slug)!,
              outcomes: res,
            };
          }
        }
      }
    }

    for (const spec of customSpecsToCompile) {
      const res = compileCustomAdapterBundle(
        spec,
        computeZipStats,
        compileOutDir,
      );
      customOutcomes.push(res);
      cache.entries[`custom:${spec.id}`] = {
        inputHash: customHashes.get(spec.id)!,
        outcomes: [res],
      };
    }

    const allUpstreamOutcomes = [...cachedOutcomes, ...freshUpstreamOutcomes];
    const allOutcomes = [...allUpstreamOutcomes, ...customOutcomes];

    const totalRaw = allOutcomes.reduce((s, o) => s + o.bundleBytes, 0);
    const unified4Count = allOutcomes.filter((o) => o.groupsCount === 1).length;
    const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);

    console.log(
      `[compile-userstyles] Built ${allOutcomes.length} bundles ` +
        `(${allUpstreamOutcomes.length} upstream + ${customOutcomes.length} custom; ` +
        `${unified4Count}/${allOutcomes.length} unified 4-flavor) in ${elapsedSec}s`,
    );
    if (computeZipStats) {
      const totalZip = allOutcomes.reduce((s, o) => s + o.zipBytes, 0);
      console.log(
        `[compile-userstyles] Total raw: ${(totalRaw / 1024 / 1024).toFixed(2)} MiB | ` +
          `Total zipped (DEFLATE-9): ${(totalZip / 1024 / 1024).toFixed(2)} MiB (${(totalZip / 1024).toFixed(1)} KiB)`,
      );
    } else {
      console.log(
        `[compile-userstyles] Total raw: ${(totalRaw / 1024 / 1024).toFixed(2)} MiB`,
      );
    }

    // Verify staged outputs BEFORE promoting them into `generated/styles/`
    if (stagingDir) {
      await runVerification(jobs, runVerifyWorkerChunk, stagingDir);
      for (const file of fs.readdirSync(stagingDir)) {
        if (file.endsWith('.json')) {
          fs.renameSync(
            path.join(stagingDir, file),
            path.join(GENERATED_STYLES_DIR, file),
          );
        }
      }
    }

    if (!onlySlugs) {
      const expectedFiles = new Set(allOutcomes.map((o) => `${o.id}.json`));
      for (const file of fs.readdirSync(GENERATED_STYLES_DIR)) {
        if (file.endsWith('.json') && !expectedFiles.has(file)) {
          fs.rmSync(path.join(GENERATED_STYLES_DIR, file));
        }
      }
      writeUpstreamMatcherAndCatalog(allUpstreamOutcomes);
      console.log(
        `[compile-userstyles] Wrote matcher -> ${path.relative(ROOT, MATCHER_OUT_PATH)} & catalog -> ${path.relative(ROOT, CATALOG_OUT_PATH)}`,
      );
    }

    saveCompilerCache(cache);
  } finally {
    if (stagingDir) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  void main().catch((err) => {
    console.error('[compile-userstyles] FAILED:', err);
    process.exit(1);
  });
}
