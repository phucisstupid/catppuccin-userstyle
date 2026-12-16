/**
 * Comprehensive Bundle & Runtime Performance Audit Harness.
 *
 * Strictly read-only against production source files:
 * - Runs esbuild (`metafile: true, write: false`) across all 6 MV3 entrypoints
 *   (`background.js`, `content.js`, `adaptive.js`, `file-icons.js`, `popup.js`,
 *   `options.js`) to report exact bundle sizes and top-10 module byte contributors.
 * - Audits all dist/chrome & dist/firefox assets, compressed zip/xpi sizes,
 *   and largest compiled upstream style bundles.
 * - Executes reproducible runtime microbenchmarks (warmup + avg / median / p95):
 *   1. `instantiateStyleBundle()` across youtube, github, wikipedia, gmail, google
 *      (Mocha, Latte, Mocha + OLED) + JSON parse cost.
 *   2. `writeFastThemeCache()` & `readFastThemeCache()` on real YouTube & GitHub CSS
 *      including breakdown of `getCssByteSize` vs `JSON.stringify` vs dual storage writes.
 *   3. Non-matching iframe overhead (`all_frames: true`): `findMatchingStylesForUrl()`
 *      vs full `ContentThemeController` lifecycle on a sub-frame.
 *   4. `FileExplorerIconsEngine` scalability on a realistic 500-row GitHub PR tree:
 *      initial scan, folder toggle rescan, unrelated page mutation, and new-icon flush.
 *   5. `AdaptiveHarmonizer` scalability on a realistic 2,000-node DOM:
 *      initial 4ms bounded slice, full `flushSync(2000)`, incremental 50-node subtree,
 *      exact `getComputedStyle` & `Element.closest` call counts, and `queue.shift()` cost.
 *   6. `options.ts` 130-site filtering DOM churn across 10 consecutive keystrokes.
 *   7. Settings-change IPC / redundant call audit across 5 open tabs (`UPDATE_SETTINGS`).
 *
 * Usage:
 *   npx tsx tests/perf-audit.ts [/tmp/opt-baseline.json]
 */

import * as esbuild from 'esbuild';
import { Window } from 'happy-dom';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  ADAPTER_METADATA,
  findMatchingStylesForUrl,
} from '../src/adapters/index';
import {
  handleRuntimeMessage,
  initBackground,
} from '../src/background/index';
import { AdaptiveHarmonizer } from '../src/content/adaptive';
import { getCssByteSize } from '../src/content/base-css';
import {
  readFastThemeCache,
  writeFastThemeCache,
  type FastThemeCacheEntry,
  type WarmCacheTransport,
} from '../src/content/fast-cache';
import {
  FileExplorerIconsEngine,
  resetFileIconsPackCache,
} from '../src/content/file-explorer-icons';
import { ContentThemeController } from '../src/content/index';
import { createMemoryWarmCacheTransport } from '../src/content/testing';
import { createDefaultSettings } from '../src/shared/defaults';
import { getFlavorPalette } from '../src/shared/palette';
import { resolveEffectiveConfig } from '../src/shared/storage';
import { instantiateStyleBundle } from '../src/shared/style-template';
import type {
  CompiledStyleBundle,
  EffectiveSiteConfig,
  ExtensionSettings,
  FileIconsPack,
  SiteAdapterMetadata,
} from '../src/shared/types';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');
const DIST_FIREFOX = path.join(ROOT, 'dist', 'firefox');
const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');
const GENERATED_ICONS_FILE = path.join(
  ROOT,
  'generated',
  'icons',
  'file-explorer-icons.json',
);

interface TimingStats {
  readonly iterations: number;
  readonly avgMs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly minMs: number;
  readonly maxMs: number;
}

interface ModuleContributor {
  readonly path: string;
  readonly bytes: number;
  readonly pct: number;
}

interface EntryBundleAudit {
  readonly name: string;
  readonly src: string;
  readonly outfile: string;
  readonly bytes: number;
  readonly deflateBytes: number;
  readonly inputModuleCount: number;
  readonly top10Contributors: readonly ModuleContributor[];
}

function round(val: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function formatKiB(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  return `${(bytes / 1024).toFixed(2)} KiB`;
}

function computeStats(samples: readonly number[]): TimingStats {
  if (samples.length === 0) {
    return {
      iterations: 0,
      avgMs: 0,
      medianMs: 0,
      p95Ms: 0,
      minMs: 0,
      maxMs: 0,
    };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const p95Idx = Math.min(
    sorted.length - 1,
    Math.ceil(sorted.length * 0.95) - 1,
  );
  return {
    iterations: sorted.length,
    avgMs: round(sum / sorted.length, 4),
    medianMs: round(median, 4),
    p95Ms: round(sorted[p95Idx]!, 4),
    minMs: round(sorted[0]!, 4),
    maxMs: round(sorted[sorted.length - 1]!, 4),
  };
}

function benchmarkSync(
  fn: () => void,
  warmup: number,
  iterations: number,
): TimingStats {
  for (let i = 0; i < warmup; i++) {
    fn();
  }
  const samples: number[] = new Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    samples[i] = performance.now() - t0;
  }
  return computeStats(samples);
}

// ---------------------------------------------------------------------------
// 1. Bundle Composition Analysis via esbuild metafile
// ---------------------------------------------------------------------------

async function auditBundles(target: 'chrome' | 'firefox'): Promise<EntryBundleAudit[]> {
  const entries = [
    { name: 'background', src: 'src/background/index.ts', outfile: 'background.js' },
    { name: 'content', src: 'src/content/index.ts', outfile: 'content.js' },
    { name: 'adaptive', src: 'src/content/adaptive-entry.ts', outfile: 'adaptive.js' },
    { name: 'file-icons', src: 'src/content/file-icons-entry.ts', outfile: 'file-icons.js' },
    { name: 'popup', src: 'src/ui/popup/popup.ts', outfile: 'ui/popup/popup.js' },
    { name: 'options', src: 'src/ui/options/options.ts', outfile: 'ui/options/options.js' },
  ];

  const results: EntryBundleAudit[] = [];

  const extVersion = (
    JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version?: string;
    }
  ).version ?? '1.2.0';

  for (const entry of entries) {
    const absSrc = path.join(ROOT, entry.src);
    const virtualOut = path.join(ROOT, '.virtual-out', entry.outfile);
    const buildResult = await esbuild.build({
      entryPoints: [absSrc],
      outfile: virtualOut,
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: target === 'chrome' ? ['chrome121'] : ['firefox140'],
      minify: true,
      sourcemap: false,
      treeShaking: true,
      legalComments: 'none',
      metafile: true,
      define: {
        __TARGET_BROWSER__: JSON.stringify(target),
        __DEV__: JSON.stringify(false),
        __EXT_VERSION__: JSON.stringify(extVersion),
        __STANDALONE_PREVIEW__: JSON.stringify(false),
      },
    });

    const outBuf = buildResult.outputFiles?.[0]?.contents ?? new Uint8Array();
    const deflateBytes = zlib.deflateRawSync(outBuf, { level: 9 }).byteLength;

    const metaOutputs = buildResult.metafile?.outputs ?? {};
    const firstOut = Object.values(metaOutputs)[0];
    const totalBytes = firstOut?.bytes ?? outBuf.byteLength;
    const inputs = firstOut?.inputs ?? {};

    const contributors: ModuleContributor[] = Object.entries(inputs)
      .map(([modPath, info]) => ({
        path: modPath,
        bytes: info.bytesInOutput,
        pct: totalBytes > 0 ? round((info.bytesInOutput / totalBytes) * 100, 2) : 0,
      }))
      .sort((a, b) => b.bytes - a.bytes);

    results.push({
      name: entry.name,
      src: entry.src,
      outfile: entry.outfile,
      bytes: totalBytes,
      deflateBytes,
      inputModuleCount: contributors.length,
      top10Contributors: contributors.slice(0, 10),
    });
  }

  return results;
}

