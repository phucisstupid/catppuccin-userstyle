/**
 * 100%-coverage byte-for-byte fidelity & structural verifier for all 130
 * compiled style bundles (128 upstream + 2 custom) and 390 OLED combinations.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { ACCENT_IDS, FLAVOR_IDS } from '../../src/shared/palette';
import {
  applyOledDeepening,
  instantiateStyleBundle,
  matchesSectionRules,
} from '../../src/shared/style-template';
import type {
  AccentId,
  CompiledStyleBundle,
  CompiledStyleSection,
  CompiledStyleTemplateGroup,
  FlavorId,
} from '../../src/shared/types';
import {
  compileOneVariant,
  parseDefaultUsercssVars,
  renderCustomAdapterBundleCss,
} from './less-pipeline';
import { expandSharedTokensOnly } from './shared-pool';
import {
  AUDIT_MANIFEST_PATH,
  type AuditManifest,
  CUSTOM_BUNDLE_SPECS,
  GENERATED_STYLES_DIR,
  VENDOR_STYLES_DIR,
  type VerifyTarget,
} from './types';

// Flagship URL-matched verification targets (expanded dynamically to 100% of all manifest styles)
const FLAGSHIP_VERIFY_TARGETS: readonly VerifyTarget[] = [
  { slug: 'github', testUrl: 'https://github.com/catppuccin/userstyles', all14Accents: true },
  { slug: 'gmail', testUrl: 'https://mail.google.com/mail/u/0/#inbox', all14Accents: true },
  { slug: 'youtube', testUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', all14Accents: true },
  { slug: 'wikipedia', testUrl: 'https://en.wikipedia.org/wiki/Catppuccin', all14Accents: true },
  { slug: 'proton', testUrl: 'https://mail.proton.me/u/0/inbox', all14Accents: true },
  { slug: 'anilist', testUrl: 'https://anilist.co/home', all14Accents: true },
  { slug: 'deepl', testUrl: 'https://www.deepl.com/translator', all14Accents: true },
  { slug: 'codeberg', testUrl: 'https://codeberg.org/explore', all14Accents: true },
  { slug: 'reddit', testUrl: 'https://www.reddit.com/r/unixporn/', multiAccent: true },
  { slug: 'chatgpt', testUrl: 'https://chatgpt.com/', multiAccent: true },
  { slug: 'twitter', testUrl: 'https://x.com/home', multiAccent: true },
  { slug: 'stack-overflow', testUrl: 'https://stackoverflow.com/questions/1', multiAccent: true },
  { slug: 'chatreplay', testUrl: 'https://chatreplay.stream/', multiAccent: true },
  { slug: 'google', testUrl: 'https://www.google.com/search?q=catppuccin', multiAccent: true },
  { slug: 'google-photos', testUrl: 'https://photos.google.com/', multiAccent: true },
  { slug: 'google-drive', testUrl: 'https://drive.google.com/drive/my-drive', multiAccent: true },
  { slug: 'google-gemini', testUrl: 'https://gemini.google.com/app', multiAccent: true },
  { slug: 'twitch', testUrl: 'https://www.twitch.tv/directory', multiAccent: true },
  { slug: 'alternativeto', testUrl: 'https://alternativeto.net/', multiAccent: true },
  { slug: 'chess.com', testUrl: 'https://www.chess.com/home', multiAccent: true },
  { slug: 'linkedin', testUrl: 'https://www.linkedin.com/feed/', multiAccent: true },
];

function makeMatchAllBundle(bundle: CompiledStyleBundle): CompiledStyleBundle {
  return {
    ...bundle,
    groups: bundle.groups.map((g: CompiledStyleTemplateGroup) => ({
      ...g,
      sections: g.sections.map((sec: CompiledStyleSection) => ({
        rules: [],
        template: sec.template,
      })),
    })),
  };
}

function buildAllVerifyTargets(manifest: AuditManifest): VerifyTarget[] {
  const bySlug = new Map<string, VerifyTarget>();
  for (const t of FLAGSHIP_VERIFY_TARGETS) {
    bySlug.set(t.slug, t);
  }

  const allTargets: VerifyTarget[] = [];
  for (const entry of manifest.styles) {
    const flagship = bySlug.get(entry.slug);
    if (flagship) {
      allTargets.push(
        entry.hasTwitchOverlaySplit
          ? { ...flagship, hasTwitchOverlaySplit: true }
          : flagship,
      );
    } else {
      allTargets.push({
        slug: entry.slug,
        ...(entry.hasTwitchOverlaySplit ? { hasTwitchOverlaySplit: true } : {}),
      });
    }
  }
  return allTargets;
}

export async function verifyTargetSubset(
  targets: readonly VerifyTarget[],
  stylesDir: string = GENERATED_STYLES_DIR,
): Promise<{ checks: number; stylesVerified: number; maxInstMs: number }> {
  let checks = 0;
  let stylesVerified = 0;
  let maxInstMs = 0;

  for (const target of targets) {
    const lessPath = path.join(
      VENDOR_STYLES_DIR,
      target.slug,
      'catppuccin.user.less',
    );
    const lessRaw = fs.readFileSync(lessPath, 'utf8').replaceAll('\r\n', '\n');
    const { defaultVars } = parseDefaultUsercssVars(lessRaw);

    const bundle = JSON.parse(
      fs.readFileSync(path.join(stylesDir, `${target.slug}.json`), 'utf8'),
    ) as CompiledStyleBundle;

    const pairsToCheck: Array<readonly [FlavorId, AccentId]> = [];
    if (target.all14Accents) {
      for (const f of FLAVOR_IDS) {
        for (const a of ACCENT_IDS) pairsToCheck.push([f, a]);
      }
    } else if (target.multiAccent) {
      for (const f of ['latte', 'mocha'] as const) {
        for (const a of ['rosewater', 'mauve', 'green', 'blue'] as const) {
          pairsToCheck.push([f, a]);
        }
      }
    } else {
      // Every remaining style verified across both light & dark polarities and two distinct accents
      pairsToCheck.push(['latte', 'mauve'], ['mocha', 'blue']);
    }

    if (target.hasTwitchOverlaySplit) {
      const overlayBundle = JSON.parse(
        fs.readFileSync(
          path.join(stylesDir, `${target.slug}-twitch.json`),
          'utf8',
        ),
      ) as CompiledStyleBundle;
      const primaryAll = makeMatchAllBundle(bundle);
      const overlayAll = makeMatchAllBundle(overlayBundle);

      for (const [flavor, accent] of pairsToCheck) {
        const compiledSections = await compileOneVariant(
          target.slug,
          lessPath,
          lessRaw,
          defaultVars,
          flavor,
          accent,
        );
        const primaryExpected = compiledSections
          .filter(
            (sec) =>
              !(
                sec.rules.length > 0 &&
                sec.rules.every(
                  (r) => r.type === 'domain' && r.value === 'twitch.tv',
                )
              ),
          )
          .map((sec) => sec.css)
          .join('\n');
        const overlayExpected = compiledSections
          .filter(
            (sec) =>
              sec.rules.length > 0 &&
              sec.rules.every(
                (r) => r.type === 'domain' && r.value === 'twitch.tv',
              ),
          )
          .map((sec) => sec.css)
          .join('\n');

        const t0 = performance.now();
        const primaryActual = instantiateStyleBundle(
          primaryAll,
          flavor,
          accent,
          'https://example.com/',
          'example.com',
          false,
        );
        const overlayActual = instantiateStyleBundle(
          overlayAll,
          flavor,
          accent,
          'https://example.com/',
          'example.com',
          false,
        );
        const dt = performance.now() - t0;
        if (dt > maxInstMs) maxInstMs = dt;

        if (primaryActual !== primaryExpected) {
          throw new Error(
            `Byte-for-byte mismatch on ${target.slug} (${flavor}/${accent}): ` +
              `actual=${primaryActual.length}B vs expected=${primaryExpected.length}B`,
          );
        }
        if (overlayActual !== overlayExpected) {
          throw new Error(
            `Byte-for-byte mismatch on ${target.slug}-twitch (${flavor}/${accent}): ` +
              `actual=${overlayActual.length}B vs expected=${overlayExpected.length}B`,
          );
        }
        checks += 2;
      }
      stylesVerified += 2;
      continue;
    }

    const matchAllBundle = target.testUrl ? null : makeMatchAllBundle(bundle);
    const hostname = target.testUrl ? new URL(target.testUrl).hostname : 'example.com';
    const checkUrl = target.testUrl ?? 'https://example.com/';

    for (const [flavor, accent] of pairsToCheck) {
      const compiledSections = await compileOneVariant(
        target.slug,
        lessPath,
        lessRaw,
        defaultVars,
        flavor,
        accent,
      );
      const expected = target.testUrl
        ? compiledSections
            .filter((sec) => matchesSectionRules(sec.rules, checkUrl, hostname))
            .map((sec) => sec.css)
            .join('\n')
        : compiledSections.map((sec) => sec.css).join('\n');

      const t0 = performance.now();
      const actual = instantiateStyleBundle(
        matchAllBundle ?? bundle,
        flavor,
        accent,
        checkUrl,
        hostname,
        false,
      );
      const dt = performance.now() - t0;
      if (dt > maxInstMs) maxInstMs = dt;

      if (actual !== expected) {
        throw new Error(
          `Byte-for-byte mismatch on ${target.slug} (${flavor}/${accent}): ` +
            `actual=${actual.length}B vs expected=${expected.length}B`,
        );
      }
      if (actual.length === 0) {
        throw new Error(`Empty CSS output for ${target.slug} on ${checkUrl}`);
      }
      checks++;
    }
    stylesVerified++;
  }

  return { checks, stylesVerified, maxInstMs };
}

export type VerifyChunkRunner = (
  targets: readonly VerifyTarget[],
  stylesDir: string,
) => Promise<{ checks: number; stylesVerified: number; maxInstMs: number }>;

export async function runVerification(
  jobs: number,
  runVerifyWorkerChunk: VerifyChunkRunner,
  stylesDir: string = GENERATED_STYLES_DIR,
): Promise<void> {
  const verifyStartMs = Date.now();
  const manifest = JSON.parse(
    fs.readFileSync(AUDIT_MANIFEST_PATH, 'utf8'),
  ) as AuditManifest;
  const manifestBySlug = new Map(manifest.styles.map((s) => [s.slug, s]));

  // 1. Structural & OLED audit across ALL 130 generated bundles
  const files = fs
    .readdirSync(stylesDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  let totalRaw = 0;
  let totalZip = 0;
  let v2Count = 0;
  let unified4Count = 0;
  let sharedBundleCount = 0;
  let totalSharedEntries = 0;
  let oledChecks = 0;
  const darkFlavors: readonly FlavorId[] = ['frappe', 'macchiato', 'mocha'];

  for (const file of files) {
    const fullPath = path.join(stylesDir, file);
    const rawText = fs.readFileSync(fullPath, 'utf8');
    const rawBuf = Buffer.from(rawText, 'utf8');
    totalRaw += rawBuf.length;
    totalZip += zlib.deflateRawSync(rawBuf, { level: 9 }).length;

    const bundle = JSON.parse(rawText) as CompiledStyleBundle;
    if (
      (bundle.version !== 1 && bundle.version !== 2) ||
      !bundle.id ||
      !Array.isArray(bundle.groups) ||
      bundle.groups.length === 0
    ) {
      throw new Error(`Invalid bundle header in ${file}`);
    }
    if (bundle.version === 2) v2Count++;
    if (bundle.groups.length === 1) unified4Count++;
    if (bundle.shared !== undefined) {
      if (!Array.isArray(bundle.shared) || bundle.shared.length === 0) {
        throw new Error(`Invalid empty shared pool in ${file}`);
      }
      sharedBundleCount++;
      totalSharedEntries += bundle.shared.length;
      for (const item of bundle.shared) {
        if (item.includes('@-moz-document')) {
          throw new Error(
            `Unwrapped @-moz-document leaked in shared pool of ${file}`,
          );
        }
        if (/@import\s+(?:url\()?["']?https?:/i.test(item)) {
          throw new Error(`Remote @import leaked in shared pool of ${file}`);
        }
      }
    }

    const delim: '`' | '\0' = bundle.version === 2 ? '`' : '\0';
    for (const flavor of FLAVOR_IDS) {
      const gIdx = bundle.flavorGroup[flavor];
      if (typeof gIdx !== 'number' || !bundle.groups[gIdx]) {
        throw new Error(`Missing flavorGroup[${flavor}] in ${file}`);
      }
      const g = bundle.groups[gIdx]!;
      const fSlots = g.flavorSlots[flavor];
      if (!Array.isArray(fSlots) || fSlots.length !== g.flavorSlotCount) {
        throw new Error(`Invalid flavorSlots[${flavor}] length in ${file}`);
      }
      if (g.accentSlots !== undefined) {
        const aMap = g.accentSlots[flavor];
        if (!aMap) {
          throw new Error(`Missing accentSlots[${flavor}] in ${file}`);
        }
        for (const accent of ACCENT_IDS) {
          if (!Array.isArray(aMap[accent])) {
            throw new Error(
              `Missing accentSlots[${flavor}][${accent}] in ${file}`,
            );
          }
        }
      }
    }
    for (const g of bundle.groups) {
      for (const sec of g.sections) {
        if (sec.template.includes('@-moz-document')) {
          throw new Error(`Unwrapped @-moz-document leaked in ${file}`);
        }
        if (/@import\s+(?:url\()?["']?https?:/i.test(sec.template)) {
          throw new Error(`Remote @import leaked in ${file}`);
        }
        if (bundle.shared) {
          const expanded = expandSharedTokensOnly(
            sec.template,
            delim,
            bundle.shared,
          );
          if (
            new RegExp(
              `${delim === '`' ? '`' : '\\x00'}s\\d+${delim === '`' ? '`' : '\\x00'}`,
            ).test(expanded)
          ) {
            throw new Error(`Unexpanded shared pool token remained in ${file}`);
          }
        }
        for (const rule of sec.rules) {
          if (rule.type === 'regexp') {
            new RegExp(`^(?:${rule.value})$`);
          }
        }
      }
    }

    const allSectionBundle = makeMatchAllBundle(bundle);
    for (const df of darkFlavors) {
      const stdCss = instantiateStyleBundle(
        allSectionBundle,
        df,
        'mauve',
        'https://example.com/',
        'example.com',
        false,
      );
      const oledCss = instantiateStyleBundle(
        allSectionBundle,
        df,
        'mauve',
        'https://example.com/',
        'example.com',
        true,
      );
      if (stdCss.includes('`s') || oledCss.includes('`s')) {
        throw new Error(
          `Unexpanded \`s token leaked into instantiated CSS in ${file} (${df})`,
        );
      }
      const expectedOled = applyOledDeepening(stdCss, df);
      if (oledCss !== expectedOled) {
        throw new Error(`OLED deepening mismatch in ${file} (${df})`);
      }
      oledChecks++;
    }
  }

  console.log(
    `[verify] Structural + OLED audit PASSED across all ${files.length} bundles ` +
      `(${v2Count} v2, ${unified4Count}/${files.length} unified 4-flavor, ` +
      `${sharedBundleCount} with shared pool [${totalSharedEntries} entries], ` +
      `${oledChecks}/${oledChecks} OLED exact, ` +
      `raw=${(totalRaw / 1024 / 1024).toFixed(2)} MiB, ` +
      `zipped=${(totalZip / 1024 / 1024).toFixed(2)} MiB / ${(totalZip / 1024).toFixed(1)} KiB)`,
  );

  // 2. Parallel 100.000% byte-for-byte fresh `less.render()` verification across ALL 128 upstream bundles
  for (const target of FLAGSHIP_VERIFY_TARGETS) {
    if (!manifestBySlug.has(target.slug)) {
      throw new Error(`Missing manifest entry for verify target ${target.slug}`);
    }
  }
  const allTargets = buildAllVerifyTargets(manifest);

  let totalChecks = 0;
  let totalStylesVerified = 0;
  let maxInstMs = 0;

  const verifyWorkers = Math.min(jobs, allTargets.length);
  if (verifyWorkers <= 1) {
    const res = await verifyTargetSubset(allTargets, stylesDir);
    totalChecks += res.checks;
    totalStylesVerified += res.stylesVerified;
    maxInstMs = Math.max(maxInstMs, res.maxInstMs);
  } else {
    const weighted = allTargets
      .map((t) => {
        const lp = path.join(VENDOR_STYLES_DIR, t.slug, 'catppuccin.user.less');
        const sz = fs.statSync(lp).size;
        const mult = t.all14Accents ? 56 : t.multiAccent ? 8 : 2;
        return { target: t, weight: sz * mult };
      })
      .sort((a, b) => b.weight - a.weight);

    const buckets: VerifyTarget[][] = Array.from(
      { length: verifyWorkers },
      () => [],
    );
    const loads = new Array<number>(verifyWorkers).fill(0);
    for (const item of weighted) {
      let minIdx = 0;
      for (let i = 1; i < verifyWorkers; i++) {
        if (loads[i]! < loads[minIdx]!) minIdx = i;
      }
      buckets[minIdx]!.push(item.target);
      loads[minIdx]! += item.weight;
    }

    const results = await Promise.all(
      buckets
        .filter((b) => b.length > 0)
        .map((b) => runVerifyWorkerChunk(b, stylesDir)),
    );
    for (const r of results) {
      totalChecks += r.checks;
      totalStylesVerified += r.stylesVerified;
      if (r.maxInstMs > maxInstMs) maxInstMs = r.maxInstMs;
    }
  }

  // 3. Verify custom compiled bundles (`discord.json`, `gitlab.json`) across ALL 4x14 = 56 combos
  for (const spec of CUSTOM_BUNDLE_SPECS) {
    const bundle = JSON.parse(
      fs.readFileSync(path.join(stylesDir, `${spec.id}.json`), 'utf8'),
    ) as CompiledStyleBundle;
    for (const flavor of FLAVOR_IDS) {
      for (const accent of ACCENT_IDS) {
        const expected = renderCustomAdapterBundleCss(spec, flavor, accent);
        const t0 = performance.now();
        const actual = instantiateStyleBundle(
          bundle,
          flavor,
          accent,
          spec.testUrl,
          spec.hostname,
          false,
        );
        const dt = performance.now() - t0;
        if (dt > maxInstMs) maxInstMs = dt;
        if (actual !== expected) {
          throw new Error(
            `Byte-for-byte mismatch on custom bundle "${spec.id}" (${flavor}/${accent})`,
          );
        }
        totalChecks++;
      }
    }
    totalStylesVerified++;
  }

  // 4. Verify `seventv` & `seventv-twitch` URL split routing cleanly
  const seventvBundle = JSON.parse(
    fs.readFileSync(path.join(stylesDir, 'seventv.json'), 'utf8'),
  ) as CompiledStyleBundle;
  const seventvTwitchBundle = JSON.parse(
    fs.readFileSync(path.join(stylesDir, 'seventv-twitch.json'), 'utf8'),
  ) as CompiledStyleBundle;

  const stvOnTwitch = instantiateStyleBundle(
    seventvBundle,
    'mocha',
    'mauve',
    'https://www.twitch.tv/directory',
    'www.twitch.tv',
  );
  const stvOverlayOnTwitch = instantiateStyleBundle(
    seventvTwitchBundle,
    'mocha',
    'mauve',
    'https://www.twitch.tv/directory',
    'www.twitch.tv',
  );
  if (stvOnTwitch !== '' || stvOverlayOnTwitch.length === 0) {
    throw new Error('seventv / seventv-twitch split routing check failed');
  }

  if (totalStylesVerified !== files.length) {
    throw new Error(
      `Expected 100% bundle verification coverage (${files.length}), verified ${totalStylesVerified}`,
    );
  }

  const verifySec = ((Date.now() - verifyStartMs) / 1000).toFixed(1);
  console.log(
    `[verify] 100.000% byte-for-byte LESS + custom fidelity PASSED across ALL ` +
      `${totalStylesVerified}/${files.length} bundles (${totalChecks}/${totalChecks} checks) ` +
      `in ${verifySec}s (max runtime instantiate: ${maxInstMs.toFixed(2)}ms)!`,
  );
}