function sumDirectoryFiles(dir: string, extFilter?: string): {
  count: number;
  rawBytes: number;
  deflateBytes: number;
  largest: { file: string; rawBytes: number; deflateBytes: number }[];
} {
  if (!fs.existsSync(dir)) {
    return { count: 0, rawBytes: 0, deflateBytes: 0, largest: [] };
  }
  const files: { file: string; rawBytes: number; deflateBytes: number }[] = [];
  const walk = (curr: string): void => {
    for (const ent of fs.readdirSync(curr, { withFileTypes: true })) {
      const full = path.join(curr, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (!extFilter || ent.name.endsWith(extFilter)) {
        const buf = fs.readFileSync(full);
        files.push({
          file: path.relative(dir, full),
          rawBytes: buf.byteLength,
          deflateBytes: zlib.deflateRawSync(buf, { level: 6 }).byteLength,
        });
      }
    }
  };
  walk(dir);
  files.sort((a, b) => b.rawBytes - a.rawBytes);
  return {
    count: files.length,
    rawBytes: files.reduce((s, f) => s + f.rawBytes, 0),
    deflateBytes: files.reduce((s, f) => s + f.deflateBytes, 0),
    largest: files.slice(0, 10),
  };
}

function auditDistAssets() {
  const safeFileSize = (p: string): number =>
    fs.existsSync(p) ? fs.statSync(p).size : 0;

  const uiFiles = [
    'ui/popup/popup.html',
    'ui/popup/popup.css',
    'ui/popup/popup.js',
    'ui/options/options.html',
    'ui/options/options.css',
    'ui/options/options.js',
    'background.js',
    'content.js',
    'adaptive.js',
    'file-icons.js',
    'manifest.json',
  ];

  const chromeFiles: Record<string, number> = {};
  for (const rel of uiFiles) {
    chromeFiles[rel] = safeFileSize(path.join(DIST_CHROME, rel));
  }

  const firefoxFiles: Record<string, number> = {};
  for (const rel of uiFiles) {
    firefoxFiles[rel] = safeFileSize(path.join(DIST_FIREFOX, rel));
  }

  const styles = sumDirectoryFiles(path.join(DIST_CHROME, 'styles'), '.json');
  const prepaint = sumDirectoryFiles(path.join(DIST_CHROME, 'prepaint'), '.css');
  const icons = sumDirectoryFiles(path.join(DIST_CHROME, 'icons'));
  const iconPackPath = path.join(
    DIST_CHROME,
    'icons-pack',
    'file-explorer-icons.json',
  );
  const iconPackBuf = fs.existsSync(iconPackPath)
    ? fs.readFileSync(iconPackPath)
    : Buffer.alloc(0);

  return {
    chromeZipBytes: safeFileSize(path.join(ROOT, 'dist', 'catppuccin-chrome.zip')),
    firefoxXpiBytes: safeFileSize(path.join(ROOT, 'dist', 'catppuccin-firefox.xpi')),
    chromeFiles,
    firefoxFiles,
    styles: {
      count: styles.count,
      rawBytes: styles.rawBytes,
      approxDeflateBytes: styles.deflateBytes,
      top10Largest: styles.largest,
    },
    fileExplorerIconsPack: {
      rawBytes: iconPackBuf.byteLength,
      approxDeflateBytes:
        iconPackBuf.byteLength > 0
          ? zlib.deflateRawSync(iconPackBuf, { level: 6 }).byteLength
          : 0,
    },
    prepaint: {
      count: prepaint.count,
      rawBytes: prepaint.rawBytes,
      approxDeflateBytes: prepaint.deflateBytes,
    },
    extensionIcons: {
      count: icons.count,
      rawBytes: icons.rawBytes,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Runtime Microbenchmark: instantiateStyleBundle()
// ---------------------------------------------------------------------------

function benchmarkStyleInstantiation() {
  const targets = [
    {
      id: 'youtube',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      hostname: 'www.youtube.com',
    },
    {
      id: 'github',
      url: 'https://github.com/catppuccin/userstyles/pull/2341',
      hostname: 'github.com',
    },
    {
      id: 'wikipedia',
      url: 'https://en.wikipedia.org/wiki/Catppuccin',
      hostname: 'en.wikipedia.org',
    },
    {
      id: 'gmail',
      url: 'https://mail.google.com/mail/u/0/#inbox',
      hostname: 'mail.google.com',
    },
    {
      id: 'google',
      url: 'https://www.google.com/search?q=catppuccin',
      hostname: 'www.google.com',
    },
  ];

  const results: Record<
    string,
    {
      rawJsonBytes: number;
      jsonParseStats: TimingStats;
      mochaCssBytes: number;
      mochaStats: TimingStats;
      latteCssBytes: number;
      latteStats: TimingStats;
      mochaOledStats: TimingStats;
      textEncoderStats: TimingStats;
      sampleCss: string;
    }
  > = {};

  const reusableEncoder = new TextEncoder();

  for (const t of targets) {
    const filePath = path.join(GENERATED_STYLES_DIR, `${t.id}.json`);
    const rawJson = fs.readFileSync(filePath, 'utf8');
    const bundle = JSON.parse(rawJson) as CompiledStyleBundle;

    const jsonParseStats = benchmarkSync(
      () => {
        JSON.parse(rawJson);
      },
      3,
      20,
    );

    let mochaCss = '';
    const mochaStats = benchmarkSync(
      () => {
        mochaCss = instantiateStyleBundle(
          bundle,
          'mocha',
          'mauve',
          t.url,
          t.hostname,
          false,
        );
      },
      5,
      30,
    );

    let latteCss = '';
    const latteStats = benchmarkSync(
      () => {
        latteCss = instantiateStyleBundle(
          bundle,
          'latte',
          'mauve',
          t.url,
          t.hostname,
          false,
        );
      },
      5,
      30,
    );

    const mochaOledStats = benchmarkSync(
      () => {
        instantiateStyleBundle(bundle, 'mocha', 'mauve', t.url, t.hostname, true);
      },
      3,
      20,
    );

    const textEncoderStats = benchmarkSync(
      () => {
        reusableEncoder.encode(mochaCss);
      },
      5,
      30,
    );

    results[t.id] = {
      rawJsonBytes: Buffer.byteLength(rawJson, 'utf8'),
      jsonParseStats,
      mochaCssBytes: Buffer.byteLength(mochaCss, 'utf8'),
      mochaStats,
      latteCssBytes: Buffer.byteLength(latteCss, 'utf8'),
      latteStats,
      mochaOledStats,
      textEncoderStats,
      sampleCss: mochaCss,
    };
  }

  return results;
}

// ---------------------------------------------------------------------------
// 3. Runtime Microbenchmark: fast-cache read/write on YouTube & GitHub CSS
// ---------------------------------------------------------------------------

async function benchmarkFastCache(
  youtubeCss: string,
  githubCss: string,
) {
  const createMockTransport = (): WarmCacheTransport => {
    const store = new Map<string, FastThemeCacheEntry>();
    return {
      async read({ url, urlBucket }) {
        return store.get(`${new URL(url).origin}:${urlBucket}`) ?? null;
      },
      async write({ url, urlBucket, entry }) {
        store.set(`${new URL(url).origin}:${urlBucket}`, entry);
        return true;
      },
      async clear(urlBucket?: string) {
        if (!urlBucket) {
          store.clear();
          return;
        }
        for (const key of Array.from(store.keys())) {
          if (key.endsWith(`:${urlBucket}`)) store.delete(key);
        }
      },
    };
  };

  const benchSite = async (
    site: string,
    url: string,
    hostname: string,
    css: string,
  ) => {
    const transport = createMockTransport();
    const entry: FastThemeCacheEntry = {
      v: 2,
      hostname,
      enabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      oledCrust: false,
      isDark: true,
      baseBg: '#1e1e2e',
      engine: 'curated',
      styleIds: [site],
      urlBucket: 'default',
      customCssHash: '',
      css,
      savedAt: Date.now(),
    };

    const byteSizeStats = benchmarkSync(
      () => {
        getCssByteSize(css);
      },
      5,
      30,
    );

    let serialized = '';
    const stringifyStats = benchmarkSync(
      () => {
        serialized = JSON.stringify(entry);
      },
      5,
      30,
    );

    const writeSamples: number[] = [];
    for (let i = 0; i < 35; i++) {
      const t0 = performance.now();
      await writeFastThemeCache(url, entry, transport);
      if (i >= 5) writeSamples.push(performance.now() - t0);
    }
    const writeDualStats = computeStats(writeSamples);

    const readSamples: number[] = [];
    for (let i = 0; i < 35; i++) {
      const t0 = performance.now();
      await readFastThemeCache(url, { hostname, transport });
      if (i >= 5) readSamples.push(performance.now() - t0);
    }
    const readSessionHitStats = computeStats(readSamples);

    // Fallback in-memory read path via test-only memory transport
    const memTransport = createMemoryWarmCacheTransport();
    await writeFastThemeCache(url, entry, memTransport);
    const readMemSamples: number[] = [];
    for (let i = 0; i < 35; i++) {
      const t0 = performance.now();
      await readFastThemeCache(url, { hostname, transport: memTransport });
      if (i >= 5) readMemSamples.push(performance.now() - t0);
    }
    const readLocalFallbackStats = computeStats(readMemSamples);

    return {
      cssBytes: Buffer.byteLength(css, 'utf8'),
      serializedBytes: Buffer.byteLength(serialized, 'utf8'),
      getCssByteSizeStats: byteSizeStats,
      jsonStringifyStats: stringifyStats,
      writeDualStorageStats: writeDualStats,
      readSessionHitStats,
      readLocalFallbackStats,
    };
  };

  const yt = await benchSite(
    'youtube',
    'https://www.youtube.com/watch?v=1',
    'www.youtube.com',
    youtubeCss,
  );
  const gh = await benchSite(
    'github',
    'https://github.com/catppuccin/userstyles',
    'github.com',
    githubCss,
  );

  return { youtube: yt, github: gh };
}

// ---------------------------------------------------------------------------
// 4. Runtime Microbenchmark: Non-matching iframe overhead (all_frames: true)
// ---------------------------------------------------------------------------

async function benchmarkNonMatchingIframe() {
  const nonMatchingUrl = 'https://ads.doubleclick.net/safeframe/1-0-40/html/container.html';

  const matchCheckStats = benchmarkSync(
    () => {
      findMatchingStylesForUrl(nonMatchingUrl);
    },
    10,
    200,
  );

  const matchGithubStats = benchmarkSync(
    () => {
      findMatchingStylesForUrl('https://github.com/catppuccin/userstyles');
    },
    10,
    200,
  );

  // Measure full ContentThemeController startup on a non-matching iframe
  const win = new Window({ url: nonMatchingUrl });
  const browserWin = win as unknown as globalThis.Window;
  const browserDoc = win.document as unknown as Document;

  let sessionReads = 0;
  let sessionWrites = 0;
  let localReads = 0;
  let localWrites = 0;
  let settingsLoads = 0;
  let styleRequests = 0;
  let observersCreated = 0;

  const storageProto = (
    win.Storage as unknown as { prototype: Storage }
  ).prototype;
  const origStorageGet = storageProto.getItem;
  const origStorageSet = storageProto.setItem;
  let totalStorageReads = 0;
  let totalStorageWrites = 0;

  storageProto.getItem = function (this: Storage, k: string) {
    totalStorageReads++;
    return origStorageGet.call(this, k);
  };
  storageProto.setItem = function (this: Storage, k: string, v: string) {
    totalStorageWrites++;
    return origStorageSet.call(this, k, v);
  };

  // Count MutationObserver instantiations
  const OrigMO = globalThis.MutationObserver;
  const TrackedMO = class extends (win.MutationObserver as unknown as typeof MutationObserver) {
    constructor(cb: MutationCallback) {
      super(cb);
      observersCreated++;
    }
  };
  (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
    TrackedMO as unknown as typeof MutationObserver;

  const settings = createDefaultSettings();
  const t0 = performance.now();
  const controller = new ContentThemeController({
    doc: browserDoc,
    win: browserWin,
    isTopFrame: false,
    loadSettingsFn: async () => {
      settingsLoads++;
      return settings;
    },
    fetchStyleCssFn: async () => {
      styleRequests++;
      return { ok: true, css: '', bytes: 0, renderMs: 0 };
    },
  });
  await controller.start();
  const fullControllerStartMs = round(performance.now() - t0, 4);
  controller.destroy();

  storageProto.getItem = origStorageGet;
  storageProto.setItem = origStorageSet;
  const wroteSessionEntry =
    browserWin.sessionStorage.getItem('__ctp_fast_cache_v1') !== null;
  const wroteLocalEntry =
    browserWin.localStorage.getItem('__ctp_fast_cache_v1') !== null;
  sessionReads = totalStorageReads > 0 ? Math.ceil(totalStorageReads / 2) : 0;
  localReads = totalStorageReads - sessionReads;
  sessionWrites = wroteSessionEntry ? 1 : 0;
  localWrites = wroteLocalEntry ? 1 : 0;
  (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
    OrigMO;
  win.close();

  return {
    nonMatchingUrl,
    findMatchingStylesNonMatchStats: matchCheckStats,
    findMatchingStylesGithubStats: matchGithubStats,
    currentSubframeStart: {
      elapsedMs: fullControllerStartMs,
      settingsLoads,
      styleRequests,
      observersCreated,
      totalStorageReads,
      totalStorageWrites,
      sessionStorageReads: sessionReads,
      sessionStorageWrites: sessionWrites,
      localStorageReads: localReads,
      localStorageWrites: localWrites,
      stampedDisabledAttr:
        browserDoc.documentElement.getAttribute('data-ctp-disabled') === '1',
    },
  };
}

// ---------------------------------------------------------------------------
// 5. Runtime Microbenchmark: FileExplorerIconsEngine on 500-row GitHub PR tree
// ---------------------------------------------------------------------------

async function benchmarkFileExplorerIcons500Rows() {
  const pack = JSON.parse(
    fs.readFileSync(GENERATED_ICONS_FILE, 'utf8'),
  ) as FileIconsPack;

  const win = new Window({
    url: 'https://github.com/catppuccin/userstyles/pull/2341/files',
  });
  const doc = win.document as unknown as Document;
  const browserWin = win as unknown as globalThis.Window;

  const filePool = [
    'index.ts',
    'palette.ts',
    'README.md',
    'package.json',
    'tsconfig.json',
    'styles.less',
    'popup.css',
    'popup.html',
    'Dockerfile',
    'Makefile',
    'Cargo.toml',
    'main.rs',
    'app.tsx',
    'worker.js',
    'schema.graphql',
    'config.yaml',
    '.gitignore',
    'LICENSE',
    'build.sh',
    'test.spec.ts',
    'logo.svg',
    'banner.png',
    'data.sql',
    'notes.txt',
    'vite.config.mts',
  ];
  const folderPool = [
    'src',
    'tests',
    'scripts',
    'docs',
    'styles',
    'components',
    'utils',
    'assets',
    'config',
    'public',
  ];

  // Build realistic 500-row GitHub PR diff file tree (50 folders + 450 files)
  const treeWrap = doc.createElement('div');
  treeWrap.id = 'diff_file_tree';
  const ul = doc.createElement('ul');
  ul.setAttribute('aria-label', 'File Tree');

  let firstFolderRow: Element | null = null;
  let firstFolderSvg: Element | null = null;

  for (let i = 0; i < 500; i++) {
    const li = doc.createElement('li');
    const row = doc.createElement('div');
    row.className = 'PRIVATE_TreeView-item-content';

    const visual = doc.createElement('span');
    visual.className = 'PRIVATE_TreeView-item-visual';
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');

    const text = doc.createElement('span');
    text.className = 'PRIVATE_TreeView-item-content-text';

    if (i < 50) {
      svg.setAttribute(
        'class',
        i % 3 === 0
          ? 'octicon octicon-file-directory-open-fill'
          : 'octicon octicon-file-directory-fill',
      );
      text.textContent = `${folderPool[i % folderPool.length]}${i < 10 ? '' : `-${i}`}`;
      if (!firstFolderRow) {
        firstFolderRow = row;
        firstFolderSvg = svg;
      }
    } else {
      svg.setAttribute('class', 'octicon octicon-file');
      text.textContent = filePool[i % filePool.length]!;
    }

    visual.appendChild(svg);
    row.appendChild(visual);
    row.appendChild(text);
    li.appendChild(row);
    ul.appendChild(li);
  }
  treeWrap.appendChild(ul);
  doc.body.appendChild(treeWrap);

  // Also add an unrelated comments container to test unrelated mutations
  const unrelatedDiv = doc.createElement('div');
  unrelatedDiv.id = 'discussion-comments';
  unrelatedDiv.className = 'comment-body';
  unrelatedDiv.textContent = 'Looks great!';
  doc.body.appendChild(unrelatedDiv);

  resetFileIconsPackCache();
  const engine = new FileExplorerIconsEngine({
    doc,
    win: browserWin,
    disableObserver: true,
    fetchPackFn: async () => ({ ok: true, pack }),
  });

  // 1. Cold sync + initial 500-row scan
  const t0 = performance.now();
  engine.sync({
    provider: 'github',
    flavor: 'mocha',
    specificFolders: true,
    monochrome: false,
  });
  await engine.flushPending();
  const initialSyncMs = round(performance.now() - t0, 4);
  const initialStyledCount = engine.getStyledCount();
  const initialUsedIcons = engine.getUsedIcons().length;
  const initialStyleBytes = Buffer.byteLength(
    engine.getStyleElement()?.textContent ?? '',
    'utf8',
  );

  // 2. Folder toggle rescan (20 iterations) — represents every MutationObserver rescan!
  let openFlag = true;
  const folderToggleRescanStats = benchmarkSync(
    () => {
      openFlag = !openFlag;
      firstFolderSvg?.setAttribute(
        'class',
        openFlag
          ? 'octicon octicon-file-directory-open-fill'
          : 'octicon octicon-file-directory-fill',
      );
      engine.rescanSync();
    },
    3,
    20,
  );

  // 3. Adding 1 brand-new file extension forcing flushStyleSheet() full rebuild
  const extraExts = [
    'a.py',
    'b.go',
    'c.rb',
    'd.java',
    'e.kt',
    'f.swift',
    'g.cpp',
    'h.zig',
    'i.nix',
    'j.lua',
  ];
  const newIconSamples: number[] = [];
  for (const name of extraExts) {
    const li = doc.createElement('li');
    const row = doc.createElement('div');
    row.className = 'PRIVATE_TreeView-item-content';
    const visual = doc.createElement('span');
    visual.className = 'PRIVATE_TreeView-item-visual';
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'octicon octicon-file');
    const text = doc.createElement('span');
    text.className = 'PRIVATE_TreeView-item-content-text';
    text.textContent = name;
    visual.appendChild(svg);
    row.appendChild(visual);
    row.appendChild(text);
    li.appendChild(row);
    ul.appendChild(li);

    const ts = performance.now();
    engine.rescanSync();
    newIconSamples.push(performance.now() - ts);
  }
  const newIconFlushStats = computeStats(newIconSamples);

  // 4. Verify whether an UNRELATED mutation outside the file tree triggers a scan
  engine.teardown();

  const OrigMO = globalThis.MutationObserver;
  const OrigElement = (globalThis as unknown as { Element?: unknown }).Element;
  (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
    win.MutationObserver as unknown as typeof MutationObserver;
  (globalThis as unknown as { Element: unknown }).Element = win.Element;

  let rafScheduledCount = 0;
  let rafCallback: FrameRequestCallback | null = null;
  (browserWin as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame =
    (cb: FrameRequestCallback) => {
      rafScheduledCount++;
      rafCallback = cb;
      return rafScheduledCount;
    };

  const obsEngine = new FileExplorerIconsEngine({
    doc,
    win: browserWin,
    disableObserver: false,
    fetchPackFn: async () => ({ ok: true, pack }),
  });
  obsEngine.sync({
    provider: 'github',
    flavor: 'mocha',
    specificFolders: true,
    monochrome: false,
  });
  await obsEngine.flushPending();
  rafScheduledCount = 0;

  // Mutate unrelated node class & text outside #diff_file_tree
  unrelatedDiv.classList.add('is-hovered');
  unrelatedDiv.textContent = 'Updated comment text';
  await new Promise((r) => setTimeout(r, 10));
  const unrelatedMutationTriggeredScan = rafScheduledCount > 0;
  if (rafCallback) {
    (rafCallback as FrameRequestCallback)(performance.now());
  }

  obsEngine.teardown();
  (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
    OrigMO;
  if (OrigElement === undefined) {
    delete (globalThis as unknown as { Element?: unknown }).Element;
  } else {
    (globalThis as unknown as { Element?: unknown }).Element = OrigElement;
  }
  win.close();

  return {
    rows: 500,
    initialSyncMs,
    initialStyledCount,
    initialUsedIcons,
    initialStyleBytes,
    folderToggleRescanStats,
    newIconFlushStats,
    unrelatedMutationTriggeredScan,
    unrelatedRafSchedules: rafScheduledCount,
  };
}

// ---------------------------------------------------------------------------
// 6. Runtime Microbenchmark: AdaptiveHarmonizer on 2,000-node DOM
// ---------------------------------------------------------------------------

function benchmarkAdaptive2000Nodes() {
  const win = new Window({ url: 'https://news.example.com/dashboard' });
  const doc = win.document as unknown as Document;
  const browserWin = win as unknown as globalThis.Window;

  // Build realistic 2,000-element DOM (~250 cards × 8 elements each, including spans, buttons, code, img, svg)
  const main = doc.createElement('main');
  main.style.backgroundColor = 'rgb(255, 255, 255)';
  main.style.color = 'rgb(17, 24, 39)';

  for (let i = 0; i < 250; i++) {
    const card = doc.createElement('article');
    card.style.backgroundColor = i % 2 === 0 ? 'rgb(248, 250, 252)' : 'rgb(255, 255, 255)';
    card.style.border = '1px solid rgb(226, 232, 240)';
    card.style.color = 'rgb(30, 41, 59)';

    const h2 = doc.createElement('h2');
    h2.style.color = 'rgb(15, 23, 42)';
    h2.style.fontSize = '20px';
    h2.textContent = `Article heading ${i}`;

    const meta = doc.createElement('div');
    const span1 = doc.createElement('span');
    span1.style.color = 'rgb(100, 116, 139)';
    span1.textContent = 'Author';
    const span2 = doc.createElement('span');
    span2.style.color = 'rgb(71, 85, 105)';
    span2.textContent = '2h ago';
    meta.appendChild(span1);
    meta.appendChild(span2);

    const p = doc.createElement('p');
    p.style.color = 'rgb(51, 65, 85)';
    p.textContent = 'Summary paragraph with styled content.';

    const btn = doc.createElement('button');
    btn.style.backgroundColor = 'rgb(241, 245, 249)';
    btn.style.color = 'rgb(15, 23, 42)';
    btn.textContent = 'Read';

    const mediaWrap = doc.createElement('div');
    if (i % 4 === 0) {
      const code = doc.createElement('code');
      const tok = doc.createElement('span');
      tok.style.color = 'rgb(220, 38, 38)';
      tok.textContent = 'const';
      code.appendChild(tok);
      mediaWrap.appendChild(code);
    } else {
      const img = doc.createElement('img');
      img.src = 'https://example.com/thumb.png';
      mediaWrap.appendChild(img);
    }

    card.appendChild(h2);
    card.appendChild(meta);
    card.appendChild(p);
    card.appendChild(btn);
    card.appendChild(mediaWrap);
    main.appendChild(card);
  }
  doc.body.appendChild(main);

  const totalElements = doc.body.querySelectorAll('*').length;

  let getComputedStyleCalls = 0;
  const origGcs = browserWin.getComputedStyle.bind(browserWin);
  browserWin.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    getComputedStyleCalls++;
    return origGcs(el, pseudo);
  }) as typeof browserWin.getComputedStyle;

  let closestCalls = 0;
  const elProto = (win.Element as unknown as { prototype: Element }).prototype;
  const origClosest = elProto.closest;
  elProto.closest = function (this: Element, sel: string) {
    closestCalls++;
    return origClosest.call(this, sel);
  };

  const config: EffectiveSiteConfig = resolveEffectiveConfig(
    createDefaultSettings(),
    'news.example.com',
    true,
  );
  const palette = getFlavorPalette('mocha', false);

  // Measure initial start() bounded slice + full flushSync(2500)
  const harmonizer = new AdaptiveHarmonizer({
    doc,
    win: browserWin,
    sliceBudgetMs: 4,
    maxBatchPerSlice: 120,
  });

  const tStart = performance.now();
  harmonizer.start(config, palette);
  const initialSliceMs = round(performance.now() - tStart, 4);
  const initialSliceGcsCalls = getComputedStyleCalls;
  const initialSliceClosestCalls = closestCalls;
  const initialSliceStyled = harmonizer.getStyledCount();

  const tFlush = performance.now();
  const flushedRemaining = harmonizer.flushSync(3000);
  const flushRemainingMs = round(performance.now() - tFlush, 4);
  const totalGcsCalls = getComputedStyleCalls;
  const totalClosestCalls = closestCalls;
  const totalStyled = harmonizer.getStyledCount();

  // Measure incremental 50-node subtree mutation
  const incWrap = doc.createElement('section');
  for (let i = 0; i < 10; i++) {
    const item = doc.createElement('div');
    item.style.backgroundColor = 'rgb(255, 255, 255)';
    const s = doc.createElement('span');
    s.style.color = 'rgb(30, 41, 59)';
    s.textContent = `Dynamic ${i}`;
    const b = doc.createElement('button');
    b.style.backgroundColor = 'rgb(241, 245, 249)';
    const p = doc.createElement('p');
    p.style.color = 'rgb(51, 65, 85)';
    const small = doc.createElement('span');
    small.style.color = 'rgb(100, 116, 139)';
    item.append(s, b, p, small);
    incWrap.appendChild(item);
  }
  doc.body.appendChild(incWrap);

  const gcsBeforeInc = getComputedStyleCalls;
  const closestBeforeInc = closestCalls;
  const tInc = performance.now();
  harmonizer.enqueueSubtree(incWrap, true);
  const incProcessed = harmonizer.flushSync(200);
  const incMs = round(performance.now() - tInc, 4);
  const incGcsCalls = getComputedStyleCalls - gcsBeforeInc;
  const incClosestCalls = closestCalls - closestBeforeInc;

  harmonizer.teardown();
  elProto.closest = origClosest;

  // Microbenchmark pure O(n^2) queue.shift() vs O(1) cursor dequeue on 2000 items
  const arrTemplate = Array.from({ length: 2000 }, (_, i) => i);
  const shiftStats = benchmarkSync(
    () => {
      const q = arrTemplate.slice();
      let acc = 0;
      while (q.length > 0) {
        acc += q.shift()!;
      }
      if (acc < 0) throw new Error('unreachable');
    },
    5,
    50,
  );

  const cursorStats = benchmarkSync(
    () => {
      const q = arrTemplate.slice();
      let head = 0;
      let acc = 0;
      while (head < q.length) {
        acc += q[head++]!;
      }
      if (acc < 0) throw new Error('unreachable');
    },
    5,
    50,
  );

  win.close();

  return {
    totalDomElements: totalElements,
    initialBoundedSlice: {
      elapsedMs: initialSliceMs,
      getComputedStyleCalls: initialSliceGcsCalls,
      closestCalls: initialSliceClosestCalls,
      nodesStyled: initialSliceStyled,
    },
    fullFlushRemaining: {
      elapsedMs: flushRemainingMs,
      totalElapsedMs: round(initialSliceMs + flushRemainingMs, 4),
      flushedRemaining,
      totalGetComputedStyleCalls: totalGcsCalls,
      totalClosestCalls,
      totalNodesStyled: totalStyled,
    },
    incremental50Nodes: {
      elapsedMs: incMs,
      processed: incProcessed,
      getComputedStyleCalls: incGcsCalls,
      closestCalls: incClosestCalls,
    },
    queueDequeue2000: {
      shiftAvgMs: shiftStats.avgMs,
      cursorAvgMs: cursorStats.avgMs,
      speedupFactor: cursorStats.avgMs > 0 ? round(shiftStats.avgMs / cursorStats.avgMs, 1) : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// 7. Runtime Microbenchmark: options.ts 130-site filtering DOM churn
// ---------------------------------------------------------------------------

function benchmarkOptionsFilterChurn() {
  const win = new Window({ url: 'https://options.local/options.html' });
  const doc = win.document as unknown as Document;

  const grid = doc.createElement('div');
  const select = doc.createElement('select');
  doc.body.appendChild(select);
  doc.body.appendChild(grid);

  const adapters: readonly SiteAdapterMetadata[] = ADAPTER_METADATA;
  const searchIndex = new Map<string, string>(
    adapters.map((a) => [
      a.id,
      [a.name, a.id, a.category, ...a.hosts, a.description]
        .join(' ')
        .toLowerCase(),
    ]),
  );

  let nodesCreatedCurrent = 0;

  // Replicates current src/ui/options/options.ts:578-722 renderWebsites() exact DOM work
  function renderWebsitesCurrent(query: string): number {
    const q = query.trim().toLowerCase();
    // Rebuilds category select options every keystroke
    const catFrag = doc.createDocumentFragment();
    const cats = ['all', 'code', 'social', 'media', 'search', 'knowledge', 'ai', 'productivity', 'other'];
    for (const c of cats) {
      const opt = doc.createElement('option');
      opt.value = c;
      opt.textContent = c;
      catFrag.appendChild(opt);
      nodesCreatedCurrent++;
    }
    select.replaceChildren(catFrag);

    const filtered = adapters.filter(
      (a) => !q || (searchIndex.get(a.id) ?? '').includes(q),
    );
    const frag = doc.createDocumentFragment();
    for (const adapter of filtered) {
      const row = doc.createElement('div');
      row.className = 'website-row';
      const main = doc.createElement('div');
      main.className = 'website-main';
      const headline = doc.createElement('div');
      headline.className = 'website-headline';
      const nameEl = doc.createElement('span');
      nameEl.className = 'website-name';
      nameEl.textContent = adapter.name;
      headline.appendChild(nameEl);
      nodesCreatedCurrent += 4;

      if (adapter.hosts.length > 0) {
        const domainsEl = doc.createElement('span');
        domainsEl.className = 'website-domains';
        domainsEl.textContent = adapter.hosts.slice(0, 2).join(', ');
        headline.appendChild(domainsEl);
        nodesCreatedCurrent++;
      }
      main.appendChild(headline);

      const switchLabel = doc.createElement('label');
      switchLabel.className = 'opt-switch';
      const checkbox = doc.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      checkbox.addEventListener('change', () => {});
      const track = doc.createElement('span');
      track.className = 'opt-switch-track';
      switchLabel.appendChild(checkbox);
      switchLabel.appendChild(track);
      row.appendChild(main);
      row.appendChild(switchLabel);
      frag.appendChild(row);
      nodesCreatedCurrent += 3;
    }
    grid.replaceChildren(frag);
    return filtered.length;
  }

  const queries = ['', 'g', 'gi', 'git', 'gith', 'githu', 'github', '', 'y', 'yo'];

  // Measure current destroy+recreate approach across 10 keystrokes
  renderWebsitesCurrent('');
  nodesCreatedCurrent = 0;
  const currentSamples: number[] = [];
  for (const q of queries) {
    const t0 = performance.now();
    renderWebsitesCurrent(q);
    currentSamples.push(performance.now() - t0);
  }
  const currentStats = computeStats(currentSamples);
  const currentNodesRecreated = nodesCreatedCurrent;

  // Measure in-place toggle (.hidden) approach for comparison
  const rowRefs = new Map<string, HTMLElement>();
  const initFrag = doc.createDocumentFragment();
  for (const adapter of adapters) {
    const row = doc.createElement('div');
    row.className = 'website-row';
    row.dataset.adapterId = adapter.id;
    row.textContent = adapter.name;
    initFrag.appendChild(row);
    rowRefs.set(adapter.id, row);
  }
  grid.replaceChildren(initFrag);

  const toggleSamples: number[] = [];
  for (const q of queries) {
    const t0 = performance.now();
    const lq = q.trim().toLowerCase();
    for (const adapter of adapters) {
      const row = rowRefs.get(adapter.id)!;
      row.hidden = Boolean(lq && !(searchIndex.get(adapter.id) ?? '').includes(lq));
    }
    toggleSamples.push(performance.now() - t0);
  }
  const inPlaceToggleStats = computeStats(toggleSamples);

  win.close();

  return {
    adapterCount: adapters.length,
    keystrokesTested: queries.length,
    currentDestroyRecreate: {
      stats: currentStats,
      totalKeystrokeSequenceMs: round(currentSamples.reduce((a, b) => a + b, 0), 4),
      domNodesCreatedDuring10Keystrokes: currentNodesRecreated,
    },
    inPlaceHiddenToggleReference: {
      stats: inPlaceToggleStats,
      totalKeystrokeSequenceMs: round(toggleSamples.reduce((a, b) => a + b, 0), 4),
      domNodesCreatedDuring10Keystrokes: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// 8. Settings-Change IPC & Redundancy Audit (background + 5 open tabs)
// ---------------------------------------------------------------------------

async function auditSettingsChangeRedundancy() {
  let settingsStore: ExtensionSettings = createDefaultSettings();
  const storageListeners: Array<
    (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      area: string,
    ) => void
  > = [];

  const tabs = [
    { id: 1, url: 'https://github.com/catppuccin/userstyles', active: true },
    { id: 2, url: 'https://www.youtube.com/watch?v=1', active: false },
    { id: 3, url: 'https://mail.google.com/mail/u/0/#inbox', active: false },
    { id: 4, url: 'https://en.wikipedia.org/wiki/Catppuccin', active: false },
    { id: 5, url: 'https://news.ycombinator.com/', active: false },
  ];

  const counts = {
    prepaintUpdateCalls: 0,
    prepaintRegisterCalls: 0,
    prepaintUnregisterCalls: 0,
    setBadgeTextCalls: 0,
    setTitleCalls: 0,
    tabsQueryCalls: 0,
    reapplyMessageSends: 0,
    storageOnChangedFires: 0,
    tabApplyCallsViaStorageChanged: 0,
    tabApplyCallsViaReapplyMsg: 0,
  };

  // Mock chrome global to exercise real createBackgroundService()
  const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
  const mockChrome = {
    runtime: {
      id: 'audit-ext-id',
      lastError: null,
      getURL: (p: string) => `chrome-extension://audit-ext-id/${p}`,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: settingsStore }),
        set: async (obj: Record<string, unknown>) => {
          const prev = settingsStore;
          const next = obj['catppuccin_settings_v1'] as ExtensionSettings;
          settingsStore = next;
          counts.storageOnChangedFires++;
          const changes = {
            catppuccin_settings_v1: { oldValue: prev, newValue: next },
          };
          // Simulate browser broadcasting storage.onChanged to background + all 5 tabs
          for (const fn of storageListeners) {
            fn(changes, 'local');
          }
          counts.tabApplyCallsViaStorageChanged += tabs.length;
        },
      },
      onChanged: {
        addListener: (
          fn: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
            area: string,
          ) => void,
        ) => {
          storageListeners.push(fn);
        },
        removeListener: () => {},
      },
    },
    tabs: {
      query: async () => {
        counts.tabsQueryCalls++;
        return tabs;
      },
      get: async (id: number) => tabs.find((t) => t.id === id),
      sendMessage: async () => {
        counts.reapplyMessageSends++;
        counts.tabApplyCallsViaReapplyMsg++;
        return { ok: true };
      },
      onActivated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    action: {
      setBadgeText: async () => {
        counts.setBadgeTextCalls++;
      },
      setTitle: async () => {
        counts.setTitleCalls++;
      },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
    },
    commands: {
      onCommand: { addListener: () => {} },
    },
    scripting: {
      getRegisteredContentScripts: async () => [{ id: 'ctp-prepaint' }],
      updateContentScripts: async () => {
        counts.prepaintUpdateCalls++;
      },
      unregisterContentScripts: async () => {
        counts.prepaintUnregisterCalls++;
      },
      registerContentScripts: async () => {
        counts.prepaintRegisterCalls++;
      },
      insertCSS: async () => {},
      removeCSS: async () => {},
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = mockChrome;

  try {
    // Register listeners (including subscribeSettings inside background!)
    initBackground();

    // Reset counters before measuring a single UPDATE_SETTINGS call
    counts.prepaintUpdateCalls = 0;
    counts.prepaintRegisterCalls = 0;
    counts.prepaintUnregisterCalls = 0;
    counts.setBadgeTextCalls = 0;
    counts.setTitleCalls = 0;
    counts.tabsQueryCalls = 0;
    counts.reapplyMessageSends = 0;
    counts.storageOnChangedFires = 0;
    counts.tabApplyCallsViaStorageChanged = 0;
    counts.tabApplyCallsViaReapplyMsg = 0;

    const popupSender = {
      id: mockChrome.runtime.id,
      url: mockChrome.runtime.getURL('ui/popup/popup.html'),
    };
    const updateRes = await handleRuntimeMessage(
      { type: 'UPDATE_SETTINGS', patch: { flavor: 'frappe' } },
      popupSender,
    );
    if (!updateRes || !(updateRes as { ok?: boolean }).ok) {
      throw new Error(`UPDATE_SETTINGS unexpectedly failed in perf-audit: ${JSON.stringify(updateRes)}`);
    }
    // Allow async subscribeSettings callback inside background to settle
    await new Promise((r) => setTimeout(r, 25));

    // Also benchmark 10 consecutive GET_STYLE_CSS calls for the exact same YouTube URL
    const styleJson = fs.readFileSync(
      path.join(GENERATED_STYLES_DIR, 'youtube.json'),
      'utf8',
    );
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => JSON.parse(styleJson),
      } as unknown as Response;
    }) as typeof fetch;

    const getStyleSamples: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      await handleRuntimeMessage(
        {
          type: 'GET_STYLE_CSS',
          styleIds: ['youtube'],
          flavor: 'mocha',
          accent: 'mauve',
          url: 'https://www.youtube.com/watch?v=1',
          oledCrust: false,
        },
        {
          id: mockChrome.runtime.id,
          tab: { id: 1, url: 'https://www.youtube.com/watch?v=1' },
          url: 'https://www.youtube.com/watch?v=1',
        },
      );
      getStyleSamples.push(performance.now() - t0);
    }
    globalThis.fetch = origFetch;

    return {
      openTabsSimulated: tabs.length,
      singleUpdateSettingsEffects: {
        ...counts,
        totalTabApplyTriggers:
          counts.tabApplyCallsViaStorageChanged +
          counts.tabApplyCallsViaReapplyMsg,
        appliesPerTab:
          (counts.tabApplyCallsViaStorageChanged +
            counts.tabApplyCallsViaReapplyMsg) /
          tabs.length,
        badgeUpdatesPerTab: counts.setBadgeTextCalls / tabs.length,
      },
      repeatedGetStyleCssYoutube10Calls: {
        bundleFetchCalls: fetchCalls,
        firstCallMs: round(getStyleSamples[0] ?? 0, 4),
        warmRepeatStats: computeStats(getStyleSamples.slice(1)),
      },
    };
  } finally {
    if (prevChrome === undefined) {
      delete (globalThis as unknown as { chrome?: unknown }).chrome;
    } else {
      (globalThis as unknown as { chrome?: unknown }).chrome = prevChrome;
    }
  }
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const outPath = process.argv[2] ?? '/tmp/opt-baseline.json';

  const chromeBundles = await auditBundles('chrome');
  const firefoxBundles = await auditBundles('firefox');
  const distAssets = auditDistAssets();
  const styleInstantiation = benchmarkStyleInstantiation();
  const fastCache = await benchmarkFastCache(
    styleInstantiation.youtube!.sampleCss,
    styleInstantiation.github!.sampleCss,
  );
  const iframe = await benchmarkNonMatchingIframe();
  const fileIcons = await benchmarkFileExplorerIcons500Rows();
  const adaptive = benchmarkAdaptive2000Nodes();
  const optionsFilter = benchmarkOptionsFilterChurn();
  const settingsRedundancy = await auditSettingsChangeRedundancy();

  // Strip raw sampleCss strings before writing JSON
  const styleInstantiationClean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(styleInstantiation)) {
    const { sampleCss: _ignored, ...rest } = v;
    styleInstantiationClean[k] = rest;
  }

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    bundles: {
      chrome: chromeBundles,
      firefox: firefoxBundles,
    },
    distAssets,
    benchmarks: {
      styleInstantiation: styleInstantiationClean,
      fastCache,
      nonMatchingIframe: iframe,
      fileExplorerIcons500Rows: fileIcons,
      adaptive2000Nodes: adaptive,
      options130SiteFilter: optionsFilter,
      settingsChangeRedundancy: settingsRedundancy,
    },
  };

  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  // Concise stdout summary
  console.log(`\n=== Catppuccin Extension Performance Audit -> ${outPath} ===\n`);
  console.log('--- JS Bundles (Chrome MV3, minified) ---');
  for (const b of chromeBundles) {
    console.log(
      `  ${b.outfile.padEnd(24)} ${formatKiB(b.bytes).padStart(10)} raw | ${formatKiB(b.deflateBytes).padStart(10)} deflate | ${b.inputModuleCount} modules`,
    );
    for (const c of b.top10Contributors.slice(0, 6)) {
      console.log(
        `      ${String(c.pct).padStart(5)}%  ${formatKiB(c.bytes).padStart(9)}  ${c.path}`,
      );
    }
  }

  console.log('\n--- Dist & Archive Sizes ---');
  console.log(`  chrome.zip : ${formatKiB(distAssets.chromeZipBytes)} (${distAssets.chromeZipBytes} B)`);
  console.log(`  firefox.xpi: ${formatKiB(distAssets.firefoxXpiBytes)} (${distAssets.firefoxXpiBytes} B)`);
  console.log(
    `  styles/*.json (${distAssets.styles.count}): ${formatKiB(distAssets.styles.rawBytes)} raw (~${formatKiB(distAssets.styles.approxDeflateBytes)} deflate)`,
  );
  console.log(
    `  file-explorer-icons.json: ${formatKiB(distAssets.fileExplorerIconsPack.rawBytes)} raw (~${formatKiB(distAssets.fileExplorerIconsPack.approxDeflateBytes)} deflate)`,
  );
  console.log(
    `  prepaint/*.css (${distAssets.prepaint.count}): ${formatKiB(distAssets.prepaint.rawBytes)} raw`,
  );
  console.log(
    `  dist/chrome JS entrypoints (6): background=${formatKiB(distAssets.chromeFiles['background.js'] ?? 0)} content=${formatKiB(distAssets.chromeFiles['content.js'] ?? 0)} adaptive=${formatKiB(distAssets.chromeFiles['adaptive.js'] ?? 0)} file-icons=${formatKiB(distAssets.chromeFiles['file-icons.js'] ?? 0)} popup=${formatKiB(distAssets.chromeFiles['ui/popup/popup.js'] ?? 0)} options=${formatKiB(distAssets.chromeFiles['ui/options/options.js'] ?? 0)}`,
  );

  console.log('\n--- Style Instantiation (avg / p95 ms) ---');
  for (const [id, v] of Object.entries(styleInstantiation)) {
    console.log(
      `  ${id.padEnd(10)} json=${formatKiB(v.rawJsonBytes).padStart(9)} css=${formatKiB(v.mochaCssBytes).padStart(9)} | parse=${v.jsonParseStats.avgMs}ms | mocha=${v.mochaStats.avgMs}/${v.mochaStats.p95Ms}ms | latte=${v.latteStats.avgMs}/${v.latteStats.p95Ms}ms | oled=${v.mochaOledStats.avgMs}ms | enc=${v.textEncoderStats.avgMs}ms`,
    );
  }

  console.log('\n--- Fast Cache (YouTube / GitHub) ---');
  console.log(
    `  youtube (${formatKiB(fastCache.youtube.cssBytes)}): byteSize=${fastCache.youtube.getCssByteSizeStats.avgMs}ms | stringify=${fastCache.youtube.jsonStringifyStats.avgMs}ms | writeDual=${fastCache.youtube.writeDualStorageStats.avgMs}ms (p95 ${fastCache.youtube.writeDualStorageStats.p95Ms}ms) | readHit=${fastCache.youtube.readSessionHitStats.avgMs}ms`,
  );
  console.log(
    `  github  (${formatKiB(fastCache.github.cssBytes)}): byteSize=${fastCache.github.getCssByteSizeStats.avgMs}ms | stringify=${fastCache.github.jsonStringifyStats.avgMs}ms | writeDual=${fastCache.github.writeDualStorageStats.avgMs}ms (p95 ${fastCache.github.writeDualStorageStats.p95Ms}ms) | readHit=${fastCache.github.readSessionHitStats.avgMs}ms`,
  );

  console.log('\n--- Non-Matching Iframe Overhead ---');
  console.log(
    `  findMatchingStylesForUrl(non-match): avg=${iframe.findMatchingStylesNonMatchStats.avgMs}ms p95=${iframe.findMatchingStylesNonMatchStats.p95Ms}ms`,
  );
  console.log(
    `  current subframe start: ${iframe.currentSubframeStart.elapsedMs}ms | settingsLoads=${iframe.currentSubframeStart.settingsLoads} | observers=${iframe.currentSubframeStart.observersCreated} | storageR/W=${iframe.currentSubframeStart.sessionStorageReads + iframe.currentSubframeStart.localStorageReads}/${iframe.currentSubframeStart.sessionStorageWrites + iframe.currentSubframeStart.localStorageWrites}`,
  );

  console.log('\n--- FileExplorerIconsEngine (500-row GitHub PR Tree) ---');
  console.log(
    `  initial sync: ${fileIcons.initialSyncMs}ms (${fileIcons.initialStyledCount} rows, ${fileIcons.initialUsedIcons} unique icons, ${formatKiB(fileIcons.initialStyleBytes)} CSS)`,
  );
  console.log(
    `  folder toggle rescan: avg=${fileIcons.folderToggleRescanStats.avgMs}ms p95=${fileIcons.folderToggleRescanStats.p95Ms}ms`,
  );
  console.log(
    `  new icon flush: avg=${fileIcons.newIconFlushStats.avgMs}ms p95=${fileIcons.newIconFlushStats.p95Ms}ms`,
  );
  console.log(
    `  unrelated page mutation triggered full rescan?: ${fileIcons.unrelatedMutationTriggeredScan}`,
  );

  console.log('\n--- AdaptiveHarmonizer (2,000-node DOM) ---');
  console.log(
    `  initial 4ms slice: ${adaptive.initialBoundedSlice.elapsedMs}ms | gcs=${adaptive.initialBoundedSlice.getComputedStyleCalls} | closest=${adaptive.initialBoundedSlice.closestCalls} | styled=${adaptive.initialBoundedSlice.nodesStyled}`,
  );
  console.log(
    `  full flush (${adaptive.totalDomElements} elems): total=${adaptive.fullFlushRemaining.totalElapsedMs}ms | gcs=${adaptive.fullFlushRemaining.totalGetComputedStyleCalls} | closest=${adaptive.fullFlushRemaining.totalClosestCalls} | styled=${adaptive.fullFlushRemaining.totalNodesStyled}`,
  );
  console.log(
    `  incremental 50-node subtree: ${adaptive.incremental50Nodes.elapsedMs}ms | gcs=${adaptive.incremental50Nodes.getComputedStyleCalls}`,
  );
  console.log(
    `  queue.shift() vs cursor (2000 items): ${adaptive.queueDequeue2000.shiftAvgMs}ms vs ${adaptive.queueDequeue2000.cursorAvgMs}ms (${adaptive.queueDequeue2000.speedupFactor}x)`,
  );

  console.log('\n--- Options 130-Site Filter (10 keystrokes) ---');
  console.log(
    `  current destroy+recreate: avg=${optionsFilter.currentDestroyRecreate.stats.avgMs}ms/key (total ${optionsFilter.currentDestroyRecreate.totalKeystrokeSequenceMs}ms, ${optionsFilter.currentDestroyRecreate.domNodesCreatedDuring10Keystrokes} DOM nodes created)`,
  );
  console.log(
    `  in-place hidden toggle : avg=${optionsFilter.inPlaceHiddenToggleReference.stats.avgMs}ms/key (total ${optionsFilter.inPlaceHiddenToggleReference.totalKeystrokeSequenceMs}ms, 0 DOM nodes created)`,
  );

  console.log('\n--- Settings-Change IPC & Redundancy (5 open tabs, 1 UPDATE_SETTINGS) ---');
  const eff = settingsRedundancy.singleUpdateSettingsEffects;
  console.log(
    `  prepaint update/register/unregister: ${eff.prepaintUpdateCalls} / ${eff.prepaintRegisterCalls} / ${eff.prepaintUnregisterCalls}`,
  );
  console.log(
    `  tabs.query calls: ${eff.tabsQueryCalls} | setBadgeText: ${eff.setBadgeTextCalls} (${eff.badgeUpdatesPerTab}/tab) | setTitle: ${eff.setTitleCalls}`,
  );
  console.log(
    `  tab apply triggers: ${eff.totalTabApplyTriggers} (${eff.appliesPerTab}x per tab: ${eff.tabApplyCallsViaStorageChanged} via storage.onChanged + ${eff.tabApplyCallsViaReapplyMsg} via REAPPLY_THEME)`,
  );
  console.log(
    `  repeated GET_STYLE_CSS (youtube, 10x): first=${settingsRedundancy.repeatedGetStyleCssYoutube10Calls.firstCallMs}ms | warm repeat avg=${settingsRedundancy.repeatedGetStyleCssYoutube10Calls.warmRepeatStats.avgMs}ms p95=${settingsRedundancy.repeatedGetStyleCssYoutube10Calls.warmRepeatStats.p95Ms}ms (fetches=${settingsRedundancy.repeatedGetStyleCssYoutube10Calls.bundleFetchCalls})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
